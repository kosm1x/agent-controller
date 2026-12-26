/**
 * pgvector KB client — raw PostgREST operations on kb_entries table.
 *
 * No SDK dependency. Uses fetch to Supabase REST API.
 * Provides: upsert, delete, search (vector + full-text hybrid),
 * access tracking, and retention scoring queries.
 */

import { createHash } from "crypto";
import { errMsg } from "../lib/err-msg.js";

const SUPABASE_URL = "https://db.mycommit.net/rest/v1";
const RPC_URL = "https://db.mycommit.net/rest/v1/rpc";

export function getApiKey(): string | null {
  return process.env.COMMIT_DB_KEY ?? null;
}

export function supabaseHeaders(apiKey: string): Record<string, string> {
  return {
    apikey: apiKey,
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };
}

/** SHA-256 content hash for dedup (M1 lesson fingerprinting). */
export function contentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// ---------------------------------------------------------------------------
// Allow-lists — TS-enforced mirror of the Postgres CHECK constraints on
// `kb_entries.type` and `kb_entries.qualifier`. The canonical schema lives
// at `schema/kb_entries.sql`; these arrays are the code-side reflection.
//
// **Update protocol**: when adding a new value, you MUST:
//   1. Append it to the relevant `as const` array below.
//   2. Write `scripts/migrate-kb-entries-<value>.sql` (additive DO block —
//      see existing migrations for the pattern).
//   3. Apply live: `docker exec -i supabase-db psql -U postgres -d postgres < scripts/migrate-...sql`.
//   4. Re-snapshot: `docker exec supabase-db pg_dump -U postgres -d postgres --schema-only -t kb_entries > schema/kb_entries.sql` (strip preamble).
//   5. Commit code + migration + schema together.
//
// TypeScript will refuse to compile a `pgUpsert({ type: "..." })` literal
// that isn't in the array. Drift between code and DB is then bounded to
// the gap between steps 1 and 3 in the update protocol — i.e. a single
// commit window, not unbounded weeks.
// ---------------------------------------------------------------------------

export const KB_ENTRY_TYPES = [
  "pattern",
  "preference",
  "architecture",
  "bug",
  "workflow",
  "fact",
  "correction",
  "ingested",
] as const;
export type KbEntryType = (typeof KB_ENTRY_TYPES)[number];

export const KB_QUALIFIERS = [
  "always-read",
  "enforce",
  "conditional",
  "reference",
  "workspace",
  "pdf",
] as const;
export type KbQualifier = (typeof KB_QUALIFIERS)[number];

/** Coerce an arbitrary string to a known KbEntryType, defaulting to "fact"
 *  when the input is missing or unknown. Use at boundaries where the input
 *  comes from external systems (SQLite columns, user tool input) rather
 *  than typed call sites. Logs a warning when defaulting on a non-empty
 *  unknown value so future drift surfaces in journalctl. */
export function coerceKbType(value: string | null | undefined): KbEntryType {
  if (value && (KB_ENTRY_TYPES as readonly string[]).includes(value)) {
    return value as KbEntryType;
  }
  if (value) {
    console.warn(
      `[pgvector] coerced unknown kb_entries.type "${value}" → "fact" — add it to KB_ENTRY_TYPES + ship a migration if intentional`,
    );
  }
  return "fact";
}

/** Coerce an arbitrary string to a known KbQualifier, defaulting to
 *  "reference" when missing or unknown. Boundary helper — see coerceKbType.
 *  Logs a warning on unknown non-empty input. */
export function coerceKbQualifier(
  value: string | null | undefined,
): KbQualifier {
  if (value && (KB_QUALIFIERS as readonly string[]).includes(value)) {
    return value as KbQualifier;
  }
  if (value) {
    console.warn(
      `[pgvector] coerced unknown kb_entries.qualifier "${value}" → "reference" — add it to KB_QUALIFIERS + ship a migration if intentional`,
    );
  }
  return "reference";
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface KbEntry {
  id?: string;
  path: string;
  title: string;
  content: string;
  content_hash?: string;
  embedding?: number[];
  type?: KbEntryType;
  qualifier?: KbQualifier;
  condition?: string;
  tags?: string[];
  priority?: number;
  salience?: number;
  confidence?: number;
  reinforcement_count?: number;
  access_count?: number;
  last_accessed_at?: string;
  last_reinforced_at?: string;
  stale?: boolean;
  source_task_id?: string;
  related_to?: string[];
  created_at?: string;
  updated_at?: string;
  // v7.13 structured PDF ingestion — hierarchical + modality metadata.
  // Optional; migration adds columns with sensible defaults (modality='text',
  // section_path='[]'). Unmigrated installs simply never read these fields.
  modality?: "text" | "table" | "equation" | "image_caption";
  parent_doc_id?: string;
  section_path?: string[];
  chunk_position?: number;
}

export interface SearchResult {
  id: string;
  path: string;
  title: string;
  content: string;
  type: string;
  qualifier: string;
  similarity: number;
  fts_rank: number;
  combined_score: number;
  salience: number;
  confidence: number;
  stale: boolean;
}

// ---------------------------------------------------------------------------
// Quality gate (SAGE pattern: pre-validation before memory writes)
// ---------------------------------------------------------------------------

/** Noise patterns that should never be stored as KB entries.
 *
 *  2026-04-14: Added tool-narrative patterns. The LLM extractor was generating
 *  "lessons" describing Jarvis's own tool usage ("Task X used tools A, B, C",
 *  "user has recurring workflow pattern using tool_x", "30 tools at 100%
 *  success rate"). When these get recalled by enrichment, the LLM reads them
 *  as user directives ("the user uses file tools for chat") and reflexively pulls
 *  those tools on unrelated requests. This was one of the drivers of task 2378
 *  (the Rumi-poem delivery gap) — the extractor fed back its own tool-use
 *  observations as if they were user preferences. Mechanical rejection at the
 *  storage boundary closes the feedback loop regardless of what the extraction
 *  LLM emits. */
const NOISE_PATTERNS = [
  /^(user said hi|user greeted|session started|brain online|no action taken)\s*[.!]?$/i,
  /^(hola|hello|hi|gracias|thanks|ok|sí|yes|no)\s*[.!]?$/i,
  /^(buenos días|buenas tardes|buenas noches)\s*[.!]?$/i,
  /^recibido\s*[.!]?$/i,
  // Tool-narrative rejections — describe tool usage, not user preferences.
  // v7.7.2 audit follow-up: widen verbs (invoked/pulled/consumed/called/
  // llamó a/ejecutó herramienta) and tighten "was executed with" to require
  // a tool-registry suffix so legitimate user facts like "the contract was
  // executed with the new terms" are not rejected.
  /\b(used tools?|usó herramienta|using tools?|usando herramienta)\b.*[:,]/i,
  /\b(invoked|pulled|consumed|called)\s+(?:the\s+)?(?:tools?|these\s+tools?)\b.*[:,]/i,
  /\b(llam[oó]\s+a\s+(?:las?\s+)?herramientas?|ejecut[oó]\s+(?:las?\s+)?herramientas?)\b.*[:,]/i,
  /\brecurring workflow pattern using\b/i,
  /\bpatrón (recurrente|de uso) de herramientas?\b/i,
  /\b\d+\s+tools?\s+(all\s+)?at\s+\d+%\s+success/i,
  /\btop\s+tools?\s*:\s*\w+\s*\(/i,
  /\b(fast|heavy|swarm)[-\s]?runner\s+processed\s+\d+\s+tasks?\b/i,
  // Tightened: must be "was executed with/using <tool-shape>" where the
  // shape is `tool`, `herramienta`, a runner/skill word, or a snake_case
  // token that looks like a tool name (`web_read`, `jarvis_file_write`,
  // `gdocs_replace`). Plain "the contract was executed with the new terms"
  // now passes because "new" is not snake_case.
  /\bwas\s+executed\s+(using|with)\s+(?:tools?|herramientas?|fast|heavy|swarm|runner|skill|[a-z]+_[a-z_]+)/i,
  /\bsystem\s+(tools?\s+and\s+)?skills?\s+are\s+operating\b/i,
];

/**
 * Validate a KB entry before upserting. Rejects:
 * - Content too short (<20 chars for facts, <10 for corrections)
 * - Greeting/noise patterns
 * - Facts with low confidence (<0.3)
 * - Empty titles
 *
 * Returns null if valid, or a rejection reason string.
 */
export function validateKbEntry(entry: KbEntry): string | null {
  const content = entry.content?.trim() ?? "";
  const minLen = entry.type === "correction" ? 10 : 20;

  if (content.length < minLen) {
    return `content too short (${content.length} chars, min ${minLen})`;
  }

  if (!entry.title?.trim()) {
    return "empty title";
  }

  // Noise detection
  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test(content)) {
      return `noise pattern: "${content.slice(0, 40)}"`;
    }
  }

  // Confidence threshold for facts
  const confidence = entry.confidence ?? 1.0;
  if (entry.type === "fact" && confidence < 0.3) {
    return `fact confidence too low (${confidence.toFixed(2)}, min 0.3)`;
  }

  return null; // valid
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------

export interface PgUpsertOptions {
  /**
   * Do not run the staleness cascade after the write (default: cascade
   * fire-and-forget). Used by `pgUpsertLineageSource`, which has already run
   * it, awaited, before the write.
   */
  skipCascade?: boolean;
}

/**
 * Upsert a KB entry to pgvector. Merges on path (unique).
 * Pre-validates via quality gate — rejects noise before network call.
 * Non-blocking — returns success/failure, never throws.
 *
 * `related_to` is sent only when the caller passes it: merge-duplicates
 * overwrites only the columns present in the body, so a re-sync or
 * reinforce of a row keeps the lineage written earlier (new rows get the
 * schema default `[]`). `embedding` follows the same rule: an entry without a
 * vector keeps the stored one, and a new row has none.
 */
export async function pgUpsert(
  entry: KbEntry,
  opts: PgUpsertOptions = {},
): Promise<boolean> {
  const apiKey = getApiKey();
  if (!apiKey) return false;

  // Quality gate: reject noise before upserting
  const rejection = validateKbEntry(entry);
  if (rejection) {
    console.log(`[pgvector] Quality gate rejected ${entry.path}: ${rejection}`);
    return false;
  }

  const newHash = entry.content_hash ?? contentHash(entry.content);

  const row = {
    path: entry.path,
    title: entry.title,
    content: entry.content,
    content_hash: newHash,
    ...(entry.embedding && { embedding: `[${entry.embedding.join(",")}]` }),
    type: entry.type ?? "fact",
    qualifier: entry.qualifier ?? "reference",
    condition: entry.condition ?? null,
    tags: entry.tags ?? [],
    priority: entry.priority ?? 50,
    salience: entry.salience ?? 0.5,
    confidence: entry.confidence ?? 1.0,
    stale: entry.stale ?? false,
    source_task_id: entry.source_task_id ?? null,
    ...(entry.related_to !== undefined && { related_to: entry.related_to }),
    updated_at: new Date().toISOString(),
    // v7.13 structured PDF ingestion fields; safe to send even if the
    // Supabase column hasn't been migrated yet — PostgREST will 400 with
    // a clear error that surfaces to callers.
    ...(entry.modality !== undefined && { modality: entry.modality }),
    ...(entry.parent_doc_id !== undefined && {
      parent_doc_id: entry.parent_doc_id,
    }),
    ...(entry.section_path !== undefined && {
      section_path: entry.section_path,
    }),
    ...(entry.chunk_position !== undefined && {
      chunk_position: entry.chunk_position,
    }),
  };

  try {
    const res = await fetch(`${SUPABASE_URL}/kb_entries?on_conflict=path`, {
      method: "POST",
      headers: {
        ...supabaseHeaders(apiKey),
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(15_000),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      console.warn(
        `[pgvector] Upsert failed for ${entry.path}: ${res.status} ${text.slice(0, 200)}`,
      );
      return false;
    }

    // v6.4 G1: Cascade staleness — mark entries whose related_to holds this
    // path stale. Fire-and-forget: staleness propagation shouldn't block the
    // upsert caller.
    if (!opts.skipCascade) {
      pgCascadeStale(entry.path, apiKey).catch((err) => {
        console.warn(
          `[pgvector] Cascade stale failed for ${entry.path}:`,
          errMsg(err),
        );
      });
    }

    return true;
  } catch (err) {
    console.warn(
      `[pgvector] Upsert error for ${entry.path}:`,
      errMsg(err),
    );
    return false;
  }
}

export type LineageSourceOutcome =
  | "written"
  | "unchanged"
  | "cascade_failed"
  | "failed";

/**
 * Upsert a lineage SOURCE row whose dependents the caller writes next (the
 * PDF ingest manifest, v6.4 G1 / 4o). Order: read the stored content_hash →
 * when it differs (or the row is new, or the read fails) run the cascade
 * AWAITED → write the row only when the cascade succeeded.
 *  - "written": changed, cascade done, row written.
 *  - "unchanged": same hash, no cascade, row rewritten (metadata only).
 *  - "cascade_failed": the row is NOT written, so the stored hash stays old
 *    and the next call retries the cascade (writing it would turn one failed
 *    cascade into a permanent skip).
 *  - "failed": no key, quality gate, or the write itself failed.
 */
export async function pgUpsertLineageSource(
  entry: KbEntry,
): Promise<LineageSourceOutcome> {
  const apiKey = getApiKey();
  if (!apiKey) return "failed";
  const rejection = validateKbEntry(entry);
  if (rejection) {
    console.log(`[pgvector] Quality gate rejected ${entry.path}: ${rejection}`);
    return "failed";
  }
  const newHash = entry.content_hash ?? contentHash(entry.content);
  const unchanged = (await pgStoredHash(entry.path, apiKey)) === newHash;
  if (!unchanged && (await pgCascadeStale(entry.path, apiKey)) === null) {
    return "cascade_failed";
  }
  if (!(await pgUpsert(entry, { skipCascade: true }))) return "failed";
  return unchanged ? "unchanged" : "written";
}

/** Stored content_hash for `path`; null when absent or the read fails. */
async function pgStoredHash(
  path: string,
  apiKey: string,
): Promise<string | null> {
  try {
    const res = await fetch(
      `${SUPABASE_URL}/kb_entries?path=eq.${encodeURIComponent(path)}&select=content_hash&limit=1`,
      {
        headers: supabaseHeaders(apiKey),
        signal: AbortSignal.timeout(5_000),
      },
    );
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ content_hash: string | null }>;
    return rows[0]?.content_hash ?? null;
  } catch {
    return null;
  }
}

/**
 * Cascading staleness propagation (v6.4 G1).
 *
 * When an entry at `path` is superseded (content changed), find all entries
 * whose `related_to` array contains this path and mark them stale.
 * This ensures derived/dependent knowledge is flagged for re-evaluation
 * when its source changes.
 *
 * Lineage that exists (4o, 2026-10-18) — the only writers of `related_to`:
 *  - PDF chunks → their document manifest (`<namespace>/<docSlug>.manifest.md`,
 *    written by `kb_ingest_pdf_structured` via `pgUpsertLineageSource`
 *    BEFORE the chunks: cascade awaited and run before the manifest write,
 *    skipped when the manifest hash is unchanged). A changed PDF stales the
 *    old chunk set; the new chunks are then written with `stale: false`, so
 *    removed sections stay stale. Manifests are stored `stale: true` so they
 *    never surface in search. Older chunks get lineage from the operator-run
 *    `scripts/backfill-kb-lineage.ts`.
 *  - `kb_batch_insert` entries, opt-in only via its `source_path` arg.
 *  - Facts / lessons / corrections carry `source_task_id`, not a path: no
 *    cascade reaches them.
 *  - KB files mirrored by pgvector-sync are EXCLUDED on purpose:
 *    `jarvis_files.related_to` is a neighbour-link graph for retrieval
 *    chains, not derivation, and cascading over it would drop linked files
 *    from search whenever a neighbour changed.
 * `pgUpsert`/`pgBatchUpsert` omit `related_to` when the caller does not pass
 * it, so re-syncs and reinforcement never wipe lineage.
 *
 * Uses PostgREST containment operator: related_to @> '["<path>"]'.
 * `related_to` is jsonb, so the filter value must be a JSON array
 * (`cs.["<path>"]`); the Postgres-array form `cs.{<path>}` is rejected
 * with HTTP 400 "invalid input syntax for type json".
 *
 * Both filters carry `updated_at=lt.<cascade start>`, so a slow PATCH or an
 * overlapping ingest never stales rows written after the cascade began.
 * Returns the number of rows marked stale, 0 without a key, or null when the
 * search or the PATCH failed (non-ok or thrown).
 */
export async function pgCascadeStale(
  path: string,
  apiKey?: string,
): Promise<number | null> {
  const key = apiKey ?? getApiKey();
  if (!key) return 0;

  const startedAt = new Date().toISOString();
  const filter =
    `related_to=cs.${encodeURIComponent(JSON.stringify([path]))}` +
    `&stale=is.false&updated_at=lt.${encodeURIComponent(startedAt)}`;

  try {
    // Find entries whose related_to contains this path (PostgREST cs. operator)
    const searchRes = await fetch(
      `${SUPABASE_URL}/kb_entries?${filter}&select=path`,
      {
        headers: supabaseHeaders(key),
        signal: AbortSignal.timeout(10_000),
      },
    );

    if (!searchRes.ok) {
      console.warn(
        `[pgvector] Cascade stale search failed: ${searchRes.status} (source: ${path})`,
      );
      return null;
    }
    const related = (await searchRes.json()) as Array<{ path: string }>;
    if (related.length === 0) return 0;

    // Mark them stale via PATCH
    const patchRes = await fetch(`${SUPABASE_URL}/kb_entries?${filter}`, {
      method: "PATCH",
      headers: {
        ...supabaseHeaders(key),
        Prefer: "return=minimal",
      },
      body: JSON.stringify({
        stale: true,
        updated_at: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(10_000),
    });

    if (!patchRes.ok) {
      console.warn(
        `[pgvector] Cascade stale patch failed: ${patchRes.status} (source: ${path})`,
      );
      return null;
    }
    console.log(
      `[pgvector] Cascade stale: ${related.length} entries marked stale (source: ${path})`,
    );
    return related.length;
  } catch {
    return null;
  }
}

/**
 * Batch upsert multiple entries. Chunks to avoid payload limits.
 *
 * v7.7.2 audit fix: each entry goes through validateKbEntry() before it
 * is included in the batch payload. Previously pgBatchUpsert bypassed
 * the quality gate entirely — the backfill tooling at pgvector-backfill.ts
 * would happily re-ingest historical tool-narrative lessons stored in
 * the SQLite FTS5 source. That's the exact feedback loop we closed in
 * pgUpsert; the batch path now mirrors the same contract.
 */
export async function pgBatchUpsert(
  entries: KbEntry[],
  batchSize = 20,
): Promise<{ success: number; failed: number; rejected: number }> {
  const apiKey = getApiKey();
  if (!apiKey) return { success: 0, failed: entries.length, rejected: 0 };

  let success = 0;
  let failed = 0;
  let rejected = 0;

  // Quality gate: filter out noise entries before building the batch.
  const validated: KbEntry[] = [];
  for (const e of entries) {
    const rejection = validateKbEntry(e);
    if (rejection) {
      console.log(
        `[pgvector] Batch quality gate rejected ${e.path}: ${rejection}`,
      );
      rejected++;
      continue;
    }
    validated.push(e);
  }

  // 4o: PostgREST rejects a bulk body whose objects differ in keys, so rows
  // are grouped by sorted key set (order kept within a group) and each group
  // is sliced by batchSize.
  const rows = validated.map((e) => ({
    path: e.path,
    title: e.title,
    content: e.content,
    content_hash: e.content_hash ?? contentHash(e.content),
    ...(e.embedding && { embedding: `[${e.embedding.join(",")}]` }),
    type: e.type ?? "fact",
    qualifier: e.qualifier ?? "reference",
    condition: e.condition ?? null,
    tags: e.tags ?? [],
    priority: e.priority ?? 50,
    salience: e.salience ?? 0.5,
    confidence: e.confidence ?? 1.0,
    stale: e.stale ?? false,
    ...(e.related_to !== undefined && { related_to: e.related_to }),
    updated_at: new Date().toISOString(),
    // v7.13 structured-ingestion fields (same guard as pgUpsert)
    ...(e.modality !== undefined && { modality: e.modality }),
    ...(e.parent_doc_id !== undefined && { parent_doc_id: e.parent_doc_id }),
    ...(e.section_path !== undefined && { section_path: e.section_path }),
    ...(e.chunk_position !== undefined && {
      chunk_position: e.chunk_position,
    }),
  }));
  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    const sig = Object.keys(row).sort().join(",");
    const group = groups.get(sig);
    if (group) group.push(row);
    else groups.set(sig, [row]);
  }
  const batches: Array<typeof rows> = [];
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += batchSize) {
      batches.push(group.slice(i, i + batchSize));
    }
  }

  for (const batch of batches) {
    try {
      const res = await fetch(`${SUPABASE_URL}/kb_entries?on_conflict=path`, {
        method: "POST",
        headers: {
          ...supabaseHeaders(apiKey),
          Prefer: "resolution=merge-duplicates",
        },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(30_000),
      });

      if (res.ok) {
        success += batch.length;
      } else {
        console.warn(`[pgvector] Batch upsert failed: ${res.status}`);
        failed += batch.length;
      }
    } catch (err) {
      console.warn(
        `[pgvector] Batch error:`,
        errMsg(err),
      );
      failed += batch.length;
    }
  }

  return { success, failed, rejected };
}

/**
 * Delete a KB entry by path.
 */
export async function pgDelete(path: string): Promise<boolean> {
  const apiKey = getApiKey();
  if (!apiKey) return false;

  try {
    const res = await fetch(
      `${SUPABASE_URL}/kb_entries?path=eq.${encodeURIComponent(path)}`,
      {
        method: "DELETE",
        headers: supabaseHeaders(apiKey),
        signal: AbortSignal.timeout(10_000),
      },
    );
    return res.ok;
  } catch {
    return false;
  }
}

/** The text columns of one row, as stored. */
type KbTextRow = {
  path: string;
  title: string | null;
  content: string | null;
  tags: string[] | null;
  condition: string | null;
  related_to?: string[] | null;
  section_path?: string[] | null;
  parent_doc_id?: string | null;
};

/** Rows asked for per page, and the most pages one read takes. */
const READ_PAGE = 500;
const READ_MAX_PAGES = 400;

const TEXT_COLUMNS = "path,title,content,tags,condition";
/** The three optional columns `pgUpsert` sends; a table may lack one. */
const DETAIL_COLUMNS = `${TEXT_COLUMNS},related_to,section_path,parent_doc_id`;

/** Asks for one page of rows after `last`, with the total of the rows after it. */
function fetchTextPage(
  apiKey: string,
  columns: string,
  last: string | null,
  limit: number,
): Promise<Response> {
  const cursor = last === null ? "" : `&path=gt.${encodeURIComponent(last)}`;
  return fetch(
    `${SUPABASE_URL}/kb_entries?select=${columns}&order=path${cursor}&limit=${limit}`,
    {
      headers: { ...supabaseHeaders(apiKey), Prefer: "count=exact" },
      signal: AbortSignal.timeout(60_000),
    },
  );
}

/**
 * The text columns of every row, read in pages ordered by path
 * (`path=gt.<last>`), with the contract of `readBackupRows` in kb-backup.ts:
 * `{ rows }` only when the read ended on a short page and the rows read match
 * the total that answer carries. A 400 on the first page is asked once more
 * without the three optional columns, and `detailColumns` is then false. Any
 * other non-ok answer is `{ status }`; a row without a text path, any other
 * malformed answer, a throw, or the page cap reached is `{ incomplete: true }`;
 * no key is null. Never throws.
 */
export async function pgReadTextRows(
  limits: { page: number; maxPages: number } = {
    page: READ_PAGE,
    maxPages: READ_MAX_PAGES,
  },
): Promise<
  | { rows: KbTextRow[]; detailColumns: boolean }
  | { status: number }
  | { incomplete: true }
  | null
> {
  const apiKey = getApiKey();
  if (!apiKey) return null;
  const rows: KbTextRow[] = [];
  let last: string | null = null;
  let detailColumns = true;
  try {
    for (let page = 0; page < limits.maxPages; page++) {
      const columns = detailColumns ? DETAIL_COLUMNS : TEXT_COLUMNS;
      let res = await fetchTextPage(apiKey, columns, last, limits.page);
      if (res.status === 400 && page === 0) {
        detailColumns = false;
        res = await fetchTextPage(apiKey, TEXT_COLUMNS, last, limits.page);
      }
      if (!res.ok) return { status: res.status };
      // `0-499/1234`: the total counts the rows after the cursor.
      const total = /\/(\d+)$/.exec(res.headers.get("content-range") ?? "")?.[1];
      const body = (await res.json()) as unknown;
      if (
        total === undefined ||
        !Array.isArray(body) ||
        !body.every(
          (r) => typeof (r as { path?: unknown } | null)?.path === "string",
        )
      ) {
        return { incomplete: true };
      }
      for (const r of body as KbTextRow[]) rows.push(r);
      if (body.length < limits.page) {
        return Number(total) === body.length
          ? { rows, detailColumns }
          : { incomplete: true };
      }
      last = rows[rows.length - 1]!.path;
    }
  } catch {
    return { incomplete: true };
  }
  return { incomplete: true };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Hybrid search: vector similarity + full-text + salience weighting.
 * Calls the kb_hybrid_search Postgres function via RPC. Without a key the list
 * is empty; a refused or failed request throws, so it never reads as no match.
 */
export async function pgHybridSearch(
  queryEmbedding: number[],
  queryText: string,
  matchCount = 10,
  similarityThreshold = 0.3,
): Promise<SearchResult[]> {
  const apiKey = getApiKey();
  if (!apiKey) return [];

  let res: Response;
  try {
    res = await fetch(`${RPC_URL}/kb_hybrid_search`, {
      method: "POST",
      headers: supabaseHeaders(apiKey),
      body: JSON.stringify({
        query_embedding: `[${queryEmbedding.join(",")}]`,
        query_text: queryText,
        match_count: matchCount,
        similarity_threshold: similarityThreshold,
      }),
      signal: AbortSignal.timeout(15_000),
    });

    if (res.ok) return (await res.json()) as SearchResult[];
  } catch (err) {
    console.warn(
      `[pgvector] Search error:`,
      errMsg(err),
    );
    throw err;
  }
  console.warn(`[pgvector] Search failed: ${res.status}`);
  throw new Error(`pgvector search failed: ${res.status}`);
}

// ---------------------------------------------------------------------------
// Access tracking
// ---------------------------------------------------------------------------

/**
 * Increment access_count and update last_accessed_at for a KB entry.
 * Fire-and-forget — used by the enrichment pipeline on recall.
 */
export async function pgRecordAccess(path: string): Promise<void> {
  const apiKey = getApiKey();
  if (!apiKey) return;

  try {
    // Atomic server-side increment via RPC (C1 audit fix)
    await fetch(`${RPC_URL}/kb_record_access`, {
      method: "POST",
      headers: supabaseHeaders(apiKey),
      body: JSON.stringify({ p_path: path }),
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    // Fire-and-forget
  }
}

/**
 * Check if a content hash already exists in the KB.
 * Used by M1 lesson fingerprinting to detect duplicates.
 */
export async function pgFindByHash(
  hash: string,
): Promise<{ path: string; confidence: number } | null> {
  const apiKey = getApiKey();
  if (!apiKey) return null;

  try {
    const res = await fetch(
      `${SUPABASE_URL}/kb_entries?content_hash=eq.${encodeURIComponent(hash)}&select=path,confidence&limit=1`,
      {
        headers: supabaseHeaders(apiKey),
        signal: AbortSignal.timeout(5_000),
      },
    );

    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{
      path: string;
      confidence: number;
    }>;
    return rows.length > 0 ? rows[0] : null;
  } catch {
    return null;
  }
}

/**
 * Strengthen an existing entry (M1 reinforcement pattern).
 * Atomic server-side: confidence += 0.1 * (1 - current), reinforcement_count++
 * (C2 audit fix: eliminates read-modify-write race condition)
 */
export async function pgReinforce(path: string): Promise<boolean> {
  const apiKey = getApiKey();
  if (!apiKey) return false;

  try {
    const res = await fetch(`${RPC_URL}/kb_reinforce`, {
      method: "POST",
      headers: supabaseHeaders(apiKey),
      body: JSON.stringify({ p_path: path }),
      signal: AbortSignal.timeout(5_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Check if pgvector is available (COMMIT_DB_KEY configured).
 */
export function isPgvectorEnabled(): boolean {
  return !!getApiKey();
}
