/**
 * Executor — Dependency-ordered goal execution using inferWithTools.
 *
 * Each goal gets its own LLM + tool loop. The LLM autonomously selects tools,
 * interprets results, and iterates until the goal is achieved or fails.
 * Ready goals execute concurrently via Promise.allSettled.
 */

import { infer, inferWithTools } from "../inference/adapter.js";
import type { ChatMessage, ToolDefinition } from "../inference/adapter.js";
import {
  queryClaudeSdkAsInfer,
  queryClaudeSdkAsInferWithTools,
  queryClaudeSdkTiered,
} from "../inference/claude-sdk.js";
import { CB_COOLDOWN_MS } from "../config/constants.js";
import { getConfig } from "../config.js";
import { toolRegistry } from "../tools/registry.js";
import { currentExecutionContext } from "../inference/execution-context.js";
import {
  confirmationGate,
  noteUndeclaredRefusal,
  NO_CONFIRM_IN_CHAT_ERROR,
} from "../tools/task-executor.js";
import { currentRunOrigin } from "../tools/rule-of-two.js";
import { GoalGraph } from "./goal-graph.js";
import { IterationBudget } from "./budget.js";
import { GoalStatus, ErrorStrategy, parseLLMJson } from "./types.js";
import type { Goal, GoalResult, ExecutionResult, TokenUsage } from "./types.js";
import { SpendMeter } from "./spend.js";
import { getMemoryService } from "../memory/index.js";
import { buildKnowledgeBaseSections } from "../messaging/kb-injection.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import {
  extractProvenance,
  classifySources,
  condenseSearchResults,
} from "./provenance.js";
import { errMsg } from "../lib/err-msg.js";
import { redactSecretText } from "../lib/redact-secrets.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("executor");

// v7.9 Prometheus Sonnet port — see planner.ts for the rationale.
function useSdkPath(): boolean {
  return getConfig().inferencePrimaryProvider === "claude-sdk";
}

/**
 * Tool executor of the OpenAI-compat legs below: the confirmation gate the
 * SDK legs get in the MCP bridge (`gateSdkToolCall`), on the run's execution
 * context, recorded as the same `tool.gated` rows. This tool loop shows no
 * card: a call the gate would ask about is refused. With no execution context
 * the call is passed to the registry unchanged.
 */
async function gatedExecute(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const ctx = currentExecutionContext();
  if (!ctx) return toolRegistry.execute(name, args);
  const gate = confirmationGate(toolRegistry, ctx, name, args);
  if (gate.action === "proceed") return toolRegistry.execute(name, args);
  const origin = currentRunOrigin().source;
  if (gate.action === "refuse" && gate.reason === "undeclared_tool") {
    noteUndeclaredRefusal(ctx, name, origin);
  } else {
    emitTraceEvent({
      taskId: ctx.taskId,
      name: "tool.gated",
      tool: name,
      attrs: {
        decision: "refused_cannot_ask",
        origin,
        ...(gate.reason && { reason: gate.reason }),
      },
    });
  }
  return JSON.stringify({
    error: gate.action === "refuse" ? gate.error : NO_CONFIRM_IN_CHAT_ERROR,
  });
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_RETRIES = 3;
const MAX_ROUNDS_PER_GOAL = 10;
const MAX_SELF_ASSESS = 2;
// CCP8: Increased context for synthesis mandate — prior goals carry
// more detail (file paths, function names) to inform dependent goals.
const CONTEXT_MAX_GOALS = 8;
const CONTEXT_MAX_CHARS = 2000;


/** Error fragment marking a breaker OPEN rejection — matched for backoff sizing. */
const BREAKER_OPEN_TOKEN = "circuit breaker open";

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

/**
 * A goal that hit its own `goalTimeoutMs` is oversized, not flaky: re-running
 * it whole times out again (3× goalTimeoutMs = the whole orchestrator budget
 * on one goal — journal 2026-09-03 task 2b170ca6). The replanner must SPLIT
 * it, so these escalate immediately. Aborts are operator/cancel intent.
 */
const NON_RETRYABLE_PATTERNS = [/^goal \S+ timed out after \d+ms/];

export function classifyError(
  error: string,
  attempt: number,
  maxAttempts: number,
): ErrorStrategy {
  const lower = error.toLowerCase();
  if (NON_RETRYABLE_PATTERNS.some((p) => p.test(lower))) {
    return ErrorStrategy.ESCALATE;
  }
  if (attempt < maxAttempts - 1) return ErrorStrategy.RETRY;
  return ErrorStrategy.ESCALATE;
}

// ---------------------------------------------------------------------------
// Self-assessment — checks if goal output satisfies completion criteria
// ---------------------------------------------------------------------------

const SELF_ASSESS_SYSTEM = `You evaluate whether a goal's output satisfies its completion criteria.

Think step by step before deciding. For each criterion, write one short sentence answering:
1. What concrete evidence in the output OR the tool-call audit addresses this specific criterion?
2. Is the evidence direct and verifiable, or is the criterion only partially or vaguely addressed?
3. Would a strict reviewer accept this as "met" or flag it as incomplete?

You will receive THREE sources of evidence:
- ## Goal Output — the final text the agent produced (may be elided in the middle for long outputs; treat \`[…N chars elided…]\` as content you cannot see but which the agent did produce).
- ## Tool calls made — names + truncated arguments for every tool the agent invoked, in order. Use this to verify criteria that reference tool calls (e.g. "memory_store called with bank='operational' and tags including 'evolution'"): the criterion is MET if the audit shows the call with matching args, even if the output text does not restate it.
- The completion criteria themselves.

After the reasoning, emit EXACTLY ONE JSON object as the FINAL content of your response:
{
  "met": true,
  "unmetCriteria": [],
  "reasoning": "brief explanation"
}

Rules:
- met = true only if ALL criteria are satisfied by the output OR the tool-call audit.
- unmetCriteria = list of criteria strings that were NOT satisfied.
- Be strict but fair: if a criterion names a tool call and the audit shows it with the required args, accept it — do NOT require the output text to also mention it.
- BUT: if a criterion explicitly requires the OUTPUT to contain a section / piece of content (e.g. "report includes a recommendations section"), the output text — not the audit — must satisfy it.
- Tool-call args under SDK mode may render as \`{}\` when arguments weren't captured. In that case match on the call NAME (and order/count) alone.
- The reasoning above can be any prose. Only the final JSON object is consumed.
- Do NOT wrap the JSON in markdown fences. Emit it bare at the end of your response.`;

/** Tool-call audit record passed to selfAssess. */
interface ToolCallAudit {
  name: string;
  /** JSON-stringified args, truncated to ~400 chars per call. */
  args: string;
}

/** Head + ellipsis + tail when text exceeds 5000 chars; full text otherwise.
 * 2000-char prefix-only truncation dropped mid-section content like
 * "Skills deactivated" and "Recommendations" in skill-evolution reports,
 * leading the judge to mark complete reports as criteria-not-met. The
 * head+tail window preserves the structural boundaries the judge usually
 * keys on (intro + final recommendations) while keeping prompt size sane. */
function windowOutputForAssess(text: string): string {
  const MAX = 5000;
  if (text.length <= MAX) return text;
  const HEAD = 3000;
  const TAIL = 2000;
  const elided = text.length - HEAD - TAIL;
  return (
    text.slice(0, HEAD) +
    `\n\n[…${elided} chars elided…]\n\n` +
    text.slice(-TAIL)
  );
}

/** A JSON string literal, escapes included. Linear: the two body
 * alternatives start with disjoint characters. */
const JSON_STRING_LITERAL_RE = /"(?:[^"\\]|\\.)*"/g;

/** Redaction for JSON-stringified tool args before they hit the judge
 * prompt, in two passes. (1) By key name: values of suspect keys (api_key,
 * bearer, password, … — case-insensitive substrings) become "<redacted>",
 * including a value cut open at the end of the text (no closing quote).
 * (2) By value shape: every string literal goes through the shared secret
 * list (`src/lib/redact-secrets.ts`), so a secret-shaped value under an
 * ordinary key is removed too; a literal the list leaves alone keeps its
 * original bytes. Args that are not valid JSON go through the shared list as
 * plain text. */
export function redactSecretsInArgs(args: string): string {
  const byKey = args.replace(
    /("(?:[^"\\]|\\.)*?(?:api[_-]?key|bearer|password|secret|token|access[_-]?token|refresh[_-]?token|authorization)(?:[^"\\]|\\.)*?"\s*:\s*)"(?:[^"\\]|\\.)*?(?:"|\\?$)/gi,
    '$1"<redacted>"',
  );
  try {
    JSON.parse(byKey);
  } catch {
    return redactSecretText(byKey, { style: "generic" });
  }
  return byKey.replace(JSON_STRING_LITERAL_RE, (literal) => {
    const value = JSON.parse(literal) as string;
    const redacted = redactSecretText(value, { style: "generic" });
    return redacted === value ? literal : JSON.stringify(redacted);
  });
}

/** Args text redacted per call, ten times the 400 chars displayed. The cap
 * bounds the redaction work on a huge argument (the key-name pass is
 * quadratic in literal length). Redaction runs before the display cut, so a
 * secret that starts within the cap is removed whole even when it straddles
 * the 400th character. What the cap cuts open is not displayed in part: a
 * secret-named value cut open is replaced whole by the key-name pass, and the
 * trailing run of token characters is dropped before redaction, so a
 * fixed-length key cut in the middle cannot survive as a fragment that slides
 * into the displayed part when an earlier value shrinks to its placeholder.
 * Text past the cap is never seen and never displayed. */
const AUDIT_ARGS_REDACT_MAX = 4_000;

/** `args` cut to AUDIT_ARGS_REDACT_MAX, minus the trailing run of token
 * characters (`[A-Za-z0-9_.-]`) when it was cut. */
function capArgsForRedaction(args: string): string {
  if (args.length <= AUDIT_ARGS_REDACT_MAX) return args;
  const capped = args.slice(0, AUDIT_ARGS_REDACT_MAX);
  let end = capped.length;
  while (end > 0 && /[\w.-]/.test(capped[end - 1]!)) end--;
  return capped.slice(0, end);
}

/** Render the tool-call audit for selfAssess. Empty string when no calls were
 * made — selfAssess's user content omits the section in that case rather than
 * including an empty header. Each call's args are JSON-stringified and capped
 * at 400 chars so a single large call (e.g. a long memory_store payload) can't
 * blow up the prompt. Secrets in args are redacted before the cap.
 * `roundBoundary` (1-indexed retry round) — when > 0, prepend a marker so the
 * judge can tell appended calls came from a retry. */
function renderToolCallAudit(audit: readonly ToolCallAudit[]): string {
  if (audit.length === 0) return "";
  const lines = audit.map((tc, i) => {
    const redacted = redactSecretsInArgs(capArgsForRedaction(tc.args));
    const args =
      redacted.length > 400 ? redacted.slice(0, 400) + "…" : redacted;
    return `${i + 1}. ${tc.name}(${args})`;
  });
  return `\n\n## Tool calls made\n${lines.join("\n")}`;
}

interface SelfAssessment {
  met: boolean;
  unmetCriteria: string[];
  reasoning: string;
}

interface SelfAssessResult {
  assessment: SelfAssessment | null;
  usage: TokenUsage;
}

/**
 * Lightweight LLM check: does the goal result satisfy its completion criteria?
 * Returns null assessment if the goal has no criteria (skip assessment).
 * Always returns token usage for cost tracking.
 */
export async function selfAssess(
  goal: Goal,
  resultText: string,
  toolCallAudit: readonly ToolCallAudit[] = [],
  useOpus = true,
  signal?: AbortSignal,
): Promise<SelfAssessResult> {
  if (goal.completionCriteria.length === 0) {
    return {
      assessment: null,
      usage: { promptTokens: 0, completionTokens: 0 },
    };
  }

  const userContent =
    `## Goal\n${goal.description}\n\n` +
    `## Completion Criteria\n${goal.completionCriteria.map((c, i) => `${i + 1}. ${c}`).join("\n")}\n\n` +
    `## Goal Output\n${windowOutputForAssess(resultText)}` +
    renderToolCallAudit(toolCallAudit);

  // Set once the paid reply is in, so a reply that does not parse still
  // reports its usage from the catch below.
  let usage: TokenUsage = { promptTokens: 0, completionTokens: 0 };
  try {
    const selfAssessMessages: ChatMessage[] = [
      { role: "system", content: SELF_ASSESS_SYSTEM },
      { role: "user", content: userContent },
    ];
    const response = useSdkPath()
      ? await queryClaudeSdkTiered(useOpus, (model) =>
          queryClaudeSdkAsInfer(selfAssessMessages, {
            model,
            costLedger: false,
            ...(signal && { signal }),
          }),
        )
      : await infer(
          { messages: selfAssessMessages, temperature: 0.1 },
          signal ? { signal } : undefined,
        );
    usage = {
      promptTokens: response.usage.prompt_tokens,
      completionTokens: response.usage.completion_tokens,
      ...(response.usage.cache_read_tokens !== undefined && {
        cacheReadTokens: response.usage.cache_read_tokens,
      }),
      ...(response.usage.cache_creation_tokens !== undefined && {
        cacheCreationTokens: response.usage.cache_creation_tokens,
      }),
      // 2026-05-13 R3-1: surface SDK-reported model so selfAssess tokens are
      // attributed to the model that ran (Opus→Sonnet wrapper can downgrade
      // independently of the main goal call).
      ...(response.model !== undefined && { actualModel: response.model }),
      ...(response.usage.cost_usd !== undefined && {
        actualCostUsd: response.usage.cost_usd,
      }),
    };
    const raw = parseLLMJson<Partial<SelfAssessment>>(response.content ?? "");
    // Shape guard: ensure required fields have safe defaults
    const assessment: SelfAssessment = {
      met: typeof raw.met === "boolean" ? raw.met : true,
      unmetCriteria: Array.isArray(raw.unmetCriteria) ? raw.unmetCriteria : [],
      reasoning: typeof raw.reasoning === "string" ? raw.reasoning : "",
    };
    return { assessment, usage };
  } catch (err) {
    console.warn(
      `[executor] Self-assessment failed for ${goal.id}: ${errMsg(err)}; assuming met`,
    );
    return {
      assessment: {
        met: true,
        unmetCriteria: [],
        reasoning: "Assessment failed — assuming met",
      },
      usage,
    };
  }
}

// ---------------------------------------------------------------------------
// Prompt building
// ---------------------------------------------------------------------------

async function recallLearnings(
  goalDescription: string,
  limit: number,
): Promise<string[]> {
  try {
    // Tag filter is OR-semantics. No writer has ever tagged rows "execution";
    // the reflector persists learnings under "reflection" — filtering on
    // "execution" alone returned 0 rows on every recall since the SQLite
    // primary path went live (2026-05-09 → 09-10: 804/804 empty).
    const memories = await getMemoryService().recall(goalDescription, {
      bank: "mc-operational",
      tags: ["execution", "reflection"],
      maxResults: limit,
      caller: "executor",
    });
    return memories.map((m) => m.content);
  } catch {
    return [];
  }
}

/**
 * The executor system prompt in two parts. `stable` (header, always-read +
 * enforce KB, instructions) is identical for every goal, so the SDK caches it
 * across goals and tasks; `variable` (task-specific KB, goal, criteria,
 * context, learnings) goes in a cacheable:false message — before 2026-09-22
 * (context-05) the whole prompt was one system message, and a goal-specific
 * line in it rewrote the cached prefix on every goal.
 */
async function buildGoalPrompt(
  goal: Goal,
  context: string,
  toolNames: string[],
  // The task a dropped KB block is traced on (unset = counted only).
  taskId?: string,
  // The run declared an empty tool list: the text does not mention tools.
  declaresNone = false,
): Promise<{ stable: string; variable: string }> {
  const criteria =
    goal.completionCriteria.length > 0
      ? goal.completionCriteria.map((c, i) => `  ${i + 1}. ${c}`).join("\n")
      : "  (no specific criteria — use best judgment)";

  const learnings = await recallLearnings(goal.description, 10);
  const learningsSection =
    learnings.length > 0
      ? `## Prior learnings\n${learnings.map((l, i) => `  ${i + 1}. ${l}`).join("\n")}\n\n`
      : "";

  // Pull always-read + enforce + scope-conditional KB the same way fast-runner
  // does — heavy/swarm tasks were operating without `enforce` directives like
  // repo-authorization.md until the kb-injection module was extracted.
  const kb = buildKnowledgeBaseSections(
    toolNames,
    goal.description,
    "executor",
    undefined,
    taskId
      ? (block, reason) =>
          emitTraceEvent({
            taskId,
            name: "prompt.block_dropped",
            attrs: { block, reason },
          })
      : undefined,
  );

  const stable =
    (declaresNone
      ? `You are executing a single goal as part of a larger plan. Work from the goal text and the context given.\n\n`
      : `You are executing a single goal as part of a larger plan. Use the available tools to achieve the goal.\n\n`) +
    (kb.stable ? `${kb.stable}\n\n` : "") +
    `## Instructions\n` +
    (declaresNone
      ? `- Never create or modify anything the goal does not ask you to change, not even to meet a criterion.\n`
      : `- Use tools to accomplish the goal. Never create or modify anything the goal does not ask you to change, not even to meet a criterion.\n`) +
    // collectFinalAnswer() keeps only the last non-empty <deliverable> block
    // per goal (final-answer.ts): lead-in narration in the final turn reached chat.
    `- When all completion criteria are met, respond with a summary of what you achieved between <deliverable> and </deliverable>: only that text is delivered, verbatim, to the operator's chat, with no preamble about evidence, tools, retries or criteria; everything outside the markers is discarded.\n` +
    // 2026-09-06: collectFinalAnswer() joins these summaries VERBATIM into the
    // chat reply (finalAnswer is the canonical deliverable) and the goals the
    // planner writes are English, so 5/5 heavy chat replies since 09-05 reached
    // the operator in English. The router's deliverable-filter only flags
    // english_leading; the language has to be right at the source.
    `- Language: write the summary in Spanish (Mexico). Keep code, commands, file paths, tool names, URLs and verbatim quotes unchanged; switch language only if the goal itself asks for another one.\n` +
    `- If you cannot complete the goal, explain what went wrong.`;

  const variable =
    (kb.variable ? `${kb.variable}\n\n` : "") +
    `## Goal\n${goal.description}\n\n` +
    `## Completion Criteria\n${criteria}` +
    (context ? `\n\n## Context from completed goals\n${context}` : "") +
    (learningsSection ? `\n\n${learningsSection.trimEnd()}` : "");

  return { stable, variable };
}

function buildContextFromResults(results: Record<string, GoalResult>): string {
  const completed = Object.values(results)
    .filter((r) => r.ok && r.result)
    .slice(-CONTEXT_MAX_GOALS);

  if (completed.length === 0) return "";

  return completed
    .map((r) => {
      const text = r.result ?? "";
      const truncated =
        text.length > CONTEXT_MAX_CHARS
          ? text.slice(0, CONTEXT_MAX_CHARS) + "..."
          : text;
      return `- Goal ${r.goalId}: ${truncated}`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Single goal execution
// ---------------------------------------------------------------------------

/** The result of a goal ended by an abort: not ok, carrying what its paid replies cost so far. */
function abortedResult(
  goal: Goal,
  start: number,
  spentSoFar: () => TokenUsage,
): GoalResult {
  return {
    goalId: goal.id,
    ok: false,
    error: "Aborted",
    durationMs: Date.now() - start,
    toolCalls: 0,
    toolNames: [],
    toolFailures: 0,
    tokenUsage: spentSoFar(),
  };
}

/** The result that ends the goal before an attempt (aborted, or no iteration budget left); undefined when the attempt may run. */
function stopBeforeAttempt(
  goal: Goal,
  start: number,
  budget: IterationBudget | undefined,
  signal: AbortSignal | undefined,
  spentSoFar: () => TokenUsage,
): GoalResult | undefined {
  // Check abort signal
  if (signal?.aborted) return abortedResult(goal, start, spentSoFar);

  // Check budget before each attempt
  if (budget && !budget.consume()) {
    return {
      goalId: goal.id,
      ok: false,
      error: "Iteration budget exhausted",
      durationMs: Date.now() - start,
      toolCalls: 0,
      toolNames: [],
      toolFailures: 0,
      tokenUsage: spentSoFar(),
    };
  }
  return undefined;
}

/** The goal's opening messages (cached and goal-specific system parts, the user turn) and the tool definitions it is offered. */
async function prepareGoalMessages(
  goal: Goal,
  context: string,
  toolNames: string[] | undefined,
  trace: { taskId: string; runId?: string } | undefined,
): Promise<{ messages: ChatMessage[]; definitions: ToolDefinition[] }> {
  const prompt = await buildGoalPrompt(
    goal,
    context,
    toolNames ?? [],
    trace?.taskId,
    toolNames?.length === 0,
  );
  // The self-assessment retry re-sends these messages, so it keeps the
  // same split.
  const messages: ChatMessage[] = [
    { role: "system", content: prompt.stable },
    { role: "system", content: prompt.variable, cacheable: false },
    { role: "user", content: `Execute this goal: ${goal.description}` },
  ];

  // A declared EMPTY list is no tools (the run's declared set); no list is
  // every registered tool.
  const definitions =
    toolNames?.length === 0 ? [] : toolRegistry.getDefinitions(toolNames);
  return { messages, definitions };
}

/** The tool-loop settings a goal's first run and its reflection retry share. */
type GoalLoopOptions = {
  signal: AbortSignal | undefined;
  TOKEN_BUDGET_HEAVY: number;
  compressionContext: string;
  useOpus: boolean;
  trace: { taskId: string; runId?: string } | undefined;
};

/** Start the goal's tool loop on the provider in use (SDK legs, or the gated OpenAI-compat loop); returns the pending reply. */
function startGoalInference(
  messages: ChatMessage[],
  definitions: ToolDefinition[],
  loopOptions: GoalLoopOptions,
  limit: AbortSignal,
) {
  const { signal, TOKEN_BUDGET_HEAVY, compressionContext, useOpus, trace } =
    loopOptions;
  // The loop ends when the run is aborted or the goal's time limit fires.
  const loopSignal = signal ? AbortSignal.any([signal, limit]) : limit;
  const inferPromise = useSdkPath()
    ? queryClaudeSdkTiered(useOpus, (model) =>
        queryClaudeSdkAsInferWithTools(
          messages,
          definitions,
          (name, args) => toolRegistry.execute(name, args),
          {
            maxRounds: MAX_ROUNDS_PER_GOAL,
            signal: loopSignal,
            tokenBudget: TOKEN_BUDGET_HEAVY,
            compressionContext,
            model,
            // Executor aggregates SDK cost into the orchestrator's
            // tokenUsage → dispatcher recordCost — seam opt-out. (3.3)
            costLedger: false,
            ...(trace ? { trace } : {}),
          },
        ),
      )
    : inferWithTools(
        messages,
        definitions,
        gatedExecute,
        {
          maxRounds: MAX_ROUNDS_PER_GOAL,
          signal: loopSignal,
          tokenBudget: TOKEN_BUDGET_HEAVY,
          compressionContext,
        },
      );
  return inferPromise;
}

/** Await the goal's pending reply, rejected by the per-goal timeout when one is set. */
async function awaitWithGoalTimeout<T>(
  goal: Goal,
  goalTimeoutMs: number | undefined,
  inferPromise: Promise<T>,
  limit: AbortController,
): Promise<Awaited<T>> {
  // Apply per-goal timeout if configured
  // A reply still running when the timeout fires has reported no usage, so it is not counted.
  let result: Awaited<typeof inferPromise>;
  if (goalTimeoutMs && goalTimeoutMs > 0) {
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          // Reject first: the goal reports its timeout, not the cut loop's outcome.
          reject(
            new Error(`Goal ${goal.id} timed out after ${goalTimeoutMs}ms`),
          );
          limit.abort();
        },
        goalTimeoutMs,
      );
    });
    try {
      result = await Promise.race([inferPromise, timeout]);
    } finally {
      clearTimeout(timer!);
    }
  } else {
    result = await inferPromise;
  }
  return result;
}

/** The tool call names of a tool-loop reply, and the name + args audit selfAssess reads. */
function collectToolCalls(result: { messages: ChatMessage[] }): {
  tcNames: string[];
  tcAudit: ToolCallAudit[];
} {
  // Extract tool call names and count from the conversation.
  // tcAudit also keeps args so selfAssess can verify criteria that
  // reference tool calls (e.g. "memory_store called with bank='...'").
  const tcNames: string[] = [];
  const tcAudit: ToolCallAudit[] = [];
  for (const m of result.messages) {
    if (m.role === "assistant" && m.tool_calls) {
      for (const tc of m.tool_calls) {
        tcNames.push(tc.function.name);
        tcAudit.push({
          name: tc.function.name,
          args: tc.function.arguments ?? "",
        });
      }
    }
  }
  return { tcNames, tcAudit };
}

/** Re-run the goal's tool loop with the unmet criteria fed back as a user message; returns the retry's reply. */
async function runReflectionRetry(
  assessment: SelfAssessment,
  toolNames: string[] | undefined,
  currentMessages: ChatMessage[],
  definitions: ToolDefinition[],
  loopOptions: GoalLoopOptions,
) {
  const { signal, TOKEN_BUDGET_HEAVY, compressionContext, useOpus, trace } =
    loopOptions;
  // Inject reflection as a user message and re-run with tools
  const reflectionMsg: ChatMessage = {
    role: "user",
    content:
      `Your output did not satisfy these completion criteria:\n` +
      assessment.unmetCriteria
        .map((c: string, i: number) => `${i + 1}. ${c}`)
        .join("\n") +
      `\n\nAssessment: ${assessment.reasoning}\n\n` +
      (toolNames?.length === 0
        ? `Reflect on what went wrong and try again. `
        : `Reflect on what went wrong and try again. Use tools if needed. `) +
      `If a criterion can only be met by modifying something the goal does not ask you to change, do not modify it; report the gap as this goal's result.`,
  };

  const retryResult = useSdkPath()
    ? await queryClaudeSdkTiered(useOpus, (model) =>
        queryClaudeSdkAsInferWithTools(
          [...currentMessages, reflectionMsg],
          definitions,
          (name, args) => toolRegistry.execute(name, args),
          {
            maxRounds: MAX_ROUNDS_PER_GOAL,
            signal,
            tokenBudget: TOKEN_BUDGET_HEAVY,
            compressionContext,
            model,
            // Retry leg — same orchestrator aggregate. (3.3)
            costLedger: false,
            ...(trace ? { trace } : {}),
          },
        ),
      )
    : await inferWithTools(
        [...currentMessages, reflectionMsg],
        definitions,
        gatedExecute,
        {
          maxRounds: MAX_ROUNDS_PER_GOAL,
          signal,
          tokenBudget: TOKEN_BUDGET_HEAVY,
          compressionContext,
        },
      );
  return retryResult;
}

/** Add a retry reply's tool calls to the goal's call names and, behind a round marker, to the selfAssess audit. */
function appendRetryToolCalls(
  retryResult: { messages: ChatMessage[] },
  selfAssessRounds: number,
  tcNames: string[],
  tcAudit: ToolCallAudit[],
): void {
  // Collect additional tool calls from retry — both for the count
  // surfaced to the reflector and for the audit fed to the next
  // selfAssess round so a tool call made on retry can satisfy a
  // criterion the first round missed. Audit marker delimits round
  // boundaries so the judge can attribute calls if needed (W3 fold).
  const retryHadAnyCall = retryResult.messages.some(
    (m) => m.role === "assistant" && m.tool_calls?.length,
  );
  if (retryHadAnyCall) {
    tcAudit.push({
      name: `--- retry round ${selfAssessRounds} ---`,
      args: "",
    });
  }
  for (const m of retryResult.messages) {
    if (m.role === "assistant" && m.tool_calls) {
      for (const tc of m.tool_calls) {
        tcNames.push(tc.function.name);
        tcAudit.push({
          name: tc.function.name,
          args: tc.function.arguments ?? "",
        });
      }
    }
  }
}

/** Log how the self-assessment rounds ended (criteria met, or best-effort) when any retry round ran. */
function logSelfAssessOutcome(
  goal: Goal,
  selfAssessRounds: number,
  criteriaMet: boolean | null,
): void {
  // Truthful log: "completed" only when selfAssess actually returned met.
  // The pre-fix message fired whenever selfAssessRounds > 0 regardless of
  // outcome — which is how the 2026-05-25 skill-evolution runs read as
  // "completed after 2 rounds" when both rounds had reported criteria-not-met.
  if (selfAssessRounds > 0) {
    if (criteriaMet === true) {
      log.info(
        `[executor] Goal ${goal.id} completed after ${selfAssessRounds} self-assessment round(s)`,
      );
    } else {
      log.info(
        `[executor] Goal ${goal.id} best-effort after ${selfAssessRounds} self-assessment round(s) — criteria still unmet`,
      );
    }
  }
}

/**
 * The goal's research provenance: its sources classified, and a condensed
 * summary of multi-query searches. `condensed` carries that paid call's
 * usage back for the caller to add to the goal's totals.
 */
async function extractGoalProvenance(
  goal: Goal,
  currentMessages: ChatMessage[],
  finalContent: string,
  stop?: AbortSignal,
): Promise<{
  provenanceRecords: GoalResult["provenanceRecords"];
  provenanceSummary: string | undefined;
  condensed: Awaited<ReturnType<typeof condenseSearchResults>> | undefined;
}> {
  let provenanceRecords: GoalResult["provenanceRecords"];
  let provenanceSummary: string | undefined;
  let condensed: Awaited<ReturnType<typeof condenseSearchResults>> | undefined;
  try {
    const extraction = extractProvenance(currentMessages);
    if (extraction.records.length > 0) {
      const classified = classifySources(extraction, finalContent);
      provenanceRecords = classified.map((r) => ({
        tool_name: r.tool_name,
        url: r.url,
        query: r.query,
        status: r.status,
        snippet: r.snippet,
      }));

      condensed = await condenseSearchResults(
        extraction,
        currentMessages,
        stop,
      );
      if (condensed) {
        provenanceSummary = condensed.summary;
      }
    }
  } catch (err) {
    console.warn(
      `[executor] Provenance extraction failed for ${goal.id}: ${errMsg(err)}`,
    );
  }
  return { provenanceRecords, provenanceSummary, condensed };
}

/** Wait out the back-off before the goal's next attempt: the breaker's cool-down when it is open, else exponential. A stop ends the wait. */
async function waitBeforeRetry(
  goal: Goal,
  errorMsg: string,
  attempt: number,
  stop?: AbortSignal,
): Promise<void> {
  // Dim-4 round-2 C-RES-4 fix: when the breaker is OPEN and this throw
  // is from allowRequest()===false, the provider literally can't be
  // reached for another CB_COOLDOWN_MS. Exponential backoff tops out at
  // ~8s, so three retries inside the cooldown window just re-hit OPEN.
  // Jitter the cooldown by 0-5s to stagger fan-out probes after recovery.
  const isBreakerOpen = errorMsg
    .toLowerCase()
    .includes(BREAKER_OPEN_TOKEN);
  const delay = isBreakerOpen
    ? CB_COOLDOWN_MS + Math.floor(Math.random() * 5000)
    : Math.min(2 ** (attempt + 1) * 1000, 30_000);
  console.warn(
    `[executor] Goal ${goal.id} retry ${attempt + 1}/${MAX_RETRIES} in ${delay}ms: ${errorMsg}`,
  );
  if (stop?.aborted) return;
  await new Promise<void>((resolve) => {
    const end = (): void => {
      clearTimeout(timer);
      stop?.removeEventListener("abort", end);
      resolve();
    };
    const timer = setTimeout(end, delay);
    stop?.addEventListener("abort", end);
  });
}

/** A tool-loop reply's usage in the `TokenUsage` shape: its tokens, the model that ran and the cost it reported. */
function replySpend(reply: {
  totalUsage: {
    prompt_tokens: number;
    completion_tokens: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
  };
  model?: string;
  costUsd?: number;
}): TokenUsage {
  return {
    promptTokens: reply.totalUsage.prompt_tokens,
    completionTokens: reply.totalUsage.completion_tokens,
    ...(reply.totalUsage.cache_read_tokens !== undefined && {
      cacheReadTokens: reply.totalUsage.cache_read_tokens,
    }),
    ...(reply.totalUsage.cache_creation_tokens !== undefined && {
      cacheCreationTokens: reply.totalUsage.cache_creation_tokens,
    }),
    ...(reply.model !== undefined && { actualModel: reply.model }),
    ...(reply.costUsd !== undefined && { actualCostUsd: reply.costUsd }),
  };
}

/** Assess the goal's reply against its criteria and re-run it with the unmet ones fed back; returns the last reply and the verdict. */
async function runSelfAssessLoop(
  goal: Goal,
  result: { content: string; messages: ChatMessage[] },
  tcNames: string[],
  tcAudit: ToolCallAudit[],
  allRepairs: Array<{ original: string; repaired: string }>,
  toolNames: string[] | undefined,
  definitions: ToolDefinition[],
  loopOptions: GoalLoopOptions,
  pay: (usage: TokenUsage) => void,
  stop: AbortSignal | undefined,
): Promise<{
  finalContent: string;
  currentMessages: ChatMessage[];
  selfAssessRounds: number;
  criteriaMet: boolean | null;
  stopped: boolean;
}> {
  const { useOpus } = loopOptions;
  // --- Self-assessment loop (ACE-inspired) ---
  // Check if the result satisfies completion criteria. If not,
  // inject reflection and re-run with the existing conversation.
  let finalContent = result.content;
  let currentMessages = result.messages;
  let selfAssessRounds = 0;

  // criteriaMet tracks the loop's verdict. Stays null (= "not assessed")
  // until selfAssess yields a verdict. When the loop exhausts MAX_SELF_ASSESS
  // without met=true, criteriaMet ends up `false` — the goal still returns
  // ok=true (best-effort) but the reflector reads this field to penalize.
  let criteriaMet: boolean | null = null;
  for (let round = 0; round < MAX_SELF_ASSESS; round++) {
    const { assessment, usage: assessUsage } = await selfAssess(
      goal,
      finalContent,
      tcAudit,
      useOpus,
      stop,
    );
    // selfAssess's model counts too, so a Sonnet fallback inside it
    // (Opus→Sonnet wrapper) updates the goal's attribution.
    pay(assessUsage);
    if (stop?.aborted)
      return { finalContent, currentMessages, selfAssessRounds, criteriaMet, stopped: true };
    // null = no criteria to check (leave criteriaMet undefined so the
    // reflector treats it as "not assessed", not "verified met" — only
    // explicit met=true should claim verification). met = passed.
    if (!assessment) break;
    if (assessment.met) {
      criteriaMet = true;
      break;
    }
    criteriaMet = false; // verdict so far — loop continues to retry

    // The last round's retry would never be assessed (the loop exits
    // right after it): its output was returned but its verdict was
    // recorded as "not met" regardless (logic audit F11). Stop here —
    // this trades one unjudged content attempt for an honest verdict.
    if (round === MAX_SELF_ASSESS - 1) break;

    selfAssessRounds++;
    console.log(
      `[executor] Goal ${goal.id} self-assessment round ${selfAssessRounds}: ` +
        `criteria not met — ${assessment.unmetCriteria.join("; ")}`,
    );

    const retryResult = await runReflectionRetry(
      assessment,
      toolNames,
      currentMessages,
      definitions,
      loopOptions,
    );

    pay(replySpend(retryResult));
    if (stop?.aborted)
      return { finalContent, currentMessages, selfAssessRounds, criteriaMet, stopped: true };
    finalContent = retryResult.content;
    currentMessages = retryResult.messages;
    allRepairs.push(...retryResult.toolRepairs);

    appendRetryToolCalls(retryResult, selfAssessRounds, tcNames, tcAudit);
  }
  return { finalContent, currentMessages, selfAssessRounds, criteriaMet, stopped: false };
}

/**
 * Execute a single goal using LLM + tools with retry logic.
 */
export async function executeGoal(
  goal: Goal,
  context: string,
  toolNames?: string[],
  budget?: IterationBudget,
  goalTimeoutMs?: number,
  signal?: AbortSignal,
  useOpus = true,
  // Task correlation for the SDK legs' `tool.called` / `turn.completed` rows
  // (queue 3p readout 2026-10-23). Unset = options carry no `trace` key.
  trace?: { taskId: string; runId?: string },
  // The run's meter: each paid reply is fed to it too, the moment it returns.
  meter?: SpendMeter,
  // A stop ordered from outside the run: the goal ends as aborted at its next check.
  stop?: AbortSignal,
): Promise<GoalResult> {
  const start = Date.now();

  // The goal's spend across all attempts: each paid reply is added once, when
  // it returns, and every return below carries the sum, so a throw or a retry
  // after a paid reply does not drop it.
  const goalSpend = new SpendMeter();
  const pay = (usage: TokenUsage): void => {
    goalSpend.add(usage);
    meter?.add(usage);
  };
  const spentSoFar = (): TokenUsage => goalSpend.read();

  // The tool loops end when either the run's own signal or the stop fires.
  const runSignal =
    signal && stop ? AbortSignal.any([signal, stop]) : (signal ?? stop);

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const stopped = stopBeforeAttempt(goal, start, budget, runSignal, spentSoFar);
    if (stopped) return stopped;

    try {
      const { messages, definitions } = await prepareGoalMessages(
        goal,
        context,
        toolNames,
        trace,
      );
      if (stop?.aborted) return abortedResult(goal, start, spentSoFar);

      const TOKEN_BUDGET_HEAVY = 80_000;
      const compressionContext = [
        `Current goal: ${goal.description}`,
        `Criteria: ${goal.completionCriteria.join("; ")}`,
      ].join("\n");
      const loopOptions: GoalLoopOptions = {
        signal: runSignal,
        TOKEN_BUDGET_HEAVY,
        compressionContext,
        useOpus,
        trace,
      };
      const limit = new AbortController();
      const inferPromise = startGoalInference(
        messages,
        definitions,
        loopOptions,
        limit.signal,
      );
      const result = await awaitWithGoalTimeout(
        goal,
        goalTimeoutMs,
        inferPromise,
        limit,
      );
      // Paid the moment it returns, before anything below can throw. The
      // model is the SDK-reported one (last reply wins, so a Sonnet fallback
      // is attributed); the openai path reports no model and no cost, so the
      // dispatcher falls back to calculateCost.
      pay(replySpend(result));
      // A cut model call can return like a normal reply, so the stop is read again.
      if (stop?.aborted) return abortedResult(goal, start, spentSoFar);

      // Collect tool repairs from inference
      const allRepairs = [...result.toolRepairs];

      const { tcNames, tcAudit } = collectToolCalls(result);

      const {
        finalContent,
        currentMessages,
        selfAssessRounds,
        criteriaMet,
        stopped: stoppedInLoop,
      } = await runSelfAssessLoop(
        goal,
        result,
        tcNames,
        tcAudit,
        allRepairs,
        toolNames,
        definitions,
        loopOptions,
        pay,
        stop,
      );
      if (stoppedInLoop) return abortedResult(goal, start, spentSoFar);

      logSelfAssessOutcome(goal, selfAssessRounds, criteriaMet);

      // --- Provenance extraction (S5c) ---
      const { provenanceRecords, provenanceSummary, condensed } =
        await extractGoalProvenance(goal, currentMessages, finalContent, stop);
      if (condensed) pay(condensed.usage);
      if (stop?.aborted) return abortedResult(goal, start, spentSoFar);

      return {
        goalId: goal.id,
        ok: true,
        result: finalContent,
        durationMs: Date.now() - start,
        toolCalls: tcNames.length,
        toolNames: tcNames,
        toolFailures: 0,
        selfAssessRounds,
        // Best-effort distinction: ok=true for backwards compat, but
        // criteriaMet=false signals the reflector that the goal's stated
        // criteria weren't verified — preventing the heuristic-vs-LLM
        // divergence that auto-fails a "4/4 completed" task.
        ...(criteriaMet !== null && { criteriaMet }),
        toolRepairs: allRepairs,
        provenanceRecords,
        provenanceSummary,
        tokenUsage: spentSoFar(),
      };
    } catch (err) {
      if (stop?.aborted) return abortedResult(goal, start, spentSoFar);
      const errorMsg = errMsg(err);
      const strategy = classifyError(errorMsg, attempt, MAX_RETRIES);

      if (strategy === ErrorStrategy.RETRY) {
        await waitBeforeRetry(goal, errorMsg, attempt, stop);
        continue;
      }

      return {
        goalId: goal.id,
        ok: false,
        error: errorMsg,
        durationMs: Date.now() - start,
        toolCalls: 0,
        toolNames: [],
        toolFailures: 1,
        tokenUsage: spentSoFar(),
      };
    }
  }

  return {
    goalId: goal.id,
    ok: false,
    error: "Max retries exceeded",
    durationMs: Date.now() - start,
    toolCalls: 0,
    toolNames: [],
    toolFailures: 1,
    tokenUsage: spentSoFar(),
  };
}

// ---------------------------------------------------------------------------
// Graph execution
// ---------------------------------------------------------------------------

/**
 * A not-ok result that is not a verdict on the work: the run was aborted
 * (global timeout) or starved of iteration budget before/while the goal ran.
 */
function isUnfinishedResult(
  result: GoalResult,
  signal: AbortSignal | undefined,
): boolean {
  if (result.ok) return false;
  const error = result.error ?? "";
  if (error === "Iteration budget exhausted") return true;
  return signal?.aborted === true && /abort/i.test(error);
}

/** A goal's result from its settled run; a rejected run becomes a failed result with zero usage. */
function settledGoalResult(
  goal: Goal,
  outcome: PromiseSettledResult<GoalResult>,
): GoalResult {
  // Rejected: zero in the pass roll-up, while the run meter holds what it paid.
  const goalResult: GoalResult =
    outcome.status === "fulfilled"
      ? outcome.value
      : {
          goalId: goal.id,
          ok: false,
          error: String(outcome.reason),
          durationMs: 0,
          toolCalls: 0,
          toolNames: [],
          toolFailures: 1,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        };
  return goalResult;
}

/** Add a goal's provenance records, tagged with its goal id, to the graph-level list. */
function appendGoalProvenance(
  allProvenanceRecords: NonNullable<ExecutionResult["provenanceRecords"]>,
  goal: Goal,
  goalResult: GoalResult,
): void {
  if (goalResult.provenanceRecords) {
    allProvenanceRecords.push(
      ...goalResult.provenanceRecords.map((r) => ({
        goalId: goal.id,
        ...r,
      })),
    );
  }
}

/** Set a goal's status in the graph from its result: completed, unfinished (left in progress) or failed. */
function markGoalStatus(
  graph: GoalGraph,
  goal: Goal,
  goalResult: GoalResult,
  signal: AbortSignal | undefined,
): void {
  if (goalResult.ok) {
    graph.updateStatus(goal.id, GoalStatus.COMPLETED);
  } else if (isUnfinishedResult(goalResult, signal)) {
    // The goal never got a verdict — the global timeout aborted it or
    // the iteration budget ran out. Leave it IN_PROGRESS ("interrupted
    // mid-execution": the snapshot resume path resets exactly this state
    // to PENDING) so the orchestrator counts it as unfinished (exitReason
    // + unfinishedGoals), not as a failure of the work (2026-09-03, task
    // c4c6ae63: 5/6 goals done, the 6th "Aborted" by the 10-min budget,
    // and the finished Doc went out as a failed task).
    graph.updateStatus(goal.id, GoalStatus.IN_PROGRESS);
  } else {
    graph.updateStatus(goal.id, GoalStatus.FAILED);
  }
}

/**
 * Execute all goals in dependency order.
 * Ready goals run concurrently via Promise.allSettled.
 * `onGoalSettled` is called once as each goal's work ends, before its batch is over; it must not throw.
 */
export async function executeGraph(
  graph: GoalGraph,
  toolNames?: string[],
  budget?: IterationBudget,
  goalTimeoutMs?: number,
  signal?: AbortSignal,
  useOpus = true,
  trace?: { taskId: string; runId?: string },
  // The run's meter, handed to every goal: each paid reply is fed to it as
  // it returns. The returned `tokenUsage` roll-up is this pass's own figure.
  meter?: SpendMeter,
  // A stop ordered from outside the run: no further batch starts, and each running goal ends.
  stop?: AbortSignal,
  onGoalSettled?: () => void,
): Promise<ExecutionResult> {
  const results: Record<string, GoalResult> = {};
  let totalToolCalls = 0;
  const allToolNames: string[] = [];
  let totalToolFailures = 0;
  const allToolRepairs: Array<{ original: string; repaired: string }> = [];
  const allProvenanceRecords: NonNullable<
    ExecutionResult["provenanceRecords"]
  > = [];
  // The pass roll-up (`ExecutionResult.tokenUsage`) only: the goals' results
  // summed, model last-write-wins in array-index order within a parallel
  // batch. The run's own figure is the meter's, whose model is the last paid
  // goal reply to arrive.
  const graphSpend = new SpendMeter();
  const maxIterations = graph.size * 4 + 1;

  for (let i = 0; i < maxIterations; i++) {
    // Update blocked goals
    graph.getBlocked();

    const ready = graph.getReady();
    if (ready.length === 0) break;

    // Mark ready goals as in_progress
    for (const goal of ready) {
      graph.updateStatus(goal.id, GoalStatus.IN_PROGRESS);
    }

    // Build context from completed goals
    const contextStr = buildContextFromResults(results);

    // Check budget or abort before executing batch
    if (budget && budget.remaining === 0) break;
    if (signal?.aborted || stop?.aborted) break;

    // Execute concurrently
    const settled = await Promise.allSettled(
      ready.map((goal) =>
        executeGoal(
          goal,
          contextStr,
          toolNames,
          budget,
          goalTimeoutMs,
          signal,
          useOpus,
          trace,
          meter,
          stop,
        ).finally(() => onGoalSettled?.()),
      ),
    );

    for (let j = 0; j < ready.length; j++) {
      const goal = ready[j];
      const outcome = settled[j];

      const goalResult = settledGoalResult(goal, outcome);

      results[goal.id] = goalResult;
      totalToolCalls += goalResult.toolCalls;
      allToolNames.push(...goalResult.toolNames);
      totalToolFailures += goalResult.toolFailures;
      graphSpend.add(goalResult.tokenUsage);
      if (goalResult.toolRepairs)
        allToolRepairs.push(...goalResult.toolRepairs);
      appendGoalProvenance(allProvenanceRecords, goal, goalResult);

      markGoalStatus(graph, goal, goalResult, signal);
    }
  }

  return {
    goalResults: results,
    summary: graph.summary(),
    totalToolCalls,
    totalToolNames: allToolNames,
    totalToolFailures,
    tokenUsage: graphSpend.read(),
    toolRepairs: allToolRepairs,
    provenanceRecords:
      allProvenanceRecords.length > 0 ? allProvenanceRecords : undefined,
  };
}
