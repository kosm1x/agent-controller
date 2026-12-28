/**
 * KB Backup — syncs jarvis_files to Supabase Postgres (address in `COMMIT_DB_URL`).
 *
 * Provides disaster recovery for Jarvis's knowledge base.
 * Push-only: SQLite → Postgres. Runs periodically or on-demand.
 */

import {
  listFilePaths,
  getFile,
  parseTagsSafe,
  upsertFile,
} from "./jarvis-fs.js";
import { getDatabase, writeWithRetry } from "./index.js";
import { errMsg } from "../lib/err-msg.js";
import { createLogger } from "../lib/logger.js";

const COMMIT_DB_URL = "https://db.mycommit.net/rest/v1";

const log = createLogger("kb-backup");

function getApiKey(): string | null {
  return process.env.COMMIT_DB_KEY ?? null;
}

import type { JarvisFile } from "./jarvis-fs.js";
import { withholdForStore } from "../lib/v8-4/store-withhold.js";

// PostgREST rejects strings containing U+0000 with SQLSTATE 22P05
// ("unsupported Unicode escape sequence"), failing the WHOLE batch.
// NULs in KB content come from corrupted imports / accidental binary paste
// and carry no information, so stripping is non-destructive.
const NUL_RE = /\u0000/g;
/**
 * Strip U+0000 NUL bytes and return a clean string for PostgREST.
 *
 * better-sqlite3 returns a column by its SQLite *storage class*, not the
 * declared TypeScript type: a BLOB hydrates as a `Buffer` and a numeric value
 * as a `number`. `JarvisFile.content` is typed `string`, but a row whose text
 * had a NUL pasted in is stored with storage-class BLOB and comes back as a
 * Buffer — which has no `.replace`. The old `(s ?? "").replace()` only guarded
 * null/undefined, so that one row threw `TypeError: .replace is not a function`
 * and (being outside the batch try/catch) aborted the ENTIRE nightly backup —
 * 3+ days of silent backup failure from a single row. Coerce Buffer→utf8 and
 * any other non-string via String() before stripping. Exported for regression
 * coverage of the Buffer path.
 */
export function stripNulBytes(s: unknown): string {
  if (s === null || s === undefined) return "";
  const str = Buffer.isBuffer(s)
    ? s.toString("utf8")
    : typeof s === "string"
      ? s
      : String(s);
  return str.replace(NUL_RE, "");
}

interface BackupResult {
  pushed: number;
  errors: number;
  duration_ms: number;
}

/** One backup row as the restore reads it; the two details only when the table has them. */
export type BackupRow = {
  path: string;
  title: string;
  content: string;
  tags: string;
  qualifier: string;
  priority: number;
  updated_at?: string | null;
  synced_at?: string | null;
  condition?: string | null;
  related_to?: string | null;
};

/** Rows asked for per backup page, and the most pages one read takes. */
const BACKUP_PAGE = 500;
const BACKUP_MAX_PAGES = 2000;

/** Printed at most once per push run, when the rows go out without the two details. */
const NO_DETAILS_LINE =
  "[kb-backup] backup table lacks the condition and related_to columns; rows go out without them";

/** The REST layer's code for a write that names a column it does not know. */
const UNKNOWN_COLUMN_CODE = "PGRST204";

/** A copy of a pushed row without the two detail keys. */
function withoutDetails(row: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...row };
  delete copy.condition;
  delete copy.related_to;
  return copy;
}

const BASE_COLUMNS = "path,title,content,tags,qualifier,priority,updated_at,synced_at";
const DETAIL_COLUMNS = `${BASE_COLUMNS},condition,related_to`;

/**
 * True when the backup table answers a one-row read of the condition and
 * related_to columns; false on any other answer, a throw, a timeout or no key.
 * The answer body is not read.
 */
export async function backupHasDetailColumns(): Promise<boolean> {
  const apiKey = getApiKey();
  if (!apiKey) return false;
  try {
    const res = await fetch(
      `${COMMIT_DB_URL}/jarvis_kb_backup?select=condition,related_to&limit=1`,
      {
        headers: {
          apikey: apiKey,
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    const ok = res.ok;
    await res.body?.cancel().catch(() => {
      // best-effort: the answer is already decided; a failed release of its body changes nothing
    });
    return ok;
  } catch {
    return false;
  }
}

/** Total from a `Content-Range: 0-499/1234` answer header, or null. */
function rangeTotal(h: string | null): number | null {
  const m = /\/(\d+)$/.exec(h ?? "");
  return m ? Number(m[1]) : null;
}

export type BackupRead =
  | { rows: BackupRow[]; detailColumns: boolean }
  | { status: number }
  | { incomplete: true };

/**
 * Every backup row, read in pages ordered by path (`path=gt.<last>`). Each
 * answer must carry a total (rows after the cursor) and a list of rows
 * with a text path; the read ends on a short page, where the rows read must
 * equal the rows before that page plus its total. Anything else, or the page
 * cap reached, is `{ incomplete: true }`. A non-ok answer is `{ status }`; no
 * key is null. The two details are selected only when the table has them.
 * With `pathsOnly` the path column alone is asked for, so only `path` of each
 * row is filled.
 */
export async function readBackupRows(
  limits: { page: number; maxPages: number } = {
    page: BACKUP_PAGE,
    maxPages: BACKUP_MAX_PAGES,
  },
  pathsOnly = false,
): Promise<BackupRead | null> {
  const apiKey = getApiKey();
  if (!apiKey) return null;
  const detailColumns = pathsOnly ? false : await backupHasDetailColumns();
  const fullSelect = detailColumns ? DETAIL_COLUMNS : BASE_COLUMNS;
  const select = pathsOnly ? "path" : fullSelect;
  const rows: BackupRow[] = [];
  let last: string | null = null;
  for (let page = 0; page < limits.maxPages; page++) {
    const cursor = last === null ? "" : `&path=gt.${encodeURIComponent(last)}`;
    const res = await fetch(
      `${COMMIT_DB_URL}/jarvis_kb_backup?select=${select}&order=path${cursor}&limit=${limits.page}`,
      {
        headers: {
          apikey: apiKey,
          Authorization: `Bearer ${apiKey}`,
          Prefer: "count=exact",
        },
        signal: AbortSignal.timeout(60_000),
      },
    );
    if (!res.ok) return { status: res.status };
    const total = rangeTotal(res.headers.get("content-range"));
    const body = (await res.json()) as unknown;
    if (
      total === null ||
      !Array.isArray(body) ||
      !body.every(
        (r) => typeof (r as { path?: unknown } | null)?.path === "string",
      )
    ) {
      return { incomplete: true };
    }
    if (total < body.length) return { incomplete: true };
    const before = rows.length;
    for (const r of body as BackupRow[]) rows.push(r);
    if (body.length < limits.page) {
      return before + total === rows.length
        ? { rows, detailColumns }
        : { incomplete: true };
    }
    last = rows[rows.length - 1]!.path;
  }
  return { incomplete: true };
}

/**
 * The condition and related list a restored row is written with. A row pushed
 * before the backup carried them has no related list (null): the local note
 * keeps its own two, and a note with no local row gets none. Any other row
 * writes the backup's two, a null condition included. A related list that is
 * not a list throws.
 */
export function detailsFor(row: BackupRow): {
  condition: string | null;
  relatedTo: string[];
} {
  if (row.related_to == null) {
    const local = getFile(row.path);
    return {
      condition: local?.condition ?? null,
      relatedTo: parseTagsSafe(local?.related_to),
    };
  }
  const relatedTo: unknown = JSON.parse(row.related_to);
  if (!Array.isArray(relatedTo)) throw new Error("related_to is not a list");
  return { condition: row.condition ?? null, relatedTo: relatedTo as string[] };
}

export type RestoreAction = "create" | "change" | "same";

/**
 * What writing `row` would do to the local note `local`: create it, change it,
 * or leave it the same. Title and content are compared after the store rule,
 * as the write would store them; tags, qualifier and priority as values. The
 * date is not compared, so a note that differs only in its date is `same`.
 * A compared condition goes through the store rule as well.
 * For a row without details (no related list) the condition and related list
 * are not compared, because the local note keeps its own. Throws when the
 * row's tags or related list cannot be read.
 */
export function restoreAction(
  row: BackupRow,
  local: JarvisFile | null,
): RestoreAction {
  const tags: unknown = JSON.parse(row.tags ?? "[]");
  const details = row.related_to == null ? null : detailsFor(row);
  if (!local) return "create";
  if (
    withholdForStore(row.title) !== local.title ||
    withholdForStore(row.content) !== local.content ||
    JSON.stringify(tags) !== JSON.stringify(parseTagsSafe(local.tags)) ||
    row.qualifier !== local.qualifier ||
    row.priority !== local.priority
  ) {
    return "change";
  }
  if (details === null) return "same";
  const condition =
    typeof details.condition === "string"
      ? withholdForStore(details.condition)
      : details.condition;
  return condition !== (local.condition ?? null) ||
    JSON.stringify(details.relatedTo) !==
      JSON.stringify(parseTagsSafe(local.related_to))
    ? "change"
    : "same";
}

/** Writes one backup row into the local store through upsertFile. */
export function writeBackupRow(row: BackupRow): void {
  const tags = JSON.parse(row.tags ?? "[]");
  const { condition, relatedTo } = detailsFor(row);
  upsertFile(
    row.path,
    row.title,
    row.content,
    tags,
    row.qualifier,
    row.priority,
    condition,
    relatedTo,
    { updatedAt: row.updated_at },
  );
}

/**
 * Sync all jarvis_files to the remote Postgres backup.
 * Pushes local rows as a merge-duplicates upsert with no updated_at compare:
 * when the backup already holds the row, the pushed values overwrite it.
 * After the push, backup rows whose note is long gone are removed
 * (`removeOldOrphans`); that step never changes the push result.
 */
export async function syncKbToRemote(
  now: Date = new Date(),
): Promise<BackupResult> {
  const apiKey = getApiKey();
  if (!apiKey) {
    console.warn("[kb-backup] COMMIT_DB_KEY not configured, skipping sync");
    return { pushed: 0, errors: 0, duration_ms: 0 };
  }

  const start = Date.now();
  // List paths only: listFiles' length(content) read every content page in one
  // synchronous call, and on a cold page cache that blocked the event loop for
  // 8-12 s (prometheus-alert-notifier timed out). Content is read per row below.
  // Order is path ASC (was priority, path); it sets which rows share each batch of 20.
  const paths = listFilePaths();
  let pushed = 0;
  let errors = 0;

  // The two details go out only when the backup table has their columns.
  let detailColumns = await backupHasDetailColumns();
  if (!detailColumns) console.log(NO_DETAILS_LINE);

  const postBatch = (body: unknown[]): Promise<Response> =>
    fetch(`${COMMIT_DB_URL}/jarvis_kb_backup`, {
      method: "POST",
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });

  // Batch upsert in chunks of 20
  const BATCH_SIZE = 20;
  for (let i = 0; i < paths.length; i += BATCH_SIZE) {
    const batch = paths.slice(i, i + BATCH_SIZE);
    const rows = [];

    for (const path of batch) {
      // Per-row guard: a single malformed row must never abort the whole
      // backup. It did for 3+ days — a BLOB-storage-class content row threw in
      // stripNulBytes, outside the (fetch-only) try/catch below, killing the
      // sync for all 621 healthy rows. Skip + count the bad row instead.
      try {
        const file = getFile(path);
        if (!file) continue;

        rows.push({
          path,
          title: stripNulBytes(file.title),
          content: stripNulBytes(file.content),
          tags: JSON.stringify(parseTagsSafe(file.tags)),
          qualifier: file.qualifier,
          priority: file.priority,
          ...(detailColumns
            ? {
                condition:
                  file.condition == null ? null : stripNulBytes(file.condition),
                related_to: JSON.stringify(parseTagsSafe(file.related_to)),
              }
            : {}),
          updated_at: file.updated_at,
          synced_at: new Date().toISOString(),
        });
      } catch (err) {
        console.warn(
          `[kb-backup] Skipping unserializable row ${path}:`,
          errMsg(err),
        );
        errors++;
      }
    }

    if (rows.length === 0) continue;
    const sentWithDetails = detailColumns;

    try {
      let res = await postBatch(rows);
      let text = res.ok ? "" : await res.text().catch(() => "");
      if (!res.ok && sentWithDetails && text.includes(UNKNOWN_COLUMN_CODE)) {
        // The table refuses the two detail keys: they stay off for the rest of
        // the run, and this batch is sent once more without them.
        detailColumns = false;
        console.log(NO_DETAILS_LINE);
        res = await postBatch(rows.map(withoutDetails));
        text = res.ok ? "" : await res.text().catch(() => "");
      }

      if (res.ok) {
        pushed += rows.length;
      } else {
        console.warn(
          `[kb-backup] Batch upsert failed (${res.status}): ${text.slice(0, 200)}`,
        );
        errors += rows.length;
      }
    } catch (err) {
      console.warn(
        `[kb-backup] Batch error:`,
        errMsg(err),
      );
      errors += rows.length;
    }
  }

  const duration = Date.now() - start;
  console.log(
    `[kb-backup] Sync complete: ${pushed} pushed, ${errors} errors (${duration}ms)`,
  );

  await removeOldOrphans(now);
  return { pushed, errors, duration_ms: duration };
}

/**
 * Delete the ONE backup row whose path equals `path` (an `eq.` filter on the
 * path column, the value URL-encoded; never a pattern or a range). The nightly
 * push never rewrites the row of a note that no longer exists locally, so this
 * is the only way such a row leaves the table. The server returns the path of
 * every row it deleted (that column only, never note text): true only when that
 * is exactly one row with exactly this path. An empty path sends nothing.
 */
export async function deleteBackupRow(path: string): Promise<boolean> {
  if (path.trim() === "") return false;
  const apiKey = getApiKey();
  if (!apiKey) return false;
  try {
    const res = await fetch(
      `${COMMIT_DB_URL}/jarvis_kb_backup?path=eq.${encodeURIComponent(path)}&select=path`,
      {
        method: "DELETE",
        headers: {
          apikey: apiKey,
          Authorization: `Bearer ${apiKey}`,
          Prefer: "return=representation",
        },
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) return false;
    const rows = (await res.json()) as unknown;
    return (
      Array.isArray(rows) &&
      rows.length === 1 &&
      (rows[0] as { path?: unknown } | null)?.path === path
    );
  } catch {
    return false;
  }
}

/** The `safeguard_state` key of the orphan map: backup path → ISO time first seen without a note. */
const ORPHANS_KEY = "kb_backup_orphans_first_seen";
/** How long a backup row outlives its note, so a mistaken delete can be undone. */
const ORPHAN_KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** Most rows one run removes. */
const ORPHAN_MAX_REMOVALS = 50;

/**
 * The stored orphan map. A missing value, or one that is not a JSON object of
 * ISO times, is an empty map, so every orphan starts its full wait again. A
 * database that cannot be read throws.
 */
function readOrphanState(): Map<string, string> {
  const row = getDatabase()
    .prepare("SELECT value FROM safeguard_state WHERE key = ?")
    .get(ORPHANS_KEY) as { value: string } | undefined;
  try {
    const parsed: unknown = JSON.parse(row?.value ?? "{}");
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return new Map();
    }
    const entries = Object.entries(parsed as Record<string, unknown>);
    const valid = entries.every(
      ([, t]) => typeof t === "string" && new Date(t).toISOString() === t,
    );
    return valid ? new Map(entries as Array<[string, string]>) : new Map();
  } catch {
    // not JSON, or a time that is no date: the same as no state
    return new Map();
  }
}

function writeOrphanState(firstSeen: Map<string, string>): void {
  writeWithRetry(() => {
    getDatabase()
      .prepare(
        `INSERT INTO safeguard_state (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(ORPHANS_KEY, JSON.stringify(Object.fromEntries(firstSeen)));
  });
}

/**
 * Removes the backup rows that have been without a local note (orphans) for
 * thirty days, counted from the first run that saw them so. Every doubt keeps
 * the rows: an incomplete paths read, an empty local list or orphans above half
 * of the backup (a local store that lost its notes) end the run with nothing
 * changed, and nothing is removed before the state is written. The state is
 * read first, so without a local database no request goes out. Never throws;
 * the log lines hold counts only, and an error only by its name, because the
 * message of a JSON error can quote paths.
 */
async function removeOldOrphans(now: Date): Promise<void> {
  try {
    const known = readOrphanState();
    const read = await readBackupRows(undefined, true);
    if (read === null || !("rows" in read)) {
      log.warn("orphan rows kept: backup paths not read in full");
      return;
    }
    const local = new Set(listFilePaths());
    const orphans = read.rows.map((r) => r.path).filter((p) => !local.has(p));
    if (local.size === 0 || orphans.length * 2 > read.rows.length) {
      log.warn(
        { orphans: orphans.length, rows: read.rows.length, notes: local.size },
        "orphan rows kept: too few local notes for this backup",
      );
      return;
    }

    const firstSeen = new Map(
      orphans.map((p) => [p, known.get(p) ?? now.toISOString()]),
    );
    writeOrphanState(firstSeen);

    const due = [...firstSeen]
      .filter(([, t]) => now.getTime() - Date.parse(t) >= ORPHAN_KEEP_MS)
      .slice(0, ORPHAN_MAX_REMOVALS);
    let removed = 0;
    let notRemoved = 0;
    for (const [path] of due) {
      // A note can come back while the earlier removals run: its row stays.
      if (!getFile(path)) {
        if (!(await deleteBackupRow(path))) {
          notRemoved++;
          continue;
        }
        removed++;
      }
      firstSeen.delete(path);
    }
    if (due.length > notRemoved) writeOrphanState(firstSeen);
    log.info(
      { orphans: orphans.length, removed, notRemoved, waiting: firstSeen.size },
      "orphan rows checked",
    );
  } catch (err) {
    log.warn(
      { error: err instanceof Error ? err.name : "unknown" },
      "orphan rows check ended early",
    );
  }
}

/**
 * Restore jarvis_files from remote Postgres backup.
 * Pulls all rows and upserts into local SQLite.
 * Use after a VPS rebuild or DB reset.
 */
export async function restoreKbFromRemote(): Promise<{
  restored: number;
  errors: number;
}> {
  const apiKey = getApiKey();
  if (!apiKey) {
    return { restored: 0, errors: 0 };
  }

  try {
    const read = await readBackupRows();
    if (read === null) {
      return { restored: 0, errors: 0 };
    }

    if ("status" in read) {
      console.error(`[kb-backup] Restore failed: ${read.status}`);
      return { restored: 0, errors: 1 };
    }

    if ("incomplete" in read) {
      console.error("[kb-backup] Restore stopped: backup listing incomplete");
      return { restored: 0, errors: 1 };
    }

    let restored = 0;
    let errors = 0;

    for (const row of read.rows) {
      try {
        writeBackupRow(row);
        restored++;
      } catch {
        errors++;
      }
    }

    console.log(
      `[kb-backup] Restore complete: ${restored} files, ${errors} errors`,
    );
    return { restored, errors };
  } catch (err) {
    console.error(
      `[kb-backup] Restore error:`,
      errMsg(err),
    );
    return { restored: 0, errors: 1 };
  }
}
