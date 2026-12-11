/**
 * CCP7: Memory Consolidation Cycle — 4-phase overnight process.
 *
 * Reduces memory noise by removing exact copies and pruning aged entries of
 * every tier below verified (tier 1).
 * Runs after overnight tuning (2:36 AM Tue/Thu/Sat).
 *
 * Phases:
 * 1. Orient — count entries by bank/tier/age
 * 2. Gather — find stale candidates (tier 2-4, old)
 * 3. Consolidate — remove exact copies (same bank + same whole content)
 * 4. Prune — delete aged-out entries (no VACUUM — it stalls the event loop)
 *
 * Safety: trust_tier 1 is the most trusted tier. The age-based prune never
 * deletes tier-1 (verified); tier-2 (inferred) goes after 365 days, tier 3
 * after 180 and tier 4 after 60. The duplicate phase deletes,
 * in any tier, rows of the same bank whose whole content is identical,
 * keeping the most trusted, newest one.
 * Never deletes bank="mc-system" (directives).
 */

import { getDatabase, writeWithRetry } from "../db/index.js";
import { clearVectorCache } from "./sqlite-backend.js";

/** Age thresholds for pruning by trust tier (days). */
const PRUNE_AGE: Record<number, number> = {
  4: 60, // unverified: prune after 60 days
  3: 180, // provisional: prune after 180 days
  2: 365, // inferred: prune after 365 days
};

/** Protected banks — never pruned. */
const PROTECTED_BANKS = new Set(["mc-system"]);

interface ConsolidationReport {
  /** Entries per bank before consolidation. */
  orient: Record<string, number>;
  /** Number of stale candidates found. */
  staleCandidates: number;
  /** Duplicates removed in consolidation phase. */
  duplicatesRemoved: number;
  /** Entries pruned by age+tier. */
  pruned: number;
  /** Total entries remaining. */
  remaining: number;
  durationMs: number;
}

/**
 * Phase 1: Orient — count entries by bank.
 */
function orient(): Record<string, number> {
  const db = getDatabase();
  const rows = db
    .prepare("SELECT bank, COUNT(*) as cnt FROM conversations GROUP BY bank")
    .all() as Array<{ bank: string; cnt: number }>;
  const counts: Record<string, number> = {};
  for (const row of rows) {
    counts[row.bank] = row.cnt;
  }
  return counts;
}

/**
 * Phase 2+3: Gather stale candidates and deduplicate.
 * Finds entries with the same bank and the same whole content (exact copies).
 * Keeps the most trusted (lowest trust_tier), then newest, copy. Deletes the rest.
 */
function consolidateDuplicates(): number {
  const db = getDatabase();

  // Single-pass windowed dedup (2026-07-05 efficiency audit): one windowed
  // DELETE, partitioned by bank and the whole content, keeps one survivor per
  // group of exact copies in a single scan: 1 is the most trusted tier, so the
  // most trusted copy (lowest trust_tier) wins, then the most recent.
  const bankExclusions = [...PROTECTED_BANKS].map(() => "?").join(",");
  const result = writeWithRetry(() =>
    db
      .prepare(
        `DELETE FROM conversations WHERE id IN (
           SELECT id FROM (
             SELECT id, ROW_NUMBER() OVER (
               PARTITION BY bank, content
               ORDER BY trust_tier ASC, created_at DESC
             ) AS rn
             FROM conversations
             WHERE bank NOT IN (${bankExclusions})
           ) WHERE rn > 1
         )`,
      )
      .run(...PROTECTED_BANKS),
  );
  return result.changes;
}

/**
 * Phase 4: Prune — delete aged-out entries by tier.
 * Tier 4 (unverified): > 60 days. Tier 3 (provisional): > 180 days.
 * Tier 2 (inferred): > 365 days. Never touches tier 1. Never touches
 * protected banks.
 */
function pruneStale(): number {
  const db = getDatabase();
  let totalPruned = 0;

  for (const [tier, maxAgeDays] of Object.entries(PRUNE_AGE)) {
    const bankExclusions = [...PROTECTED_BANKS].map(() => "?").join(",");
    const result = writeWithRetry(() =>
      db
        .prepare(
          `DELETE FROM conversations
           WHERE trust_tier = ?
             AND created_at < datetime('now', '-' || ? || ' days')
             AND bank NOT IN (${bankExclusions})`,
        )
        .run(Number(tier), maxAgeDays, ...PROTECTED_BANKS),
    );
    if (result.changes > 0) {
      console.log(
        `[consolidation] Pruned ${result.changes} tier-${tier} entries older than ${maxAgeDays} days`,
      );
    }
    totalPruned += result.changes;
  }

  return totalPruned;
}

/**
 * Run the full 4-phase consolidation cycle.
 * Returns a report with counts for monitoring.
 */
export async function runConsolidation(): Promise<ConsolidationReport> {
  const start = Date.now();
  console.log("[consolidation] Starting memory consolidation cycle");

  // Phase 1: Orient
  const counts = orient();
  const totalBefore = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(
    `[consolidation] Orient: ${totalBefore} total entries across ${Object.keys(counts).length} banks`,
  );

  // Phase 2+3: Consolidate duplicates
  const duplicatesRemoved = consolidateDuplicates();
  if (duplicatesRemoved > 0) {
    console.log(
      `[consolidation] Deduplicated: ${duplicatesRemoved} exact-copy entries removed`,
    );
  }

  // Count stale candidates (for reporting — before prune). Built from
  // PRUNE_AGE with the prune's date rule and protected-bank exclusion, so the
  // figure is what the prune can act on.
  const db = getDatabase();
  const staleRules = Object.entries(PRUNE_AGE);
  const staleWhere = staleRules
    .map(
      () => "(trust_tier = ? AND created_at < datetime('now', '-' || ? || ' days'))",
    )
    .join(" OR ");
  const staleBankExclusions = [...PROTECTED_BANKS].map(() => "?").join(",");
  const staleCount = (
    db
      .prepare(
        `SELECT COUNT(*) as cnt FROM conversations
         WHERE (${staleWhere})
           AND bank NOT IN (${staleBankExclusions})`,
      )
      .get(
        ...staleRules.flatMap(([tier, maxAgeDays]) => [Number(tier), maxAgeDays]),
        ...PROTECTED_BANKS,
      ) as { cnt: number }
  ).cnt;

  // Phase 4: Prune
  const pruned = pruneStale();

  // Deleted conversation ids can be reused by SQLite (no AUTOINCREMENT) —
  // drop the recall vector cache so a reused id can't serve a stale vector.
  if (duplicatesRemoved + pruned > 0) {
    clearVectorCache();
  }

  // No VACUUM here: on the ~380 MB mc.db it held the event loop 23–26 s per
  // run (audit 2026-09-22). Freed pages are reused by later inserts; a file
  // shrink stays a manual operator action (see db/retention.ts).

  // Final count
  const remaining = (
    db.prepare("SELECT COUNT(*) as cnt FROM conversations").get() as {
      cnt: number;
    }
  ).cnt;

  const durationMs = Date.now() - start;
  console.log(
    `[consolidation] Complete: removed ${duplicatesRemoved + pruned}, remaining ${remaining} (${durationMs}ms)`,
  );

  return {
    orient: counts,
    staleCandidates: staleCount,
    duplicatesRemoved,
    pruned,
    remaining,
    durationMs,
  };
}
