/**
 * Planner — LLM-driven task decomposition into a GoalGraph.
 *
 * Calls the inference adapter to decompose a task description into a
 * structured goal graph, with replanning support for execution feedback.
 */

import { infer } from "../inference/adapter.js";
import type { ChatMessage, InferenceResponse } from "../inference/adapter.js";
import {
  queryClaudeSdkAsInfer,
  queryClaudeSdkTiered,
} from "../inference/claude-sdk.js";
import { getConfig } from "../config.js";
import { GoalGraph } from "./goal-graph.js";
import { GoalStatus, parseLLMJson, LLMJsonParseError } from "./types.js";
import type { TokenUsage } from "./types.js";
import { getMemoryService } from "../memory/index.js";
import { searchMaps, getNodes } from "../db/knowledge-maps.js";
import { buildKnowledgeBaseSection } from "../messaging/kb-injection.js";
import { withoutTurnTags } from "../lib/turn-text.js";

// v7.9 Prometheus Sonnet port: route LLM calls through the Claude Agent SDK
// when the primary provider is claude-sdk. Matches the fast-runner branch in
// fast-runner.ts so heavy tasks get the same reasoning quality as chat tasks.
// Rollback: set INFERENCE_PRIMARY_PROVIDER=openai (systemd drop-in, zero LOC).
function useSdkPath(): boolean {
  return getConfig().inferencePrimaryProvider === "claude-sdk";
}

// ---------------------------------------------------------------------------
// System prompts
// ---------------------------------------------------------------------------

const PLAN_SYSTEM = `You are the planning module of an autonomous agent. Decompose a task into a goal graph.

Respond ONLY with a JSON object:
{
  "goals": [
    {
      "id": "g-1",
      "description": "what this goal achieves",
      "completion_criteria": ["testable assertion 1", {"criterion": "testable assertion 2", "check": "shell command that proves it", "expect": "gt 0 | gte N | lte N | lt N | eq N | neq N | between A B (the check prints the number as its last line), a substring, or a /regex/ naming a word"}],
      "parent_id": null,
      "depends_on": []
    }
  ]
}

Rules:
- Top-level goals have parent_id=null and depends_on=[].
- Criteria describe the outcome the USER asked for. A goal must not create or modify files, KB pages, records or external state the request did not ask to change; if a criterion could only be met by such a change, rewrite the criterion (observe and report), never the world.
- Use the object form of a completion criterion whenever a shell command can prove it (a test, a typecheck, a curl, a file check); plain strings for outcomes only a reader can judge.
- A "check" must OBSERVE the artifact (read the file, query the table, curl the URL, run the test). A command whose only data source is a literal — echo, printf, true — proves nothing and is discarded; if no real command can prove the criterion, use the plain-string form.
- A deliverable under the KB (projects/, directives/, workspace/, logs/, …) never takes a shell check: its criterion is a plain string and the harness read-back proves the write.
- An "expect" must be able to FAIL. For a count (grep -c, wc -l, COUNT(*)) use a comparator — gt 0, gte 3, eq 200 — and make the check print that number as its LAST line ('wc -l < f', not 'wc -l f'; add 2>/dev/null if the command warns; grep -c on ONE file, since several print name:count lines). gte 0 cannot fail and is refused. A /regex/ must name a word; digit-only patterns (/[0-9]/, /[1-9]/, /\d+/) are satisfied by any count, including 0, and are refused.
- Checks run in /bin/sh on the host: only real binaries (grep, curl, test, jq, node, npx). Your tools (gdocs_read, gsheets_read, jarvis_file_read, web_read…) are NOT shell commands — a check that names one dies as "not found". For Google Docs/Sheets/Drive/KB deliverables use the plain-string form: the harness read-back proves every write.
- Use depends_on to express ordering constraints between goals.
- Keep the graph to at most 3 levels deep and 15 goals max.
- Each goal should have 1-3 completion criteria.
- IDs must be sequential: g-1, g-2, g-3, etc.
- If the task involves an unfamiliar or specialized domain, make the first goal "Build domain overview using knowledge_map tool" before detailed execution goals.
- NEVER delegate understanding: each goal description must be specific enough to execute without guessing. Include file paths, function names, or concrete targets when known. Never write "based on findings from g-1, do X" — instead, make g-2 depend_on g-1 and describe exactly what g-2 must do with its own terms.
- MANDATORY (CCP8): Every goal that modifies code, files, or configuration MUST include at least one file path or resource identifier in its description. Goals like "fix the bug" without specifying which file are too vague — write "fix the timeout handling in src/inference/adapter.ts" instead.
- Ownership: sibling goals that run concurrently must have DISJOINT research targets. When two goals could touch the same entity, source or file, assign it to exactly ONE goal and write in every other goal's description "Do not research <X> — owned by g-N". A goal reports only on what it owns. A goal that NEEDS a fact another goal owns must depends_on that goal (its findings are forwarded only to goals that start after it finishes) — never batch it as an independent sibling.

## Workload sizing — split large tasks across rounds

- Size each goal to finish in ONE execution round: about 2 minutes of tool work. A goal that iterates over many items (slides, figures, files, records) will NOT fit — split it at PLANNING time; a goal that times out delivers NOTHING to the user.
- When the task enumerates N items ("analyze each slide"), emit BATCH goals of 3-5 items with explicit ranges ("Analyze slides 1-4", "Analyze slides 5-8"), criteria bounded to each batch and structurally checkable ("output has one section per slide in the range"). Batch goals must be INDEPENDENT (depends_on=[]) so they execute concurrently in the same round; only a final consolidation goal depends on them.
- If batches of 3-5 items would exceed the 15-goal cap, use LARGER batches so ALL N items are covered — never silently drop items.
- Never write criteria that quantify over ALL items ("every figure is verified") on a single goal: self-assessment judges criteria against that one goal's output and cannot see all items — the goal lands unverified.
- Per-goal answers are JOINED into the final user reply, so each batch goal must directly produce its part of the deliverable; keep scaffolding goals (inventory, domain overview) terse. A consolidation goal's criteria must be satisfiable with whatever batches completed.
- Only batch when one round genuinely cannot cover all items — trivial per-item work stays in a single goal.

Emit ONLY valid JSON. No markdown, no commentary.`;

/**
 * A swarm child arrives as `[Swarm] <goal>\n\n<goal + criteria>` (title from
 * swarm-runner.ts, joined by heavy-runner.ts): one sub-goal the parent plan
 * already sized. Opus 5.5 split these into 3-4 goals on the 2026-10-07
 * orchestrator benchmark (stored plans: 1).
 */
export const SWARM_CHILD_PLAN_RULE =
  "\n\n## Swarm child\nThis task is ONE goal delegated by a parent swarm plan, which already decomposed and sized the work. Plan it as exactly ONE goal carrying its completion criteria — do not split it.";

const REPLAN_SYSTEM = `You are the replanning module of an autonomous agent. A previous plan partially executed but needs revision.

You receive: the original task, the current goal graph with statuses, and the reason for replanning.
Keep completed goals unchanged. Adjust pending/blocked/failed goals as needed.
You may add new goals, remove failed goals, or change dependencies.

## Continue vs. Rebuild Decision (apply before modifying the graph)

| Situation | Action | Why |
|-----------|--------|-----|
| Execution found the exact files/data needed | Revise minimally — keep context | Prior work is directly usable |
| Execution was broad but remaining work is narrow | Rebuild pending goals from scratch | Avoid dragging exploration noise into focused execution |
| A goal failed but the approach is sound | Revise the failed goal only | Don't discard working goals |
| A goal TIMED OUT (did not fit its round) | Split it into smaller batch goals | Retrying the same oversized goal times out again |
| The approach is fundamentally wrong | Rebuild all pending goals | Wrong-context poisons all downstream goals |
| Tool failure rate is high | Add diagnostic/fallback goals | The tools may need different parameters or alternatives |

New or revised goals follow the same workload sizing as planning: one execution round (~2 minutes, ~10-15 tool calls) per goal; split enumerable workloads into batches of 3-5 items with criteria bounded to each batch.
New or revised goals follow the same ownership rule as planning: concurrent siblings have DISJOINT research targets — assign a shared entity to exactly ONE goal, write "Do not research <X> — owned by g-N" in the others, and make a goal that needs an owned fact depends_on its owner.
- Criteria describe the outcome the USER asked for. A goal must not create or modify files, KB pages, records or external state the request did not ask to change; if a criterion could only be met by such a change, rewrite the criterion (observe and report), never the world.

Respond with a revised goal graph in the same JSON schema:
{
  "goals": [
    {
      "id": "g-1",
      "description": "...",
      "completion_criteria": ["..."],
      "parent_id": null,
      "depends_on": [],
      "status": "completed"
    }
  ]
}

Emit ONLY valid JSON. No markdown, no commentary.`;

// ---------------------------------------------------------------------------
// LLM response schema
// ---------------------------------------------------------------------------

/** V8.4: a criterion may carry a runnable proof (check + expect). */
export interface PlanCriterionEntry {
  criterion: string;
  check?: string;
  expect?: string;
}

interface PlanGoalEntry {
  id: string;
  description: string;
  completion_criteria?: Array<string | PlanCriterionEntry>;
  parent_id?: string | null;
  depends_on?: string[];
  status?: string;
}

/**
 * V8.4: split a goal's criteria into prose (`completionCriteria`, unchanged
 * contract) and runnable gate specs (kept on `metadata.gates`, consumed by
 * the orchestrator / swarm to declare the task's ledger). Malformed entries
 * are dropped, never thrown — a plan must not fail on a bad criterion shape.
 */
export function splitCriteria(
  raw: Array<string | PlanCriterionEntry> | undefined,
): { completionCriteria: string[]; gates: PlanCriterionEntry[] } {
  const completionCriteria: string[] = [];
  const gates: PlanCriterionEntry[] = [];
  for (const item of raw ?? []) {
    if (typeof item === "string") {
      if (item.trim()) completionCriteria.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const criterion =
      typeof item.criterion === "string" ? item.criterion.trim() : "";
    if (!criterion) continue;
    completionCriteria.push(criterion);
    if (typeof item.check === "string" && item.check.trim()) {
      gates.push({
        criterion,
        check: item.check.trim(),
        ...(typeof item.expect === "string" &&
          item.expect.trim() && { expect: item.expect }),
      });
    }
  }
  return { completionCriteria, gates };
}

interface PlanResponse {
  goals: PlanGoalEntry[];
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Decompose a task description into a GoalGraph via LLM.
 */
export async function plan(
  taskDescription: string,
  useOpus = true,
  signal?: AbortSignal,
): Promise<{ graph: GoalGraph; usage: TokenUsage }> {
  // OR-semantics tag filter; "reflection" is the tag the reflector actually
  // writes (no row has ever carried "planning" — see executor.recallLearnings).
  // The searches are asked with the turns' text, not with their times.
  const query = withoutTurnTags(taskDescription);
  const memories = await getMemoryService().recall(query, {
    bank: "mc-operational",
    tags: ["planning", "reflection"],
    maxResults: 5,
    caller: "planner",
  });
  const learnings = memories.map((m) => m.content);
  const learningsBlock =
    learnings.length > 0
      ? `\n\n## Prior learnings\n${learnings.map((l) => `- ${l}`).join("\n")}`
      : "";

  // Check for existing knowledge maps relevant to this task
  let mapBlock = "";
  try {
    const maps = searchMaps(query);
    if (maps.length > 0) {
      const map = maps[0];
      const nodes = getNodes(map.id);
      const concepts = nodes.filter((n) => n.type === "concept");
      const gotchas = nodes.filter((n) => n.type === "gotcha");
      if (concepts.length > 0 || gotchas.length > 0) {
        mapBlock =
          `\n\n## Domain Knowledge Map: ${map.topic}\n` +
          `Key concepts: ${concepts.map((n) => n.label).join(", ")}\n` +
          (gotchas.length > 0
            ? `Gotchas to address:\n${gotchas.map((n) => `- ${n.label}: ${n.summary.slice(0, 150)}`).join("\n")}\n`
            : "") +
          `Use this domain knowledge to create more specific, informed goals.`;
      }
    }
  } catch {
    // Non-fatal — plan without map context
  }

  // Inject enforce-only KB so plan-time prompts respect MANDATORY directives
  // (e.g. directives/repo-authorization.md). Skip always-read/conditional —
  // the planner only needs hard policy, not the per-task SOP.
  // A KB drop here is counted only: the planner has no task to trace on.
  const enforceKb = buildKnowledgeBaseSection([], true, undefined, "planner");
  const systemPrompt = enforceKb
    ? `${enforceKb}\n\n${PLAN_SYSTEM}`
    : PLAN_SYSTEM;

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: `## Task\n${taskDescription}${mapBlock}${learningsBlock}${/^\[Swarm\] /.test(taskDescription) ? SWARM_CHILD_PLAN_RULE : ""}\n\nDecompose this task into a goal graph. Respond with JSON only.`,
    },
  ];

  const response = useSdkPath()
    ? await queryClaudeSdkTiered(useOpus, (model) =>
        queryClaudeSdkAsInfer(messages, {
          model,
          costLedger: false,
          ...(signal && { signal }),
        }),
      )
    : await infer(
        { messages, temperature: 0.4 },
        signal ? { signal } : undefined,
      );
  return planFromReply(response);
}

/**
 * Revise an existing GoalGraph based on execution feedback.
 */
export async function replan(
  taskDescription: string,
  graph: GoalGraph,
  reason: string,
  useOpus = true,
  signal?: AbortSignal,
): Promise<{ graph: GoalGraph; usage: TokenUsage }> {
  // A KB drop here is counted only: the planner has no task to trace on.
  const enforceKb = buildKnowledgeBaseSection([], true, undefined, "planner");
  const systemPrompt = enforceKb
    ? `${enforceKb}\n\n${REPLAN_SYSTEM}`
    : REPLAN_SYSTEM;

  const messages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content:
        `## Original task\n${taskDescription}\n\n` +
        `## Current goal graph\n${JSON.stringify(graph.toJSON(), null, 2)}\n\n` +
        `## Reason for replanning\n${reason}`,
    },
  ];

  const response = useSdkPath()
    ? await queryClaudeSdkTiered(useOpus, (model) =>
        queryClaudeSdkAsInfer(messages, {
          model,
          costLedger: false,
          ...(signal && { signal }),
        }),
      )
    : await infer(
        { messages, temperature: 0.4 },
        signal ? { signal } : undefined,
      );
  return planFromReply(response);
}

/**
 * The spend a planning error carries when it was thrown after a paid reply:
 * `plan`/`replan` attach the reply's usage when the reply does not parse, and
 * the orchestrator attaches the sum of its attempts to its own planning
 * failure. A caller that catches the error books this spend, since the calls
 * run with the cost ledger off.
 */
export interface PlanningSpend {
  planningUsage: TokenUsage;
}

/**
 * The graph and usage of a paid planning reply. A reply that does not parse
 * rethrows the parse error with the reply's usage attached (`PlanningSpend`).
 */
function planFromReply(response: InferenceResponse): {
  graph: GoalGraph;
  usage: TokenUsage;
} {
  const usage: TokenUsage = {
    promptTokens: response.usage.prompt_tokens,
    completionTokens: response.usage.completion_tokens,
    ...(response.usage.cache_read_tokens !== undefined && {
      cacheReadTokens: response.usage.cache_read_tokens,
    }),
    ...(response.usage.cache_creation_tokens !== undefined && {
      cacheCreationTokens: response.usage.cache_creation_tokens,
    }),
    // Surface the SDK-reported model so the parent's ledger row names the model that ran.
    ...(response.model !== undefined && { actualModel: response.model }),
    ...(response.usage.cost_usd !== undefined && {
      actualCostUsd: response.usage.cost_usd,
    }),
  };
  try {
    return { graph: parseGoalGraph(response.content ?? ""), usage };
  } catch (err) {
    const spend: PlanningSpend = { planningUsage: usage };
    throw Object.assign(err as Error, spend);
  }
}

// ---------------------------------------------------------------------------
// Internal: parse LLM JSON into GoalGraph
// ---------------------------------------------------------------------------

function parseGoalGraph(raw: string): GoalGraph {
  let data: PlanResponse;
  try {
    data = parseLLMJson<PlanResponse>(raw);
  } catch (err) {
    if (err instanceof LLMJsonParseError) {
      // Operator-only diagnostic to journalctl — the user-facing error.message
      // stays generic per LLMJsonParseError contract. Without this log line,
      // operators have no visibility into the raw LLM output that failed to
      // parse, which makes diagnosing planner regressions much harder.
      console.warn(`[planner] parse-failure ${err.diagnosticDetail()}`);
    }
    throw err;
  }

  if (!data.goals || !Array.isArray(data.goals)) {
    throw new Error("LLM plan response missing 'goals' array");
  }

  const graph = new GoalGraph();
  const goalEntries = data.goals;
  const allIds = new Set(goalEntries.map((g) => g.id));
  const added = new Set<string>();
  const remaining = [...goalEntries];
  let maxPasses = remaining.length + 1;

  while (remaining.length > 0 && maxPasses-- > 0) {
    const stillRemaining: PlanGoalEntry[] = [];

    for (const entry of remaining) {
      const deps = (entry.depends_on ?? []).filter((d) => allIds.has(d));
      const parentId =
        entry.parent_id && allIds.has(entry.parent_id) ? entry.parent_id : null;

      // Check if deps and parent are already added
      const depsReady = deps.every((d) => added.has(d));
      const parentReady = !parentId || added.has(parentId);

      if (depsReady && parentReady) {
        const validDeps = deps.filter((d) => added.has(d));

        // Map status string to GoalStatus
        let status: GoalStatus = GoalStatus.PENDING;
        if (entry.status === "completed") status = GoalStatus.COMPLETED;
        else if (entry.status === "failed") status = GoalStatus.FAILED;
        else if (entry.status === "blocked") status = GoalStatus.BLOCKED;
        else if (entry.status === "in_progress")
          status = GoalStatus.IN_PROGRESS;

        const split = splitCriteria(entry.completion_criteria);
        graph.addGoal({
          id: entry.id,
          description: entry.description,
          dependsOn: validDeps,
          parentId,
          completionCriteria: split.completionCriteria,
          ...(split.gates.length > 0 && { metadata: { gates: split.gates } }),
          status,
        });
        added.add(entry.id);
      } else {
        stillRemaining.push(entry);
      }
    }

    if (stillRemaining.length === remaining.length) {
      // No progress — force-add with cleaned refs
      for (const entry of stillRemaining) {
        const validDeps = (entry.depends_on ?? []).filter((d) => added.has(d));
        const validParent =
          entry.parent_id && added.has(entry.parent_id)
            ? entry.parent_id
            : null;

        const droppedDeps = (entry.depends_on ?? []).filter(
          (d) => !added.has(d),
        );
        if (droppedDeps.length > 0) {
          console.warn(
            `[planner] Goal ${entry.id}: dropped unresolvable deps ${droppedDeps.join(", ")}`,
          );
        }

        const split = splitCriteria(entry.completion_criteria);
        graph.addGoal({
          id: entry.id,
          description: entry.description,
          dependsOn: validDeps,
          parentId: validParent,
          completionCriteria: split.completionCriteria,
          ...(split.gates.length > 0 && { metadata: { gates: split.gates } }),
        });
        added.add(entry.id);
      }
      break;
    }

    remaining.length = 0;
    remaining.push(...stillRemaining);
  }

  // Validate and log warnings
  const errors = graph.validate();
  for (const err of errors) {
    console.warn(`[planner] Validation: ${err}`);
  }

  return graph;
}
