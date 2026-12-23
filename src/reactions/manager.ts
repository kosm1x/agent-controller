/**
 * ReactionManager — automated response to task failures.
 *
 * Subscribes to the event bus for task.failed events, evaluates reaction rules,
 * and executes responses: retry, adjusted retry, escalation, or suppression.
 * Also polls for stuck tasks (running >15 min with no progress).
 */

import type Database from "better-sqlite3";
import { getEventBus } from "../lib/event-bus.js";
import { endHungRun, getTask, submitTask } from "../dispatch/dispatcher.js";
import { getRouter } from "../messaging/index.js";
import { watchScheduleRetry } from "../rituals/dynamic.js";
import { toolRegistry } from "../tools/registry.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { getLatestGoalSnapshot } from "../db/reflector-gap.js";
import type { Subscription } from "../lib/events/types.js";
import type { AgentType } from "../runners/types.js";
import type {
  ReactionContext,
  ReactionDecision,
  ReactionRule,
} from "./types.js";
import { DEFAULT_RULES, evaluateRules } from "./rules.js";
import {
  ensureReactionsTable,
  recordReaction,
  countReactionChainLength,
  countRecentClassificationFailures,
  updateReactionStatus,
  getLatestReaction,
} from "./store.js";
import { errMsg } from "../lib/err-msg.js";
import { toIsoUtc } from "../lib/timezone.js";
import { createLogger } from "../lib/logger.js";
import { ranInContainer } from "../lib/v8-4/consumer.js";

const log = createLogger("manager");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STUCK_CHECK_INTERVAL_MS = 60_000; // 1 minute
const STUCK_THRESHOLD_MINUTES = 15;
const COOLDOWN_MS = 30_000; // 30 seconds between reactions for same task

/**
 * Parse `tasks.metadata` JSON for retry forwarding. Returns `{}` on null or
 * parse error, logging the parse failure at warn level so corrupted metadata
 * surfaces in journalctl (ritual retries that silently lose their
 * agentType/tools/ritualId would otherwise cascade right back to the failure
 * mode this forwarding exists to prevent — see commit `ef5b04e` follow-on).
 */
function parseTaskMeta(
  taskId: string,
  metadata: string | null,
): { tags?: string[]; tools?: string[]; ritualId?: string; threadId?: string } {
  if (!metadata) return {};
  try {
    return JSON.parse(metadata);
  } catch (err) {
    console.warn(
      `[reactions] task ${taskId} has malformed metadata, retry forwarding skipped: ${errMsg(err)}`,
    );
    return {};
  }
}

/**
 * Rituals and scheduled tasks submit `interactive: false`, which
 * `tasks.metadata` does not persist; their `ritualId` / "scheduled" tag does.
 * Without this a retry ran as interactive and got the chat-only DENUE
 * advisory (Pharma schedule retry, 2026-09-29).
 */
function isNonInteractiveMeta(meta: {
  tags?: string[];
  ritualId?: string;
}): boolean {
  return !!meta.ritualId || !!meta.tags?.includes("scheduled");
}

/** The tool names a task's records show, and whether a record could not be read. */
function recordedCalls(
  db: Database.Database,
  taskId: string,
): { names: Set<string>; unreadable: boolean } {
  const names = new Set<string>();
  let unreadable = false;
  try {
    const row = db
      .prepare(
        "SELECT tool_calls FROM runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(taskId) as { tool_calls: string | null } | undefined;
    const parsed: unknown = row?.tool_calls ? JSON.parse(row.tool_calls) : [];
    if (Array.isArray(parsed)) {
      for (const n of parsed) if (typeof n === "string") names.add(n);
    } else unreadable = true;
  } catch {
    unreadable = true; // the trace rows are still read
  }
  try {
    const rows = db
      .prepare(
        "SELECT DISTINCT tool FROM task_trace_events WHERE task_id = ? AND name = 'tool.called' AND tool IS NOT NULL",
      )
      .all(taskId) as { tool: string }[];
    for (const r of rows) names.add(r.tool);
  } catch {
    unreadable = true; // the run record alone gives the names
  }
  return { names, unreadable };
}

/** The first high-risk tool among the names, or null. */
function firstHighRisk(names: Set<string>): string | null {
  for (const n of names) {
    const bare = n.replace(/^mcp__jarvis__/, ""); // same as claude-sdk.ts
    if (toolRegistry.getEffectiveRiskTier(bare) === "high") return bare;
  }
  return null;
}

/**
 * First high-risk tool (gmail_send, tweet_post, …) the failed attempt already
 * called, or null. Reads the latest run's `tool_calls` (written on the
 * dispatcher's task.failed path) UNION the `tool.called` trace rows (written
 * per call by the in-process SDK loops of the fast runner and, since queue
 * 3p readout 2026-10-23, the in-process heavy runner's Prometheus goal legs,
 * so a watchdog-killed run whose `tool_calls` is still NULL is covered).
 * Heavy in-process failures (non-promoted result or orchestrate() throw)
 * return the run context's calls (a swarm sub-task: only its own), so a
 * heavy task's prior send is detected. Gaps (queue 3p readout 2026-10-23):
 * a containerized heavy run and any nanoclaw run (the worker writes its trace
 * rows to the container's own throwaway DB, and a worker that died or threw
 * sends no names back); swarm parents (their sub-tasks' calls live on the
 * sub-task rows); a2a (the remote agent's calls are invisible). A call that
 * failed counts as sent: fail toward not duplicating. No record → null
 * (retry as before).
 */
function highRiskCallOf(db: Database.Database, taskId: string): string | null {
  return firstHighRisk(recordedCalls(db, taskId).names);
}

/** Every task at or below a task: the task itself and all tasks spawned under it. */
const TASK_FAMILY = `WITH RECURSIVE family(task_id) AS (
  SELECT ?
  UNION
  SELECT t.task_id FROM tasks t JOIN family f ON t.parent_task_id = f.task_id
)`;

/**
 * What the run of a hung task, or of any task below it, may already have done: a short
 * description, or null when no high-risk call was found. A runner whose calls this process
 * cannot read counts as "may have acted", and so does a failed read of the family itself:
 * fail toward not repeating. Each task is read through recordedCalls: the latest run of the
 * task and the task's trace rows; a record that cannot be read or parsed counts as "may have
 * acted" too.
 */
function hungRunMayHaveActed(
  db: Database.Database,
  taskId: string,
): string | null {
  let family: string[];
  let runners: AgentType[];
  try {
    family = (
      db.prepare(`${TASK_FAMILY} SELECT task_id FROM family`).all(taskId) as {
        task_id: string;
      }[]
    ).map((r) => r.task_id);
    runners = (
      db
        .prepare(
          `${TASK_FAMILY} SELECT DISTINCT r.agent_type FROM runs r JOIN family f ON r.task_id = f.task_id`,
        )
        .all(taskId) as { agent_type: AgentType }[]
    ).map((r) => r.agent_type);
  } catch (err) {
    log.warn(
      `[reactions] hung task ${taskId}: its records could not be read: ${errMsg(err)}`,
    );
    return "its records could not be read";
  }
  const unreadable = runners.find(
    (type) => type === "a2a" || ranInContainer(type),
  );
  if (unreadable) return `a ${unreadable} run whose calls cannot be read`;
  let unreadableRecord = false;
  for (const id of family) {
    const calls = recordedCalls(db, id);
    const sent = firstHighRisk(calls.names);
    if (sent) return `it called ${sent}`;
    if (calls.unreadable) unreadableRecord = true;
  }
  return unreadableRecord ? "a record of its calls could not be read" : null;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export class ReactionManager {
  private subscription: Subscription | null = null;
  private progressSubscription: Subscription | null = null;
  private stuckCheckInterval: ReturnType<typeof setInterval> | null = null;
  private lateWarned = new Set<string>();
  /** Tasks the hung-run check is reporting right now; held only while their failure event is delivered. */
  private hungTaskIds = new Set<string>();

  // Cached prepared statements for hot-path queries
  private stmtStuckTasks!: Database.Statement;
  private stmtMarkStuck!: Database.Statement;
  private stmtMarkStuckRun!: Database.Statement;
  private stmtTaskStatus!: Database.Statement;
  private stmtTouchProgress!: Database.Statement;

  constructor(private readonly db: Database.Database) {}

  /** Start the reaction engine: subscribe to events + start stuck-task polling. */
  start(): void {
    ensureReactionsTable(this.db);

    // Cache prepared statements for polling queries (called every 60s)
    this.stmtStuckTasks = this.db.prepare(
      `SELECT task_id, title FROM tasks
       WHERE status = 'running'
       -- Liveness is updated_at, not started_at. Runners that report progress
       -- (task.progress → stmtTouchProgress) keep a long-but-live task alive;
       -- checkout stamps both columns together, so a runner that never
       -- reports still dies 15 min after start. 2026-09-03: swarm roots with
       -- sequential heavy phases legitimately run 16-21 min and were killed
       -- at minute 15 while their children were still delivering (9036/9043).
       AND updated_at < datetime('now', '-${STUCK_THRESHOLD_MINUTES} minutes')
       -- /loop tasks (tag "loop") run unbounded by operator instruction; "Para" stops them.
       AND (metadata IS NULL OR metadata NOT LIKE '%"loop"%')`,
    );
    this.stmtMarkStuck = this.db.prepare(
      `UPDATE tasks SET status = 'failed', error = ?, updated_at = datetime('now'), completed_at = datetime('now')
       WHERE task_id = ? AND status = 'running'`,
    );
    // Cascade the same terminal flip to the stuck task's run row, scoped to
    // THIS task only — a blanket sweep here (live operation) would wrongly fail
    // every other in-flight run.
    this.stmtMarkStuckRun = this.db.prepare(
      `UPDATE runs SET status = 'failed', error = ?, completed_at = datetime('now')
       WHERE task_id = ? AND status = 'running'`,
    );
    this.stmtTaskStatus = this.db.prepare(
      "SELECT status FROM tasks WHERE task_id = ?",
    );
    // Progress heartbeat — the only mid-run writer of tasks.progress. Scoped
    // to 'running' so a late event can never touch a terminal row. A NULL
    // percentage (heartbeat without a number, e.g. a container sentinel)
    // refreshes liveness and keeps the last progress.
    this.stmtTouchProgress = this.db.prepare(
      `UPDATE tasks SET progress = COALESCE(?, progress), updated_at = datetime('now')
       WHERE task_id = ? AND status = 'running'`,
    );

    this.progressSubscription = getEventBus().subscribe<"task.progress">(
      "task.progress",
      (event) => {
        const data = event.data as { task_id: string; progress: number };
        this.touchProgress(data.task_id, data.progress);
      },
    );

    this.subscription = getEventBus().subscribe<"task.failed">(
      "task.failed",
      (event) => {
        const data = event.data as { task_id: string; error: string };
        this.handleTaskFailed(data.task_id, data.error).catch((err) => {
          console.error("[reactions] Error handling task.failed:", err);
        });
      },
    );

    this.stuckCheckInterval = setInterval(() => {
      this.checkStuckTasks();
    }, STUCK_CHECK_INTERVAL_MS);

    log.info("[mc] Reaction engine started");
  }

  /** Stop the reaction engine. */
  stop(): void {
    if (this.subscription) {
      this.subscription.unsubscribe();
      this.subscription = null;
    }
    if (this.progressSubscription) {
      this.progressSubscription.unsubscribe();
      this.progressSubscription = null;
    }
    if (this.stuckCheckInterval) {
      clearInterval(this.stuckCheckInterval);
      this.stuckCheckInterval = null;
    }
  }

  /** Handle a task.failed event. */
  private async handleTaskFailed(taskId: string, error: string): Promise<void> {
    const task = getTask(taskId);
    if (!task) return;

    // Skip swarm subtasks — the swarm runner manages its own children
    if (task.spawn_type === "subtask") return;

    // Skip messaging/chat tasks — the user already received a response (or error message)
    // and can simply re-ask. Retrying chat tasks creates confusing duplicate replies.
    // jarvis-pull: the route already answered via its fallback; nobody consumes a retry.
    try {
      if (task.metadata) {
        const meta = JSON.parse(task.metadata);
        if (
          Array.isArray(meta.tags) &&
          (meta.tags.includes("messaging") || meta.tags.includes("jarvis-pull"))
        )
          return;
      }
    } catch {
      // Non-fatal — proceed with reaction evaluation
    }

    // Cooldown check: don't react if we just reacted to this task
    const latest = getLatestReaction(this.db, taskId);
    if (latest) {
      // A failure that already started a retry starts no second one: the retry
      // carries the work on.
      if (latest.spawned_task_id) {
        this.warnLateHighRiskCall(taskId, task, error, latest.spawned_task_id);
        return;
      }
      // created_at is datetime('now') text: UTC without a zone marker.
      const elapsed =
        Date.now() -
        new Date(toIsoUtc(latest.created_at) ?? latest.created_at).getTime();
      if (elapsed < COOLDOWN_MS) return;
    }

    const ctx = this.buildReactionContext(taskId, task, error);

    // Evaluate rules
    const match = evaluateRules(DEFAULT_RULES, ctx);
    if (!match) {
      log.info(
        `[reactions] Task ${taskId}: no rule matched (attempts=${ctx.previousAttempts})`,
      );
      return;
    }

    const { rule } = match;
    const { decision, dedupReason } = this.dedupDecision(taskId, task, match);
    console.log(
      `[reactions] Task ${taskId}: rule "${rule.name}" → ${decision.action} (${decision.reason})`,
    );

    // Execute the reaction
    try {
      switch (decision.action) {
        case "retry": {
          await this.retryReaction(taskId, ctx, rule, decision);
          break;
        }

        case "retry_adjusted": {
          await this.adjustedRetryReaction(taskId, ctx, rule, decision);
          break;
        }

        case "suppress": {
          this.suppressReaction(taskId, ctx, rule, decision);
          break;
        }

        case "escalate": {
          this.escalateReaction(taskId, ctx, rule, decision, dedupReason);
          break;
        }
      }
    } catch (err) {
      console.error(
        `[reactions] Failed to execute ${decision.action} for task ${taskId}:`,
        err,
      );
    }
  }

  /**
   * Warn the operator once per task when a non-interactive attempt whose retry
   * has already started had made a high-risk call. Never throws.
   */
  private warnLateHighRiskCall(
    taskId: string,
    task: ReactionContext["task"],
    error: string,
    retryTaskId: string,
  ): void {
    if (this.lateWarned.has(taskId)) return;
    try {
      if (!isNonInteractiveMeta(parseTaskMeta(taskId, task.metadata))) return;
      const sent = highRiskCallOf(this.db, taskId);
      if (!sent) return;
      this.lateWarned.add(taskId);
      getEventBus().emitEvent("notification.warning", {
        title: "Retry may repeat an action",
        message: `Task "${task.title}" failed after its retry had started: the failed attempt already called ${sent}. The retry has no confirmation step and may repeat that call.`,
        source: "reaction-engine",
        context: {
          taskId,
          error,
          retryTaskId,
          reason: `attempt already called ${sent} — a retry has already started`,
        },
      });
    } catch (err) {
      log.warn(`[reactions] late high-risk warning failed: ${errMsg(err)}`);
    }
  }

  /** Build the rule-evaluation context for a failed task from the store. */
  private buildReactionContext(
    taskId: string,
    task: ReactionContext["task"],
    error: string,
  ): ReactionContext {
    // Build reaction context. previousAttempts is the length of the retry
    // CHAIN walking backward from this task — not just reactions keyed to
    // this task's UUID. Each retry spawns a fresh task UUID, so without
    // chain-walking the counter resets to 0 every link, letting
    // adjustedRetryRule fire indefinitely (see fix for 87-task retry storm).
    const previousAttempts = countReactionChainLength(this.db, taskId);
    let classifiedAs = "unknown";
    try {
      if (task.classification) {
        const parsed = JSON.parse(task.classification);
        classifiedAs = parsed.agentType ?? "unknown";
      }
    } catch {
      // Ignore parse errors
    }
    const classificationFailures24h = countRecentClassificationFailures(
      this.db,
      classifiedAs,
    );
    // Latest goal snapshot for this task (null when no reflector run, e.g.
    // fast runner or pre-reflection abort). Used by adjustedRetryRule to
    // skip retry on score-only failures — see JSDoc in types.ts.
    const snapshot = getLatestGoalSnapshot(taskId);

    const ctx: ReactionContext = {
      task,
      error,
      previousAttempts,
      classificationFailures24h,
      goalsTotal: snapshot?.goalsTotal ?? null,
      goalsFailed: snapshot?.goalsFailed ?? null,
    };
    return ctx;
  }

  /**
   * Turn a retry into an escalation in two cases: a non-interactive task whose failed attempt
   * already made a high-risk call, and a task of any kind whose hung run may already have acted.
   */
  private dedupDecision(
    taskId: string,
    task: ReactionContext["task"],
    match: { rule: ReactionRule; decision: ReactionDecision },
  ): { decision: ReactionDecision; dedupReason: string | null } {
    let { decision } = match;
    let dedupReason: string | null = null;
    // A non-interactive retry runs without the confirm gate, so a send the
    // failed attempt already made would go out twice. Escalate instead.
    if (
      (decision.action === "retry" || decision.action === "retry_adjusted") &&
      isNonInteractiveMeta(parseTaskMeta(taskId, task.metadata))
    ) {
      const sent = highRiskCallOf(this.db, taskId);
      if (sent) {
        dedupReason = `attempt already called ${sent} — not retrying an irreversible action`;
        decision = { action: "escalate", reason: dedupReason };
      }
    }
    // A hung run was cut off in the middle: whatever it, or a task below it, already did
    // would be done again by a retry. This holds for every kind of task.
    if (
      (decision.action === "retry" || decision.action === "retry_adjusted") &&
      this.hungTaskIds.has(taskId)
    ) {
      const acted = hungRunMayHaveActed(this.db, taskId);
      if (acted) {
        dedupReason = `the hung run may already have acted (${acted}); not retried automatically`;
        decision = { action: "escalate", reason: dedupReason };
      }
    }
    return { decision, dedupReason };
  }

  /** Record and announce a suppressed reaction (no task is submitted). */
  private suppressReaction(
    taskId: string,
    ctx: ReactionContext,
    rule: ReactionRule,
    decision: ReactionDecision,
  ): void {
    const { error, previousAttempts, classificationFailures24h } = ctx;
    const reactionId = recordReaction(this.db, {
      trigger: "repeated_failure",
      sourceTaskId: taskId,
      action: "suppress",
      attempt: previousAttempts + 1,
      metadata: {
        error,
        rule: rule.name,
        classificationFailures24h,
      },
    });
    updateReactionStatus(this.db, reactionId, "suppressed");
    this.emitReactionEvent("reaction.suppressed", {
      reaction_id: reactionId,
      trigger: "repeated_failure",
      source_task_id: taskId,
      spawned_task_id: null,
      action: "suppress",
      attempt: previousAttempts + 1,
      reason: decision.reason,
    });
  }

  /** Record and announce an escalation, then send the operator notification. */
  private escalateReaction(
    taskId: string,
    ctx: ReactionContext,
    rule: ReactionRule,
    decision: ReactionDecision,
    dedupReason: string | null,
  ): void {
    const { task, error, previousAttempts } = ctx;
    const reactionId = recordReaction(this.db, {
      trigger: "task_failed",
      sourceTaskId: taskId,
      action: "escalate",
      attempt: previousAttempts + 1,
      metadata: { error, rule: rule.name, reason: decision.reason },
    });
    updateReactionStatus(this.db, reactionId, "completed");
    this.emitReactionEvent("reaction.escalated", {
      reaction_id: reactionId,
      trigger: "task_failed",
      source_task_id: taskId,
      spawned_task_id: null,
      action: "escalate",
      attempt: previousAttempts + 1,
      reason: decision.reason,
    });
    // Emit notification for Telegram/proactive system
    try {
      getEventBus().emitEvent("notification.warning", {
        title: "Task escalated",
        message:
          `Task "${task.title}" failed after ${previousAttempts} retries: ${error}` +
          (dedupReason
            ? ` — ${dedupReason}; re-running it by hand would repeat it`
            : ""),
        source: "reaction-engine",
        context: { taskId, error, ...(dedupReason && { reason: dedupReason }) },
      });
    } catch {
      // Best effort
    }
  }

  /** Resubmit the failed task unchanged, then record and announce the retry. */
  private async retryReaction(
    taskId: string,
    ctx: ReactionContext,
    rule: ReactionRule,
    decision: ReactionDecision,
  ): Promise<void> {
    const { task, error, previousAttempts } = ctx;
    const meta = parseTaskMeta(taskId, task.metadata);
    const result = await submitTask({
      title: task.title,
      description: task.description,
      priority: task.priority as "critical" | "high" | "medium" | "low",
      tags: meta.tags,
      tools: meta.tools,
      agentType: task.agent_type ?? undefined,
      ritualId: meta.ritualId,
      threadId: meta.threadId, // V8.3 seam origin survives the retry (qa W4)
      ...(isNonInteractiveMeta(meta) && { interactive: false }),
      // Same DENUE-guard text as executeRitual: a ritual's description
      // embeds the day's log, not user words (2026-10-03).
      ...(meta.ritualId && { detectionText: task.title }),
    });
    // The failed task's watch is gone; the retry's result is delivered only
    // when the new task is watched.
    if (meta.ritualId)
      getRouter()?.watchRitualTask(result.taskId, meta.ritualId);
    else watchScheduleRetry(taskId, result.taskId);
    const reactionId = recordReaction(this.db, {
      trigger: "task_failed",
      sourceTaskId: taskId,
      spawnedTaskId: result.taskId,
      action: "retry",
      attempt: previousAttempts + 1,
      metadata: { error, rule: rule.name },
    });
    updateReactionStatus(this.db, reactionId, "completed");
    this.emitReactionEvent("reaction.triggered", {
      reaction_id: reactionId,
      trigger: "task_failed",
      source_task_id: taskId,
      spawned_task_id: result.taskId,
      action: "retry",
      attempt: previousAttempts + 1,
      reason: decision.reason,
    });
  }

  /** Resubmit the failed task with its error prepended, then record and announce it. */
  private async adjustedRetryReaction(
    taskId: string,
    ctx: ReactionContext,
    rule: ReactionRule,
    decision: ReactionDecision,
  ): Promise<void> {
    const { task, error, previousAttempts } = ctx;
    const meta = parseTaskMeta(taskId, task.metadata);
    const adjustedDesc = `[Auto-retry] Previous attempt failed: ${error}\nAdjust your approach.\n\n${task.description}`;
    const result = await submitTask({
      title: task.title,
      description: adjustedDesc,
      priority: task.priority as "critical" | "high" | "medium" | "low",
      tags: meta.tags,
      tools: meta.tools,
      agentType: task.agent_type ?? undefined,
      ritualId: meta.ritualId,
      threadId: meta.threadId, // V8.3 seam origin survives the retry (qa W4)
      ...(isNonInteractiveMeta(meta) && { interactive: false }),
      // Same DENUE-guard text as executeRitual: a ritual's description
      // embeds the day's log, not user words (2026-10-03).
      ...(meta.ritualId && { detectionText: task.title }),
    });
    if (meta.ritualId)
      getRouter()?.watchRitualTask(result.taskId, meta.ritualId);
    else watchScheduleRetry(taskId, result.taskId);
    const reactionId = recordReaction(this.db, {
      trigger: "task_failed",
      sourceTaskId: taskId,
      spawnedTaskId: result.taskId,
      action: "retry_adjusted",
      attempt: previousAttempts + 1,
      metadata: { error, rule: rule.name },
    });
    updateReactionStatus(this.db, reactionId, "completed");
    this.emitReactionEvent("reaction.triggered", {
      reaction_id: reactionId,
      trigger: "task_failed",
      source_task_id: taskId,
      spawned_task_id: result.taskId,
      action: "retry_adjusted",
      attempt: previousAttempts + 1,
      reason: decision.reason,
    });
  }

  /** Persist a runner's progress report as the task's liveness stamp. */
  private touchProgress(taskId: string, progress: number): void {
    try {
      const pct = Number.isFinite(progress)
        ? Math.min(100, Math.max(0, Math.round(progress)))
        : null;
      this.stmtTouchProgress.run(pct, taskId);
    } catch (err) {
      console.error("[reactions] Error persisting task progress:", err);
    }
  }

  /** Check for stuck tasks (running with no progress report for >15min). */
  private checkStuckTasks(): void {
    try {
      const stuckTasks = this.stmtStuckTasks.all() as {
        task_id: string;
        title: string;
      }[];

      for (const stuck of stuckTasks) {
        // An earlier task of this pass may already have ended this one.
        const current = this.stmtTaskStatus.get(stuck.task_id) as
          | { status: string }
          | undefined;
        if (current?.status !== "running") continue;
        console.log(
          `[reactions] Stuck task detected: ${stuck.task_id} ("${stuck.title}")`,
        );
        try {
          endHungRun(stuck.task_id);
        } catch (err) {
          log.warn(`[reactions] hung run could not be ended: ${errMsg(err)}`);
        }
        // Mark as failed — this triggers a task.failed event which handleTaskFailed picks up
        this.stmtMarkStuck.run(
          `Stuck task detected (no progress for ${STUCK_THRESHOLD_MINUTES} minutes)`,
          stuck.task_id,
        );
        // Keep the run row in lockstep with its task (scoped to this task_id).
        this.stmtMarkStuckRun.run(
          `Stuck task detected (no progress for ${STUCK_THRESHOLD_MINUTES} minutes)`,
          stuck.task_id,
        );
        // V8.5 Phase 6: a watchdog kill is a DISTINCT terminal in the trace —
        // the dispatcher never gets to emit task.completed/failed for these
        // (the runner may still be alive; see the 07-14 zombie-push variant),
        // so without this row the timeline just stops mid-flight.
        emitTraceEvent({
          taskId: stuck.task_id,
          name: "task.watchdog_failed",
          attrs: {
            termination_reason: "aborted",
            threshold_minutes: STUCK_THRESHOLD_MINUTES,
          },
        });

        this.hungTaskIds.add(stuck.task_id);
        try {
          getEventBus().emitEvent("task.failed", {
            task_id: stuck.task_id,
            agent_id: "reaction-engine",
            error: `Stuck task detected (no progress for ${STUCK_THRESHOLD_MINUTES} minutes)`,
            recoverable: true,
            attempts: 1,
          });
        } catch {
          // Best effort
        }
        this.hungTaskIds.delete(stuck.task_id);
      }
    } catch (err) {
      console.error("[reactions] Error checking stuck tasks:", err);
    }
  }

  /** Emit a reaction event (best-effort). */
  private emitReactionEvent(
    type: string,
    data: {
      reaction_id: string;
      trigger: string;
      source_task_id: string;
      spawned_task_id: string | null;
      action: string;
      attempt: number;
      reason: string;
    },
  ): void {
    try {
      getEventBus().emitEvent(type as any, data as any);
    } catch {
      // Reaction events are observability — don't fail the reaction itself
    }
  }
}
