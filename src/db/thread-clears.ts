/**
 * Reads the stored clear times of conversation threads: one row per thread key
 * in `safeguard_state`, written by `src/messaging/thread-clear.ts`.
 */

import { errMsg } from "../lib/err-msg.js";
import { createLogger } from "../lib/logger.js";
import { getDatabase } from "./index.js";

const log = createLogger("thread-clear");

/** Followed by the thread key; the value is the clear's time, epoch ms. */
export const THREAD_CLEAR_KEY_PREFIX = "thread_clear_at:";

/** A stored time further ahead of the clock than this is not a clear time. */
const MAX_AHEAD_MS = 60_000;

/** A stored value as a clear time; null, with a warning, when it is not a past time. */
function clearTimeOf(value: unknown, nowMs: number): number | null {
  const at = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  if (at <= nowMs + MAX_AHEAD_MS) return at;
  log.warn("[thread-clear] The stored time is not usable: no cut-off applied");
  return null;
}

/**
 * The thread's clear time, or null when there is none. A failed read or a
 * value that is not a past time counts as none, with a warning that names
 * neither the thread key nor the value.
 */
export function readThreadClear(tk: string, nowMs: number): number | null {
  try {
    const row = getDatabase()
      .prepare("SELECT value FROM safeguard_state WHERE key = ?")
      .get(THREAD_CLEAR_KEY_PREFIX + tk) as { value: unknown } | undefined;
    return row ? clearTimeOf(row.value, nowMs) : null;
  } catch (err) {
    log.warn(`[thread-clear] Not read, no cut-off applied: ${errMsg(err)}`);
  }
  return null;
}

/**
 * The clear time of every cleared thread, by thread key. Unusable values are
 * left out; a failed read gives none, with a warning.
 */
export function readThreadClears(nowMs: number): Record<string, number> {
  const times: Record<string, number> = {};
  try {
    const rows = getDatabase()
      .prepare("SELECT key, value FROM safeguard_state WHERE key GLOB ?")
      .all(`${THREAD_CLEAR_KEY_PREFIX}*`) as Array<{ key: string; value: unknown }>;
    for (const row of rows) {
      const clearedAt = clearTimeOf(row.value, nowMs);
      if (clearedAt !== null) times[row.key.slice(THREAD_CLEAR_KEY_PREFIX.length)] = clearedAt;
    }
  } catch (err) {
    log.warn(`[thread-clear] Not read, no cut-off applied: ${errMsg(err)}`);
  }
  return times;
}
