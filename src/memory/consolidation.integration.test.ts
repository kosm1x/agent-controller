/**
 * Memory consolidation on the real schema.
 *
 * consolidation.test.ts stubs `prepare`, so none of the module's DELETE or
 * SELECT statements ever meet the real `conversations` table, its FTS delete
 * trigger or the `conversation_embeddings` ON DELETE CASCADE. These cases run
 * every statement on `initDatabase(":memory:")` and assert the rows left.
 *
 * The module's windows are SQLite `datetime('now', …)`, so seeds are written
 * relative to SQLite's own clock, far from every boundary (days, not seconds).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { runConsolidation } from "./consolidation.js";

// A shared 100-character head. Only rows of one bank with the same whole text
// are copies of each other; sharing this head alone does not make a copy.
const PREFIX = "shared memory prefix ".padEnd(100, "x");

function seed(
  bank: string,
  content: string,
  tier: number,
  ageDays: number,
): number {
  return Number(
    getDatabase()
      .prepare(
        `INSERT INTO conversations (bank, content, trust_tier, created_at)
         VALUES (?, ?, ?, datetime('now', '-' || ? || ' days'))`,
      )
      .run(bank, content, tier, ageDays).lastInsertRowid,
  );
}

function embed(id: number): void {
  getDatabase()
    .prepare(
      "INSERT INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)",
    )
    .run(id, Buffer.alloc(8));
}

function ids(): number[] {
  return (
    getDatabase()
      .prepare("SELECT id FROM conversations ORDER BY id")
      .all() as Array<{ id: number }>
  ).map((r) => r.id);
}

function ftsHits(token: string): number {
  return (
    getDatabase()
      .prepare(
        "SELECT COUNT(*) AS cnt FROM conversations_fts WHERE conversations_fts MATCH ?",
      )
      .get(`"${token}"`) as { cnt: number }
  ).cnt;
}

beforeEach(() => {
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
});

describe("runConsolidation on the real schema", () => {
  it("keeps the newest copy of a duplicate group, prunes aged tier 2/3/4 rows, and drops their embeddings and FTS entries", async () => {
    // Exact copies in an ordinary bank: same tier, the newer copy survives.
    const dupOld = seed("mc-jarvis", `${PREFIX} tokendup`, 3, 5);
    const dupNew = seed("mc-jarvis", `${PREFIX} tokendup`, 3, 3);
    // Shares the first 50 characters only: a different group, never a duplicate.
    const near = seed("mc-jarvis", `${PREFIX.slice(0, 50)}different tail`, 3, 10);
    // The same 100-character prefix in another bank is its own group.
    const otherBank = seed("mc-other", `${PREFIX} tokenotherbank`, 3, 4);
    // The protected bank is never deduplicated.
    const sysA = seed("mc-system", `${PREFIX} tokensysa`, 3, 5);
    const sysB = seed("mc-system", `${PREFIX} tokensysb`, 3, 3);
    // Age prune: tier 4 after 60 days, tier 3 after 180, tier 2 after 365;
    // tier 1 never.
    const t4Old = seed("mc-jarvis", "unverified tokentfourold", 4, 61);
    const t4New = seed("mc-jarvis", "unverified recent", 4, 30);
    const t3Old = seed("mc-jarvis", "provisional tokentthreeold", 3, 181);
    const t3New = seed("mc-jarvis", "provisional recent", 3, 90);
    const t1Old = seed("mc-jarvis", "verified ancient", 1, 400);
    const t2Old = seed("mc-jarvis", "inferred ancient", 2, 400);
    embed(dupOld);
    embed(dupNew);
    embed(t4Old);

    const report = await runConsolidation();

    expect(report.orient).toEqual({
      "mc-jarvis": 9,
      "mc-other": 1,
      "mc-system": 2,
    });
    expect(report.duplicatesRemoved).toBe(1);
    expect(report.staleCandidates).toBe(3);
    expect(report.pruned).toBe(3);
    expect(report.remaining).toBe(8);
    expect(ids()).toEqual(
      [dupNew, near, otherBank, sysA, sysB, t4New, t3New, t1Old].sort(
        (a, b) => a - b,
      ),
    );

    // The embedding follows its deleted parent row (ON DELETE CASCADE).
    const embedded = (
      getDatabase()
        .prepare(
          "SELECT conversation_id FROM conversation_embeddings ORDER BY conversation_id",
        )
        .all() as Array<{ conversation_id: number }>
    ).map((r) => r.conversation_id);
    expect(embedded).toEqual([dupNew]);

    // The FTS delete trigger removed the deleted rows from full-text search.
    expect(ftsHits("tokendup")).toBe(1);
    expect(ftsHits("tokentfourold")).toBe(0);
    expect(ftsHits("tokentthreeold")).toBe(0);
  });

  it("never prunes an aged row in the protected bank", async () => {
    const sysOld = seed("mc-system", "directive tokensysold", 4, 61);
    seed("mc-jarvis", "unverified tokenplainold", 4, 61);

    const report = await runConsolidation();

    expect(report.pruned).toBe(1);
    expect(report.remaining).toBe(1);
    expect(ids()).toEqual([sysOld]);
    expect(ftsHits("tokenplainold")).toBe(0);
  });

  it("is a no-op on a table with nothing to remove", async () => {
    const a = seed("mc-jarvis", "first unique memory", 3, 1);
    const b = seed("mc-jarvis", "second unique memory", 4, 1);

    const report = await runConsolidation();

    expect(report).toMatchObject({
      orient: { "mc-jarvis": 2 },
      staleCandidates: 0,
      duplicatesRemoved: 0,
      pruned: 0,
      remaining: 2,
    });
    expect(ids()).toEqual([a, b]);
  });

  // trust_tier 1 is the most trusted tier (schema.sql): a duplicate group keeps
  // its most trusted copy, and recency only breaks a tie between equal tiers.
  it("keeps the most trusted copy (lowest trust_tier) of a duplicate group even when it is the older one", async () => {
    const trusted = seed("mc-jarvis", `${PREFIX} tokentrust`, 1, 5);
    seed("mc-jarvis", `${PREFIX} tokentrust`, 4, 3);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(1);
    expect(ids()).toEqual([trusted]);
    expect(ftsHits("tokentrust")).toBe(1);
  });

  it("orders every tier, not only the extremes: of tier 3 (newest), 2 and 1 (oldest) copies only the tier-1 copy is left", async () => {
    seed("mc-jarvis", `${PREFIX} tokentier`, 3, 2);
    seed("mc-jarvis", `${PREFIX} tokentier`, 2, 4);
    const tierOne = seed("mc-jarvis", `${PREFIX} tokentier`, 1, 6);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(2);
    expect(ids()).toEqual([tierOne]);
  });

  it("removes repeated copies in any tier: two most-trusted copies keep only the newest", async () => {
    seed("mc-jarvis", `${PREFIX} tokenverified`, 1, 5);
    const newest = seed("mc-jarvis", `${PREFIX} tokenverified`, 1, 3);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(1);
    expect(ids()).toEqual([newest]);
  });

  it("keeps two rows of one bank that share their first 100 characters but differ after them", async () => {
    const a = seed("mc-jarvis", `${PREFIX} tokenheadone`, 3, 5);
    const b = seed("mc-jarvis", `${PREFIX} tokenheadtwo`, 3, 3);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(0);
    expect(ids()).toEqual([a, b]);
  });

  it("keeps exact copies that sit in different banks", async () => {
    const a = seed("mc-jarvis", `${PREFIX} tokenbanks`, 3, 5);
    const b = seed("mc-other", `${PREFIX} tokenbanks`, 3, 3);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(0);
    expect(ids()).toEqual([a, b]);
  });

  it("keeps exact copies in the protected bank", async () => {
    const a = seed("mc-system", `${PREFIX} tokensyscopy`, 3, 5);
    const b = seed("mc-system", `${PREFIX} tokensyscopy`, 3, 3);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(0);
    expect(ids()).toEqual([a, b]);
  });

  it("keeps rows of one bank whose text differs only in case or trailing spaces", async () => {
    const lower = `${PREFIX} tokenstrict`;
    const a = seed("mc-jarvis", lower, 3, 5);
    const b = seed("mc-jarvis", lower.toUpperCase(), 3, 4);
    const c = seed("mc-jarvis", `${lower} `, 3, 3);

    const report = await runConsolidation();

    expect(report.duplicatesRemoved).toBe(0);
    expect(ids()).toEqual([a, b, c]);
  });

  // Tier 2 expires at 365 days. Both rows sit half a day from that limit rather
  // than on a whole day, so a limit moved by one day either way decides their
  // fate without a seconds race between the seed and the prune.
  it("prunes a tier-2 row older than 365 days with its embedding and FTS entry, and keeps one younger", async () => {
    const old = seed("mc-jarvis", "inferred tokentwoold", 2, 365.5);
    const young = seed("mc-jarvis", "inferred recent", 2, 364.5);
    embed(old);
    embed(young);

    const report = await runConsolidation();

    expect(report.pruned).toBe(1);
    expect(ids()).toEqual([young]);
    const embedded = (
      getDatabase()
        .prepare("SELECT conversation_id FROM conversation_embeddings")
        .all() as Array<{ conversation_id: number }>
    ).map((r) => r.conversation_id);
    expect(embedded).toEqual([young]);
    expect(ftsHits("tokentwoold")).toBe(0);
  });

  it("never prunes a tier-1 row, however old", async () => {
    const verified = seed("mc-jarvis", "verified ancient", 1, 400);

    const report = await runConsolidation();

    expect(report.pruned).toBe(0);
    expect(ids()).toEqual([verified]);
  });

  it("never prunes an aged tier-2 row in the protected bank", async () => {
    const sysOld = seed("mc-system", "directive tokensystwo", 2, 400);
    seed("mc-jarvis", "inferred tokenplaintwo", 2, 400);

    const report = await runConsolidation();

    expect(report.pruned).toBe(1);
    expect(ids()).toEqual([sysOld]);
  });

  it("counts as stale candidates exactly the rows the prune removes", async () => {
    seed("mc-jarvis", "unverified stale", 4, 61);
    seed("mc-jarvis", "provisional stale", 3, 181);
    seed("mc-jarvis", "inferred stale", 2, 400);
    seed("mc-jarvis", "inferred fresh", 2, 364.5);
    seed("mc-jarvis", "verified ancient", 1, 400);
    seed("mc-system", "directive ancient", 2, 400);

    const report = await runConsolidation();

    expect(report.pruned).toBe(3);
    expect(report.staleCandidates).toBe(report.pruned);
  });

  // The figure reports what the prune can act on, so the protected bank is
  // excluded from it exactly as it is from the prune.
  it("counts as stale candidates only rows outside the protected bank", async () => {
    const sysT4 = seed("mc-system", "directive tokensystfour", 4, 61);
    const sysT3 = seed("mc-system", "directive tokensysthree", 3, 181);
    seed("mc-jarvis", "unverified tokenplainstale", 4, 61);

    const report = await runConsolidation();

    expect(report.staleCandidates).toBe(1);
    expect(report.pruned).toBe(1);
    expect(ids()).toEqual([sysT4, sysT3]);
  });
});
