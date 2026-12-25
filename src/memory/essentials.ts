/**
 * Essential Facts Layer (v6.5 M2) — compact identity/context block for LLM wake-up.
 *
 * Selects top memories by composite score (trust × recency × reinforcement)
 * and formats them, dated, as a block of up to ~300 tokens for a chat prompt whose
 * conversation holds no earlier turns.
 * Inspired by mempalace's L0+L1 layered wake-up pattern.
 *
 * Cache: refreshed every 5 minutes to avoid recomputing per request.
 */

import { getDatabase } from "../db/index.js";
import { readThreadClears } from "../db/thread-clears.js";
import { scrubSecrets } from "../lib/secret-refs.js";
import { mexDayTag } from "../lib/timezone.js";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const ESSENTIALS_LIMIT = 12;
const CACHE_TTL_MS = 5 * 60_000; // 5 minutes
const MAX_CHARS = 1200; // ~300 tokens hard cap

// ---------------------------------------------------------------------------
// Cache
// ---------------------------------------------------------------------------

let cachedBlock: string | null = null;
let cacheTimestamp = 0;

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

/**
 * Composite score: trust weight × recency × reinforcement bonus.
 * Higher = more essential. Tier 1 verified facts from recent days dominate.
 */
function scoreMemory(
  trustTier: number,
  ageDays: number,
  accessCount: number,
): number {
  const trustWeight = [0, 1.0, 0.8, 0.6, 0.4][trustTier] ?? 0.4;
  const recency = 1 / (1 + ageDays / 30);
  const reinforcement = 1 + Math.min(accessCount, 10) * 0.1;
  return trustWeight * recency * reinforcement;
}

// ---------------------------------------------------------------------------
// Cleared threads
// ---------------------------------------------------------------------------

/**
 * The clause that leaves out a row stored up to the clear of the channel in its
 * own tags, and its parameter; both empty when no thread was cleared.
 */
function clearedRowsFilter(now: number): { clause: string; params: string[] } {
  const clears = readThreadClears(now);
  if (Object.keys(clears).length === 0) return { clause: "", params: [] };
  // Both sides are whole seconds, so a row of the clear's own second is out.
  return {
    clause: `AND NOT EXISTS (
             SELECT 1 FROM json_each(CASE WHEN json_valid(c.tags) THEN c.tags ELSE '[]' END) tag
             JOIN json_each(?) cleared ON cleared.key = tag.value
             WHERE c.created_at <= datetime(cleared.value / 1000, 'unixepoch'))`,
    params: [JSON.stringify(clears)],
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Get a compact block of essential facts for system prompt injection.
 * Returns empty string if no memories exist.
 */
export function getEssentialFacts(bank = "mc-jarvis"): string {
  const now = Date.now();
  if (cachedBlock !== null && now - cacheTimestamp < CACHE_TTL_MS) {
    return scrubSecrets(cachedBlock); // a value saved since the block was built
  }

  try {
    const db = getDatabase();
    const cleared = clearedRowsFilter(now);

    // Fetch recent high-trust memories with access metadata
    const rows = db
      .prepare(
        `SELECT c.content, c.trust_tier, c.created_at,
                (SELECT COUNT(*) FROM conversation_embeddings ce WHERE ce.conversation_id = c.id) as has_embed
         FROM conversations c
         WHERE c.bank = ? AND c.trust_tier <= 2 ${cleared.clause}
         ORDER BY c.trust_tier ASC, c.created_at DESC
         LIMIT 100`,
      )
      .all(bank, ...cleared.params) as Array<{
      content: string;
      trust_tier: number;
      created_at: string;
      has_embed: number;
    }>;

    if (rows.length === 0) {
      cachedBlock = "";
      cacheTimestamp = now;
      return "";
    }

    // Score and rank
    const scored = rows.map((r) => {
      const ageDays = Math.max(
        0,
        (now - new Date(r.created_at + "Z").getTime()) / 86_400_000,
      );
      return {
        // Ruling 3c (audit R3 B1): this block goes into chat prompts; a
        // row stored in clear is scrubbed here, before the per-entry cut.
        content: scrubSecrets(r.content),
        createdAt: r.created_at,
        score: scoreMemory(r.trust_tier, ageDays, r.has_embed),
      };
    });

    scored.sort((a, b) => b.score - a.score);

    // Build compact block within character budget
    const lines: string[] = [];
    let totalChars = 0;
    for (const entry of scored.slice(0, ESSENTIALS_LIMIT)) {
      // Truncate individual entries to keep block compact
      const content =
        entry.content.length > 150
          ? entry.content.slice(0, 147) + "..."
          : entry.content;
      const line = `• ${mexDayTag(entry.createdAt)}${content}`;
      // The budget counts the line as shown, with the newline before it.
      if (totalChars + line.length + 1 > MAX_CHARS) break;
      lines.push(line);
      totalChars += line.length + 1;
    }

    if (lines.length === 0) {
      cachedBlock = "";
      cacheTimestamp = now;
      return "";
    }

    cachedBlock = `[Fragments of recent exchanges, with their dates — ${lines.length}]\n${lines.join("\n")}`;
    cacheTimestamp = now;
    return cachedBlock;
  } catch {
    // Best-effort — don't crash the runner
    return "";
  }
}

/** Clear the cache (for testing, after memory changes and at the clear of a thread). */
export function clearEssentialsCache(): void {
  cachedBlock = null;
  cacheTimestamp = 0;
}
