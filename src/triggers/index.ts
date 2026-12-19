/**
 * V8.1 Phase 7 — trigger wiring (spec §6).
 *
 * `startTriggers()` registers the three triggers that finally fire the V8.1
 * reflection / briefing pipeline built in Phases 4-6:
 *   1. N-turn  — `task.completed` subscription   (src/triggers/n-turn.ts);
 *   2. Cron    — daily morning-surface           (src/triggers/morning-surface.ts);
 *   3. Idle    — 30-min idle-detect check        (src/triggers/idle-detect.ts).
 *
 * Called from `src/index.ts` alongside `startRitualScheduler()`, under the
 * same `RITUALS_ENABLED` gate. `V81_TRIGGERS_ENABLED=false` is a kill switch
 * that disables the triggers without touching the rest of the scheduler.
 *
 * Phase 7 triggers produce only NON-operator-facing artifacts — pending
 * `proposed_briefings` rows and logged reflection passes. Nothing reaches the
 * operator until Phase 8 wires surface delivery.
 */

import cron, { type ScheduledTask } from "node-cron";
import { scheduleCron } from "../lib/cron.js";
import { getEventBus } from "../lib/event-bus.js";
import { RITUALS_TIMEZONE } from "../rituals/config.js";
import { handleTaskCompleted } from "./n-turn.js";
import { runMorningSurface } from "./morning-surface.js";
import { runIdleDetectCheck } from "./idle-detect.js";
import { noteJobFailure } from "../observability/failure-counters.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("index");

const jobs: ScheduledTask[] = [];

/** Default morning-surface cron — 06:12 local. Override via V81_MORNING_BRIEF_CRON. */
const DEFAULT_MORNING_CRON = "12 6 * * *";
/** Idle-detect poll cadence — every 30 minutes. */
const IDLE_DETECT_CRON = "9,39 * * * *";

export function startTriggers(): void {
  if (process.env.V81_TRIGGERS_ENABLED === "false") {
    log.info("[triggers] disabled via V81_TRIGGERS_ENABLED=false");
    return;
  }

  // Trigger 1 — N-turn reflection on foreground task completion.
  getEventBus().subscribe("task.completed", handleTaskCompleted);
  log.info("[triggers] n-turn: subscribed to task.completed");

  // Trigger 2 — daily morning surface.
  const requested = process.env.V81_MORNING_BRIEF_CRON || DEFAULT_MORNING_CRON;
  const morningExpr = cron.validate(requested)
    ? requested
    : DEFAULT_MORNING_CRON;
  if (morningExpr !== requested) {
    console.error(
      `[triggers] morning-surface: invalid cron "${requested}", using ${DEFAULT_MORNING_CRON}`,
    );
  }
  jobs.push(
    scheduleCron("morning-surface", morningExpr, () => runMorningSurface(), {
      timezone: RITUALS_TIMEZONE,
    }),
  );
  log.info(
    `[triggers] morning-surface: scheduled (${morningExpr}, tz=${RITUALS_TIMEZONE})`,
  );

  // Trigger 3 — idle-detect. Catch at the cron boundary: the check's DB
  // reads (detectStalledTasks/isThrottled) run outside any try inside, so a
  // throw was an unhandled rejection and a silently-skipped check.
  jobs.push(
    scheduleCron(
      "idle-detect",
      IDLE_DETECT_CRON,
      () =>
        runIdleDetectCheck().catch((err) => {
          console.error("[triggers] idle-detect check failed:", err);
          noteJobFailure("idle-detect", err);
        }),
      { timezone: RITUALS_TIMEZONE },
    ),
  );
  log.info(
    `[triggers] idle-detect: scheduled (${IDLE_DETECT_CRON}, tz=${RITUALS_TIMEZONE})`,
  );
}

/** Stop all cron-scheduled triggers. The N-turn subscription persists with
 *  the event bus (process-lifetime). */
export function stopTriggers(): void {
  for (const job of jobs) void job.stop();
  jobs.length = 0;
  log.info("[triggers] all cron jobs stopped");
}
