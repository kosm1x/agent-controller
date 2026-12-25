/**
 * The clear of a conversation thread, kept across restarts: one row per thread
 * key in `safeguard_state` holds the time of the newest clear. The rebuild of
 * a thread and the session tail notes read stored rows from the later of their
 * window start and that time; the recall for the operator's turn, the key-facts
 * block and the checkpoint offer leave out what was stored up to it. No stored
 * row is deleted. The readers are in `src/db/thread-clears.ts`.
 */

import { getDatabase, writeWithRetry } from "../db/index.js";
import { THREAD_CLEAR_KEY_PREFIX, readThreadClear } from "../db/thread-clears.js";
import { noteWriteFailure } from "../observability/failure-counters.js";
import type { ConversationTurn } from "../runners/types.js";
import { OPEN_WORK_WINDOW_MS, sqliteUtc } from "./open-work.js";

export { THREAD_CLEAR_KEY_PREFIX, readThreadClear };

/**
 * Stores the clear, replacing an earlier one. A failed write is counted and
 * logged, never thrown: the thread in memory is cleared either way.
 */
export function rememberThreadClear(tk: string, clearedAtMs: number): void {
  try {
    writeWithRetry(() =>
      getDatabase()
        .prepare(
          `INSERT OR REPLACE INTO safeguard_state (key, value, updated_at)
           VALUES (?, ?, datetime('now'))`,
        )
        .run(THREAD_CLEAR_KEY_PREFIX + tk, String(clearedAtMs)),
    );
  } catch (err) {
    noteWriteFailure("thread_clear", err);
  }
}

/** The first stored time (`created_at` text) after a clear: the second that follows it. */
export function firstTimeAfterClear(clearedAtMs: number): string {
  return sqliteUtc(clearedAtMs + 1000);
}

/**
 * The stored time (`created_at` text) from which a thread's exchanges are in
 * the live turns: the second of the oldest turn that has a time. Undefined
 * when no turn has one.
 */
export function liveThreadStart(turns: readonly ConversationTurn[]): string | undefined {
  const times = turns.map((t) => t.exchangeAt).filter((at): at is number => Number.isFinite(at));
  return times.length === 0 ? undefined : sqliteUtc(Math.min(...times));
}

/**
 * The first stored time (`created_at` text) a thread may read: the start of
 * the OPEN_WORK_WINDOW_MS window or, when later, the second after the clear.
 * Stored times are whole seconds, so a row of the clear's own second is out.
 */
export function threadWindowStart(tk: string, nowMs: number): string {
  const windowStart = nowMs - OPEN_WORK_WINDOW_MS;
  const clearedAt = readThreadClear(tk, nowMs);
  return sqliteUtc(
    clearedAt === null ? windowStart : Math.max(windowStart, clearedAt + 1000),
  );
}
