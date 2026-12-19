/**
 * Self-healing triage monitor — in-process node-cron (mirrors the register/stop/
 * tick trio of `v8-2/probe-cron.ts`). Registered ONLY when
 * `SELF_HEALING_TRIAGE_ENABLED=true` (see `flags.ts`), so it ships dormant.
 *
 * Each tick detects anomalies and, only if some are present AND no open report
 * already covers the window, runs the read-only triage sub-agent and persists a
 * report. It NEVER remediates. `RITUALS_TIMEZONE` is imported (never a hardcoded
 * tz) so the monitor can't split from the other rituals.
 */

import { type ScheduledTask } from "node-cron";
import { scheduleCron } from "../cron.js";
import { RITUALS_TIMEZONE } from "../../rituals/config.js";
import { getDatabase } from "../../db/index.js";
import { getConfig } from "../../config.js";
import {
  detectAnomalies,
  queryPrometheus,
  getStuckTaskCount,
  recentTaskErrors,
} from "./detect.js";
import { runTriageAnalysis } from "./analyze.js";
import { persistTriageReport, hasOpenTriageWithin } from "./persist.js";
import { runTriageTick, type TriageTickLog } from "./tick.js";
import { errMsg } from "../err-msg.js";
import { noteJobFailure } from "../../observability/failure-counters.js";

/** Every 6h at minute 13, MX. The throttle (one open report / 6h) prevents
 *  duplicate reports for the same ongoing issue between ticks. */
const TRIAGE_CRON = "13 */6 * * *";
const THROTTLE_HOURS = 6;

let scheduledJob: ScheduledTask | null = null;

const NOOP_LOG: TriageTickLog = { info: () => {}, warn: () => {} };

/** One tick wired to the real Prometheus / DB / SDK deps. Never rejects: it
 *  catches its own work (real SDK calls); the scheduler records a rejection if
 *  one ever escapes. */
async function tickWithRealDeps(log: TriageTickLog): Promise<void> {
  try {
    const db = getDatabase();
    await runTriageTick(
      {
        detect: () =>
          detectAnomalies({
            queryPrometheus,
            getStuckTaskCount: () => getStuckTaskCount(db),
            budgetDailyLimitUsd: getConfig().budgetDailyLimitUsd,
          }),
        recentTriageExists: () => hasOpenTriageWithin(db, THROTTLE_HOURS),
        analyze: (anomalies) =>
          runTriageAnalysis(anomalies, { recentErrors: recentTaskErrors(db) }),
        persist: (report, anomalies, meta) =>
          persistTriageReport(db, report, anomalies, meta),
      },
      log,
    );
  } catch (err) {
    noteJobFailure("self-healing-triage", err);
    log.warn("[triage] tick failed (non-fatal)", {
      err: errMsg(err),
    });
  }
}

/** Register (idempotent — stops any prior job first). */
export function registerTriageCron(log: TriageTickLog = NOOP_LOG): boolean {
  stopTriageCron();
  scheduledJob = scheduleCron("self-healing-triage", TRIAGE_CRON, () => tickWithRealDeps(log), {
    timezone: RITUALS_TIMEZONE,
  });
  log.info(
    `registered self-healing triage cron (${TRIAGE_CRON}, ${RITUALS_TIMEZONE})`,
  );
  return true;
}

export function stopTriageCron(): void {
  if (scheduledJob) {
    try {
      void scheduledJob.stop();
    } catch {
      /* node-cron stop is best-effort */
    }
    scheduledJob = null;
  }
}
