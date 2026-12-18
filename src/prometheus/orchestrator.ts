/**
 * Orchestrator — Top-level Plan-Execute-Reflect loop.
 *
 * Wires the three phases together: plans a task into a goal graph,
 * executes goals with dependency ordering, reflects on results.
 * Supports automatic replanning on failure thresholds.
 */

import { randomUUID } from "crypto";
import { GoalGraph } from "./goal-graph.js";
import { IterationBudget } from "./budget.js";
import { Phase, GoalStatus, defaultConfig } from "./types.js";
import type {
  OrchestratorConfig,
  OrchestratorResult,
  RunTrace,
  ExecutionResult,
  ReflectionResult,
  TokenUsage,
} from "./types.js";
import { plan, replan } from "./planner.js";
import type { PlanningSpend } from "./planner.js";
import { executeGraph } from "./executor.js";
import { reflect } from "./reflector.js";
import { resolveUseOpus } from "./model-tier.js";
import { getEventBus } from "../lib/event-bus.js";
import type { PrometheusSnapshot } from "./snapshot.js";
import { errMsg } from "../lib/err-msg.js";
import {
  abandonPlanGatesForGoals,
  declareGates,
  gateSpecsFromGoal,
} from "../lib/v8-4/gates.js";
import {
  newGradeSpecPlan,
  syncGradeSpecs,
  withdrawGradeSpecsForGoals,
  type GradeSpecPlan,
} from "../lib/v8-4/grade-specs.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("orchestrator");

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Run the full Plan-Execute-Reflect loop for a task. A throw out of the loop
 * carries the spend counted up to it (`PlanningSpend`), so the runner that
 * catches it books the paid replies its result would have reported.
 */
export async function orchestrate(
  taskId: string,
  taskDescription: string,
  config?: Partial<OrchestratorConfig>,
  toolNames?: string[],
  snapshot?: PrometheusSnapshot,
): Promise<OrchestratorResult> {
  const totals: { read?: () => TokenUsage } = {};
  try {
    return await runOrchestration(
      taskId,
      taskDescription,
      config,
      toolNames,
      snapshot,
      (read) => {
        totals.read = read;
      },
    );
  } catch (err) {
    throw withCountedSpend(err, totals.read?.());
  }
}

/** The loop of `orchestrate`; `countSpend` registers the reader of its running totals. */
async function runOrchestration(
  taskId: string,
  taskDescription: string,
  config: Partial<OrchestratorConfig> | undefined,
  toolNames: string[] | undefined,
  snapshot: PrometheusSnapshot | undefined,
  countSpend: (read: () => TokenUsage) => void,
): Promise<OrchestratorResult> {
  const cfg = defaultConfig(config);
  const trace = createTrace();
  const budget = new IterationBudget(cfg.maxIterations);

  // Per-task model tiering: every Prometheus call (plan/execute/replan/reflect)
  // for this task runs on the same model class — Opus for genuinely complex
  // work, Sonnet for confidently-simple tasks — instead of the old always-Opus.
  // Assessed once from the task description (keyword-driven, so the nanoclaw
  // [ENVIRONMENT] note appended to coding prompts doesn't skew it). Kill switch:
  // PROMETHEUS_ECONOMY_MODEL=false forces Opus everywhere (pre-tiering behavior).
  const useOpus = resolveUseOpus(taskDescription);
  log.info(
    `[orchestrator] Task ${taskId}: model tier = ${useOpus ? "Opus (complex)" : "Sonnet (simple)"}`,
  );

  let replanCount = 0;
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheCreationTokens = 0;
  // 2026-05-10 cutover round-2 C1: surface SDK-reported model so dispatcher
  // attributes Opus/Haiku in cost_ledger correctly. Last-write-wins across
  // execute/replan/reflect cycles.
  let totalActualModel: string | undefined;
  // SDK-reported cost summed across plan + executeGraph + replan + reflect.
  // Surfaced as OrchestratorResult.tokenUsage.actualCostUsd so heavy/swarm
  // runners write real cost into cost_ledger instead of $0 (the
  // calculateCost() fallback returns $0 for Claude models).
  let totalActualCostUsd: number | undefined;
  // Read live when a throw leaves `orchestrate` (resumed totals included).
  countSpend(() => ({
    promptTokens: totalPromptTokens,
    completionTokens: totalCompletionTokens,
    cacheReadTokens: totalCacheReadTokens,
    cacheCreationTokens: totalCacheCreationTokens,
    actualModel: totalActualModel,
    actualCostUsd: totalActualCostUsd,
  }));
  // Autoreason Phase 1: k=2 stability rule for soft replan signals.
  // Counter increments on each consecutive soft vote from checkReplan; the
  // replan only fires when the counter reaches 2. Any iteration with no
  // vote (or a hard vote that routes around this) resets to 0. Prevents
  // replan thrashing on transient single-pass metric blips.
  let consecutiveSoftReplanVotes = 0;

  // Global timeout — abort the entire orchestration
  const timeoutController = new AbortController();
  const globalTimer = setTimeout(
    () => timeoutController.abort(),
    cfg.timeoutMs,
  );

  let graph: GoalGraph;
  let executionResults: ExecutionResult;

  if (snapshot) {
    // --- RESUME PATH: restore state from snapshot ---
    graph = restoreGraphFromSnapshot(snapshot);
    replanCount = snapshot.executionState.replanCount;
    totalPromptTokens = snapshot.executionState.tokenUsage.promptTokens;
    totalCacheReadTokens =
      snapshot.executionState.tokenUsage.cacheReadTokens ?? 0;
    totalCacheCreationTokens =
      snapshot.executionState.tokenUsage.cacheCreationTokens ?? 0;
    totalCompletionTokens =
      snapshot.executionState.tokenUsage.completionTokens;
    executionResults = replayResumedState(
      taskId,
      snapshot,
      graph,
      budget,
      trace,
    );
  } else {
    // --- PLAN ---
    emitProgress(taskId, Phase.PLAN, 10, "Planning task decomposition");
    traceRecord(trace, "phase_start", { phase: Phase.PLAN });

    // Phase 4.3 (usability plan): retry ONCE when the planner returns
    // unparseable JSON — a malformed planning response is stochastic, and
    // "Planning failed: LLM returned unparseable JSON" delivered on the
    // first bad parse wasted the whole task. Any other planning error
    // (and a second bad parse) still fails immediately.
    // A failed attempt's paid reply is held here and booked once: with the
    // successful attempt's usage, or on the planning failure the task throws.
    let failedPlanSpend: TokenUsage | undefined;
    for (let planAttempt = 1; ; planAttempt++) {
      try {
        const { graph: g, usage } = await plan(taskDescription, useOpus);
        graph = g;
        const planUsage = sumSpend(failedPlanSpend, usage);
        totalPromptTokens += planUsage.promptTokens;
        totalCompletionTokens += planUsage.completionTokens;
        totalCacheReadTokens += planUsage.cacheReadTokens ?? 0;
        totalCacheCreationTokens += planUsage.cacheCreationTokens ?? 0;
        if (planUsage.actualCostUsd !== undefined) {
          totalActualCostUsd =
            (totalActualCostUsd ?? 0) + planUsage.actualCostUsd;
        }
        break;
      } catch (err) {
        const spent = (err as Partial<PlanningSpend> | null)?.planningUsage;
        if (spent) failedPlanSpend = sumSpend(failedPlanSpend, spent);
        if (planAttempt === 1 && /unparseable JSON/i.test(errMsg(err))) {
          traceRecord(trace, "phase_error", {
            phase: Phase.PLAN,
            error: String(err),
            retrying: true,
          });
          console.warn(
            `[orchestrator] Task ${taskId}: planner returned unparseable JSON — retrying once`,
          );
          continue;
        }
        traceRecord(trace, "phase_error", {
          phase: Phase.PLAN,
          error: String(err),
        });
        const failure = new Error(`Planning failed: ${errMsg(err)}`);
        if (!failedPlanSpend) throw failure;
        const spend: PlanningSpend = { planningUsage: failedPlanSpend };
        throw Object.assign(failure, spend);
      }
    }

    recordPlan(taskId, graph, trace);

    executionResults = {
      goalResults: {},
      summary: graph.summary(),
      totalToolCalls: 0,
      totalToolNames: [],
      totalToolFailures: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };
  }

  const gradePlan = registerGradeSpecs(taskId, graph, taskDescription);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    emitProgress(taskId, Phase.EXECUTE, 30, "Executing goals");
    traceRecord(trace, "phase_start", { phase: Phase.EXECUTE });

    // Check for global timeout before execution
    if (timeoutController.signal.aborted) {
      console.warn(`[orchestrator] Task ${taskId}: global timeout reached`);
      break;
    }

    const newExecResults = await executeGraph(
      graph,
      toolNames,
      budget,
      cfg.goalTimeoutMs,
      timeoutController.signal,
      useOpus,
      // Goal legs emit per-tool trace rows (queue 3p readout 2026-10-23).
      { taskId, runId: cfg.runId },
    );
    // Merge: keep prior snapshot results + add newly executed results
    executionResults = {
      ...newExecResults,
      goalResults: {
        ...executionResults.goalResults,
        ...newExecResults.goalResults,
      },
    };
    trace.totalToolCalls += newExecResults.totalToolCalls;
    trace.totalToolFailures += newExecResults.totalToolFailures;
    totalPromptTokens += executionResults.tokenUsage.promptTokens;
    totalCompletionTokens += executionResults.tokenUsage.completionTokens;
    totalCacheReadTokens += executionResults.tokenUsage.cacheReadTokens ?? 0;
    totalCacheCreationTokens +=
      executionResults.tokenUsage.cacheCreationTokens ?? 0;
    if (executionResults.tokenUsage.actualModel) {
      totalActualModel = executionResults.tokenUsage.actualModel;
    }
    if (executionResults.tokenUsage.actualCostUsd !== undefined) {
      totalActualCostUsd =
        (totalActualCostUsd ?? 0) + executionResults.tokenUsage.actualCostUsd;
    }

    await recordPassRecords(taskId, executionResults);

    reportPassEnd(taskId, graph, trace);

    // Check replan triggers. Soft votes are gated by the k=2 stability
    // rule: require two consecutive votes before firing a replan. Hard
    // votes (dead-end states) fire immediately.
    const vote = checkReplan(graph, trace, executionResults, cfg);

    if (!vote) {
      consecutiveSoftReplanVotes = 0;
      break;
    }

    // Soft votes: defer the first one, act on the second.
    if (vote.severity === "soft") {
      consecutiveSoftReplanVotes++;
      if (consecutiveSoftReplanVotes < 2) {
        // k=2 defer: skip this replan, give the current plan another
        // execution pass. If the metric washes out (transient), the next
        // iteration will reset the counter and exit normally.
        const workRemains = recordDeferredVote(
          taskId,
          trace,
          vote,
          consecutiveSoftReplanVotes,
          executionResults,
        );
        if (!workRemains) {
          // Nothing left to re-execute — the deferred vote can't be
          // resolved by another pass. Exit cleanly.
          break;
        }
        continue;
      }
      // counter >= 2: act on the vote
      consecutiveSoftReplanVotes = 0;
    }

    if (replanCount < cfg.maxReplans) {
      replanCount++;
      announceReplan(taskId, trace, vote, replanCount, cfg);

      try {
        const { graph: rg, usage: replanUsage } = await replan(
          taskDescription,
          graph,
          vote.reason,
          useOpus,
        );
        graph = rg;
        resyncGradeSpecs(
          taskId,
          gradePlan,
          graph,
          taskDescription,
          replanCount,
        );
        totalPromptTokens += replanUsage.promptTokens;
        totalCompletionTokens += replanUsage.completionTokens;
        totalCacheReadTokens += replanUsage.cacheReadTokens ?? 0;
        totalCacheCreationTokens += replanUsage.cacheCreationTokens ?? 0;
        if (replanUsage.actualCostUsd !== undefined) {
          totalActualCostUsd =
            (totalActualCostUsd ?? 0) + replanUsage.actualCostUsd;
        }
      } catch (err) {
        // A replan reply that did not parse was still paid for: book it.
        const spent = (err as Partial<PlanningSpend> | null)?.planningUsage;
        if (spent) {
          totalPromptTokens += spent.promptTokens;
          totalCompletionTokens += spent.completionTokens;
          totalCacheReadTokens += spent.cacheReadTokens ?? 0;
          totalCacheCreationTokens += spent.cacheCreationTokens ?? 0;
          if (spent.actualCostUsd !== undefined) {
            totalActualCostUsd =
              (totalActualCostUsd ?? 0) + spent.actualCostUsd;
          }
        }
        console.warn(`[orchestrator] Replan failed: ${errMsg(err)}`);
        break;
      }
      continue;
    }
    break;
  }

  // --- SNAPSHOT on early exit ---
  const { postExecSummary, exitReason, unfinishedGoals } = classifyExit(
    graph,
    timeoutController,
    budget,
  );
  if (exitReason) {
    surrenderUnfinishedGoals(taskId, gradePlan, unfinishedGoals, exitReason);
    await saveExitSnapshot({
      taskId,
      graph,
      executionResults,
      budget,
      replanCount,
      totalPromptTokens,
      totalCompletionTokens,
      totalCacheReadTokens,
      totalCacheCreationTokens,
      trace,
      taskDescription,
      toolNames,
      config,
      exitReason,
      postExecSummary,
    });
  }

  // --- REFLECT ---
  emitProgress(taskId, Phase.REFLECT, 85, "Reflecting on execution");
  traceRecord(trace, "phase_start", { phase: Phase.REFLECT });

  const { result: reflection, usage: reflectUsage } = await reflect(
    taskDescription,
    graph,
    executionResults,
    taskId,
    useOpus,
  );
  totalPromptTokens += reflectUsage.promptTokens;
  totalCompletionTokens += reflectUsage.completionTokens;
  totalCacheReadTokens += reflectUsage.cacheReadTokens ?? 0;
  totalCacheCreationTokens += reflectUsage.cacheCreationTokens ?? 0;
  if (reflectUsage.actualCostUsd !== undefined) {
    totalActualCostUsd =
      (totalActualCostUsd ?? 0) + reflectUsage.actualCostUsd;
  }

  traceRecord(trace, "phase_end", {
    phase: Phase.REFLECT,
    success: reflection.success,
    score: reflection.score,
  });

  await recordDrift(taskDescription, reflection, trace);

  trace.endTime = Date.now();
  clearTimeout(globalTimer);
  emitProgress(taskId, Phase.REFLECT, 100, "Complete");

  await clearResumedSnapshot(snapshot);

  const completedWithConcerns = isCompletedWithConcerns(
    graph,
    reflection,
    exitReason,
  );

  log.info(
    `[orchestrator] Task ${taskId}: complete — success=${reflection.success} score=${reflection.score.toFixed(2)} tokens=${totalPromptTokens + totalCompletionTokens} iterations=${budget.consumed}` +
      (exitReason
        ? ` (${exitReason}: ${unfinishedGoals.join(", ")} unfinished)`
        : "") +
      (completedWithConcerns ? " (finished goals completed → concerns)" : ""),
  );

  return {
    success: reflection.success,
    completedWithConcerns,
    ...(exitReason && { exitReason, unfinishedGoals }),
    goalGraph: graph.toJSON(),
    executionResults,
    reflection,
    trace: trace.events,
    traceId: trace.traceId,
    durationMs: trace.endTime - trace.startTime,
    tokenUsage: {
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      ...(totalCacheReadTokens > 0 && {
        cacheReadTokens: totalCacheReadTokens,
      }),
      ...(totalCacheCreationTokens > 0 && {
        cacheCreationTokens: totalCacheCreationTokens,
      }),
      ...(totalActualModel !== undefined && {
        actualModel: totalActualModel,
      }),
      ...(totalActualCostUsd !== undefined && {
        actualCostUsd: totalActualCostUsd,
      }),
    },
    iterationsUsed: budget.consumed,
  };
}

// ---------------------------------------------------------------------------
// Steps of the run
// ---------------------------------------------------------------------------

/** The snapshot's goal graph, with goals interrupted mid-execution set back to pending. */
function restoreGraphFromSnapshot(snapshot: PrometheusSnapshot): GoalGraph {
  const graph = GoalGraph.fromJSON(snapshot.goalGraph);
  // Reset any IN_PROGRESS goals to PENDING (they were interrupted mid-execution)
  for (const goal of graph.getAll()) {
    if (goal.status === GoalStatus.IN_PROGRESS) {
      graph.updateStatus(goal.id, GoalStatus.PENDING);
    }
  }
  return graph;
}

/** Replays a snapshot's consumed budget and trace, seeds its prior results and announces the resume. */
function replayResumedState(
  taskId: string,
  snapshot: PrometheusSnapshot,
  graph: GoalGraph,
  budget: IterationBudget,
  trace: RunTrace,
): ExecutionResult {
  for (let i = 0; i < snapshot.executionState.budgetConsumed; i++) {
    budget.consume();
  }
  trace.events.push(
    ...(snapshot.executionState.traceEvents as Array<
      Record<string, unknown> & { type: string; timestamp: number }
    >),
  );
  const executionResults: ExecutionResult = {
    goalResults: snapshot.goalResults,
    summary: graph.summary(),
    totalToolCalls: 0,
    totalToolNames: [],
    totalToolFailures: 0,
    tokenUsage: { promptTokens: 0, completionTokens: 0 },
    toolRepairs: [],
  };
  traceRecord(trace, "resumed_from_snapshot", {
    taskId: snapshot.taskId,
    priorGoals: Object.keys(snapshot.goalResults).length,
  });
  log.info(
    `[orchestrator] Task ${taskId}: resumed from snapshot (${Object.keys(snapshot.goalResults).length} prior results, budget ${budget.remaining} remaining)`,
  );
  emitProgress(taskId, Phase.EXECUTE, 30, "Resuming from snapshot");
  return executionResults;
}

/** Records the finished plan (trace, progress, log) and declares its runnable gates in the ledger. */
function recordPlan(taskId: string, graph: GoalGraph, trace: RunTrace): void {
  traceRecord(trace, "phase_end", {
    phase: Phase.PLAN,
    goalCount: graph.size,
  });
  emitProgress(taskId, Phase.PLAN, 25, `Planned ${graph.size} goals`);
  log.info(`[orchestrator] Task ${taskId}: planned ${graph.size} goals`);

  // V8.4: runnable completion criteria the planner emitted become the
  // task's ledger (source "plan") BEFORE execution starts; the dispatcher's
  // consumer runs them at completion. Additions only, never blocking.
  try {
    const planGates = graph
      .getAll()
      .flatMap((g) => gateSpecsFromGoal(g.id, g.metadata));
    if (planGates.length > 0) {
      const n = declareGates(taskId, planGates, "plan");
      log.info(
        `[orchestrator] Task ${taskId}: declared ${n} plan gate(s) in the ledger`,
      );
    }
  } catch (err) {
    console.warn(
      `[orchestrator] Task ${taskId}: plan gates not declared: ${errMsg(err)}`,
    );
  }
}

/** Registers the plan's prose criteria as grade specs; returns the spec plan the replan and early exit reuse. */
function registerGradeSpecs(
  taskId: string,
  graph: GoalGraph,
  taskDescription: string,
): GradeSpecPlan {
  // V9 W1: the prose criteria (no runnable check) become grade specs for
  // the completion grader — registry (shadow) or GR-* rows (enforce);
  // TASK_GATES_GRADER=off (default) ⇒ no-op. Never blocks planning. Runs
  // for a resumed plan too (the shadow registry does not survive a
  // restart); a replan re-syncs and the early exit withdraws (in surrenderUnfinishedGoals).
  const gradePlan = newGradeSpecPlan();
  {
    const r = syncGradeSpecs(
      taskId,
      gradePlan,
      graph.getAll(),
      taskDescription,
    );
    if (r.registered > 0) {
      log.info(
        `[orchestrator] Task ${taskId}: ${r.registered} grade spec(s) registered`,
      );
    }
  }
  return gradePlan;
}

/** Records a pass's tool repairs to scope telemetry and its research provenance (both best-effort). */
async function recordPassRecords(
  taskId: string,
  executionResults: ExecutionResult,
): Promise<void> {
  // Record tool repairs to scope telemetry (non-fatal)
  if (executionResults.toolRepairs.length > 0) {
    try {
      const { recordToolRepairs } =
        await import("../intelligence/scope-telemetry.js");
      recordToolRepairs(taskId, executionResults.toolRepairs);
    } catch {
      /* telemetry should never block execution */
    }
  }

  // Record research provenance to database (non-fatal, S5c)
  if (
    executionResults.provenanceRecords &&
    executionResults.provenanceRecords.length > 0
  ) {
    try {
      const { insertProvenance } = await import("../db/provenance.js");
      insertProvenance(
        executionResults.provenanceRecords.map((r) => ({
          task_id: taskId,
          goal_id: r.goalId,
          tool_name: r.tool_name,
          url: r.url,
          query: r.query,
          status: r.status,
          content_hash: null,
          snippet: r.snippet,
        })),
      );
    } catch {
      /* provenance should never block execution */
    }
  }
}

/** Ends an execution pass: the phase-end trace row, the progress label and the summary log line. */
function reportPassEnd(
  taskId: string,
  graph: GoalGraph,
  trace: RunTrace,
): void {
  traceRecord(trace, "phase_end", {
    phase: Phase.EXECUTE,
    summary: graph.summary(),
  });

  const summary = graph.summary();
  // Progress label: count + last completed goal description (git-commit-subject style)
  // Pattern from Claude Code's ToolUseSummary: short, past-tense, names the thing.
  const lastCompleted = graph
    .getAll()
    .filter((g) => g.status === "completed")
    .pop();
  const progressLabel = lastCompleted
    ? `${summary.completed}/${summary.total} — ${lastCompleted.description.slice(0, 50)}`
    : `${summary.completed}/${summary.total} completed, ${summary.failed} failed`;
  emitProgress(taskId, Phase.EXECUTE, 70, progressLabel);

  console.log(
    `[orchestrator] Task ${taskId}: execution done — ${JSON.stringify(summary)}`,
  );
}

/** Records a deferred soft replan vote; returns whether the last pass left work for another pass. */
function recordDeferredVote(
  taskId: string,
  trace: RunTrace,
  vote: ReplanVote,
  consecutiveSoftReplanVotes: number,
  executionResults: ExecutionResult,
): boolean {
  // Use executionResults.summary (the LAST execution's view) rather
  // than graph.summary() so deferral is gated on what the most
  // recent pass actually reported as remaining work.
  const summary = executionResults.summary;
  const workRemains =
    summary.pending > 0 ||
    summary.in_progress > 0 ||
    summary.blocked > 0;
  traceRecord(trace, "replan_deferred", {
    reason: vote.reason,
    votes: consecutiveSoftReplanVotes,
    workRemains,
  });
  console.log(
    `[orchestrator] Task ${taskId}: soft replan vote deferred (k=2 stability) — ${vote.reason}`,
  );
  return workRemains;
}

/** Announces a replan attempt: the trace row, the progress event and the log line. */
function announceReplan(
  taskId: string,
  trace: RunTrace,
  vote: ReplanVote,
  replanCount: number,
  cfg: OrchestratorConfig,
): void {
  traceRecord(trace, "replan", {
    reason: vote.reason,
    severity: vote.severity,
    attempt: replanCount,
  });
  emitProgress(
    taskId,
    Phase.PLAN,
    30,
    `Replanning (${replanCount}/${cfg.maxReplans}): ${vote.reason}`,
  );

  console.log(
    `[orchestrator] Task ${taskId}: replanning (${replanCount}/${cfg.maxReplans}, ${vote.severity}): ${vote.reason}`,
  );
}

/** Re-syncs the grade specs with a replanned graph. */
function resyncGradeSpecs(
  taskId: string,
  gradePlan: GradeSpecPlan,
  graph: GoalGraph,
  taskDescription: string,
  replanCount: number,
): void {
  // V9 W1: removed / rewritten goals' grade specs are withdrawn,
  // new goals' criteria registered under fresh ids (never graded
  // against a goal the plan no longer has).
  const gs = syncGradeSpecs(
    taskId,
    gradePlan,
    graph.getAll(),
    taskDescription,
    { reason: `goal removed or rewritten by replan ${replanCount}` },
  );
  if (gs.registered > 0 || gs.withdrawn > 0) {
    log.info(
      `[orchestrator] Task ${taskId}: replan ${replanCount} grade specs +${gs.registered} / -${gs.withdrawn}`,
    );
  }
}

/** Why a run left goals unfinished. */
type ExitReason = "timeout" | "budget_exhausted" | "aborted";

/** Why the loop left work unfinished (timeout, budget, other) and which goals; no reason when none are left. */
function classifyExit(
  graph: GoalGraph,
  timeoutController: AbortController,
  budget: IterationBudget,
) {
  const postExecSummary = graph.summary();
  // "aborted" = the loop left for another reason (replan threw, deferred
  // vote with nothing to re-run) — not a budget event; the label is
  // load-bearing now (heavy-runner turns it into the error / concern).
  const exitReason: ExitReason | undefined =
    postExecSummary.pending > 0 || postExecSummary.in_progress > 0
      ? timeoutController.signal.aborted
        ? "timeout"
        : budget.remaining <= 0
          ? "budget_exhausted"
          : "aborted"
      : undefined;
  const unfinishedGoals = exitReason
    ? graph
        .getAll()
        .filter(
          (g) =>
            g.status === GoalStatus.PENDING ||
            g.status === GoalStatus.IN_PROGRESS,
        )
        .map((g) => g.id)
    : [];
  return { postExecSummary, exitReason, unfinishedGoals };
}

/** Abandons the plan gates and withdraws the grade specs of goals an early exit left unfinished. */
function surrenderUnfinishedGoals(
  taskId: string,
  gradePlan: GradeSpecPlan,
  unfinishedGoals: string[],
  exitReason: ExitReason,
): void {
  // Surrender the plan gates of goals that never ran: left pending they
  // FAIL at completion and again at the parent's re-verify, demoting a
  // promoted partial for work that was never attempted (qa R2 #4).
  try {
    const n = abandonPlanGatesForGoals(
      taskId,
      unfinishedGoals,
      `goal unfinished — orchestrator ${exitReason}`,
    );
    if (n > 0) {
      log.info(
        `[orchestrator] Task ${taskId}: abandoned ${n} plan gate(s) of unfinished goals (${exitReason})`,
      );
    }
  } catch (err) {
    console.warn(
      `[orchestrator] Task ${taskId}: plan gates of unfinished goals not abandoned: ${errMsg(err)}`,
    );
  }
  // V9 W1: the same goals' grade specs are withdrawn, not graded `failed`
  // for work that never ran. Never throws.
  const gw = withdrawGradeSpecsForGoals(
    taskId,
    gradePlan,
    unfinishedGoals,
    `goal unfinished — orchestrator ${exitReason}`,
  );
  if (gw > 0) {
    log.info(
      `[orchestrator] Task ${taskId}: withdrew ${gw} grade spec(s) of unfinished goals (${exitReason})`,
    );
  }
}

/** The run state an early-exit snapshot is saved from, as the run holds it at the exit. */
interface ExitSnapshotState {
  taskId: string;
  graph: GoalGraph;
  executionResults: ExecutionResult;
  budget: IterationBudget;
  replanCount: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  trace: RunTrace;
  taskDescription: string;
  toolNames: string[] | undefined;
  config: Partial<OrchestratorConfig> | undefined;
  exitReason: ExitReason;
  postExecSummary: Record<string, number>;
}

/** Saves the resumable snapshot of an early exit and traces the save (best-effort). */
async function saveExitSnapshot({
  taskId,
  graph,
  executionResults,
  budget,
  replanCount,
  totalPromptTokens,
  totalCompletionTokens,
  totalCacheReadTokens,
  totalCacheCreationTokens,
  trace,
  taskDescription,
  toolNames,
  config,
  exitReason,
  postExecSummary,
}: ExitSnapshotState): Promise<void> {
  try {
    const { saveSnapshot } = await import("./snapshot.js");
    saveSnapshot({
      taskId,
      goalGraph: graph.toJSON(),
      goalResults: executionResults.goalResults,
      executionState: {
        budgetConsumed: budget.consumed,
        replanCount,
        tokenUsage: {
          promptTokens: totalPromptTokens,
          completionTokens: totalCompletionTokens,
          ...(totalCacheReadTokens > 0 && {
            cacheReadTokens: totalCacheReadTokens,
          }),
          ...(totalCacheCreationTokens > 0 && {
            cacheCreationTokens: totalCacheCreationTokens,
          }),
        },
        traceEvents: trace.events,
      },
      taskDescription,
      toolNames: toolNames ?? null,
      config: config ?? null,
      exitReason,
      createdAt: new Date().toISOString(),
    });
    traceRecord(trace, "snapshot_saved", {
      exitReason,
      pending: postExecSummary.pending,
    });
  } catch (err) {
    console.warn(`[orchestrator] Failed to save snapshot: ${errMsg(err)}`);
  }
}

/** Records the reflection score against the task type's rolling baseline and traces a drift (best-effort). */
async function recordDrift(
  taskDescription: string,
  reflection: ReflectionResult,
  trace: RunTrace,
): Promise<void> {
  // H2 Layer 5: Drift detection — post-reflection, zero execution latency
  try {
    const { checkAndRecordDrift, pruneBaselines } =
      await import("./drift.js");
    const taskType =
      taskDescription.match(/^\[([^\]]+)\]/)?.[1]?.toLowerCase() ??
      taskDescription
        .split(/\s+/)
        .slice(0, 3)
        .join(" ")
        .toLowerCase()
        .slice(0, 50);
    const drift = checkAndRecordDrift(taskType, reflection.score);
    if (drift.drifting) {
      console.warn(
        `[orchestrator] DRIFT ALERT: "${taskType}" score ${drift.currentScore.toFixed(2)} ` +
          `< avg ${drift.rollingAvg.toFixed(2)} - 1σ (${drift.stdDev.toFixed(2)})`,
      );
      traceRecord(trace, "drift_alert", {
        taskType,
        currentScore: drift.currentScore,
        rollingAvg: drift.rollingAvg,
      });
    }
    pruneBaselines(taskType);
  } catch {
    // Drift detection is best-effort
  }
}

/** Clears the snapshot a completed run resumed from, if any (best-effort). */
async function clearResumedSnapshot(
  snapshot: PrometheusSnapshot | undefined,
): Promise<void> {
  // Clear snapshot on successful completion (if we resumed from one)
  if (snapshot) {
    try {
      const { clearSnapshot } = await import("./snapshot.js");
      clearSnapshot(snapshot.taskId);
    } catch {
      /* best-effort */
    }
  }
}

/** Whether a run that missed the success gate still delivered: every finished goal completed (with a floor on an early exit). */
function isCompletedWithConcerns(
  graph: GoalGraph,
  reflection: ReflectionResult,
  exitReason: ExitReason | undefined,
): boolean {
  // Grading-vs-execution split: when every goal that finished completed
  // (none failed or blocked) but reflection scored below the success gate
  // (best-effort discount, convergence penalty), the deliverable exists —
  // flag it so the runner promotes to DONE_WITH_CONCERNS instead of
  // discarding the answer as "failed". Covers the early-exit shape too
  // (`exitReason`: the remaining goals ran out of time/budget, none
  // failed) — with a floor: at least half the goals completed. A 1-of-8
  // partial is not a deliverable, and the swarm maps the child's
  // completed_with_concerns to a COMPLETED goal (qa R2 #3).
  const finalSummary = graph.summary();
  const completedWithConcerns =
    !reflection.success &&
    finalSummary.total > 0 &&
    finalSummary.completed > 0 &&
    finalSummary.failed === 0 &&
    finalSummary.blocked === 0 &&
    (finalSummary.completed === finalSummary.total ||
      (exitReason !== undefined &&
        finalSummary.completed * 2 >= finalSummary.total));
  return completedWithConcerns;
}

// ---------------------------------------------------------------------------
// Trace helpers
// ---------------------------------------------------------------------------

function createTrace(): RunTrace {
  return {
    traceId: randomUUID(),
    events: [],
    startTime: Date.now(),
    endTime: null,
    totalToolCalls: 0,
    totalToolFailures: 0,
  };
}

function traceRecord(
  trace: RunTrace,
  type: string,
  data: Record<string, unknown> = {},
): void {
  trace.events.push({ type, timestamp: Date.now(), ...data });
}

/**
 * `b` added to `a` field by field (`a` absent ⇒ `b` unchanged). Cache fields
 * and cost appear only when a side carries them; the model is `b`'s, else `a`'s.
 */
function sumSpend(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (!a) return b;
  const cacheRead =
    a.cacheReadTokens === undefined && b.cacheReadTokens === undefined
      ? undefined
      : (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const cacheCreation =
    a.cacheCreationTokens === undefined && b.cacheCreationTokens === undefined
      ? undefined
      : (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0);
  const cost =
    a.actualCostUsd === undefined && b.actualCostUsd === undefined
      ? undefined
      : (a.actualCostUsd ?? 0) + (b.actualCostUsd ?? 0);
  const model = b.actualModel ?? a.actualModel;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(cacheRead !== undefined && { cacheReadTokens: cacheRead }),
    ...(cacheCreation !== undefined && { cacheCreationTokens: cacheCreation }),
    ...(model !== undefined && { actualModel: model }),
    ...(cost !== undefined && { actualCostUsd: cost }),
  };
}

/**
 * `err` with the running totals attached as its `planningUsage`, for the
 * runner's catch to book. A spend the error already carries is not in the
 * totals (the planning failure holds its attempts apart; the replan catch
 * books its spend and does not rethrow), so the two are summed. Zero totals
 * add nothing; with nothing to carry the error stays as it is. A non-object
 * throw cannot carry a field and is returned unchanged; `Reflect.set` on a
 * frozen error fails without throwing, so the original failure always goes on.
 */
function withCountedSpend(
  err: unknown,
  totals: TokenUsage | undefined,
): unknown {
  if (typeof err !== "object" || err === null) return err;
  const counted = totals && spendCounted(totals);
  const carried = (err as Partial<PlanningSpend>).planningUsage;
  const spend = carried ? sumSpend(counted, carried) : counted;
  if (spend) Reflect.set(err, "planningUsage", spend);
  return err;
}

/** The running totals in the result's `tokenUsage` shape; `undefined` when nothing was counted. */
function spendCounted(t: TokenUsage): TokenUsage | undefined {
  const cacheRead = t.cacheReadTokens ?? 0;
  const cacheCreation = t.cacheCreationTokens ?? 0;
  const tokens = t.promptTokens + t.completionTokens + cacheRead + cacheCreation;
  if (tokens === 0 && t.actualCostUsd === undefined) return undefined;
  return {
    promptTokens: t.promptTokens,
    completionTokens: t.completionTokens,
    ...(cacheRead > 0 && { cacheReadTokens: cacheRead }),
    ...(cacheCreation > 0 && { cacheCreationTokens: cacheCreation }),
    ...(t.actualModel !== undefined && { actualModel: t.actualModel }),
    ...(t.actualCostUsd !== undefined && { actualCostUsd: t.actualCostUsd }),
  };
}

// ---------------------------------------------------------------------------
// Replan check
// ---------------------------------------------------------------------------

/**
 * Replan vote from checkReplan.
 *
 * severity:
 *  - "soft": cumulative metric (tool failure rate, tool-calls-per-goal) that
 *    can wash out with another execution pass. Gated by k=2 stability rule
 *    in the orchestrator loop — requires two consecutive votes before a
 *    replan fires. Rationale: autoreason paper Table 23 shows k=1
 *    termination is premature on 94% of runs; a single-pass metric blip is
 *    often transient. Mirrored here for replan triggers, which are the same
 *    class of decision.
 *  - "hard": dead-end state (all goals blocked with no ready alternatives).
 *    Another execution pass literally has nothing to run, so there's no
 *    point deferring — replan immediately.
 */
interface ReplanVote {
  reason: string;
  severity: "soft" | "hard";
}

function checkReplan(
  graph: GoalGraph,
  trace: RunTrace,
  execResults: ExecutionResult,
  config: OrchestratorConfig,
): ReplanVote | null {
  // Timed-out goal (hard, checked first — most specific): re-running an
  // oversized goal whole times out again; the replanner must SPLIT it. This
  // vote is the only path that puts a timeout in the replan reason — the
  // replanner's "goal TIMED OUT → split" row is unreachable without it
  // (qa-audit C1, 2026-07-27). Scoped to goals still FAILED in the graph so
  // a replan that already rebuilt the goal doesn't re-vote on stale results.
  for (const goal of graph.getByStatus(GoalStatus.FAILED)) {
    const err = execResults.goalResults[goal.id]?.error;
    if (err && /timed out after \d+ms/.test(err)) {
      return {
        reason: `${err} — the goal did not fit its execution round; split it into smaller batch goals`,
        severity: "hard",
      };
    }
  }

  // Tool failure rate threshold (soft — can improve with another pass)
  if (trace.totalToolCalls > 0) {
    const rate = trace.totalToolFailures / trace.totalToolCalls;
    if (rate > config.replanThresholds.toolFailureRate) {
      return {
        reason:
          `Tool failure rate ${(rate * 100).toFixed(0)}% exceeds ` +
          `${(config.replanThresholds.toolFailureRate * 100).toFixed(0)}% threshold`,
        severity: "soft",
      };
    }
  }

  // Convergence check: too many tool calls relative to goals — possible looping
  // (soft — also cumulative)
  if (config.replanThresholds.toolCallsPerGoal > 0 && graph.size > 0) {
    const ratio = trace.totalToolCalls / graph.size;
    if (ratio > config.replanThresholds.toolCallsPerGoal) {
      return {
        reason:
          `Tool call ratio ${ratio.toFixed(1)}/goal exceeds ` +
          `${config.replanThresholds.toolCallsPerGoal} threshold — possible looping`,
        severity: "soft",
      };
    }
  }

  // Blocked goals with no ready alternatives (hard — nothing can run)
  if (config.replanThresholds.goalBlocked) {
    const blocked = graph.getBlocked();
    const ready = graph.getReady();
    const summary = graph.summary();
    const allDone = summary.completed + summary.failed === summary.total;
    if (blocked.length > 0 && ready.length === 0 && !allDone) {
      return {
        reason: `Goals blocked with no ready alternatives: ${blocked.map((g) => g.id).join(", ")}`,
        severity: "hard",
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Progress events (best-effort)
// ---------------------------------------------------------------------------

function emitProgress(
  taskId: string,
  phase: Phase,
  progress: number,
  message: string,
): void {
  try {
    // emitEvent, not the EventEmitter facade: `subscribe()` handlers (the
    // stuck-watchdog liveness stamp in reactions/manager.ts) only see events
    // that go through broadcast — `eventBus.emit` never reached them (qa R2 #1).
    getEventBus().emitEvent("task.progress", {
      task_id: taskId,
      agent_id: "heavy",
      progress,
      phase,
      message,
    });
  } catch {
    // Progress emission is best-effort — don't crash the orchestrator
  }
}
