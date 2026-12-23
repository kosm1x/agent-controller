/**
 * Remembers which chat updates are already taken on, across restarts, so an
 * update that is delivered twice is acted on once. Only update ids are kept.
 */

import { getDatabase, writeWithRetry } from "../../db/index.js";
import { errMsg } from "../../lib/err-msg.js";
import { createLogger } from "../../lib/logger.js";

const log = createLogger("handled-updates");
const STATE_KEY = "chat_handled_update_ids";

function readStored(): unknown {
  const row = getDatabase()
    .prepare("SELECT value FROM safeguard_state WHERE key = ?")
    .get(STATE_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) : [];
}

function writeStored(ids: number[]): void {
  writeWithRetry(() => {
    getDatabase()
      .prepare(
        `INSERT INTO safeguard_state (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(STATE_KEY, JSON.stringify(ids));
  });
}

/**
 * Keeps the newest `limit` ids. Membership decides, not order: the update ids
 * of the chat service can start again at an unrelated value. When the store
 * cannot be read or written the ids are kept in memory, with one warning.
 */
export function createHandledUpdates(limit = 200): {
  firstSight(id: number): boolean;
} {
  let ids: number[] | null = null;
  let warned = false;

  function warnOnce(text: string): void {
    if (warned) return;
    warned = true;
    log.warn(`[handled-updates] ${text}`);
  }

  function load(): number[] {
    try {
      const stored = readStored();
      if (Array.isArray(stored) && stored.every(Number.isFinite)) {
        return stored.slice(-limit);
      }
      warnOnce("The stored value is not a list of numbers: starting empty");
    } catch (err) {
      // The text of a JSON error quotes the value, so it is not logged.
      const reason = err instanceof SyntaxError ? "not JSON" : errMsg(err);
      warnOnce(`The stored value cannot be read: starting empty (${reason})`);
    }
    return [];
  }

  return {
    /** True the first time an id is seen; the id is remembered from then on. */
    firstSight(id) {
      ids ??= load();
      if (ids.includes(id)) return false;
      ids = [...ids, id].slice(-limit);
      try {
        writeStored(ids);
      } catch (err) {
        warnOnce(`Not written, kept in memory only: ${errMsg(err)}`);
      }
      return true;
    },
  };
}
