/**
 * Daily retention cron for tasks/runs (see retention.ts for the policy).
 * 04:36 local — after the nightly backups' usual window, before the morning
 * briefing. Same defensive shape as runners/checkpoint-prune-cron.ts: the
 * node-cron scheduler must never see an unhandled exception.
 */

import { type ScheduledTask } from "node-cron";
import { scheduleCron } from "../lib/cron.js";

import { runTasksRetention, pruneTelemetry } from "./retention.js";
import { pruneTraceEvents } from "../observability/task-trace.js";
import { RITUALS_TIMEZONE } from "../rituals/config.js";
import { errMsg } from "../lib/err-msg.js";
import { noteJobFailure } from "../observability/failure-counters.js";

const RETENTION_CRON = "36 4 * * *";

let scheduledJob: ScheduledTask | null = null;

export interface RetentionLog {
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
}

const DEFAULT_LOG: RetentionLog = {
  info: (msg, fields) => console.log("[retention]", msg, fields ?? ""),
  warn: (msg, fields) => console.warn("[retention]", msg, fields ?? ""),
};

/** Register the daily retention cron. Idempotent — stops any prior job. */
export function registerRetentionCron(
  log: RetentionLog = DEFAULT_LOG,
): boolean {
  stopRetentionCron();
  scheduledJob = scheduleCron("tasks-retention", RETENTION_CRON, () => runRetentionTick(log), {
    timezone: RITUALS_TIMEZONE,
  });
  log.info(
    `registered tasks-retention cron (${RETENTION_CRON}, ${RITUALS_TIMEZONE})`,
  );
  return true;
}

export function stopRetentionCron(): void {
  if (scheduledJob) {
    try {
      void scheduledJob.stop();
    } catch {
      /* node-cron stop is best-effort */
    }
    scheduledJob = null;
  }
}

/** One retention tick. Never throws. Exported for tests. */
export function runRetentionTick(log: RetentionLog = DEFAULT_LOG): void {
  try {
    const r = runTasksRetention();
    if (
      r.tasksDeleted > 0 ||
      r.skippedParents > 0 ||
      r.staleBlockedClosed > 0 ||
      r.ratedCaseKept > 0
    ) {
      log.info("retention sweep complete", {
        cutoff: r.cutoff,
        tasksDeleted: r.tasksDeleted,
        runsDeleted: r.runsDeleted,
        outcomesDeleted: r.outcomesDeleted,
        skippedParents: r.skippedParents,
        staleBlockedClosed: r.staleBlockedClosed,
        ratedCaseKept: r.ratedCaseKept,
        archive: r.archivePath,
      });
    }
  } catch (err) {
    noteJobFailure("tasks-retention", err);
    log.warn("retention sweep threw (contract violation)", {
      error: errMsg(err),
    });
  }
  // V8.5 Phase 6: trace-event retention rides the same tick. pruneTraceEvents
  // has its own never-throw contract, so no extra guard needed.
  const traceRemoved = pruneTraceEvents();
  if (traceRemoved > 0) {
    log.info("trace retention", { eventsDeleted: traceRemoved });
  }
  // Design audit D5: per-turn telemetry tables ride the same tick.
  try {
    const t = pruneTelemetry();
    if (t.scopeTelemetry + t.recallAudit + t.approvalDetails > 0) {
      log.info("telemetry retention", t);
    }
  } catch (err) {
    noteJobFailure("tasks-retention", err);
    log.warn("telemetry retention failed", { error: errMsg(err) });
  }
}
