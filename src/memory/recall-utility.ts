/**
 * Recall utility instrumentation — answers "was this recall actually used?"
 *
 * Workflow:
 *   1. logRecall() inserts a row at recall time with {bank, query, source,
 *      result_snippets, latency_ms}, was_used=NULL, task_id=NULL.
 *   2. markRecallUtility() runs at turn end (startCompletionLearning). Given
 *      the final assistant text + taskId, it claims unmatched rows from the
 *      last MATCH_WINDOW_MS, substring-matches snippets against the text, and
 *      writes was_used + used_count + task_id + checked_at.
 *
 * Aggregates are queryable via mc-ctl recall-utility. The signal is directional
 * (text-substring overlap), not perfect — agents that paraphrase recalled
 * content will register as "unused" even when the recall informed them. Used
 * to compare cohorts (Hindsight vs sqlite-fallback), not as ground truth.
 */

import { getDatabase, writeWithRetry } from "../db/index.js";
import type { RecallMode } from "./recall-mode.js";
import type { MemoryItem, RecallCaller } from "./types.js";
import { recordRecallOutcomes } from "../observability/prometheus.js";
import { errMsg } from "../lib/err-msg.js";
import { redactSecretText } from "../lib/redact-secrets.js";

/** Time window for claiming unmatched recall rows during a turn-end sweep. */
export const MATCH_WINDOW_MS = 60_000;

/**
 * Minimum snippet length to consider for substring matching.
 *
 * Floor was raised 30 → 50 (qa-auditor W2, 2026-04-29) because 30-char
 * snippets like "the user mentioned the migration" trivially match across
 * unrelated turns and inflate was_used. 50 chars is short enough to fit a
 * single distinctive sentence fragment, long enough that boilerplate-only
 * matches collapse to was_used=0. Calibrate against 2 weeks of data before
 * trusting the headline ratio.
 */
export const SNIPPET_MIN_CHARS = 50;

/** Snippet cap — long enough to be specific, short enough to survive truncation. */
export const SNIPPET_MAX_CHARS = 80;

/** Per-result snippets to fingerprint. Most memories yield 1-2 useful chunks. */
const MAX_SNIPPETS_PER_RESULT = 2;

/**
 * Max recall rows to log/match per turn — sanity ceiling against runaway loops.
 * Note (qa-auditor W6, 2026-04-29): if a swarm runner exceeds this in 60s, the
 * surplus rows stay was_used=NULL forever. Acceptable today (organic traffic
 * < 5 recalls/turn). Add a periodic reaper if NULL backlog grows visibly via
 * `mc-ctl recall-utility`.
 */
const MAX_ROWS_PER_SWEEP = 50;

/**
 * Strip credential shapes out of strings before they hit mc.db.
 * Defense-in-depth — the user may paste secrets in chat that flow into recall
 * queries / source memories. The shapes are the shared list
 * (`src/lib/redact-secrets.ts`, the one list every redaction path uses); each
 * is replaced by a `[REDACTED-<KIND>]` marker so the structure stays visible
 * while the value is lost. Memory text does not get the generic 40+ hex rule
 * (commit hashes and sha256 ids are ordinary content here), and its name-led
 * rules fire only on secret-like names and values (`namedValues:
 * "secret-like"`): a fact such as `auth_mode=oauth` or `token_budget=5000`
 * is the operator's own data, and losing it silently costs more than a
 * missed low-entropy value.
 */
export function redactSecrets(text: string): string {
  return redactSecretText(text, { style: "kind", namedValues: "secret-like" });
}

/** Normalize whitespace + cap length, used on queries before insert. */
function sanitizeQuery(text: string, max = 500): string {
  return redactSecrets(text).replace(/\s+/g, " ").trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Token overlap matcher (Ship B, 2026-04-30)
// ---------------------------------------------------------------------------
// Verbatim substring matching missed every paraphrased response (24h audit on
// 2026-04-30 saw 0% utility while sampled rows showed responses clearly using
// recalled content under different wording). Token overlap catches paraphrase
// without inviting trivial matches: ≥4-char content tokens, accent-stripped,
// stopword-filtered, ≥3 distinct overlapping tokens required for a match.

/**
 * Minimum distinct content tokens overlapping snippet ↔ response for a match.
 *
 * Set to 4 (qa-auditor W1, 2026-04-30): with snippets of 50-80 chars yielding
 * ~10-12 candidate content tokens, an absolute count of 3 leaves little
 * headroom over ambient agent vocabulary (`task`, `code`, `file`, `data`,
 * `name`, `here`, etc. that aren't in STOPWORDS but recur across unrelated
 * turns). 4 keeps the realistic paraphrase test's overlap=5 above threshold
 * while suppressing 3-ambient-token coincidences.
 */
export const MIN_OVERLAP_TOKENS = 4;

/** Minimum token character length to count as "content". */
const TOKEN_MIN_CHARS = 4;

/**
 * High-frequency function/filler words ≥4 chars in EN + ES that would slip
 * through the length filter. Tight by design — we'd rather miss a match
 * than false-positive on boilerplate. Tuned against this session's audit
 * rows (Williams Radar, identity, Hindsight queries).
 */
const STOPWORDS = new Set([
  // EN
  "this",
  "that",
  "with",
  "from",
  "have",
  "they",
  "them",
  "into",
  "just",
  "like",
  "very",
  "well",
  "were",
  "what",
  "when",
  "your",
  "been",
  "than",
  "then",
  "more",
  "most",
  "such",
  "some",
  "only",
  "over",
  "much",
  "many",
  "make",
  "made",
  "said",
  "same",
  "also",
  "even",
  "each",
  "want",
  "used",
  "does",
  "doing",
  "done",
  "about",
  "after",
  "again",
  "before",
  "being",
  "could",
  "every",
  "having",
  "never",
  "other",
  "since",
  "there",
  "these",
  "thing",
  "those",
  "where",
  "which",
  "while",
  "would",
  "should",
  "must",
  // ES
  "esto",
  "este",
  "esta",
  "estos",
  "estas",
  "para",
  "pero",
  "porque",
  "como",
  "cuando",
  "donde",
  "todo",
  "toda",
  "todos",
  "todas",
  "nada",
  "mucho",
  "muchos",
  "muchas",
  "poco",
  "menos",
  "ahora",
  "antes",
  "luego",
  "puede",
  "puedo",
  "tiene",
  "tienes",
  "tienen",
  "tener",
  "hacer",
  "hace",
  "hacen",
  "haces",
  "sobre",
  "entre",
  "hasta",
  "hacia",
  "ante",
  "tras",
  "siempre",
  "tambien",
  "solo",
  "tanto",
  "sera",
  "sido",
  "siendo",
  "estar",
  "estoy",
  "estamos",
  "estan",
  "estaba",
  "estado",
  "haber",
  "haya",
  "hayan",
  "habia",
  "aquel",
  "esos",
  "aquellos",
  "ellos",
  "ellas",
  "nosotros",
  "mismo",
  "misma",
  "mismos",
  "otro",
  "otra",
  "otros",
  "otras",
  "cada",
  "alguno",
  "alguna",
  "algunos",
  "algunas",
]);

/**
 * Lowercase + NFD-decompose + strip diacritics. So "publicación" and
 * "publicacion" tokenize identically.
 */
function foldToAscii(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "");
}

/**
 * Extract distinct content tokens from text. Returns lowercased, accent-
 * stripped tokens of length ≥ TOKEN_MIN_CHARS, with stopwords removed.
 * Exported for tests and for the recall-compare tool (Ship C).
 *
 * Tokenization splits on any non-alphanumeric character, so `_` and `-`
 * become separators. This deliberately fragments compound identifiers
 * (`mission-control` → `mission`,`control`; `task_id` → `task`,`id` (drop)).
 * Reasoning: responses rarely echo identifiers byte-for-byte; they
 * paraphrase to "the mission control service" — keeping the parts as
 * separate tokens improves overlap recall on paraphrased text. Cost: an
 * occasional double-count when both halves of a compound appear in the
 * response (acceptable given the threshold of 4 absolute distinct tokens).
 */
export function extractContentTokens(text: string): Set<string> {
  const folded = foldToAscii(text);
  const tokens = new Set<string>();
  for (const tok of folded.split(/[^a-z0-9]+/)) {
    if (tok.length < TOKEN_MIN_CHARS) continue;
    if (STOPWORDS.has(tok)) continue;
    tokens.add(tok);
  }
  return tokens;
}

/**
 * Token overlap between snippet and response. Returns:
 *   { overlap: number of distinct snippet tokens that appear in response,
 *     score: overlap / max(snippet token count, 1) ∈ [0,1] }
 *
 * Independent of order, length, casing, accents.
 */
export function tokenOverlap(
  snippet: string,
  response: string,
): { overlap: number; score: number } {
  const snippetTokens = extractContentTokens(snippet);
  if (snippetTokens.size === 0) return { overlap: 0, score: 0 };
  const responseTokens = extractContentTokens(response);
  let overlap = 0;
  for (const t of snippetTokens) {
    if (responseTokens.has(t)) overlap++;
  }
  return { overlap, score: overlap / snippetTokens.size };
}

interface LogRecallInput {
  bank: string;
  query: string;
  /** Where the recall results came from. */
  source:
    | "hindsight"
    | "sqlite-fallback"
    | "sqlite-fallback-opt-in"
    | "sqlite-only"
    | "sqlite-primary"
    | "circuit-open"
    | "bank-disabled"
    | "rerank-opt-out"
    | "jme"
    /** Agent-memory plan P1 shadow: precedents were computed + logged, NOT
     * injected. A `was_used` hit here means the reply re-derived what the
     * precedent already said — relevance evidence, not usage. */
    | "precedents-shadow";
  /** Results AFTER the outcome filter has run. result_count and snippets in
   * the audit row reflect what the agent saw, not what the vendor returned. */
  results: MemoryItem[];
  latencyMs: number;
  /** Count of vendor results dropped by the recall-side outcome filter. */
  excludedCount?: number;
  /**
   * Distribution of input items by outcome class. Persisted as JSON to
   * recall_audit.outcome_breakdown so we can compute "what fraction of
   * recalled material was failure narrative" over time without re-parsing
   * snippets. Keys: success, concerns, failed, unknown. (queue #7 part 2)
   */
  outcomeBreakdown?: {
    success: number;
    concerns: number;
    failed: number;
    unknown: number;
  };
  /**
   * Stable per-result IDs for this recall (queue #8), aligned by index with
   * `results`. JSON array. Lets per-memory utility analysis cross-reference
   * rows against retain history. Populated on the hindsight, JME, precedents
   * and sqlite-primary (`conversations.id`, queue 4bt) paths. When given,
   * `snippet_counts` is written beside it so `markRecallUtility` can map
   * matched snippets back to these IDs (`used_ids`).
   */
  topKIds?: string[];
  /**
   * Conway Pattern 3 named recall mode (v7.7 Spine 6) — persisted to
   * recall_audit.mode. Omitted → NULL (rows from before the column landed).
   */
  mode?: RecallMode;
  /** Who asked for the recall — persisted to recall_audit.caller. Omitted → NULL. */
  caller?: RecallCaller;
}

/**
 * Strip common framing prefixes from memory content so snippets stay distinctive.
 * Examples removed:
 *   "[AUTO-PERSIST task=abc...]\nUser: "
 *   "User: ... Jarvis: "
 */
const PREFIX_STRIP = [
  /^\[AUTO-PERSIST[^\]]*\]\s*/i,
  /^User:\s+/i,
  /^Jarvis:\s+/i,
  /^Usuario:\s+/i,
];

function stripPrefix(text: string): string {
  let cleaned = text.trim();
  for (const re of PREFIX_STRIP) {
    cleaned = cleaned.replace(re, "");
  }
  return cleaned.trim();
}

/**
 * Derive up to MAX_SNIPPETS_PER_RESULT distinctive substrings from a memory.
 * - Snippet 1: first SNIPPET_MAX_CHARS chars after prefix strip
 * - Snippet 2: middle window (skips repetitive headers, more discriminating)
 * Returns [] when content is too short to fingerprint reliably.
 */
export function deriveSnippets(content: string): string[] {
  // Redact secrets BEFORE prefix-stripping so we never emit a fingerprint
  // containing a credential the user pasted into chat (qa-auditor W3).
  const cleaned = stripPrefix(redactSecrets(content));
  if (cleaned.length < SNIPPET_MIN_CHARS) return [];

  const snippets: string[] = [];

  // Snippet 1 — head
  snippets.push(cleaned.slice(0, SNIPPET_MAX_CHARS));

  // Snippet 2 — middle (only if content long enough to have a distinct middle)
  if (
    cleaned.length >= SNIPPET_MAX_CHARS * 2 &&
    snippets.length < MAX_SNIPPETS_PER_RESULT
  ) {
    const mid = Math.floor(cleaned.length / 2) - SNIPPET_MAX_CHARS / 2;
    snippets.push(cleaned.slice(mid, mid + SNIPPET_MAX_CHARS));
  }

  return [...new Set(snippets.map((s) => s.trim()))].filter(
    (s) => s.length >= SNIPPET_MIN_CHARS,
  );
}

/**
 * Insert a recall_audit row capturing what came back from a recall call.
 * Fire-and-forget — never throws to the caller; logs and returns on failure.
 */
export function logRecall(input: LogRecallInput): void {
  try {
    const db = getDatabase();

    // snippetCounts[i] = snippets result i actually contributed to
    // allSnippets (after its own dedupe and the shared cap), so
    // sum(snippetCounts) === allSnippets.length; results past the cap get 0.
    const allSnippets: string[] = [];
    const snippetCounts: number[] = [];
    for (const r of input.results) {
      let n = 0;
      if (allSnippets.length < MAX_SNIPPETS_PER_RESULT * 10) {
        for (const s of deriveSnippets(r.content)) {
          if (allSnippets.length >= MAX_SNIPPETS_PER_RESULT * 10) break;
          allSnippets.push(s);
          n++;
        }
      }
      snippetCounts.push(n);
    }

    // Queue #7 part 3 (2026-05-07): bump Prom counter from the breakdown so
    // mc_recall_outcome_total stays in lockstep with the persisted JSON.
    // SV1+W3 audit fixes: static import + local destructure to drop the
    // non-null assertion that was brittle to future refactors.
    const breakdown = input.outcomeBreakdown;
    if (breakdown) {
      recordRecallOutcomes(input.bank, breakdown);
    }
    const breakdownJson = breakdown ? JSON.stringify(breakdown) : null;
    const topKJson =
      input.topKIds && input.topKIds.length > 0
        ? JSON.stringify(input.topKIds)
        : null;
    const snippetCountsJson = topKJson ? JSON.stringify(snippetCounts) : null;
    writeWithRetry(() =>
      db
        .prepare(
          `INSERT INTO recall_audit
             (bank, query, source, result_count, result_snippets, latency_ms, excluded_count, outcome_breakdown, top_k_ids, mode, snippet_counts, caller)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.bank,
          sanitizeQuery(input.query),
          input.source,
          input.results.length,
          JSON.stringify(allSnippets),
          input.latencyMs,
          input.excludedCount ?? 0,
          breakdownJson,
          topKJson,
          input.mode ?? null,
          snippetCountsJson,
          input.caller ?? null,
        ),
    );
  } catch (err) {
    // Instrumentation must never break the recall path
    console.warn(
      "[recall-audit] logRecall failed:",
      errMsg(err),
    );
  }
}

/**
 * `used_ids` (queue 4bt P2 Step 0): the `top_k_ids` entries (opaque strings,
 * copied as-is) of the results that own at least one matched snippet, via
 * `snippet_counts`. NULL when either array is absent or malformed, their
 * lengths differ, or the counts do not sum to the stored snippet count.
 * Limitation: a result that contributed 0 snippets (content too short to
 * fingerprint, or past the 20-snippet cap) can never be marked used by this
 * signal.
 */
function usedIdsJson(
  topKRaw: string | null,
  countsRaw: string | null,
  snippetTotal: number,
  matched: number[],
): string | null {
  if (!topKRaw || !countsRaw) return null;
  let ids: unknown;
  let counts: unknown;
  try {
    ids = JSON.parse(topKRaw);
    counts = JSON.parse(countsRaw);
  } catch {
    return null;
  }
  if (!Array.isArray(ids) || !Array.isArray(counts)) return null;
  if (ids.length !== counts.length) return null;
  if (!counts.every((c) => Number.isInteger(c) && c >= 0)) return null;
  if (counts.reduce((a: number, c: number) => a + c, 0) !== snippetTotal) {
    return null;
  }
  const owner: number[] = [];
  counts.forEach((c: number, r) => {
    for (let k = 0; k < c; k++) owner.push(r);
  });
  const usedResults = new Set(matched.map((i) => owner[i]));
  return JSON.stringify(ids.filter((_, r) => usedResults.has(r)));
}

interface MarkUtilityInput {
  taskId: string;
  responseText: string;
  /** Override the default 60s window — useful for tests. */
  windowMs?: number;
  /** Override the now() reference — useful for tests. */
  nowMs?: number;
}

interface MarkUtilityResult {
  /** Number of recall_audit rows updated. */
  updated: number;
  /** Of those, how many had any snippet match. */
  used: number;
}

/**
 * Claim unmatched recall_audit rows from the last MATCH_WINDOW_MS, dual-
 * signal match each row's snippets against responseText, and write
 * was_used + task_id + match_type + overlap_score.
 *
 * Two signals (Ship B, 2026-04-30):
 *   1. Verbatim substring (snippet appears in response, case-insensitive,
 *      length ≥ SNIPPET_MIN_CHARS) → match_type='verbatim', score=1.0
 *   2. Token overlap (≥ MIN_OVERLAP_TOKENS distinct content tokens in
 *      common, length ≥4, stopwords stripped, accents folded) →
 *      match_type='token-overlap', score = overlap / snippetTokenCount
 *   3. Neither → match_type='none', score = best partial overlap (still
 *      stored for diagnostics; useful when tuning the threshold)
 *
 * was_used = 1 IFF (1) OR (2). Row-level match_type is the strongest match
 * across all snippets. used_count counts snippets that matched by either
 * signal.
 */
export function markRecallUtility(input: MarkUtilityInput): MarkUtilityResult {
  const { taskId, responseText, windowMs, nowMs } = input;
  const db = getDatabase();

  const window = windowMs ?? MATCH_WINDOW_MS;
  const cutoffMs = (nowMs ?? Date.now()) - window;
  const cutoffIso = new Date(cutoffMs)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);

  let rows: Array<{
    id: number;
    result_snippets: string;
    top_k_ids: string | null;
    snippet_counts: string | null;
  }>;
  try {
    rows = db
      .prepare(
        `SELECT id, result_snippets, top_k_ids, snippet_counts FROM recall_audit
         WHERE was_used IS NULL AND created_at >= ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(cutoffIso, MAX_ROWS_PER_SWEEP) as Array<{
      id: number;
      result_snippets: string;
      top_k_ids: string | null;
      snippet_counts: string | null;
    }>;
  } catch (err) {
    console.warn(
      "[recall-audit] sweep query failed:",
      errMsg(err),
    );
    return { updated: 0, used: 0 };
  }

  if (rows.length === 0) return { updated: 0, used: 0 };

  const responseLower = responseText.toLowerCase();
  const update = db.prepare(
    `UPDATE recall_audit
     SET was_used = ?, used_count = ?, task_id = ?, checked_at = datetime('now'),
         match_type = ?, overlap_score = ?, used_ids = ?
     WHERE id = ? AND was_used IS NULL`,
  );

  let updated = 0;
  let used = 0;

  for (const row of rows) {
    let snippets: string[];
    try {
      snippets = JSON.parse(row.result_snippets);
      if (!Array.isArray(snippets)) snippets = [];
    } catch {
      snippets = [];
    }

    let matchCount = 0;
    let bestScore = 0;
    let rowMatchType: "verbatim" | "token-overlap" | "none" = "none";
    const matched: number[] = []; // indexes into snippets

    for (let i = 0; i < snippets.length; i++) {
      const s = snippets[i];
      if (typeof s !== "string" || s.length < SNIPPET_MIN_CHARS) continue;

      // Signal 1: verbatim. Score is hardcoded 1.0 — this is the strongest
      // signal we have, but it conflates "agent quoted the snippet
      // verbatim" with "100% of recalled memory was used". Aggregates
      // (mc-ctl AVG(overlap_score)) for the verbatim cohort are biased
      // upward; the breakdown by match_type is the cleaner read for
      // quality-vs-quantity questions (qa-auditor W4).
      if (responseLower.includes(s.toLowerCase())) {
        matchCount++;
        matched.push(i);
        bestScore = 1.0;
        rowMatchType = "verbatim";
        continue;
      }

      // Signal 2: token overlap
      const { overlap, score } = tokenOverlap(s, responseText);
      if (score > bestScore) bestScore = score;
      if (overlap >= MIN_OVERLAP_TOKENS) {
        matchCount++;
        matched.push(i);
        if (rowMatchType === "none") rowMatchType = "token-overlap";
      }
    }

    const wasUsed = matchCount > 0 ? 1 : 0;
    const usedIds = usedIdsJson(
      row.top_k_ids,
      row.snippet_counts,
      snippets.length,
      matched,
    );
    try {
      const result = writeWithRetry(() =>
        update.run(
          wasUsed,
          matchCount,
          taskId,
          rowMatchType,
          bestScore,
          usedIds,
          row.id,
        ),
      );
      if (result.changes > 0) {
        updated++;
        if (wasUsed) used++;
      }
    } catch (err) {
      console.warn(
        "[recall-audit] update failed for row",
        row.id,
        errMsg(err),
      );
    }
  }

  return { updated, used };
}
