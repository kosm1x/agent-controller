/**
 * Intelligence Depot polling scheduler.
 *
 * Runs each collector adapter at its configured interval.
 * Tracks health per source. One failing source doesn't block others.
 */

import type { CollectorAdapter, CollectorHealth } from "./types.js";
import { getAllAdapters } from "./adapters/index.js";
import { insertSignals, pruneOldSignals } from "./signal-store.js";
import { processSignals } from "./delta-engine.js";
import { evaluateDeltas, shouldSuppress, createAlert } from "./alert-router.js";
import { deliverPendingAlerts } from "./alert-delivery.js";
import { errMsg } from "../lib/err-msg.js";
import { scheduleCron } from "../lib/cron.js";
import { noteJobFailure } from "../observability/failure-counters.js";
import { RITUALS_TIMEZONE } from "../rituals/config.js";
import { createLogger } from "../lib/logger.js";

const log = createLogger("scheduler");

const timers = new Map<string, ReturnType<typeof setInterval>>();
let pruneJob: ReturnType<typeof scheduleCron> | null = null;
const health = new Map<string, CollectorHealth>();
const collecting = new Set<string>(); // guards against overlapping cycles
let broadcastFn: ((text: string) => Promise<void>) | null = null;

/** Set the broadcast function for alert delivery (called from index.ts after messaging init). */
export function setIntelBroadcast(fn: (text: string) => Promise<void>): void {
  broadcastFn = fn;
}

/**
 * Run a single collection cycle for an adapter.
 * Inserts signals, computes deltas, evaluates alerts, delivers if needed.
 */
async function runCollector(adapter: CollectorAdapter): Promise<void> {
  // Prevent overlapping cycles if previous collect() is still running
  if (collecting.has(adapter.source)) return;
  collecting.add(adapter.source);

  const h = health.get(adapter.source) ?? {
    source: adapter.source,
    lastSuccess: null,
    lastAttempt: null,
    consecutiveFailures: 0,
    totalSignals: 0,
  };
  h.lastAttempt = new Date().toISOString();

  try {
    const signals = await adapter.collect();

    if (signals.length > 0) {
      const inserted = insertSignals(signals);
      const deltas = processSignals(signals);

      h.totalSignals += inserted;
      h.consecutiveFailures = 0;
      h.lastSuccess = new Date().toISOString();

      if (deltas.length > 0) {
        log.info(
          `[intel] ${adapter.source}: ${inserted} signals, ${deltas.length} deltas (${deltas.map((d) => `${d.key}:${d.severity}`).join(", ")})`,
        );

        // Evaluate deltas → create alerts → deliver
        const candidates = evaluateDeltas(deltas);
        for (const candidate of candidates) {
          if (!shouldSuppress(candidate)) {
            createAlert(candidate);
          }
        }

        // Deliver pending FLASH/PRIORITY via Telegram
        if (broadcastFn) {
          await deliverPendingAlerts(broadcastFn).catch((err) => {
            console.warn(
              `[intel] Alert delivery failed:`,
              errMsg(err),
            );
          });
        }
      }
    } else {
      h.consecutiveFailures = 0;
      h.lastSuccess = new Date().toISOString();
    }
  } catch (err) {
    h.consecutiveFailures++;
    // undici hides the reason ("fetch failed") behind `cause`; surface it.
    const cause =
      err instanceof Error
        ? (err.cause as { code?: unknown; message?: unknown } | undefined)
        : undefined;
    const detail =
      typeof cause?.code === "string"
        ? cause.code
        : typeof cause?.message === "string"
          ? cause.message
          : undefined;
    const msg = detail ? `${errMsg(err)} (${detail})` : errMsg(err);
    console.warn(
      `[intel] ${adapter.source} failed (${h.consecutiveFailures}x): ${msg}`,
    );
  } finally {
    health.set(adapter.source, h);
    collecting.delete(adapter.source);
  }
}

/**
 * Start all collector adapters on their polling intervals.
 * Safe to call multiple times — skips already-running adapters.
 */
export function startIntelCollectors(): void {
  const adapters = getAllAdapters();
  log.info(
    `[intel] Starting ${adapters.length} collectors: ${adapters.map((a) => a.source).join(", ")}`,
  );

  for (const adapter of adapters) {
    if (timers.has(adapter.source)) continue;

    // Initialize health entry
    health.set(adapter.source, {
      source: adapter.source,
      lastSuccess: null,
      lastAttempt: null,
      consecutiveFailures: 0,
      totalSignals: 0,
    });

    // Run immediately on startup, then at interval
    void runCollector(adapter);

    if (adapter.defaultInterval > 0) {
      const timer = setInterval(
        () => void runCollector(adapter),
        adapter.defaultInterval,
      );
      timers.set(adapter.source, timer);
    }
  }

  // Daily signal pruning (30-day retention). Wall-clock cron, not a 24 h
  // setInterval: that one was boot-relative and restarts land more often than
  // daily, so it rarely fired (audit 2026-09-22).
  void pruneJob?.stop();
  pruneJob = scheduleCron(
    "intel-signal-prune",
    "15 4 * * *",
    () => {
      try {
        const deleted = pruneOldSignals(30);
        if (deleted > 0) log.info(`[intel] Pruned ${deleted} old signals`);
      } catch (err) {
        // writeWithRetry rethrows after its retries; an uncaught throw here
        // would take the whole service down via the uncaughtException handler.
        noteJobFailure("intel-signal-prune", err);
        console.warn(`[intel] Signal pruning failed (non-fatal): ${String(err)}`);
      }
    },
    { timezone: RITUALS_TIMEZONE },
  );
}

/** Stop all collector intervals (for graceful shutdown). */
export function stopIntelCollectors(): void {
  for (const [source, timer] of timers) {
    clearInterval(timer);
    log.info(`[intel] Stopped collector: ${source}`);
  }
  timers.clear();
  void pruneJob?.stop();
  pruneJob = null;
}

/** Get health status for all collectors. */
export function getCollectorHealth(): CollectorHealth[] {
  return [...health.values()];
}

/** Check if collectors are running. */
export function isRunning(): boolean {
  return timers.size > 0;
}
