/**
 * Intake clock (2026-12-21): how long a chat turn waits before its task
 * exists. One clock per `submitInboundTask` call; once the task is created it
 * writes ONE `task.intake` trace row (task id, `latencyMs` = the whole wait)
 * whose attrs split that wait into its steps, so a slow reply can be laid at
 * the acknowledgement, the enrichment, the scope classifier or the
 * preparation before the task's own run starts. It measures only: nothing in
 * it can throw into the router.
 */

import { emitTraceEvent } from "../observability/task-trace.js";

/** Whole ms from the clock's start, on the monotonic clock. */
type MarkKey = "ack_ms" | "staged_ms" | "presubmit_ms";
/** A bounded stage's own duration, in whole ms. */
type StageKey = "enrich_ms" | "classify_ms";

export interface IntakeClock {
  mark(key: MarkKey): void;
  stage(key: StageKey): (ms: number) => void;
  emit(taskId: string, sentAt?: Date): void;
}

export function startIntakeClock(): IntakeClock {
  const start = performance.now();
  const sinceStart = (): number => Math.round(performance.now() - start);
  // A key never stored stays out of the row (never written as 0).
  const stored: Partial<Record<MarkKey | StageKey, number>> = {};
  return {
    mark(key) {
      stored[key] = sinceStart();
    },
    stage(key) {
      return (ms) => {
        stored[key] = Math.round(ms);
      };
    },
    emit(taskId, sentAt) {
      const latencyMs = sinceStart();
      const sentMs = sentAt instanceof Date ? sentAt.getTime() : NaN;
      const sinceSent = Date.now() - sentMs;
      try {
        emitTraceEvent({
          taskId,
          name: "task.intake",
          latencyMs,
          attrs: {
            ...stored,
            // Left out when the send time is missing, invalid or in the future.
            ...(sinceSent >= 0 && { since_sent_ms: Math.round(sinceSent) }),
          },
        });
      } catch {
        // best-effort: the row must never change the turn, and emitTraceEvent logs its own failures
      }
    },
  };
}
