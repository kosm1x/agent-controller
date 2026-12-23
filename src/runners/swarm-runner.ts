/**
 * Swarm Runner — Plan decomposition + parallel sub-task fan-out.
 *
 * Uses the Prometheus planner to decompose a task into a goal graph.
 * Each independent goal becomes a sub-task routed back through the dispatcher.
 * Sub-tasks are auto-classified (may become fast, heavy, or even swarm).
 * Progress is tracked by polling sub-task statuses from the database.
 */

import { registerRunner } from "../dispatch/dispatcher.js";
import {
  submitTask,
  getTask,
  getRunToolCalls,
} from "../dispatch/dispatcher.js";
import type { TaskRow } from "../dispatch/dispatcher.js";
import { getEventBus } from "../lib/event-bus.js";
import { plan } from "../prometheus/planner.js";
import type { PlanningSpend } from "../prometheus/planner.js";
import { reflect } from "../prometheus/reflector.js";
import { spendCounted, sumSpend } from "../prometheus/spend.js";
import { resolveUseOpus } from "../prometheus/model-tier.js";
import { GoalGraph } from "../prometheus/goal-graph.js";
import { GoalStatus } from "../prometheus/types.js";
import type {
  Goal,
  ExecutionResult,
  GoalResult,
  ReflectionResult,
  TokenUsage,
} from "../prometheus/types.js";
import type { Runner, RunnerInput, RunnerOutput } from "./types.js";
import { CACHE_BREAK_MARKER } from "../messaging/cache-marker.js";
import {
  classifyRetry,
  buildRetryDescription,
  MAX_RETRIES_PER_GOAL,
} from "./swarm-retry-policy.js";
import { recordSwarmSubtaskRetry } from "../observability/prometheus.js";
import { errMsg } from "../lib/err-msg.js";
import { gateSpecsFromGoal, gatesMode } from "../lib/v8-4/gates.js";
import {
  SWARM_FOOTER_PREFIX,
  SWARM_INCOMPLETE_PREFIX,
} from "../lib/v8-4/ledger-lines.js";
import { PASSWORD_WITHHELD_LINE } from "../lib/v8-4/password-gate.js";
import {
  proseGradeSpecsFromGoal,
  registerGradeSpecs,
} from "../lib/v8-4/grade-specs.js";
import {
  appendToDeliverable,
  reverifyChildLedger,
} from "../lib/v8-4/consumer.js";
import { renderConversationContext } from "./conversation-context.js";
import { collectFinalAnswer } from "../prometheus/final-answer.js";
import { extractDeliverableText } from "../lib/deliverable.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const POLL_INTERVAL_MS = 3_000;
const MAX_POLL_DURATION_MS = 600_000; // 10 minutes
/**
 * Absolute wall for the poll loop when children are STILL RUNNING past
 * MAX_POLL_DURATION_MS (task 7466, 2026-07-13): the old behavior exited at
 * 10 min flat, counted a running child as not-completed (0/N, score 0),
 * failed the parent with an EMPTY error — and the child completed 103s
 * later with the full deliverable, orphaned in its task row. Children are
 * bounded by their own guards (15-min SDK call timeout, maxTurns,
 * maxReplans), so waiting on active children cannot hang; the ceiling is a
 * backstop against a pathological child, not the normal exit.
 */
const SWARM_HARD_CEILING_MS = 1_800_000; // 30 minutes
const MAX_CONCURRENT_SUBTASKS = 10;
const MAX_SWARM_DEPTH = 3;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SubTaskTracker {
  goalId: string;
  taskId: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  output?: string;
  error?: string;
  /** Queue 4s-1 (c): no runnable gate (none, all refused, or a gateless retry) — completion checked by nothing. */
  ungated?: boolean;
}

// goalId -> taskId
type GoalTaskMap = Map<string, string>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Build a sub-task description from a goal, including criteria and
 * context from completed dependency goals.
 */
/** @internal Exported for testing. */
export function buildSubTaskDescription(
  goal: Goal,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
): string {
  const parts: string[] = [goal.description];

  if (goal.completionCriteria.length > 0) {
    parts.push("\n## Completion Criteria");
    for (const criterion of goal.completionCriteria) {
      parts.push(`- ${criterion}`);
    }
  }

  // Add context from completed dependencies
  if (goal.dependsOn.length > 0) {
    const depContext: string[] = [];
    for (const depId of goal.dependsOn) {
      const dep = graph.findGoal(depId);
      if (dep && dep.status === GoalStatus.COMPLETED) {
        depContext.push(`- ${dep.description} (completed)`);
      }
    }
    if (depContext.length > 0) {
      parts.push("\n## Context from completed dependencies");
      parts.push(...depContext);
    }
  }

  // Sibling context: other goals at same level (not dependencies)
  const allGoals = graph.getAll();
  const siblings = allGoals.filter(
    (g) =>
      g.id !== goal.id &&
      g.parentId === goal.parentId &&
      !goal.dependsOn.includes(g.id),
  );

  if (siblings.length > 0) {
    const siblingLines: string[] = [];
    const sharedBlocks: string[] = [];
    for (const sib of siblings) {
      const tracker = trackers.get(sib.id);
      const status = tracker?.status ?? "pending";
      let line = `- ${sib.description} [${status}]`;
      if (tracker?.status === "completed" && tracker.output) {
        // tracker.output is the JSON-stringified tasks.output blob (see the
        // results mapping below) — unwrap the deliverable text FIRST; an
        // anchored parser over the raw blob can never match (qa-audit R2 C4).
        // The password-withheld line is for the reader of a delivered reply,
        // never prompt material: dropped here as in the join (the placeholder
        // stays).
        const text = (
          extractDeliverableText(tracker.output) ?? tracker.output
        ).replaceAll(PASSWORD_WITHHELD_LINE, "");
        // Memory plan v2.0 Track 3: a sibling's "## Shared findings" section
        // is forwarded in full (capped) INSTEAD of the 200-char status slice
        // — the slice is not a channel for facts other goals must not
        // re-research.
        const shared = extractSharedFindings(text);
        if (shared) {
          sharedBlocks.push(`### ${sib.description}\n${shared}`);
        } else {
          line += ` — Result: ${stripSharedFindings(text).slice(0, 200)}`;
        }
      }
      siblingLines.push(line);
    }
    parts.push(
      "\n## Sibling goals (for coordination, not your responsibility)",
    );
    parts.push(...siblingLines);
    if (sharedBlocks.length > 0) {
      // Aggregate cap: per-block caps alone let a wide swarm inflate a late
      // sibling's description by tens of kB, which the classifier scores by
      // word count and routes heavier (qa-audit R1 W6).
      let joined = sharedBlocks.join("\n");
      if (joined.length > SHARED_FINDINGS_TOTAL_MAX_CHARS) {
        joined = `${joined.slice(0, SHARED_FINDINGS_TOTAL_MAX_CHARS)}…`;
      }
      parts.push(FORWARDED_FINDINGS_HEADING, joined);
    }
    parts.push(
      "\n## Coordination",
      '- Do not research what a sibling owns ("owned by g-N"). Findings above come only from siblings that finished before you started; a fact you need from a concurrent sibling is not coming — say so instead of inventing it.',
      `- End your answer with a "${SHARED_FINDINGS_HEADING}" section listing facts other goals need (it is forwarded to later siblings and stripped from the user's reply).`,
    );
  }

  return parts.join("\n");
}

/** Heading a child uses to publish facts for its siblings (Track 3). */
export const SHARED_FINDINGS_HEADING = "## Shared findings";
/** Heading the runner uses when forwarding those sections to a sibling. The
 * V8.4 numbers audit excludes this block from a child's evidence corpus. */
export const FORWARDED_FINDINGS_HEADING =
  "\n## Shared findings from completed siblings";
/** Per-sibling cap — keeps a chatty sibling from eating a child's context. */
export const SHARED_FINDINGS_MAX_CHARS = 1500;
/** Aggregate cap across all forwarded siblings. */
export const SHARED_FINDINGS_TOTAL_MAX_CHARS = 3000;

/** A `## Shared findings` HEADING LINE (optional trailing colon), any case. */
const SHARED_FINDINGS_LINE_RE =
  /^ {0,3}##[ \t]+shared findings[ \t]*:?[ \t]*$/gim;
const FENCED_CODE_RE = /```[\s\S]*?```/g;

/**
 * @internal Exported for testing.
 * The body of a child's LAST "## Shared findings" section — a heading LINE,
 * not a mention (the Coordination bullet names the heading in prose, and a
 * child may restate it) — up to the next H2 line or the end, on a copy with
 * fenced code removed (a ```markdown example must not win over the real
 * section). Trimmed and capped; null when the output has no such section.
 * (qa-audit R1 C4: the first cut was `indexOf`.)
 */
export function extractSharedFindings(output: string): string | null {
  const { text, blocks } = shieldCode(output.replace(/\r\n/g, "\n"));
  const headings = [...text.matchAll(SHARED_FINDINGS_LINE_RE)];
  const last = headings[headings.length - 1];
  if (!last || last.index === undefined) return null;
  const rest = text.slice(last.index + last[0].length);
  const nextH2 = rest.search(/^ {0,3}##[ \t]+(?!#)/m);
  // Restore BEFORE trimming: a placeholder at the edge would lose its
  // delimiting space and never be put back.
  const body = restoreCode(
    nextH2 < 0 ? rest : rest.slice(0, nextH2),
    blocks,
  ).trim();
  if (!body) return null;
  return body.length > SHARED_FINDINGS_MAX_CHARS
    ? `${body.slice(0, SHARED_FINDINGS_MAX_CHARS)}…`
    : body;
}

/**
 * @internal Exported for testing.
 * A child's output without its "## Shared findings" section(s) — the
 * agent-to-agent channel must not reach the operator through the joined
 * final answer (qa-audit R1 C2). Code blocks are left untouched.
 */
export function stripSharedFindings(output: string): string {
  const { text, blocks } = shieldCode(output);
  const stripped = text.replace(
    /^ {0,3}##[ \t]+shared findings[ \t]*:?[ \t]*$\n?[\s\S]*?(?=^ {0,3}##[ \t]+(?!#)|(?![\s\S]))/gim,
    "",
  );
  return restoreCode(stripped, blocks).trimEnd();
}

/**
 * Replace code blocks with placeholders so a heading inside a code example
 * is never read as (or stripped as) a real section: fenced pairs, an
 * unmatched trailing \`\`\` (CommonMark: an unclosed fence runs to the end of
 * the document). Indented (4-space) code needs no shielding: headings are
 * anchored at `^ {0,3}##`, and shielding it corrupted deliverables — a fenced
 * block under a list item became a nested placeholder (qa-audit R3 C1).
 * `restoreCode` puts the originals back.
 */
function shieldCode(input: string): { text: string; blocks: string[] } {
  const blocks: string[] = [];
  const keep = (m: string): string => {
    blocks.push(m);
    // NUL-delimited: prose cannot spell the placeholder, so a child that
    // writes " CODE0 " in a table is never rewritten (qa-audit R4 W5).
    return `\u0000CODE${blocks.length - 1}\u0000`;
  };
  let text = input.replace(FENCED_CODE_RE, keep);
  const open = text.indexOf("```");
  if (open >= 0) text = text.slice(0, open) + keep(text.slice(open));
  return { text, blocks };
}

function restoreCode(text: string, blocks: string[]): string {
  return text.replace(/\u0000CODE(\d+)\u0000/g, (m, i) => blocks[Number(i)] ?? m);
}

/**
 * @internal Exported for testing.
 *
 * Poll task status from the database and update tracker + graph accordingly.
 *
 * Hermes v0.13 May Tier-2 #5 audit (2026-05-23): added recognition of three
 * additional terminal/quasi-terminal task statuses the dispatcher writes but
 * this sync previously ignored. Before the fix, a sub-task in any of these
 * states would leave the tracker stuck non-terminal until MAX_POLL_DURATION_MS
 * (10 min) — and for `completed_with_concerns` specifically that meant a
 * SUCCESSFUL sub-task was treated as not-ok by the reflector. Now:
 *   - `completed_with_concerns` → tracker `completed` (output IS available).
 *   - `needs_context`           → tracker `failed` (paused for user; won't auto-resume).
 *   - `blocked`                 → tracker `failed` (task-level block, distinct
 *                                 from goal-graph BLOCKED; won't auto-resume).
 * Pre-running statuses (`pending`, `classifying`, `queued`) intentionally
 * stay un-mapped — the tracker keeps its prior state and `countActive` waits.
 */
/**
 * Classify a failed sub-task via the retry-policy module + record telemetry +
 * (when env flag is on) re-spawn the work as a fresh task. Returns true iff
 * a respawn fired (tracker has been rewired to the new task_id and reset to
 * "pending"); false iff the caller should proceed with the existing FAILED
 * bookkeeping. Always emits exactly one Prometheus counter increment + one
 * structured `[swarm-retry]` log line per call.
 *
 * queue #231 design: docs/planning/swarm-retry.md.
 */
function attemptSubtaskRetry(
  goalId: string,
  failedTask: TaskRow,
  goalTaskMap: GoalTaskMap,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
  retryContext: SwarmRetryContext,
): boolean {
  const { decision, willRespawn } = classifyFailedSubtask(goalId, failedTask);

  if (!willRespawn) return false;

  // Re-build the sub-task description from the original goal, applying the
  // hallucination addendum when needed. Then submit as a NEW task with
  // retry_count bumped so the budget cap holds.
  const goal = retryContext.goalsById.get(goalId);
  if (!goal) {
    console.warn(
      `[swarm-retry] goal=${goalId} not in goalsById — respawn aborted, falling through to FAILED`,
    );
    return false;
  }
  const baseDescription = buildSubTaskDescription(goal, graph, trackers);
  const retryDescription = buildRetryDescription(
    baseDescription,
    decision.recoveryMode,
  );
  // Queue 4u: the retry carries the goal's plan gates, same as the first spawn.
  const childGates = gateSpecsFromGoal(goal.id, goal.metadata);

  // submitTask is async; fire-and-forget here matches the existing
  // dispatcher pattern (the `_isRequiredToolRetry` resubmission in
  // `dispatchWithSlot`, dispatch/dispatcher.ts).
  // The tracker rewire happens synchronously below so the next poll sees
  // the new state.
  submitSubtaskRetry(
    goalId,
    failedTask,
    goal,
    retryDescription,
    childGates,
    goalTaskMap,
    graph,
    trackers,
    retryContext,
  );

  // Reset tracker to pending. The next poll cycle will see the new
  // task via goalTaskMap (once submitTask resolves above). In the
  // interval the goal stays IN_PROGRESS (no graph.updateStatus call).
  const tracker = trackers.get(goalId);
  if (tracker) {
    tracker.status = "pending";
    tracker.error = undefined;
    // Queue 4u: the retry forwards the plan gates; "gated" = at least one
    // runnable gate, same rule as the first spawn (queue 4s-1, audit W1).
    tracker.ungated = !childGates.some((g) => !g.abandonReason);
  }
  return true;
}

/** Classify a failed sub-task for retry, record the decision (counter + log line), and say whether to respawn. */
function classifyFailedSubtask(goalId: string, failedTask: TaskRow) {
  const toolCalls = getRunToolCalls(failedTask.task_id);
  const decision = classifyRetry({
    error: failedTask.error,
    toolCalls,
    retryCount: failedTask.retry_count,
  });

  // Default: not retried unless env flag is on AND decision says retry.
  const envFlagOn = process.env.SWARM_SUBTASK_RETRY_ENABLED === "true";
  const willRespawn = decision.decision === "retried" && envFlagOn;
  const finalDecision =
    decision.decision === "retried" && !envFlagOn
      ? "shadow_skipped"
      : decision.decision;

  // qa-audit W3 fold 2026-05-23: preserve recoveryMode in shadow rows so
  // the operator can see WHAT mode would have fired (plain vs hallucination).
  // The `decision` axis already encodes "did/didn't happen"; recovery_mode
  // is the orthogonal "what mode" axis and shouldn't collapse to "none"
  // just because the env flag is off. Only collapse to "none" when the
  // classifier itself returned a non-retry decision (skipped_* paths) —
  // those legitimately have no recovery mode to record.
  const telemetryRecoveryMode =
    decision.decision === "retried" ? decision.recoveryMode : "none";
  recordSwarmSubtaskRetry({
    decision: finalDecision,
    reason: decision.reason,
    recoveryMode: telemetryRecoveryMode,
  });
  console.log(
    `[swarm-retry] goal=${goalId} task=${failedTask.task_id} ` +
      `decision=${finalDecision} reason=${decision.reason} ` +
      `recovery=${willRespawn ? decision.recoveryMode : "none"} ` +
      `retry_count=${failedTask.retry_count}/${MAX_RETRIES_PER_GOAL} ` +
      `tools_called=${toolCalls.length} ` +
      `flag=${envFlagOn ? "on" : "off"} ` +
      `rationale="${decision.rationale}"`,
  );
  return { decision, willRespawn };
}

/** Submit a failed goal's retry as a new child task; when it resolves, grade and track the new task, else fail the goal. */
function submitSubtaskRetry(
  goalId: string,
  failedTask: TaskRow,
  goal: Goal,
  retryDescription: string,
  childGates: ReturnType<typeof gateSpecsFromGoal>,
  goalTaskMap: GoalTaskMap,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
  retryContext: SwarmRetryContext,
): void {
  // Forward `failedTask.agent_type` so the classifier honors the original
  // explicit pick (sibling fix to the reactions-manager forwarding —
  // commit `ef5b04e` follow-on). Without this, swarm sub-task retries
  // re-classify and can land on the wrong runner the same way ritual
  // retries did (the skill-evolution heavy → nanoclaw cascade). Note: this
  // path does NOT forward `ritualId` — sub-tasks aren't currently tagged
  // with the parent's ritualId in this codebase. If a future swarm-class
  // ritual is added, plumb ritualId through SwarmRetryContext.
  submitTask({
    title: `[Swarm-retry] ${goal.description.slice(0, 100)}`,
    description: retryDescription,
    parentTaskId: retryContext.parentTaskId,
    spawnType: "subtask",
    agentType: failedTask.agent_type ?? undefined,
    tools: retryContext.tools,
    retryCount: failedTask.retry_count + 1,
    ...(childGates.length > 0 && {
      gates: childGates,
      gatesSource: "plan" as const,
    }),
  })
    .then((result) => {
      // Queue 4u: the respawn is graded like the first spawn (V9 W1).
      registerGradeSpecs(
        result.taskId,
        proseGradeSpecsFromGoal(
          goal.id,
          goal.completionCriteria,
          goal.metadata,
          "swarm",
        ),
        retryDescription,
      );
      goalTaskMap.set(goalId, result.taskId);
      // Queue 4u: re-verification + trace name the respawn, not the predecessor.
      const t = trackers.get(goalId);
      if (t) t.taskId = result.taskId;
      console.log(
        `[swarm-retry] respawned goal=${goalId}: ` +
          `${failedTask.task_id} (retry_count=${failedTask.retry_count}) → ` +
          `${result.taskId} (retry_count=${failedTask.retry_count + 1}) ` +
          `agent=${result.agentType}`,
      );
    })
    .catch((err) => {
      console.error(
        `[swarm-retry] respawn submitTask failed goal=${goalId}: ` +
          `${errMsg(err)}`,
      );
      // Couldn't submit the retry — mark the goal FAILED now so the
      // parent doesn't hang waiting. Best-effort; if the tracker has
      // already moved on this is a no-op.
      const t = trackers.get(goalId);
      if (t && t.status === "pending") {
        t.status = "failed";
        t.error = `Sub-task retry submission failed: ${errMsg(err)}`;
        graph.updateStatus(goalId, GoalStatus.FAILED);
      }
    });
}

/**
 * Per-sub-task retry context passed by `swarm-runner.execute` to
 * `syncSubTaskStatuses`. When provided, the `failed` branch consults the
 * retry-policy classifier and may re-spawn the sub-task instead of marking
 * the goal FAILED (queue #231).
 *
 * Undefined in tests / non-swarm callers — preserves the legacy behavior
 * of "any failed sub-task → goal failed". The 3-arg call signature still
 * works for existing tests.
 */
export interface SwarmRetryContext {
  parentTaskId: string;
  tools: string[] | undefined;
  /** goalId → Goal lookup for re-building the retry submission description. */
  goalsById: Map<string, Goal>;
}

export function syncSubTaskStatuses(
  goalTaskMap: GoalTaskMap,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
  retryContext?: SwarmRetryContext,
): void {
  for (const [goalId, taskId] of goalTaskMap) {
    const tracker = trackers.get(goalId);
    if (!tracker) continue;

    // Skip already terminal trackers
    if (
      tracker.status === "completed" ||
      tracker.status === "failed" ||
      tracker.status === "cancelled"
    ) {
      continue;
    }

    const task = getTask(taskId) as TaskRow | null;
    if (!task) continue;

    if (task.status === "completed") {
      tracker.status = "completed";
      tracker.output = task.output ?? undefined;
      graph.updateStatus(goalId, GoalStatus.COMPLETED);
    } else if (task.status === "completed_with_concerns") {
      // Terminal-with-warning. Output IS set by the dispatcher; the
      // reflector reads it. Map to tracker.completed so the parent stops
      // waiting and treats the work as done. The concerns are encoded
      // inside the output text (Jarvis convention).
      tracker.status = "completed";
      tracker.output = task.output ?? undefined;
      graph.updateStatus(goalId, GoalStatus.COMPLETED);
    } else if (task.status === "failed") {
      // queue #231: when the swarm provides a retryContext, consult the
      // per-sub-task retry-policy classifier before marking the goal
      // terminal. If the failure is retry-eligible AND the env flag
      // SWARM_SUBTASK_RETRY_ENABLED is "true" AND the predecessor's
      // retry_count is under MAX_RETRIES_PER_GOAL, respawn the work
      // under a NEW task_id and rewire goalTaskMap. Otherwise (shadow
      // mode, side-effect taint, terminal failure class, budget cap):
      // log the would-decision via Prometheus + structured log, then
      // mark the goal FAILED as today.
      if (retryContext) {
        const respawned = attemptSubtaskRetry(
          goalId,
          task,
          goalTaskMap,
          graph,
          trackers,
          retryContext,
        );
        if (respawned) {
          // tracker has been reset to "pending" with the new taskId;
          // next poll cycle picks up the new task. Skip the FAILED
          // bookkeeping for this iteration.
          continue;
        }
      }
      tracker.status = "failed";
      tracker.error = task.error ?? "Sub-task failed";
      graph.updateStatus(goalId, GoalStatus.FAILED);
    } else if (task.status === "cancelled") {
      tracker.status = "cancelled";
      tracker.error = "Sub-task cancelled";
      graph.updateStatus(goalId, GoalStatus.FAILED);
    } else if (task.status === "needs_context") {
      // Runner paused for user input. Will not auto-resume from the
      // sub-task side; treat as failed so the swarm stops waiting.
      tracker.status = "failed";
      tracker.error = task.error ?? "Sub-task needs additional user context";
      graph.updateStatus(goalId, GoalStatus.FAILED);
    } else if (task.status === "blocked") {
      // Task-level blocked (distinct from goal-graph BLOCKED — that one
      // describes dependency state). Treat as failed for swarm purposes.
      tracker.status = "failed";
      tracker.error = task.error ?? "Sub-task blocked";
      graph.updateStatus(goalId, GoalStatus.FAILED);
    } else if (task.status === "running") {
      tracker.status = "running";
    }
  }
}

/**
 * Count active (non-terminal) trackers.
 */
function countActive(trackers: Map<string, SubTaskTracker>): number {
  let count = 0;
  for (const t of trackers.values()) {
    if (
      t.status !== "completed" &&
      t.status !== "failed" &&
      t.status !== "cancelled"
    ) {
      count++;
    }
  }
  return count;
}

/**
 * Build ExecutionResult from tracker data for the reflector.
 */
function buildExecutionResults(
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
): ExecutionResult {
  const goalResults: Record<string, GoalResult> = {};
  let totalToolCalls = 0;

  for (const [goalId, tracker] of trackers) {
    const ok = tracker.status === "completed";
    goalResults[goalId] = {
      goalId,
      ok,
      // Audit W1 (2026-07-12): tracker.output is the sub-task's PERSISTED
      // output — a JSON.stringify'd RunnerOutput.output blob (dispatcher
      // writes tasks.output that way). Joining raw blobs made finalAnswer
      // deliver `{"text":"..."}` fragments to the operator. Extract the
      // deliverable text per sub-task; fall back to the raw string only
      // when no canonical field exists.
      // Track 3: the child's "## Shared findings" section is agent-to-agent
      // scaffolding — never part of the operator's joined final answer.
      // A child's text may carry the password-withheld line; the parent's own
      // completion check adds it once to the joined answer, so each child's
      // copy is dropped here (the join trims what is left around it).
      result: tracker.output
        ? stripSharedFindings(
            extractDeliverableText(tracker.output) ?? tracker.output,
          ).replaceAll(PASSWORD_WITHHELD_LINE, "")
        : tracker.output,
      error: tracker.error,
      durationMs: 0, // Not tracked per sub-task
      toolCalls: 0,
      toolNames: [],
      toolFailures: ok ? 0 : 1,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
    };
    if (ok) totalToolCalls++;
  }

  return {
    goalResults,
    summary: graph.summary(),
    totalToolCalls,
    totalToolNames: [],
    totalToolFailures: Object.values(goalResults).filter((r) => !r.ok).length,
    tokenUsage: { promptTokens: 0, completionTokens: 0 },
    toolRepairs: [],
  };
}

function emitSwarmProgress(
  taskId: string,
  progress: number,
  message: string,
): void {
  try {
    getEventBus().emitEvent("task.progress", {
      task_id: taskId,
      agent_id: "swarm",
      progress,
      phase: "execute",
      message,
    });
  } catch {
    // Best-effort
  }
}

/**
 * Maximum number of goals that could ever run CONCURRENTLY under the graph's
 * dependency structure — the width of the widest topological level (Kahn).
 * Width 1 = a strict chain: swarm's fan-out machinery adds pure overhead
 * (one sub-task at a time under a poll wall) on top of what a single heavy
 * run does natively with its own plan-execute-reflect loop. Task 7466
 * (2026-07-13): a 5-goal chain ran exactly one heavy child, hit the 10-min
 * wall, and failed a task whose child later completed. Goals with
 * dependencies missing from the set are treated as ready (defensive — the
 * planner validates deps, but a malformed graph must not loop forever).
 * @internal exported for tests.
 */
export function maxParallelWidth(
  goals: Array<{ id: string; dependsOn?: string[] }>,
): number {
  const remaining = new Map(goals.map((g) => [g.id, g]));
  let width = 0;
  while (remaining.size > 0) {
    const level: string[] = [];
    for (const g of remaining.values()) {
      const deps = (g.dependsOn ?? []).filter((d) => remaining.has(d));
      if (deps.length === 0) level.push(g.id);
    }
    if (level.length === 0) break; // dependency cycle — treat as done
    width = Math.max(width, level.length);
    for (const id of level) remaining.delete(id);
  }
  return width;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** A failed swarm result: `prefix` and the error's message, with the spend already paid when there is one. */
function swarmFailure(
  prefix: string,
  err: unknown,
  start: number,
  spent: TokenUsage | undefined,
): RunnerOutput {
  return {
    success: false,
    error: `${prefix}: ${errMsg(err)}`,
    durationMs: Date.now() - start,
    ...(spent && { tokenUsage: spent }),
  };
}

/** The result of a run whose stop signal has fired, with the plan graph and the spend already paid when there are any. */
function stoppedResult(
  start: number,
  graph?: GoalGraph,
  spent?: TokenUsage,
): RunnerOutput {
  return {
    success: false,
    error: "cancelled",
    terminationReason: "aborted",
    durationMs: Date.now() - start,
    ...(graph && { goalGraph: graph.toJSON() }),
    ...(spent && { tokenUsage: spent }),
  };
}

/**
 * The output of a swarm whose planning threw. A plan reply that did not parse
 * was still paid for: its usage rides on the error and is booked here.
 */
function planningFailure(err: unknown, start: number): RunnerOutput {
  const spent = (err as Partial<PlanningSpend> | null)?.planningUsage;
  return swarmFailure("Swarm planning failed", err, start, spent);
}

/** Count the swarm runners among a task's ancestors (the walk stops one past the limit). */
function countSwarmDepth(input: RunnerInput): number {
  // Walk the parent chain via getTask() to count nesting.
  let depth = 0;
  let parentId = input.parentTaskId;
  while (parentId && depth < MAX_SWARM_DEPTH + 1) {
    const parent = getTask(parentId);
    if (!parent) break;
    if (parent.agent_type === "swarm") depth++;
    parentId = parent.parent_task_id ?? undefined;
  }
  return depth;
}

/** Run a chain plan as one heavy child and mirror its result; undefined when the demotion failed and fan-out runs instead. */
async function demoteChainToHeavy(
  input: RunnerInput,
  taskDescription: string,
  graph: GoalGraph,
  parentUsage: TokenUsage,
  start: number,
): Promise<RunnerOutput | undefined> {
  try {
    const demoted = await submitTask({
      title: `[Swarm→heavy] ${input.title.slice(0, 100)}`,
      description: taskDescription,
      agentType: "heavy",
      parentTaskId: input.taskId,
      spawnType: "subtask",
      tools: input.tools,
    });
    const demotedStart = Date.now();
    // Mirrors syncSubTaskStatuses' terminal handling — including
    // completed_with_concerns (audit W1: the sync path maps it to
    // tracker.completed; omitting it here would poll a finished child
    // to the 30-min ceiling — the exact orphan class being fixed).
    const TERMINAL = new Set([
      "completed",
      "completed_with_concerns",
      "failed",
      "blocked",
      "needs_context",
      "cancelled",
    ]);
    const child = await pollDemotedChild(
      input,
      demoted,
      TERMINAL,
      demotedStart,
    );
    if (input.signal?.aborted) return stoppedResult(start, graph, parentUsage);
    return demotedChildOutcome(
      input,
      child,
      demoted,
      TERMINAL,
      graph,
      parentUsage,
      start,
    );
  } catch (err) {
    // Demotion submit failed — fall through to normal fan-out rather
    // than failing the task on an optimization.
    console.warn(
      `[swarm] Task ${input.taskId}: chain demotion failed (${errMsg(err)}) — falling back to fan-out`,
    );
  }
  return undefined;
}

/** Poll the demoted child until it is terminal, the run is stopped or the hard ceiling passes, stamping liveness on each poll. */
async function pollDemotedChild(
  input: RunnerInput,
  demoted: { taskId: string },
  TERMINAL: Set<string>,
  demotedStart: number,
): Promise<TaskRow | null> {
  let child = getTask(demoted.taskId);
  while (
    child &&
    !TERMINAL.has(child.status ?? "") &&
    !input.signal?.aborted &&
    Date.now() - demotedStart < SWARM_HARD_CEILING_MS
  ) {
    await sleep(POLL_INTERVAL_MS);
    child = getTask(demoted.taskId);
    // Liveness stamp for the stuck watchdog while the heavy child runs
    // (same class as the fan-out poll loop below; qa R2 #2).
    emitSwarmProgress(
      input.taskId,
      20,
      "Chain plan — heavy sub-task running",
    );
  }
  return child;
}

/** The parent's output from the demoted child's last status: its mirrored output on success, an honest failure otherwise. */
function demotedChildOutcome(
  input: RunnerInput,
  child: TaskRow | null,
  demoted: { taskId: string },
  TERMINAL: Set<string>,
  graph: GoalGraph,
  parentUsage: TokenUsage,
  start: number,
): RunnerOutput {
  const childStatus = child?.status ?? "unknown";
  const childSucceeded =
    childStatus === "completed" ||
    childStatus === "completed_with_concerns";
  if (childSucceeded) {
    return mirrorDemotedChild(
      input,
      child,
      demoted,
      childStatus,
      graph,
      parentUsage,
      start,
    );
  }
  const stillRunning = !TERMINAL.has(childStatus);
  return {
    success: false,
    error: stillRunning
      ? `Demoted heavy sub-task ${demoted.taskId} still running at the ${SWARM_HARD_CEILING_MS / 60_000}-min ceiling — it may complete late; check that task row for the deliverable.`
      : `Demoted heavy sub-task ${demoted.taskId} ended ${childStatus}: ${child?.error ?? "no error recorded"}`,
    durationMs: Date.now() - start,
    goalGraph: graph.toJSON(),
    tokenUsage: parentUsage,
    trace: [
      {
        type: "demoted-chain",
        taskId: demoted.taskId,
        status: childStatus,
      },
    ],
  };
}

/** Mirror a succeeded demoted child's stored output, or fail honestly when it recorded none. */
function mirrorDemotedChild(
  input: RunnerInput,
  child: TaskRow | null,
  demoted: { taskId: string },
  childStatus: string,
  graph: GoalGraph,
  parentUsage: TokenUsage,
  start: number,
): RunnerOutput {
  // Mirror the heavy child's output verbatim — it already carries
  // the canonical {content, finalAnswer, ...} shape the delivery
  // path expects.
  let mirrored: unknown = child?.output ?? "";
  if (typeof mirrored === "string" && mirrored.startsWith("{")) {
    try {
      mirrored = JSON.parse(mirrored);
    } catch {
      /* deliver the raw string */
    }
  }
  // Audit W3: a "completed" child with NO output must not become a
  // silent empty deliverable (the never-silent floor) — report it.
  if (mirrored === "" || mirrored === null || mirrored === undefined) {
    return {
      success: false,
      error: `Demoted heavy sub-task ${demoted.taskId} completed but recorded no output — check that task row`,
      durationMs: Date.now() - start,
      goalGraph: graph.toJSON(),
      tokenUsage: parentUsage,
      trace: [
        {
          type: "demoted-chain",
          taskId: demoted.taskId,
          status: childStatus,
        },
      ],
    };
  }
  emitSwarmProgress(input.taskId, 100, "Swarm complete (demoted)");
  return {
    success: true,
    output: mirrored as RunnerOutput["output"],
    durationMs: Date.now() - start,
    goalGraph: graph.toJSON(),
    tokenUsage: parentUsage,
    trace: [
      {
        type: "demoted-chain",
        taskId: demoted.taskId,
        status: childStatus,
      },
    ],
  };
}

/** Submit each ready goal as a child task until the run is stopped; a goal whose submit throws is marked failed. */
async function submitReadyGoals(
  toSubmit: Goal[],
  input: RunnerInput,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
  goalTaskMap: GoalTaskMap,
): Promise<void> {
  for (const goal of toSubmit) {
    if (input.signal?.aborted) return;
    graph.updateStatus(goal.id, GoalStatus.IN_PROGRESS);

    try {
      await spawnGoalSubtask(goal, input, graph, trackers, goalTaskMap);
    } catch (err) {
      graph.updateStatus(goal.id, GoalStatus.FAILED);
      trackers.set(goal.id, {
        goalId: goal.id,
        taskId: "",
        status: "failed",
        error: `Failed to submit sub-task: ${errMsg(err)}`,
      });
    }
  }
}

/** Submit one goal as a child task with its plan gates and grade specs, and start tracking it. */
async function spawnGoalSubtask(
  goal: Goal,
  input: RunnerInput,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
  goalTaskMap: GoalTaskMap,
): Promise<void> {
  // V8.4: runnable criteria the planner attached to this goal become
  // the CHILD's ledger (source "plan"); the parent re-verifies it
  // before reflecting (verification hierarchy, layer 2).
  const childGates = gateSpecsFromGoal(goal.id, goal.metadata);
  const childDescription = buildSubTaskDescription(
    goal,
    graph,
    trackers,
  );
  const result = await submitTask({
    title: `[Swarm] ${goal.description.slice(0, 100)}`,
    description: childDescription,
    parentTaskId: input.taskId,
    spawnType: "subtask",
    tools: input.tools,
    ...(childGates.length > 0 && {
      gates: childGates,
      gatesSource: "plan" as const,
    }),
    // agentType NOT set — classifier auto-routes
  });

  // V9 W1: the goal's prose criteria are graded on the CHILD (it did
  // the work). Registered right after submit — the child's ledger is
  // read only at its completion. Off (default) ⇒ no-op; never throws.
  // Swarm namespace (GR-sw.*): a child routed to heavy registers its
  // own planner's GR-<goal>.<n> specs on the same task, and the
  // planner numbers every plan from g-1 — ids must not collide.
  registerGradeSpecs(
    result.taskId,
    proseGradeSpecsFromGoal(
      goal.id,
      goal.completionCriteria,
      goal.metadata,
      "swarm",
    ),
    childDescription,
  );

  goalTaskMap.set(goal.id, result.taskId);
  trackers.set(goal.id, {
    goalId: goal.id,
    taskId: result.taskId,
    status: "pending",
    // "Gated" = at least one runnable gate; a refused spec
    // (abandonReason) checks nothing (queue 4s-1, audit W1).
    ungated: !childGates.some((g) => !g.abandonReason),
  });

  console.log(
    `[swarm] Task ${input.taskId}: submitted sub-task ${result.taskId} for goal ${goal.id} (${result.agentType})`,
  );
}

/** Emit the fan-out progress event from the completed-goal share and the active child count. */
function emitFanOutProgress(
  input: RunnerInput,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
): void {
  const currentSummary = graph.summary();
  const completionPct =
    currentSummary.total > 0
      ? Math.round((currentSummary.completed / currentSummary.total) * 70) +
        15
      : 15;
  emitSwarmProgress(
    input.taskId,
    Math.min(completionPct, 85),
    `${currentSummary.completed}/${currentSummary.total} goals completed, ${countActive(trackers)} active`,
  );
}

/** The note naming children still active after the poll loop (logged), or undefined when none is. */
function abandonedChildrenNote(
  input: RunnerInput,
  trackers: Map<string, SubTaskTracker>,
): string | undefined {
  // Fix 2 (task 7466): if the hard ceiling expired with children still
  // active, say so honestly — name the child task ids so a late-finishing
  // deliverable is findable instead of silently orphaned. (With fix 1 this
  // is reachable only via the 30-min backstop, not the 10-min soft wall.)
  const abandonedChildren = Array.from(trackers.values()).filter(
    (t) =>
      t.status !== "completed" &&
      t.status !== "failed" &&
      t.status !== "cancelled",
  );
  const abandonedNote =
    abandonedChildren.length > 0
      ? `Swarm hard ceiling (${SWARM_HARD_CEILING_MS / 60_000} min) expired with ${abandonedChildren.length} child task(s) still running: ${abandonedChildren
          .map((t) => t.taskId || t.goalId)
          .join(
            ", ",
          )} — they may complete late; check those task rows for the deliverable.`
      : undefined;
  if (abandonedNote) {
    console.warn(`[swarm] Task ${input.taskId}: ${abandonedNote}`);
  }
  return abandonedNote;
}

/** The line and the concern naming the goals that failed or never ran, or undefined when there is none. */
function incompleteGoalsNote(
  graph: GoalGraph,
): { line: string; concern: string } | undefined {
  const failed = graph.getByStatus(GoalStatus.FAILED).map((g) => g.id);
  const notRun = [
    ...graph.getByStatus(GoalStatus.PENDING),
    ...graph.getByStatus(GoalStatus.BLOCKED),
  ].map((g) => g.id);
  if (failed.length === 0 && notRun.length === 0) return undefined;

  const total = graph.summary().total;
  const idList = (ids: string[]): string =>
    ids.slice(0, 8).join(", ") + (ids.length > 8 ? ` +${ids.length - 8}` : "");
  const lineParts: string[] = [];
  const concernParts: string[] = [];
  if (failed.length > 0) {
    const ids = idList(failed);
    lineParts.push(`${failed.length} de ${total} objetivos fallaron (${ids})`);
    concernParts.push(`${failed.length} of ${total} goal(s) failed (${ids})`);
  }
  if (notRun.length > 0) {
    const ids = idList(notRun);
    lineParts.push(`${notRun.length} de ${total} sin ejecutar (${ids})`);
    concernParts.push(`${notRun.length} of ${total} goal(s) never ran (${ids})`);
  }
  return {
    line: `${SWARM_INCOMPLETE_PREFIX}${lineParts.join("; ")}`,
    concern: `Swarm incomplete: ${concernParts.join("; ")}`,
  };
}

/** Re-run each completed child's ledger from the parent until the run is stopped; in enforce mode a failed verdict fails the goal. */
async function reverifyFinishedChildren(
  input: RunnerInput,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
): Promise<void> {
  // The driver re-runs each finished child's ledger itself; a child's own
  // "completed" is a claim. In enforce mode a FAILED re-verification flips
  // the goal to FAILED before reflection scores it; in shadow it only
  // records `gates.parent_reverified`. Children without a ledger: no-op.
  for (const [goalId, tracker] of trackers) {
    if (input.signal?.aborted) return;
    if (tracker.status !== "completed" || !tracker.taskId) continue;
    try {
      const verdict = await reverifyChildLedger(
        input.taskId,
        tracker.taskId,
        tracker.output,
      );
      if (verdict?.verdict === "failed" && gatesMode() === "enforce") {
        tracker.status = "failed";
        tracker.error = `Parent re-verification: gates FAILED (${verdict.failedRows
          .map((r) => r.gate_id)
          .join(", ")})`;
        graph.updateStatus(goalId, GoalStatus.FAILED);
        console.warn(
          `[swarm] Task ${input.taskId}: child ${tracker.taskId} demoted — ${tracker.error}`,
        );
      }
    } catch (err) {
      console.warn(
        `[swarm] Task ${input.taskId}: child ${tracker.taskId} re-verification errored (ignored): ${errMsg(err)}`,
      );
    }
  }
}

/** Reflect on the run and add the reflector's spend; a reflection that throws falls back to the completed-goal ratio. */
async function reflectOnSwarm(
  input: RunnerInput,
  taskDescription: string,
  graph: GoalGraph,
  executionResults: ExecutionResult,
  useOpus: boolean,
  parentUsage: TokenUsage,
): Promise<{ reflectionResult: ReflectionResult; parentUsage: TokenUsage }> {
  let reflectionResult;
  try {
    const { result, usage } = await reflect(
      taskDescription,
      graph,
      executionResults,
      undefined,
      useOpus,
      input.signal,
    );
    reflectionResult = result;
    parentUsage = sumSpend(parentUsage, usage);
  } catch (err) {
    console.warn(
      `[swarm] Task ${input.taskId}: reflection failed: ${errMsg(err)}`,
    );
    const heuristicScore =
      graph.summary().total > 0
        ? graph.summary().completed / graph.summary().total
        : 0;
    reflectionResult = {
      success: heuristicScore >= 0.8,
      score: heuristicScore,
      learnings: ["Reflection failed; using heuristic score"],
      summary: `Completed ${graph.summary().completed}/${graph.summary().total} goals`,
    };
  }
  return { reflectionResult, parentUsage };
}

/** The runner result of a finished fan-out: structured output with the ungated footer, verdict, spend and per-child trace. */
function buildSwarmResult(
  input: RunnerInput,
  graph: GoalGraph,
  trackers: Map<string, SubTaskTracker>,
  executionResults: ExecutionResult,
  reflectionResult: ReflectionResult,
  abandonedNote: string | undefined,
  parentUsage: TokenUsage,
  start: number,
): RunnerOutput {
  emitSwarmProgress(input.taskId, 100, "Swarm complete");

  const summary = graph.summary();
  const { ungatedChildren, ungatedFooter } = ungatedChildrenFooter(trackers);
  console.log(
    `[swarm] Task ${input.taskId}: complete — ${summary.completed}/${summary.total} goals, score=${reflectionResult.score.toFixed(2)}, ungated=${ungatedChildren.length}`,
  );

  const structuredOutput = swarmStructuredOutput(
    reflectionResult,
    abandonedNote,
    ungatedChildren,
    summary,
    executionResults,
  );
  // The footer goes on the field the operator sees (finalAnswer first,
  // DELIVERABLE_FIELDS order), so it reaches the chat reply.
  const footedOutput = ungatedFooter
    ? appendToDeliverable(structuredOutput, ungatedFooter)
    : structuredOutput;

  // Only a success verdict carries the note; any other carries an error text.
  const incomplete = reflectionResult.success
    ? incompleteGoalsNote(graph)
    : undefined;
  const concerns = [
    ...(abandonedNote ? [abandonedNote] : []),
    ...(incomplete ? [incomplete.concern] : []),
  ];

  return {
    success: reflectionResult.success,
    // A run judged unsuccessful carries an error text: the abandoned-children
    // note when there is one, else a fixed sentence.
    ...(!reflectionResult.success && {
      error: abandonedNote ?? "Swarm run judged unsuccessful",
    }),
    // Audit W2: a success verdict with abandoned children is a qualified
    // success — surface the note structurally, not only inside content.
    ...(concerns.length > 0 &&
      reflectionResult.success && {
        status: "DONE_WITH_CONCERNS" as const,
        concerns,
      }),
    // The incomplete line follows the footer, on the same field.
    output: incomplete
      ? appendToDeliverable(footedOutput, incomplete.line)
      : footedOutput,
    durationMs: Date.now() - start,
    goalGraph: graph.toJSON(),
    tokenUsage: parentUsage,
    trace: Array.from(trackers.entries()).map(([goalId, t]) => ({
      type: "subtask",
      goalId,
      taskId: t.taskId,
      status: t.status,
      ungated: t.ungated === true,
    })),
  };
}

/** The goal ids of submitted children with no runnable gate, and the footer naming them (undefined when every child is gated). */
function ungatedChildrenFooter(trackers: Map<string, SubTaskTracker>): {
  ungatedChildren: string[];
  ungatedFooter: string | undefined;
} {
  // Queue 4s-1 (c): visibility only — children submitted without gate rows
  // were checked by nothing, so the self-score is unverified. success,
  // status, score and concerns are deliberately untouched.
  const submittedChildren = Array.from(trackers.values()).filter(
    (t) => t.taskId,
  );
  const ungatedChildren = submittedChildren
    .filter((t) => t.ungated)
    .map((t) => t.goalId);
  const ungatedFooter =
    ungatedChildren.length > 0
      ? `${SWARM_FOOTER_PREFIX}${ungatedChildren.length} de ${submittedChildren.length} hijos sin compuerta (${ungatedChildren.join(", ")}); autoevaluación no verificada`
      : undefined;
  return { ungatedChildren, ungatedFooter };
}

/** The swarm's structured output: the reflection's summary, score and learnings, gate visibility and the joined final answer. */
function swarmStructuredOutput(
  reflectionResult: ReflectionResult,
  abandonedNote: string | undefined,
  ungatedChildren: string[],
  summary: Record<string, number>,
  executionResults: ExecutionResult,
) {
  const structuredOutput = {
    content: abandonedNote
      ? `${reflectionResult.summary}\n\n[${abandonedNote}]`
      : reflectionResult.summary,
    score: reflectionResult.score,
    ungatedChildren,
    // True = every child declared at least one runnable gate, not "verified".
    selfScoreVerified: ungatedChildren.length === 0,
    learnings: reflectionResult.learnings,
    goalSummary: summary,
    // Agent's actual report (joined per-goal answers) — the deliverable.
    // Without it, chat-routed swarm tasks (isFanOutTask) deliver the
    // reflector meta-summary (same class as the 07-11 heavy / 07-12
    // nanoclaw incidents; swarm was the last unswept producer).
    // Children's results are already extracted: no adoption count here
    // (queue 3p readout 2026-10-23).
    finalAnswer: collectFinalAnswer(executionResults, {
      source: "swarm-root",
    }),
  };
  return structuredOutput;
}

export const swarmRunner: Runner = {
  type: "swarm",

  /**
   * The swarm run. A throw after planning still returns a failed result
   * carrying the parent's spend so far (plan, and reflection once paid);
   * a throw before the plan returned is rethrown as it is.
   */
  async execute(input: RunnerInput): Promise<RunnerOutput> {
    const start = Date.now();
    const paid: { usage?: TokenUsage } = {};
    try {
      return await swarmRun(input, start, paid);
    } catch (err) {
      if (!paid.usage) throw err;
      return swarmFailure(
        "Swarm failed after planning",
        err,
        start,
        spendCounted(paid.usage),
      );
    }
  },
};

/** The body of `swarmRunner.execute`; `paid.usage` holds the parent's spend from the plan on. */
async function swarmRun(
  input: RunnerInput,
  start: number,
  paid: { usage?: TokenUsage },
): Promise<RunnerOutput> {
    // v8 S1: strip cache-break marker — swarm uses description as a single
    // blob fed to plan() and as text for sub-task descriptions.
    // 2026-07-12 (task 7416 class): chat-routed swarm tasks (isFanOutTask)
    // carry the current user message in conversationHistory, not description.
    const taskDescription = `${input.title}\n\n${input.description.replace(CACHE_BREAK_MARKER, "\n")}${renderConversationContext(input.conversationHistory)}`;

    // Model tier for swarm's own plan/reflect LLM calls (sub-tasks re-enter
    // dispatch and tier themselves). Swarm is the top complexity tier, so this
    // almost always resolves to Opus; the heuristic + kill switch keep it
    // consistent with the rest of Prometheus.
    const useOpus = resolveUseOpus(taskDescription);

    // --- DEPTH GUARD ---
    // Prevent recursive swarm spawning beyond MAX_SWARM_DEPTH levels.
    const depth = countSwarmDepth(input);
    if (depth >= MAX_SWARM_DEPTH) {
      return {
        success: false,
        error: `Swarm depth limit (${MAX_SWARM_DEPTH}) exceeded — refusing to spawn nested swarm`,
        durationMs: Date.now() - start,
      };
    }

    // --- PHASE 1: PLAN ---
    let graph: GoalGraph;
    let parentUsage: TokenUsage;
    try {
      const planResult = await plan(taskDescription, useOpus, input.signal);
      graph = planResult.graph;
      // plan()/reflect() opt out of the SDK ledger seam (costLedger: false);
      // the runner books their spend via tokenUsage, like heavy does.
      parentUsage = planResult.usage;
    } catch (err) {
      if (input.signal?.aborted) {
        const spent = (err as Partial<PlanningSpend> | null)?.planningUsage;
        return stoppedResult(start, undefined, spent);
      }
      return planningFailure(err, start);
    }
    paid.usage = parentUsage;
    if (input.signal?.aborted) return stoppedResult(start, graph, parentUsage);

    // Empty graph — nothing to do
    if (graph.size === 0) {
      return {
        success: true,
        output: {
          content: "No goals generated — task may be too simple for swarm.",
        },
        durationMs: Date.now() - start,
        goalGraph: graph.toJSON(),
        tokenUsage: parentUsage,
      };
    }

    emitSwarmProgress(input.taskId, 15, `Planned ${graph.size} goals`);
    console.log(`[swarm] Task ${input.taskId}: planned ${graph.size} goals`);

    // --- CHAIN DEMOTION (fix 3, task 7466) ---
    // If the planned graph is a strict chain (max parallel width 1), swarm
    // gains nothing: goals run one at a time under a poll wall, each paying
    // sub-task dispatch overhead. Delegate the ORIGINAL task to a single
    // heavy sub-task through the dispatcher (container policy, cost
    // recording, retry semantics all stay correct) and mirror its result.
    const width = maxParallelWidth(graph.getAll());
    if (width <= 1) {
      console.log(
        `[swarm] Task ${input.taskId}: planned graph is a chain (width=${width}) — demoting to a single heavy sub-task`,
      );
      emitSwarmProgress(input.taskId, 20, "Chain plan — delegating to heavy");
      const demotedOutput = await demoteChainToHeavy(
        input,
        taskDescription,
        graph,
        parentUsage,
        start,
      );
      if (demotedOutput) return demotedOutput;
    }

    // --- PHASE 2: FAN-OUT ---
    const goalTaskMap: GoalTaskMap = new Map();
    const trackers = new Map<string, SubTaskTracker>();
    const pollStart = Date.now();

    // queue #231: build goalsById lookup ONCE per poll iteration for the
    // retry-policy respawn path. graph.getAll() is O(n); fine for swarm
    // sizes (planner caps at ~10 goals) but no reason to rebuild it inside
    // the inner failure branch.
    const buildGoalsById = (): Map<string, Goal> => {
      const m = new Map<string, Goal>();
      for (const g of graph.getAll()) m.set(g.id, g);
      return m;
    };

    while (
      Date.now() - pollStart < MAX_POLL_DURATION_MS ||
      // Fix 1 (task 7466): never abandon RUNNING children at the soft wall —
      // keep polling while any child is active, up to the hard ceiling.
      // Un-submitted READY goals have no tracker yet: once the last level-1
      // child finished past the soft wall, level-2 goals were never submitted
      // and never reported abandoned (logic audit F12).
      ((countActive(trackers) > 0 || graph.getReady().length > 0) &&
        Date.now() - pollStart < SWARM_HARD_CEILING_MS)
    ) {
      // Checked before the sync below, which can start a retry child.
      if (input.signal?.aborted) break;

      // Update blocked statuses
      graph.getBlocked();

      // Sync existing sub-task statuses from DB. Pass retry context so the
      // failure branch can classify + respawn under the queue-#231 policy
      // (env-gated by SWARM_SUBTASK_RETRY_ENABLED; shadow mode logs only).
      syncSubTaskStatuses(goalTaskMap, graph, trackers, {
        parentTaskId: input.taskId,
        tools: input.tools,
        goalsById: buildGoalsById(),
      });

      const ready = graph.getReady();
      const summary = graph.summary();

      // Check if we're done (all goals terminal)
      const allTerminal =
        summary.completed + summary.failed + summary.blocked === summary.total;
      if (allTerminal && ready.length === 0 && countActive(trackers) === 0) {
        break;
      }

      // If nothing is ready and nothing is active, but not all terminal — blocked state
      if (ready.length === 0 && countActive(trackers) === 0) {
        // Re-check blocked
        graph.getBlocked();
        const updatedSummary = graph.summary();
        if (
          updatedSummary.completed +
            updatedSummary.failed +
            updatedSummary.blocked ===
          updatedSummary.total
        ) {
          break;
        }
      }

      // Submit ready goals as sub-tasks (respect concurrency limit)
      const activeCount = countActive(trackers);
      const slotsAvailable = Math.max(0, MAX_CONCURRENT_SUBTASKS - activeCount);
      const toSubmit = ready.slice(0, slotsAvailable);

      await submitReadyGoals(toSubmit, input, graph, trackers, goalTaskMap);

      // Emit progress
      emitFanOutProgress(input, graph, trackers);

      // Wait before next poll
      await sleep(POLL_INTERVAL_MS);
    }

    if (input.signal?.aborted) return stoppedResult(start, graph, parentUsage);
    const abandonedNote = abandonedChildrenNote(input, trackers);

    // --- PHASE 2.5: PARENT RE-VERIFY (V8.4) ---
    await reverifyFinishedChildren(input, graph, trackers);
    if (input.signal?.aborted) return stoppedResult(start, graph, parentUsage);

    // --- PHASE 3: REFLECT ---
    const executionResults = buildExecutionResults(graph, trackers);

    const reflected = await reflectOnSwarm(
      input,
      taskDescription,
      graph,
      executionResults,
      useOpus,
      parentUsage,
    );
    parentUsage = reflected.parentUsage;
    paid.usage = parentUsage;
    if (input.signal?.aborted) return stoppedResult(start, graph, parentUsage);

    return buildSwarmResult(
      input,
      graph,
      trackers,
      executionResults,
      reflected.reflectionResult,
      abandonedNote,
      parentUsage,
      start,
    );
}

// Auto-register on import
registerRunner(swarmRunner);
