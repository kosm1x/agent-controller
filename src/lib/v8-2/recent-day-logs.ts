/**
 * The newest day-logs that match a notes search, for the critic's recall_check.
 *
 * The notes search ranks by lexical score, and score ignores time: the best rows
 * are often old notes, so "is this still moving?" was judged from old logs. The
 * day-logs record what was worked on each day, so the newest matching ones are
 * returned next to the best-scored rows.
 */

import type Database from "better-sqlite3";

/** At most this many day-logs are returned. */
export const RECENT_DAY_LOG_CAP = 3;

/** A word this long or longer is distinctive enough to match on its own. */
export const DISTINCT_WORD_MIN = 6;

/** FTS5 match expression: any long word, else the short words as one phrase.
 *  Words are taken as `sanitizeFtsQuery` (critic.ts) takes them. */
export function recentDayLogMatch(q: string): string {
  const words = q.toLowerCase().match(/[\p{L}\p{N}]+/gu);
  if (!words) return "";
  const long = words.filter((w) => [...w].length >= DISTINCT_WORD_MIN);
  if (long.length === 0) return `"${words.join(" ")}"`;
  return long.map((w) => `"${w}"`).join(" OR ");
}

/** Newest first; paths in `excludePaths` (already shown) are left out. */
export function newestMatchingDayLogs(
  db: Database.Database,
  q: string,
  excludePaths: string[],
): { path: string; snippet: string }[] {
  const match = recentDayLogMatch(q);
  if (!match) return [];
  const rows = db
    .prepare(
      `SELECT path,
              snippet(jarvis_files_fts, 1, '[', ']', '…', 12) AS snippet
         FROM jarvis_files_fts
        WHERE jarvis_files_fts MATCH ?
          AND path GLOB 'logs/day-logs/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9].md'
        ORDER BY path DESC LIMIT ?`,
    )
    .all(match, RECENT_DAY_LOG_CAP + excludePaths.length) as {
    path: string;
    snippet: string;
  }[];
  return rows
    .filter((r) => !excludePaths.includes(r.path))
    .slice(0, RECENT_DAY_LOG_CAP);
}
