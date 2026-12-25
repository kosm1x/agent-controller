/**
 * Eval runner — executes test cases against a sandbox config.
 *
 * Supports four evaluation modes:
 * - tool_selection: asks the LLM which tools it would choose (costs API
 *   tokens). By default through infer(), not inferWithTools: tools are
 *   offered, never executed. evalToolSelection decides which cases get a call.
 * - scope_accuracy: runs pure scopeToolsForMessage function (free, deterministic)
 * - classification: runs pure classify function (free, deterministic)
 * - scope_prompt (queue 3j): each scope_accuracy case replayed through the LLM
 *   scope classifier (`sandbox.scopePromptClassifier`; one call per case,
 *   eval gate --run only), scored with the scope_accuracy metric
 */

import type {
  TestCase,
  SandboxConfig,
  EvalResult,
  EvalFilter,
  CaseScore,
  ToolReachability,
  ScopePromptClassifier,
} from "./types.js";
import { EST_COST_PER_INFERENCE_USD } from "./types.js";
import { getActiveTestCases } from "./schema.js";
import {
  scoreToolSelection,
  scoreScopeAccuracy,
  scoreClassification,
  computeCompositeScore,
} from "./scorer.js";
import {
  detectActiveGroups,
  CODE_SCOPE_PATTERNS,
  scopeToolsForMessage,
} from "../messaging/scope.js";
import { classify, type ClassificationInput } from "../dispatch/classifier.js";
import { normalizeForMatching } from "../messaging/normalize.js";
import { recentContextOf } from "./jev-scope-chain.js";
import type { ChatMessage, ToolDefinition } from "../inference/adapter.js";
import { toolRegistry } from "../tools/registry.js";
import { nowMexDate, nowMexTime } from "../lib/timezone.js";
import { asEarlierTurn, shownTurn, silenceLine, turnTagNote } from "../lib/turn-text.js";
import { timeContextLine } from "../messaging/prompt-sections.js";

// ---------------------------------------------------------------------------
// Sandbox tool registry
// ---------------------------------------------------------------------------

/**
 * Build tool definitions with optional description overrides.
 * Does NOT modify the global toolRegistry — creates a new definitions array.
 * `minimalDeferred`: a tool flagged `deferred` is sent as its name, the first
 * line of its (overridden) description and an empty parameter schema.
 */
function buildSandboxDefinitions(
  toolNames: string[],
  overrides?: Map<string, string>,
  minimalDeferred = false,
): ToolDefinition[] {
  const defs = toolRegistry.getDefinitions(toolNames);

  if ((!overrides || overrides.size === 0) && !minimalDeferred) return defs;

  return defs.map((def) => {
    const override = overrides?.get(def.function.name);
    const withOverride: ToolDefinition = override
      ? { ...def, function: { ...def.function, description: override } }
      : def;
    if (!minimalDeferred || !isDeferred(def.function.name)) return withOverride;

    return {
      type: "function",
      function: {
        name: def.function.name,
        description: withOverride.function.description.split("\n")[0],
        parameters: { type: "object", properties: {} },
      },
    };
  });
}

function isDeferred(name: string): boolean {
  return toolRegistry.get(name)?.deferred === true;
}

/** The probes' clock: a case's last earlier exchange lies this long before the run, each one before it as long before the next. */
const PROBE_EXCHANGE_MS = 10 * 60_000;

type ProbeTurns = ReadonlyArray<{
  role: ChatMessage["role"];
  content: string;
  taskId?: string;
  replyCut?: true;
}>;

/**
 * Stored turns carry no time: each operator turn opens the next exchange,
 * counted back from `runAt`, the one time of the run.
 */
function datedTurns(turns: ProbeTurns, runAt: number) {
  let left = turns.filter(({ role }) => role === "user").length + 1;
  return turns.map((turn) => {
    if (turn.role === "user") left--;
    return { ...turn, exchangeAt: runAt - left * PROBE_EXCHANGE_MS };
  });
}

/** A case's message as production writes the current one, sent at `runAt`: after its time line and, with earlier turns, its `silenceLine`. */
function probeMessage(message: string, turns: ProbeTurns, runAt: number): string {
  const now = new Date(runAt);
  const history = [...datedTurns(turns, runAt), { role: "user", content: message }];
  return `${timeContextLine(nowMexDate(now), nowMexTime(now))}${silenceLine(history, now)}\n\n${message}`;
}

/**
 * A case's history as production writes earlier turns for the model, after the
 * line that explains their time tags.
 */
function probeHistory(turns: ProbeTurns, runAt: number): ChatMessage[] {
  const dated = datedTurns(turns, runAt);
  // The case's own message follows these turns, so none of them is the last.
  const tagNote = turnTagNote([...dated, { role: "user", content: "" }]);
  return [
    ...(tagNote
      ? [{ role: "system" as const, content: tagNote, cacheable: false }]
      : []),
    ...dated.map(({ role, exchangeAt }, i) =>
      asEarlierTurn<ChatMessage>({ role, content: shownTurn(dated, i) }, exchangeAt),
    ),
  ];
}

// ---------------------------------------------------------------------------
// Individual case evaluators
// ---------------------------------------------------------------------------

/**
 * Evaluate a tool_selection case by calling the LLM.
 *
 * Makes a single inference call with the test message and available tools,
 * then checks which tools the LLM decided to call. Only expected tools that
 * were OFFERED (present in the definitions sent) are scored; a case whose
 * expected tools were all unreachable is returned `excluded` WITHOUT a call.
 * `details.unreachable` is split into `notRegistered` (absent from this
 * process's registry) and `scopedOut` (registered, cut by message scoping).
 * With `sandbox.probeContext` set, see that field: a mined or rated case whose
 * source was erased is returned `excluded` with `details.notReproducible`
 * WITHOUT a call; `details.contextFrom` says whether a probed case carried its
 * request's context or only its message.
 */
async function evalToolSelection(
  tc: TestCase,
  sandbox: SandboxConfig,
  inferFn: InferFunction,
  runAt: number,
): Promise<CaseScore> {
  const message = tc.input.message;

  // With `probeContext` set, a mined or rated case is probed with its source
  // request's context (tools, system text, history) instead of scoping; one
  // whose context cannot be rebuilt is probed from its message like a seed.
  const probe = sandbox.probeContext;
  const fromSource =
    probe !== undefined &&
    (tc.sourceGroup === "mined" || tc.sourceGroup === "flywheel");
  const answer = fromSource ? probe.forCase(tc) : undefined;
  if (answer && !answer.ok && answer.leaveOut) {
    return {
      caseId: tc.case_id,
      category: "tool_selection",
      score: 0,
      weight: tc.weight,
      excluded: true,
      details: {
        notReproducible: answer.reason,
        tokensUsed: 0,
        sourceGroup: tc.sourceGroup,
        context: "v1",
        notRegistered: [],
        scopedOut: [],
        offered: [],
      },
    };
  }
  const ctx = answer?.ok ? answer : undefined;
  // An empty list would make the registry offer every tool.
  if (ctx && ctx.tools.length === 0) {
    throw new Error("probe context without tools");
  }
  // Where the probe's context came from (only with `probeContext` set).
  const contextFrom: Record<string, unknown> = !probe
    ? {}
    : ctx
      ? { context: "v1", contextFrom: "request" }
      : {
          context: "v1",
          contextFrom: "message",
          ...(answer && !answer.ok ? { noRequestContext: answer.reason } : {}),
        };

  let toolNames: string[];
  if (ctx?.ok) {
    toolNames = ctx.tools;
  } else {
    // Build scoped tools (use override patterns if provided, else defaults)
    // Baseline = the PRISTINE code patterns (same reference the overnight loop
    // seeds from), never the live activation-mutated array — qa-audit R2 W-N3.
    const patterns = sandbox.scopePatternOverrides ?? [...CODE_SCOPE_PATTERNS];
    const recentMessages = (tc.input.conversationHistory ?? [])
      .filter((t) => t.role === "user")
      .map((t) => t.content);

    // For eval, assume all optional features are available
    toolNames = scopeToolsForMessage(
      message,
      recentMessages,
      patterns,
      {
        hasGoogle: true,
        hasWordpress: true,
        hasMemory: false,
        hasCrm: true,
      },
    );
  }

  const definitions = buildSandboxDefinitions(
    toolNames,
    sandbox.toolDescriptionOverrides,
    probe !== undefined,
  );
  const offeredNames = definitions.map((d) => d.function.name);
  const offered = new Set(offeredNames);
  const splitUnreachable = (details: Record<string, unknown>) => {
    const unreachable = (details.unreachable as string[]) ?? [];
    return {
      ...details,
      notRegistered: unreachable.filter((t) => !toolRegistry.has(t)),
      scopedOut: unreachable.filter((t) => toolRegistry.has(t)),
    };
  };

  // Nothing the case expects was offered: no probe can score it — exclude
  // (counted in EvalResult.reachability), never spend a call on it.
  const pre = scoreToolSelection(tc.expected, [], offered);
  if (pre.excluded) {
    return {
      caseId: tc.case_id,
      category: "tool_selection",
      score: 0,
      weight: tc.weight,
      excluded: true,
      details: {
        ...splitUnreachable(pre.details),
        tokensUsed: 0,
        ...contextFrom,
      },
    };
  }

  // Build messages for LLM
  const messages: ChatMessage[] = [];
  let probeDetails: Record<string, unknown> = {};
  const turns = ctx?.ok ? ctx.history : (tc.input.conversationHistory ?? []);
  if (probe) {
    // Stable text as one system message, each variable piece as its own
    // uncached one (the SDK path puts those at the head of the user prompt).
    const system = ctx?.ok
      ? ctx.system
      : probe.systemFor(offeredNames, message);
    messages.push({ role: "system", content: system.stable });
    for (const piece of system.variable) {
      messages.push({ role: "system", content: piece, cacheable: false });
    }
    // Its explaining line is an uncached piece too, directly before the turns.
    for (const turn of probeHistory(turns, runAt)) {
      messages.push(turn);
    }
    // Numbers only: never text, never a task id.
    probeDetails = {
      ...contextFrom,
      historyTurns: turns.length,
      systemChars:
        system.stable.length +
        system.variable.reduce((sum, piece) => sum + piece.length, 0),
      toolsOffered: definitions.length,
      toolsDeferred: offeredNames.filter(isDeferred).length,
      ...(ctx?.ok
        ? { toolsNotRegistered: ctx.counts.toolsNotRegistered }
        : {}),
    };
  } else {
    if (sandbox.probeSystemPrompt) {
      messages.push({
        role: "system",
        content: sandbox.probeSystemPrompt(offeredNames),
      });
    }
    // The bare probe carries the case's own history, rendered the same way.
    messages.push(...probeHistory(turns, runAt));
  }
  messages.push({ role: "user", content: probeMessage(message, turns, runAt) });

  // Call inference — we only care about which tools are called, not execution.
  // Multi-round: calls of every round arrive in call order, so the any-round
  // hit / any-round violation rule falls out of the unchanged scorer.
  // Default 1 on purpose: the overnight tuning loop (overnight-loop.ts) and
  // baseline.ts never set probeRounds, so nightly scoring is unchanged; only
  // scripts/eval-gate.ts opts in (3).
  const rounds = sandbox.probeRounds ?? 1;
  const result = await inferFn(messages, definitions, { probeRounds: rounds });

  const { score, details } = scoreToolSelection(
    tc.expected,
    result.toolsCalled,
    offered,
  );

  // Round of each call; an inferFn without rounds (mocks, non-SDK) = round 1.
  const callRounds =
    result.callRounds?.length === result.toolsCalled.length
      ? result.callRounds
      : result.toolsCalled.map(() => 1);
  const calledByRound: string[][] = Array.from({ length: rounds }, () => []);
  result.toolsCalled.forEach((t, i) => {
    const r = Math.min(Math.max(callRounds[i], 1), rounds);
    calledByRound[r - 1].push(t);
  });
  const hitTools = new Set((details.hits as string[] | undefined) ?? []);
  const hitIdx = result.toolsCalled.findIndex((t) => hitTools.has(t));

  return {
    caseId: tc.case_id,
    category: "tool_selection",
    score,
    weight: tc.weight,
    details: {
      ...splitUnreachable(details),
      tokensUsed: result.tokensUsed,
      rounds,
      hitRound:
        hitIdx === -1
          ? null
          : Math.min(Math.max(callRounds[hitIdx], 1), rounds),
      calledByRound,
      sourceGroup: tc.sourceGroup ?? "seed",
      ...probeDetails,
    },
  };
}

/**
 * Offered / unreachable expected-tool totals over the probed (`scored`) and
 * excluded tool_selection cases. Reads the per-case `details` the evaluator
 * wrote, so a merged result (overnight loop) can be re-summarised.
 */
export function summarizeReachability(
  scored: CaseScore[],
  excludedCases: CaseScore[],
): ToolReachability {
  const len = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  let slotsOffered = 0;
  let slotsNotRegistered = 0;
  let slotsScopedOut = 0;
  for (const c of [...scored, ...excludedCases]) {
    if (c.category !== "tool_selection") continue;
    slotsOffered += len(c.details.offered);
    slotsNotRegistered += len(c.details.notRegistered);
    slotsScopedOut += len(c.details.scopedOut);
  }
  return {
    casesExcluded: excludedCases.length,
    excludedCases,
    slotsOffered,
    slotsNotRegistered,
    slotsScopedOut,
  };
}

/**
 * Evaluate a scope_accuracy case (deterministic, no LLM call).
 */
function evalScopeAccuracy(tc: TestCase, sandbox: SandboxConfig): CaseScore {
  // Baseline = the PRISTINE code patterns (same reference the overnight loop
  // seeds from), never the live activation-mutated array — qa-audit R2 W-N3.
  const patterns = sandbox.scopePatternOverrides ?? [...CODE_SCOPE_PATTERNS];
  const recentMessages = (tc.input.conversationHistory ?? [])
    .filter((t) => t.role === "user")
    .map((t) => t.content);

  const activeGroups = detectActiveGroups(
    tc.input.message,
    recentMessages,
    patterns,
  );

  const { score, details } = scoreScopeAccuracy(tc.expected, activeGroups);

  return {
    caseId: tc.case_id,
    category: "scope_accuracy",
    score,
    weight: tc.weight,
    details,
  };
}

/**
 * Queue 3j: replay a scope_accuracy case through the LLM scope classifier and
 * score the groups it returns against the case's labels with the
 * scope_accuracy metric. Inputs mirror the router (src/messaging/router.ts):
 * the message normalized, `recentContext` = the last history turn + the raw
 * message (150 chars each, `recentContextOf`), `wholeTurns` = those turns'
 * text. Only the classifier's own answer is scored (the regex union and the
 * sticky prior are the scope_accuracy row's / the router's business). Never
 * throws: a null answer (timeout, provider error, unparseable reply — the
 * live router falls back to regex) or a throw scores 0 with `details.error`.
 */
async function evalScopePrompt(
  tc: TestCase,
  classifyFn: ScopePromptClassifier,
): Promise<CaseScore> {
  const history = tc.input.conversationHistory ?? [];
  const recentContext = recentContextOf(history, tc.input.message).text;
  const wholeTurns = [...history.map((t) => t.content), tc.input.message].slice(-2);
  // Which classifier answered (provider label only). A classifier that does
  // not report: "unreported" for an answer, "none" for null / a throw.
  let provider: string | undefined;
  // expected_groups / answered_groups: group names only (queue 4e listing);
  // an errored row answered nothing.
  const row = (
    score: number,
    details: Record<string, unknown>,
    answered: string[] = [],
  ): CaseScore => ({
    caseId: tc.case_id,
    category: "scope_prompt",
    score,
    weight: tc.weight,
    details: {
      ...details,
      expected_groups: [...(tc.expected.scope_groups ?? [])],
      answered_groups: answered,
      provider: provider ?? (details.error !== undefined ? "none" : "unreported"),
      sourceGroup: tc.sourceGroup ?? "seed",
    },
  });
  try {
    const groups = await classifyFn(
      normalizeForMatching(tc.input.message),
      recentContext || undefined,
      wholeTurns,
      (p) => {
        provider = p;
      },
    );
    if (groups === null) {
      return row(0, {
        error:
          "classifier returned null (timeout, provider error or unparseable reply; live routing falls back to regex)",
      });
    }
    const { score, details } = scoreScopeAccuracy(tc.expected, groups);
    return row(score, details, [...groups]);
  } catch (err) {
    return row(0, { error: String(err) });
  }
}

/**
 * Evaluate a classification case (deterministic, no LLM call).
 */
function evalClassification(tc: TestCase): CaseScore {
  const input: ClassificationInput = {
    title: tc.input.message,
    description: tc.input.message,
  };

  const result = classify(input);
  const { score, details } = scoreClassification(tc.expected, result.agentType);

  return {
    caseId: tc.case_id,
    category: "classification",
    score,
    weight: tc.weight,
    details: {
      ...details,
      classifierScore: result.score,
      classifierReason: result.reason,
    },
  };
}

// ---------------------------------------------------------------------------
// Inference abstraction (for testing / mocking)
// ---------------------------------------------------------------------------

export interface InferResult {
  toolsCalled: string[];
  tokensUsed: number;
  /** 1-based model round of each `toolsCalled` entry (absent = all round 1). */
  callRounds?: number[];
}

/**
 * Function signature for LLM inference in eval context.
 * Returns just the tools called and token usage — we don't execute tools.
 */
export type InferFunction = (
  messages: ChatMessage[],
  tools: ToolDefinition[],
  opts?: { probeRounds?: number },
) => Promise<InferResult>;

/**
 * Default inference function using the real adapter.
 * Calls infer() once (not inferWithTools) to see which tools the LLM wants to call.
 */
export async function defaultInferFunction(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  opts?: { probeRounds?: number },
): Promise<InferResult> {
  // Dynamic import: importing this module never loads the inference adapter;
  // only a run that uses this default inference function does.
  const { infer } = await import("../inference/adapter.js");

  const result = await infer({
    messages,
    tools,
    probeRounds: opts?.probeRounds,
    costLedger: { agentType: "tuning:eval-probe" },
  });

  const toolsCalled = (result.tool_calls ?? []).map((tc) => tc.function.name);

  return {
    toolsCalled,
    ...(result.probe_call_rounds && { callRounds: result.probe_call_rounds }),
    tokensUsed:
      (result.usage?.prompt_tokens ?? 0) +
      (result.usage?.completion_tokens ?? 0),
  };
}

// ---------------------------------------------------------------------------
// Main eval runner
// ---------------------------------------------------------------------------

/**
 * Run evaluation suite against a sandbox config.
 *
 * @param sandbox - Configuration overrides (tool descriptions, scope patterns)
 * @param filter - Optional filter to run only specific cases/categories
 * @param inferFn - Injectable inference function (defaults to real LLM call)
 * @param runAt - The run's one time (epoch ms), read once; the times of every case's earlier turns count from it
 */
export async function runEvaluation(
  sandbox: SandboxConfig = {},
  filter?: EvalFilter,
  inferFn: InferFunction = defaultInferFunction,
  runAt: number = Date.now(),
): Promise<EvalResult> {
  const startMs = Date.now();
  let totalTokens = 0;

  // Load test cases
  let cases = getActiveTestCases(filter?.category);
  if (filter?.caseIds && filter.caseIds.length > 0) {
    const idSet = new Set(filter.caseIds);
    cases = cases.filter((c) => idSet.has(c.case_id));
  }

  if (cases.length === 0) {
    return {
      compositeScore: 0,
      subscores: { toolSelection: 0, scopeAccuracy: 0, classification: 0 },
      perCase: [],
      reachability: summarizeReachability([], []),
      totalTokens: 0,
      estimatedCostUsd: 0,
      durationMs: Date.now() - startMs,
    };
  }

  const results: CaseScore[] = [];
  const excluded: CaseScore[] = [];

  // Evaluate each case by category
  for (const tc of cases) {
    try {
      let caseResult: CaseScore;

      switch (tc.category) {
        case "tool_selection":
          caseResult = await evalToolSelection(tc, sandbox, inferFn, runAt);
          totalTokens += (caseResult.details.tokensUsed as number) ?? 0;
          break;

        case "scope_accuracy":
          caseResult = evalScopeAccuracy(tc, sandbox);
          break;

        case "classification":
          caseResult = evalClassification(tc);
          break;

        default:
          continue;
      }

      if (caseResult.excluded) excluded.push(caseResult);
      else results.push(caseResult);
    } catch (err) {
      // Record error as 0 score
      results.push({
        caseId: tc.case_id,
        category: tc.category,
        score: 0,
        weight: tc.weight,
        details: { error: String(err), sourceGroup: tc.sourceGroup ?? "seed" },
      });
    }
    // Outside the try: a regex-path throw must not skip the prompt replay.
    if (tc.category === "scope_accuracy" && sandbox.scopePromptClassifier) {
      results.push(await evalScopePrompt(tc, sandbox.scopePromptClassifier));
    }
  }

  const { compositeScore, subscores } = computeCompositeScore(results);
  const llmCallCount = results.filter(
    (r) => r.category === "tool_selection" || r.category === "scope_prompt",
  ).length;

  return {
    compositeScore,
    subscores,
    perCase: results,
    reachability: summarizeReachability(results, excluded),
    totalTokens,
    // Per-call estimate, calibrated on single-round probes (ignores
    // probeRounds); a scope_prompt classifier call (80 output tokens) counts
    // as one call too, an upper bound.
    estimatedCostUsd: llmCallCount * EST_COST_PER_INFERENCE_USD,
    durationMs: Date.now() - startMs,
  };
}
