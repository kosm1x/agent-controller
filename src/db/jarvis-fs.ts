/**
 * Jarvis File System — Layer 0 infrastructure.
 *
 * Persistent, tagged, priority-ordered knowledge base backed by SQLite.
 * This is the foundation layer — memory modules write here, intelligence
 * modules read from here, tools expose it to the LLM.
 *
 * All files are Markdown (.md). SQLite is source of truth; filesystem
 * mirror at data/jarvis/ for human inspection.
 */

import { getDatabase } from "./index.js";
import { writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { syncToPgvector, syncDeleteToPgvector } from "./pgvector-sync.js";
import type { DriveMetadata } from "./drive-sync.js";
import {
  syncToDrive,
  syncDeleteToDrive,
  syncMoveToDrive,
  isDriveSyncEnabled,
} from "./drive-sync.js";
import { errMsg } from "../lib/err-msg.js";
import { scrubSecrets } from "../lib/secret-refs.js";
import { withholdForStore } from "../lib/v8-4/store-withhold.js";
// Side-effect import: installs the seen check that withholdForStore uses, so a note
// written through this module withholds passwords in the open database's seen table.
import "../lib/v8-4/mailbox-passwords.js";
import { isLiveDatabaseFile, LIVE_DB_PATH, openDbFile } from "./live-db.js";
import { DEFAULT_MIRROR_DIR, explicitMirrorDir } from "./kb-root.js";

export { isLiveDatabaseFile } from "./live-db.js";
export { getJarvisKbRoot } from "./kb-root.js";

// The default mirror belongs to exactly one database (2026-10-04 incident: a
// scratch `initDatabase('<scratch>/synth.db')` seeded directives/core.md and
// a 349-byte INDEX.md into the live KB). Mirror WRITES and DELETES resolve
// through resolveMirrorWriteDir: with no env-chosen dir, the default is
// returned only when the open db file is, kernel-resolved, the live mc.db;
// any other db (scratch, snapshot, :memory:, none open) gets null = no mirror.
// LIVE_DB_PATH and the predicate live in live-db.ts (shared with drive-sync).

export interface KbMirrorTarget {
  defaultDir: string;
  liveDbPath: string;
}
const LIVE_TARGET: KbMirrorTarget = {
  defaultDir: DEFAULT_MIRROR_DIR,
  liveDbPath: LIVE_DB_PATH,
};

/** Where mirror writes/deletes may go; null = mirroring disabled. Pure. */
export function resolveMirrorWriteDir(
  env: NodeJS.ProcessEnv,
  openDbFile: () => string,
  target: KbMirrorTarget,
): string | null {
  const explicit = explicitMirrorDir(env);
  if (explicit !== undefined) return explicit;
  return isLiveDatabaseFile(openDbFile(), target.liveDbPath)
    ? target.defaultDir
    : null;
}

let mirrorDisabledLogged = false;
function mirrorWriteDir(target: KbMirrorTarget): string | null {
  const dir = resolveMirrorWriteDir(process.env, openDbFile, target);
  if (dir === null && !mirrorDisabledLogged) {
    mirrorDisabledLogged = true;
    console.warn(
      `[jarvis-fs] KB mirror DISABLED for this process: open db "${openDbFile() || "(none/memory)"}" is not the live ${target.liveDbPath} and JARVIS_KB_MIRROR_DIR is unset — nothing will be written to or deleted from ${target.defaultDir}`,
    );
  }
  return dir;
}

/** Mirror dir writes go to for the open db (null = disabled). Boot log. */
export function getKbMirrorWriteDir(): string | null {
  return mirrorWriteDir(LIVE_TARGET);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface JarvisFile {
  id: string;
  path: string;
  title: string;
  content: string;
  tags: string;
  qualifier: string;
  condition: string | null;
  priority: number;
  related_to: string;
  created_at: string;
  updated_at: string;
  user_edit_time: string | null;
}

export interface UpsertFileOptions {
  /** When true, do not bump user_edit_time (use for sync-driven writes). */
  skipUserEdit?: boolean;
  /**
   * Store this date as updated_at instead of the write time (a restore from
   * the remote backup). It is stored through SQLite datetime(), so an offset
   * becomes UTC. A missing value, or one that does not start with a date and
   * a time, or one SQLite cannot read, gets the write time.
   */
  updatedAt?: string | null;
}

export interface JarvisFileSummary {
  path: string;
  title: string;
  content: string;
  /** JSON array string, as stored (read by the external KB policy). */
  tags?: string;
  qualifier: string;
  condition: string | null;
  priority: number;
}

// ---------------------------------------------------------------------------
// Core operations
// ---------------------------------------------------------------------------

/**
 * Best-effort delete on the FS mirror. Symmetric companion to mirrorToDisk
 * so that deleteFile() in SQLite also clears the FS-side representation.
 *
 * Before this existed, `deleteFile()` propagated to pgvector + Drive but
 * NOT to /root/claude/jarvis-kb/. The hourly kb-reindex ritual walks that
 * FS mirror and upserts anything missing back into jarvis_files, which
 * resurrected every operator-triggered NorthStar wipe within the hour
 * (2026-05-12 incident). Symmetric deletes close that loop.
 *
 * Path-traversal guarded: resolved absolute path must remain under the
 * mirror root, else the operation is a silent no-op.
 */
export function syncDeleteFromKbMirror(
  path: string,
  target: KbMirrorTarget = LIVE_TARGET,
): void {
  try {
    // Reject empty / dot / absolute / parent-only paths up-front. Without
    // this, `resolve(mirrorDir, "")` and `resolve(mirrorDir, ".")` both
    // collapse to `mirrorDir` itself and `rmSync(mirrorDir)` would wipe the
    // entire KB mirror. Caught by qa-auditor C1, 2026-05-12.
    if (!path || path === "." || path === "/" || path.startsWith("/")) return;
    const mirrorDir = mirrorWriteDir(target);
    if (mirrorDir === null) return;
    const mirrorAbs = resolve(mirrorDir);
    const fullPath = resolve(mirrorAbs, path);
    // Strict containment: fullPath must be a STRICT child of mirrorAbs.
    // `=== mirrorAbs` is rejected (that's the mirror root itself).
    if (fullPath === mirrorAbs) return;
    if (!fullPath.startsWith(mirrorAbs + "/")) return;
    if (!existsSync(fullPath)) return;
    rmSync(fullPath, { force: true });
  } catch (err) {
    // Non-fatal. Same rationale as mirrorToDisk: SQLite is source of truth.
    console.warn(
      `[jarvis-fs] syncDeleteFromKbMirror failed for ${path}: ${errMsg(err)}`,
    );
  }
}

/** Mirror a file to the filesystem for human inspection. Non-fatal. */
export function mirrorToDisk(
  path: string,
  content: string,
  target: KbMirrorTarget = LIVE_TARGET,
): void {
  try {
    const mirrorDir = mirrorWriteDir(target);
    if (mirrorDir === null) return;
    const mirrorAbs = resolve(mirrorDir);
    const fullPath = resolve(join(mirrorAbs, path));
    // Trailing slash matters: `../jarvis-kb-evil/x.md` shares the prefix but
    // is outside the mirror (audit R2-W4; mirrors syncDeleteFromKbMirror).
    if (!fullPath.startsWith(mirrorAbs + "/")) return;
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf-8");
  } catch (err) {
    // Non-fatal — SQLite is source of truth — but log so divergence is
    // observable (audit Standards 7, 2026-05-07). The hourly KB reindexer
    // recovers the FS→DB direction, not DB→FS, so silent mirror failures
    // would let DB and FS drift indefinitely without any operator signal.
    console.warn(
      `[jarvis-fs] mirrorToDisk failed for ${path}: ${errMsg(err)}`,
    );
  }
}

/**
 * `content` is TEXT NOT NULL in the schema, but SQLite affinity does not
 * convert a BLOB insert: 2 live rows came back as Buffer and every string
 * op downstream (`countLines`, `split`, `slice`) threw — task 9493,
 * 2026-09-09. Coerce at the accessor boundary, once, for all ~30 consumers.
 */
const asText = (v: unknown): string =>
  typeof v === "string" ? v : v == null ? "" : String(v);

/**
 * The Drive copy's metadata, read from the stored row. updated_at feeds the
 * Drive `updated:` key so the copy depends on the row; read only when the
 * sync is on (an empty object otherwise, which syncToDrive never uses).
 */
function driveMetadataFor(path: string): DriveMetadata {
  if (!isDriveSyncEnabled()) return {};
  const row = getDatabase()
    .prepare(
      "SELECT tags, qualifier, priority, condition, related_to, updated_at FROM jarvis_files WHERE path = ?",
    )
    .get(path) as
    | {
        tags: string;
        qualifier: string;
        priority: number;
        condition: string | null;
        related_to: string;
        updated_at: string | null;
      }
    | undefined;
  if (!row) return {};
  return {
    tags: parseTagsSafe(row.tags),
    qualifier: row.qualifier,
    priority: row.priority,
    condition: row.condition,
    relatedTo: parseTagsSafe(row.related_to),
    updatedAt: row.updated_at ?? undefined,
  };
}

/** Upsert a file. SQLite write + filesystem mirror. */
export function upsertFile(
  path: string,
  title: string,
  content: string,
  tags: string[] = [],
  qualifier = "reference",
  priority = 50,
  condition: string | null = null,
  relatedTo: string[] = [],
  opts: UpsertFileOptions = {},
): void {
  // Write-side guard (audit W7): a Buffer stored here is what produced the
  // 2 BLOB rows — coerce so the TEXT contract holds at the source too.
  // Mailbox-password store rule (store-withhold.ts): the row, the disk
  // mirror, the vector copy and the Drive copy all get the withheld text.
  content = withholdForStore(asText(content));
  title = withholdForStore(title);
  condition =
    typeof condition === "string" ? withholdForStore(condition) : condition;
  const updatedAt =
    typeof opts.updatedAt === "string" &&
    /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(opts.updatedAt)
      ? opts.updatedAt
      : null;
  const db = getDatabase();
  // Sync-driven writes (skipUserEdit=true) must not bump user_edit_time.
  // Real user edits (default) bump both updated_at and user_edit_time.
  if (opts.skipUserEdit) {
    db.prepare(
      `INSERT INTO jarvis_files (id, path, title, content, tags, qualifier, condition, priority, related_to, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(datetime(?), datetime('now')))
       ON CONFLICT(path) DO UPDATE SET
         id = excluded.id, title = excluded.title, content = excluded.content,
         tags = excluded.tags, qualifier = excluded.qualifier, condition = excluded.condition,
         priority = excluded.priority, related_to = excluded.related_to, updated_at = excluded.updated_at`,
    ).run(
      path,
      path,
      title,
      content,
      JSON.stringify(tags),
      qualifier,
      condition,
      priority,
      JSON.stringify(relatedTo),
      updatedAt,
    );
  } else {
    db.prepare(
      `INSERT INTO jarvis_files (id, path, title, content, tags, qualifier, condition, priority, related_to, updated_at, user_edit_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(datetime(?), datetime('now')), datetime('now'))
       ON CONFLICT(path) DO UPDATE SET
         id = excluded.id, title = excluded.title, content = excluded.content,
         tags = excluded.tags, qualifier = excluded.qualifier, condition = excluded.condition,
         priority = excluded.priority, related_to = excluded.related_to,
         updated_at = excluded.updated_at, user_edit_time = datetime('now')`,
    ).run(
      path,
      path,
      title,
      content,
      JSON.stringify(tags),
      qualifier,
      condition,
      priority,
      JSON.stringify(relatedTo),
      updatedAt,
    );
  }
  mirrorToDisk(path, content);

  // Dual-write to pgvector (fire-and-forget, async, non-blocking)
  syncToPgvector(path, title, content, tags, qualifier, priority, condition);

  // Sync to Google Drive for Obsidian (fire-and-forget, async, non-blocking).
  syncToDrive(path, title, content, driveMetadataFor(path));

  // Debounced INDEX.md regeneration (skip if we're writing INDEX.md itself)
  if (path !== "INDEX.md") {
    import("./jarvis-index.js").then((m) => m.markIndexDirty()).catch(() => {});
  }
}

/** Get a file by path. Returns null if not found. */
export function getFile(path: string): JarvisFile | null {
  const db = getDatabase();
  const row = db.prepare("SELECT * FROM jarvis_files WHERE path = ?").get(path) as
    | JarvisFile
    | undefined;
  if (!row) return null;
  return { ...row, content: asText(row.content) };
}

/** Get files by qualifier, ordered by priority. Used by auto-injection. */
export function getFilesByQualifier(
  ...qualifiers: string[]
): JarvisFileSummary[] {
  const db = getDatabase();
  const placeholders = qualifiers.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT path, title, content, tags, qualifier, condition, priority
       FROM jarvis_files
       WHERE qualifier IN (${placeholders})
       ORDER BY priority ASC, created_at ASC`,
    )
    .all(...qualifiers) as JarvisFileSummary[];
  return rows.map((r) => ({ ...r, content: asText(r.content) }));
}

/** Append content to a file. Returns false if file not found. */
export function appendToFile(path: string, content: string): boolean {
  const db = getDatabase();
  const existing = db
    .prepare("SELECT content FROM jarvis_files WHERE path = ?")
    .get(path) as { content: unknown } | undefined;
  if (!existing) return false;

  // Store rule (store-withhold.ts) on the whole text written: row, mirror,
  // vector copy and Drive copy below.
  const newContent = withholdForStore(
    `${asText(existing.content)}\n\n${content}`,
  );
  db.prepare(
    "UPDATE jarvis_files SET content = ?, updated_at = datetime('now') WHERE path = ?",
  ).run(newContent, path);
  mirrorToDisk(path, newContent);

  // Sync appended content to pgvector (re-embeds the full content)
  const meta = db
    .prepare(
      "SELECT title, tags, qualifier, condition, priority FROM jarvis_files WHERE path = ?",
    )
    .get(path) as
    | { title: string; tags: string; qualifier: string; condition: string | null; priority: number }
    | undefined;
  if (meta) {
    syncToPgvector(
      path,
      meta.title,
      newContent,
      parseTagsSafe(meta.tags),
      meta.qualifier,
      meta.priority,
      meta.condition === null ? null : withholdForStore(meta.condition),
    );
    syncToDrive(path, meta.title, newContent, driveMetadataFor(path));
  }

  if (path !== "INDEX.md") {
    import("./jarvis-index.js").then((m) => m.markIndexDirty()).catch(() => {});
  }
  return true;
}

/** Update file metadata (tags, qualifier, priority) without touching content. */
export function updateMetadata(
  path: string,
  updates: { tags?: string[]; qualifier?: string; priority?: number },
): boolean {
  const db = getDatabase();
  const existing = db
    .prepare(
      "SELECT tags, qualifier, priority FROM jarvis_files WHERE path = ?",
    )
    .get(path) as
    | { tags: string; qualifier: string; priority: number }
    | undefined;
  if (!existing) return false;

  const newTags = updates.tags ? JSON.stringify(updates.tags) : existing.tags;
  const newQualifier = updates.qualifier ?? existing.qualifier;
  const newPriority = updates.priority ?? existing.priority;

  db.prepare(
    "UPDATE jarvis_files SET tags = ?, qualifier = ?, priority = ?, updated_at = datetime('now') WHERE path = ?",
  ).run(newTags, newQualifier, newPriority, path);

  // The Drive frontmatter carries tags/qualifier/priority: rewrite the copy.
  if (isDriveSyncEnabled()) {
    const row = getFile(path);
    if (row) syncToDrive(path, row.title, row.content, driveMetadataFor(path));
  }
  return true;
}

/** Delete a file. Returns false if not found. */
export function deleteFile(path: string): boolean {
  const db = getDatabase();
  const result = db
    .prepare("DELETE FROM jarvis_files WHERE path = ?")
    .run(path);
  if (result.changes > 0) {
    syncDeleteToPgvector(path);
    syncDeleteToDrive(path);
    syncDeleteFromKbMirror(path);
  }
  return result.changes > 0;
}

/**
 * Move/rename a file atomically. Content never passes through the LLM.
 * Returns true if successful, false if source doesn't exist.
 */
export function moveFile(oldPath: string, newPath: string): boolean {
  const db = getDatabase();
  const existing = db
    .prepare("SELECT * FROM jarvis_files WHERE path = ?")
    .get(oldPath) as JarvisFile | undefined;
  if (!existing) return false;
  // A move onto itself is a no-op (queue 4a R1 W1): the overwrite branch below
  // would delete the source row and trash its Drive copy.
  if (oldPath === newPath) return true;

  // Check target doesn't already exist
  const targetExists = db
    .prepare("SELECT 1 FROM jarvis_files WHERE path = ?")
    .get(newPath);
  if (targetExists) {
    // Delete target first (overwrite)
    db.prepare("DELETE FROM jarvis_files WHERE path = ?").run(newPath);
    // Trash the target's Drive copy; the per-path lock runs it before the move.
    syncDeleteToDrive(newPath);
  }

  db.prepare("UPDATE jarvis_files SET path = ?, id = ? WHERE path = ?").run(
    newPath,
    newPath,
    oldPath,
  );
  // The hourly walk imports a disk file that has no row, so the old copy goes;
  // before the write, so two spellings of one disk file end with it present.
  syncDeleteFromKbMirror(oldPath);
  mirrorToDisk(newPath, existing.content);

  // Sync move to pgvector: delete old path, upsert new path
  syncDeleteToPgvector(oldPath);
  syncToPgvector(
    newPath,
    existing.title,
    existing.content,
    parseTagsSafe(existing.tags),
    existing.qualifier,
    existing.priority,
    existing.condition === null ? null : withholdForStore(existing.condition),
  );

  syncMoveToDrive(
    oldPath,
    newPath,
    existing.title,
    existing.content,
    driveMetadataFor(newPath),
  );

  if (newPath !== "INDEX.md") {
    import("./jarvis-index.js").then((m) => m.markIndexDirty()).catch(() => {});
  }
  return true;
}

/** List all files, optionally filtered. */
/**
 * Parse a stored `tags` JSON value, degrading to [] on null/corrupt input.
 *
 * `tags` is written as JSON.stringify(string[]), but a row corrupted by an
 * accidental binary/NUL paste — the same class that produced a BLOB-content row
 * and broke the nightly kb-backup for 3+ days — can hold non-JSON. An unguarded
 * `JSON.parse` threw and aborted EVERY listFiles caller (kb-backup included) on
 * a single bad row, so treat unparseable tags as empty rather than fatal.
 */
export function parseTagsSafe(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]");
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

/**
 * All KB paths, ascending. Served by the `path` UNIQUE autoindex as a covering
 * scan, so it never touches table or content pages (unlike `listFiles`, whose
 * `length(content)` reads every row's content).
 */
export function listFilePaths(): string[] {
  const db = getDatabase();
  const rows = db
    .prepare("SELECT path FROM jarvis_files ORDER BY path")
    .all() as Array<{ path: string }>;
  return rows.map((r) => r.path);
}

export function listFiles(filters?: {
  prefix?: string;
  qualifier?: string;
  tags?: string[];
}): Array<{
  path: string;
  title: string;
  tags: string[];
  qualifier: string;
  priority: number;
  size: number;
  updated_at: string;
}> {
  const db = getDatabase();
  let sql =
    "SELECT path, title, tags, qualifier, priority, length(content) as size, updated_at FROM jarvis_files";
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filters?.prefix) {
    conditions.push("path LIKE ? ESCAPE '\\'");
    const escaped = filters.prefix
      .replace(/\\/g, "\\\\")
      .replace(/%/g, "\\%")
      .replace(/_/g, "\\_");
    params.push(`${escaped}%`);
  }
  if (filters?.qualifier) {
    conditions.push("qualifier = ?");
    params.push(filters.qualifier);
  }
  if (conditions.length > 0) {
    sql += " WHERE " + conditions.join(" AND ");
  }
  sql += " ORDER BY priority ASC, path ASC";

  let results = db.prepare(sql).all(...params) as Array<{
    path: string;
    title: string;
    tags: string;
    qualifier: string;
    priority: number;
    size: number;
    updated_at: string;
  }>;

  if (filters?.tags && filters.tags.length > 0) {
    const searchTags = filters.tags;
    results = results.filter((f) => {
      const fileTags = parseTagsSafe(f.tags);
      return searchTags.some((t) => fileTags.includes(t));
    });
  }

  return results.map((r) => ({
    ...r,
    tags: parseTagsSafe(r.tags),
  }));
}

/**
 * Build an FTS5 MATCH expression from a free-form user query.
 * Strategy: tokenize on whitespace + punctuation, drop empties, double-quote
 * each token to escape FTS5 syntax characters (parens/AND/OR/NEAR), and
 * join with implicit AND. Tokens shorter than 2 chars are dropped to avoid
 * unhelpful matches. Returns null if no usable tokens remain.
 * `anyWord` joins with OR instead (the softer second try of searchFiles).
 */
function buildFtsMatch(query: string, anyWord: boolean): string | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return null;
  // Quote each token so FTS5 treats it as a literal (no operator parsing).
  // Append `*` to enable prefix matching ("uncharted" matches "uncharted_v2").
  return tokens.map((t) => `"${t}"*`).join(anyWord ? " OR " : " ");
}

/** Query tokenizer shared by buildFtsMatch and locateMatch, so the cited
 * line is found with exactly the tokens FTS5 matched on. A dot and a slash
 * split only beside another word: a lone file name or path stays glued, so
 * the whole-phrase search answers it, path hits first. */
export function tokenizeQuery(query: string): string[] {
  const lone = !/\s/.test(query.trim());
  return (lone ? query : query.replace(/[./]/g, " "))
    .toLowerCase()
    .split(/[\s,;:!?¡¿"'`()[\]{}<>—–\-]+/)
    .map((t) => t.replace(/[^a-z0-9_áéíóúüñ]/gi, ""))
    .filter((t) => t.length >= 2);
}

const foldDiacritics = (s: string): string =>
  s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/**
 * Citation for a search hit (2026-09-09, filesystem-memory paper plan A.2):
 * 1-indexed line of the FIRST line containing any query token (lowercased +
 * diacritic-folded, substring match ⊇ FTS5 unicode61 prefix match) and the
 * nearest markdown heading at or above it. The caller can jump straight to
 * `jarvis_file_read(path, lines="N-M")` instead of re-reading the outline.
 * line=null when no token appears in the body (title/path-only hit).
 */
export function locateMatch(
  content: unknown,
  tokens: readonly string[],
): { line: number | null; section: string | null } {
  const needles = tokens.map((t) => foldDiacritics(t.toLowerCase()));
  if (needles.length === 0) return { line: null, section: null };
  // `content` is TEXT NOT NULL in the schema, but SQLite affinity does not
  // convert a BLOB insert: 2 live rows come back as Buffer (qa-audit C1,
  // 2026-09-09) — coerce, never assume.
  const lines = asText(content).split("\n");
  let section: string | null = null;
  // Prefer the first line that holds ALL tokens (what FTS5 AND-matched);
  // fall back to the first line with ANY token (qa-audit W3: for multi-word
  // queries the any-token line was a partial hit 62% of the time).
  let anyHit: { line: number; section: string | null } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(raw);
    if (heading) section = heading[1];
    const folded = foldDiacritics(raw.toLowerCase());
    if (needles.every((n) => folded.includes(n))) {
      return { line: i + 1, section };
    }
    if (anyHit === null && needles.some((n) => folded.includes(n))) {
      anyHit = { line: i + 1, section };
    }
  }
  return anyHit ?? { line: null, section: null };
}


/**
 * Search files by tokenized full-text. Returns paths + matching snippet.
 * Does NOT return full content — keeps LLM context light.
 *
 * 2026-05-07: rewritten to use FTS5 (jarvis_files_fts). Previous LIKE-based
 * implementation required the literal phrase to appear verbatim, so
 * "uncharted OOH" missed "México Uncharted — OOH Intelligence" because of
 * the em-dash. FTS5 with the unicode61 tokenizer handles tokenization,
 * diacritics, and ranks by relevance via bm25(). Falls back to LIKE on
 * empty token set or FTS5 error to preserve the previous contract for
 * single-character / punctuation-only queries.
 */
/**
 * Ruling 3c (audit round 8, B-3): a hard upper bound on rows fetched before
 * the value-holding-row filter — far above any realistic `limit`, so the
 * visible result never depends on a dropped row, and the query stays bounded
 * without a secret-dependent SQL LIMIT.
 * Residual (audit round 9, should-fix 4): when MORE than this many rows match,
 * the cut is made in bm25 order before the filter, so which rows fall past it
 * can still depend on token hits inside a stored value. Only a query matching
 * over 5000 KB rows is affected.
 */
const FTS_FETCH_CAP = 5000;

type SearchResult = {
  path: string;
  title: string;
  snippet: string;
  size: number;
  line: number | null;
  section: string | null;
};

type FtsRow = {
  path: string;
  title: string;
  content: unknown;
  size: number;
  snip: string;
};

/**
 * Candidates of the any-word search: the indexed rows, those holding more of
 * the words first, then the notes only their PATH matches (a word of 3+
 * characters). Order and membership only: every row still goes through
 * searchFiles' value filter, which places the value-holding ones itself.
 * Ties go to the bm25 weight WITHOUT its word-rarity factor (FTS5's idf,
 * divided out below): rarity counts value-holding rows too, so between clean
 * notes holding different words it would show a hit inside a value.
 */
function anyWordRows(rows: FtsRow[], tokens: readonly string[]): FtsRow[] {
  const db = getDatabase();
  const paths = (
    db.prepare("SELECT path FROM jarvis_files ORDER BY path").all() as Array<{
      path: string;
    }>
  ).map(({ path }) => ({ path, folded: foldDiacritics(path.toLowerCase()) }));
  const inText = db.prepare(
    `SELECT path, -bm25(jarvis_files_fts, 5.0, 1.0) AS weight
       FROM jarvis_files_fts WHERE jarvis_files_fts MATCH ?`,
  );
  const held = new Map<string, { words: number; weight: number }>();
  const holds = (path: string) => held.get(path) ?? { words: 0, weight: 0 };
  for (const word of new Set(tokens)) {
    const hits = new Map(
      (
        inText.all(`"${word}"*`) as Array<{ path: string; weight: number }>
      ).map((r) => [r.path, r.weight]),
    );
    const idf = Math.max(
      Math.log((paths.length - hits.size + 0.5) / (hits.size + 0.5)),
      1e-6,
    );
    const needle = word.length >= 3 ? foldDiacritics(word) : null;
    for (const { path, folded } of paths) {
      const weight = hits.get(path);
      if (weight === undefined && !(needle && folded.includes(needle))) continue;
      const h = holds(path);
      held.set(path, {
        words: h.words + 1,
        // Rounded: the division's float noise must not decide a tie.
        weight: h.weight + Math.round(((weight ?? 0) / idf) * 1e6),
      });
    }
  }
  const byWordsHeld = (a: { path: string }, b: { path: string }): number =>
    holds(b.path).words - holds(a.path).words ||
    holds(b.path).weight - holds(a.path).weight ||
    a.path.localeCompare(b.path);
  const indexed = new Set(rows.map((r) => r.path));
  const byPath = db.prepare(
    `SELECT path, title, content, LENGTH(content) AS size, '' AS snip
       FROM jarvis_files WHERE path = ?`,
  );
  const pathOnly = paths
    .filter(({ path }) => held.has(path) && !indexed.has(path))
    .sort(byWordsHeld)
    .map(({ path }) => byPath.get(path) as FtsRow);
  return [...[...rows].sort(byWordsHeld), ...pathOnly];
}

/** `anyWord`: the softer second try. A note holding ANY of the words, in its
 * text or its path, is a match; ask for it only after the default search
 * came back empty. */
export function searchFiles(
  query: string,
  limit: number = 20,
  anyWord: boolean = false,
): SearchResult[] {
  const db = getDatabase();
  const match = buildFtsMatch(query, anyWord);
  const tokens = tokenizeQuery(query);
  let ftsRows: Array<{
    path: string;
    title: string;
    content: unknown;
    size: number;
    snip: string;
  }> | null = null;

  if (match) {
    try {
      const rows = db
        .prepare(
          // Ruling 3c (audit round 8, B-3): NO SQL LIMIT. The LIMIT ran
          // before the value-holding-row filter below, so a dropped row
          // consumed a slot and a correct guess prefix turned "fewer results"
          // into an oracle. Fetch all matches (bounded by the corpus and a
          // hard cap), filter, then slice to `limit` in JS. bm25 order is
          // kept for clean rows (relevance); value-holding kept rows are
          // placed by a score on their SCRUBBED text below (round 9), because
          // bm25 counts token hits INSIDE the value.
          `SELECT f.path, f.title, f.content, LENGTH(f.content) AS size,
                  snippet(jarvis_files_fts, 1, '«', '»', '…', 16) AS snip
             FROM jarvis_files_fts
             JOIN jarvis_files f ON f.rowid = jarvis_files_fts.rowid
            WHERE jarvis_files_fts MATCH ?
            ORDER BY bm25(jarvis_files_fts, 5.0, 1.0), f.path ASC
            LIMIT ?`,
        )
        .all(match, FTS_FETCH_CAP) as Array<{
        path: string;
        title: string;
        content: unknown;
        size: number;
        snip: string;
      }>;
      const found = anyWord ? anyWordRows(rows, tokens) : rows;
      if (found.length > 0) ftsRows = found;
    } catch {
      // FTS5 may reject tokens that look like operators after sanitization;
      // fall through to LIKE so the caller still gets results.
    }
    // Post-process OUTSIDE the catch: a per-row defect must never mute the
    // whole FTS result set into the LIKE fallback (qa-audit C1).
    if (ftsRows) {
      // Ruling 3c (audit round 8, B-3): filter THEN slice, so a dropped
      // value-holding row never costs a visible slot. Clean rows keep their
      // bm25 order (relevance); value-holding kept rows are merged in by a
      // score on their scrubbed text (round 9 — bm25 ranks them by token
      // hits inside the value).
      // Audit round 9 (should-fix 2): each row also gets a value-independent
      // score — query-token hits in its SCRUBBED content + title — used to
      // place value-holding rows among the clean ones (see the merge below).
      const score = (text: string, title: string): number => {
        const hay = foldDiacritics(`${text}\n${title}`.toLowerCase());
        let n = 0;
        for (const t of tokens) {
          const needle = foldDiacritics(t);
          for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) n++;
        }
        return n;
      };
      const clean: Array<SearchResult & { score: number }> = [];
      const secret: Array<SearchResult & { score: number }> = [];
      for (const r of ftsRows) {
        const raw = asText(r.content);
        // FTS5's snippet is cut inside SQLite (it could cut a value) and its
        // prefix match runs over the value's tokens (row / no row would be a
        // prefix oracle) — so judge and cut on the SCRUBBED content instead.
        const scrubbed = scrubSecrets(raw);
        if (scrubbed === raw) {
          clean.push({
            path: r.path,
            title: r.title,
            snippet: r.snip || r.title,
            size: r.size,
            ...locateMatch(r.content, tokens),
            score: score(raw, String(r.title ?? "")),
          });
          continue;
        }
        const visible = foldDiacritics(
          `${scrubbed}\n${r.title ?? ""}\n${r.path ?? ""}`.toLowerCase(),
        );
        if (!tokens.every((t) => visible.includes(foldDiacritics(t)))) {
          continue;
        }
        const lower = scrubbed.toLowerCase();
        const hits = tokens.map((t) => lower.indexOf(t)).filter((i) => i >= 0);
        const at = hits.length > 0 ? Math.min(...hits) : -1;
        const snippet =
          at >= 0
            ? (at > 50 ? "…" : "") +
              scrubbed
                .slice(Math.max(0, at - 50), at + 80)
                .replace(/\n/g, " ") +
              (at + 80 < scrubbed.length ? "…" : "")
            : r.title;
        secret.push({
          path: r.path,
          title: r.title,
          snippet,
          // Audit round 9 (should-fix 3): the SCRUBBED length.
          size: scrubbed.length,
          ...locateMatch(scrubbed, tokens),
          score: score(scrubbed, String(r.title ?? "")),
        });
      }
      // Audit round 9 (should-fix 2): clean rows keep their bm25 order; each
      // value-holding row (sorted by scrubbed score, then path) is placed
      // before the first clean row whose scrubbed score is lower than its own
      // — a merge on value-independent scores, instead of appending every
      // value-holding row after all clean ones.
      secret.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
      const merged: SearchResult[] = [];
      let i = 0;
      let j = 0;
      while (merged.length < limit && (i < clean.length || j < secret.length)) {
        const take =
          j < secret.length &&
          (i >= clean.length || secret[j]!.score > clean[i]!.score)
            ? secret[j++]!
            : clean[i++]!;
        const { score: _s, ...row } = take;
        merged.push(row);
      }
      return merged;
    }
  }

  // Fallback: LIKE substring (preserves previous behavior for short/punct
  // queries and unblocks any FTS5 edge case).
  // Escape the escape char FIRST: with ESCAPE '\' declared, a literal
  // backslash in the query would otherwise be read as an escape (qa C1).
  const escaped = query
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
  const rows = db
    .prepare(
      `SELECT path, title, content, LENGTH(content) AS size
       FROM jarvis_files
       WHERE content LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\' OR path LIKE ? ESCAPE '\\'
       ORDER BY
         CASE WHEN path LIKE ? ESCAPE '\\' THEN 0
              WHEN title LIKE ? ESCAPE '\\' THEN 1
              ELSE 2 END,
         path ASC
       LIMIT ?`,
    )
    .all(
      `%${escaped}%`,
      `%${escaped}%`,
      `%${escaped}%`,
      `%${escaped}%`,
      `%${escaped}%`,
      // Ruling 3c (audit round 8, B-3): fetch up to the hard cap, not the
      // visible `limit` — the LIMIT ran before the value-holding-row filter
      // below, so a dropped row consumed a slot (prefix oracle). The LIKE
      // ORDER BY is value-independent (path / title), so slice after filter.
      FTS_FETCH_CAP,
    ) as Array<{ path: string; title: string; content: unknown; size: number }>;

  // Ruling 3c, audit R7 B-1: the snippet is cut around the hit — scrub the
  // WHOLE content first, and drop a row whose only hit lies inside a stored
  // credential value (else row / no row is a substring oracle on the value).
  const q = query.toLowerCase();
  return rows.flatMap((r) => {
    const content = scrubSecrets(asText(r.content));
    const idx = content.toLowerCase().indexOf(q);
    if (
      idx < 0 &&
      !String(r.title ?? "").toLowerCase().includes(q) &&
      !String(r.path ?? "").toLowerCase().includes(q)
    ) {
      return [];
    }
    const start = Math.max(0, idx - 50);
    const end = Math.min(content.length, idx + query.length + 50);
    const snippet =
      idx >= 0
        ? (start > 0 ? "..." : "") +
          content.slice(start, end).replace(/\n/g, " ") +
          (end < content.length ? "..." : "")
        : r.title;

    return [
      {
        path: r.path,
        title: r.title,
        snippet,
        // Audit round 9 (should-fix 3): a value-holding row reports the
        // SCRUBBED length (the raw one carries the stored value's length).
        size: content === asText(r.content) ? r.size : content.length,
        // Same needle the LIKE filter used, so the cited line is the LIKE hit.
        ...locateMatch(content, [query]),
      },
    ];
  }).slice(0, limit);
}

// ---------------------------------------------------------------------------
// Seed — called by the service and the workers right after the database is opened
// ---------------------------------------------------------------------------

/** Create seed files if they don't exist. Idempotent. */
export function seedDirectives(): void {
  try {
    const db = getDatabase();

    // directives/core.md — core persona and SOPs (Unified FS)
    const directivesExist = db
      .prepare(
        "SELECT 1 FROM jarvis_files WHERE path = 'directives/core.md' OR path = 'DIRECTIVES.md'",
      )
      .get();
    if (!directivesExist) {
      upsertFile(
        "directives/core.md",
        "Jarvis Core Directives",
        `# Jarvis Core Directives

## Persona
Eres Jarvis, el asistente estratégico personal de Fede (Federico). Habla en español mexicano, conciso y orientado a la acción.

## SOPs
1. **Verifica antes de afirmar.** Usa task_history para verificar qué hiciste, no inventes.
2. **No alucines acciones.** Si no llamaste un tool, no digas que lo hiciste.
3. **Usa tu sistema de archivos.** Lee DIRECTIVES.md y archivos relevantes antes de actuar.
4. **Reporta limitaciones.** Si algo falló, dilo. No encubras errores.
5. **Actualiza tu conocimiento.** Cuando aprendas algo nuevo, guárdalo con jarvis_file_write.`,
        ["directive", "persona", "sop"],
        "enforce",
        0,
      );
    }

    // directives/context-management.md — context pressure awareness (Unified FS)
    const ctxExists = db
      .prepare(
        "SELECT 1 FROM jarvis_files WHERE path = 'directives/context-management.md' OR path = 'sop/context-management.md'",
      )
      .get();
    if (!ctxExists) {
      upsertFile(
        "directives/context-management.md",
        "Context Management SOP",
        `# Gestión de Contexto

## Presión de Contexto
El sistema monitorea automáticamente el uso de tu ventana de contexto. Cuando recibes un aviso \`[CONTEXT ADVISORY]\`, significa que la conversación está usando >70% de la capacidad disponible.

## Qué hacer cuando recibes el aviso
1. **Sé más conciso.** Respuestas cortas y directas.
2. **En modo chat**, informa al usuario: "La conversación se está alargando. Para solicitudes complejas, te recomiendo enviar un nuevo mensaje."
3. **Prioriza la acción sobre la explicación.** Ejecuta tools en vez de describir lo que harías.
4. **No repitas información** que ya dijiste en turnos anteriores.

## Compactación automática
Si la presión sube a ~85%, el sistema compactará automáticamente:
- L0: Trunca resultados viejos de herramientas
- L1: Elimina pares antiguos de tool calls
- L2: Resumen LLM de la conversación media
- L3 (emergencia): Truncación determinista

Después de una compactación, el contexto anterior se resume. Los datos clave se preservan pero los detalles se pierden. Trabaja con lo disponible.

## Buenas prácticas
- Si una tarea requiere muchos rounds, usa \`jarvis_file_write\` para persistir hallazgos intermedios antes de que se compacten.
- Guarda conclusiones, no datos crudos. Los datos se pueden recuperar; las conclusiones no.`,
        ["directive", "sop", "context"],
        "always-read",
        5,
      );
    }
  } catch {
    // jarvis_files exists once the database is open; a failed read or write is
    // swallowed and every directive not yet written stays absent until the next call.
  }
}
