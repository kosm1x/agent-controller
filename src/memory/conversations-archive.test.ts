/**
 * The consolidation age prune copies each row to conversations_archive, with
 * its vector, in the transaction that deletes it, and conversation recall does
 * not read that table. Every case runs on a fresh in-memory database set up by
 * the REAL initDatabase; `embed` is stubbed, so no case reaches a provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const embedSpy = vi.fn(async (_text: string): Promise<Float32Array | null> => null);
vi.mock("./embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embeddings.js")>()),
  embed: (text: string) => embedSpy(text),
}));

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { runConsolidation } from "./consolidation.js";
import { serializeEmbedding } from "./embeddings.js";
import { SqliteMemoryBackend, clearVectorCache } from "./sqlite-backend.js";
import type { RecallOptions } from "./types.js";

type Row = {
  id?: number;
  bank?: string;
  tags?: string | null;
  content?: string;
  tier?: number;
  source?: string;
  ageDays?: number;
  embedding?: Buffer;
};

const prevFloor = process.env.MEMORY_RECALL_FLOOR;
let seq = 0;

/** One conversations row (a tier-3 row of today unless told otherwise), with a vector when one is given. */
function seed(r: Row = {}): number {
  const db = getDatabase();
  const id = Number(
    db
      .prepare(
        "INSERT INTO conversations (id, bank, tags, content, trust_tier, source, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now', '-' || ? || ' days'))",
      )
      .run(r.id ?? null, r.bank ?? "b1", r.tags ?? "[]", r.content ?? `row ${++seq}`, r.tier ?? 3, r.source ?? "agent", r.ageDays ?? 0)
      .lastInsertRowid,
  );
  if (r.embedding) {
    db.prepare("INSERT INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)").run(id, r.embedding);
  }
  return id;
}

const liveIds = () =>
  (getDatabase().prepare("SELECT id FROM conversations ORDER BY id").all() as Array<{ id: number }>).map((r) => r.id);
const vectorIds = () =>
  (
    getDatabase().prepare("SELECT conversation_id AS id FROM conversation_embeddings ORDER BY 1").all() as Array<{
      id: number;
    }>
  ).map((r) => r.id);
const archive = () =>
  getDatabase().prepare("SELECT * FROM conversations_archive ORDER BY conversation_id, id").all() as Array<
    Record<string, unknown>
  >;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  delete process.env.MEMORY_RECALL_FLOOR;
  initDatabase(":memory:");
  clearVectorCache();
  embedSpy.mockResolvedValue(null);
});
afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
  if (prevFloor === undefined) delete process.env.MEMORY_RECALL_FLOOR;
  else process.env.MEMORY_RECALL_FLOOR = prevFloor;
});

describe("the age prune archives what it removes", () => {
  it.each([
    { tier: 4, ageDays: 61, maxAgeDays: 60 },
    { tier: 3, ageDays: 181, maxAgeDays: 180 },
    { tier: 2, ageDays: 366, maxAgeDays: 365 },
  ])(
    "tier $tier, $ageDays days: the row leaves conversations and one archive row holds its values and vector bytes",
    async ({ tier, ageDays, maxAgeDays }) => {
      // A kept row first, so an archived conversation_id differs from the archive row's own id.
      const kept = seed();
      const embedding = Buffer.from([0, 1, 2, 250, 255, 0, 7, 8]);
      const id = seed({ bank: "b2", tags: '["t1","t2"]', content: "an aged row", tier, source: "tool", ageDays, embedding });
      const { created_at } = getDatabase().prepare("SELECT created_at FROM conversations WHERE id = ?").get(id) as {
        created_at: string;
      };

      expect((await runConsolidation()).pruned).toBe(1);

      expect(liveIds()).toEqual([kept]);
      expect(vectorIds()).toEqual([]);
      expect(archive()).toEqual([
        {
          id: expect.any(Number),
          conversation_id: id,
          bank: "b2",
          tags: '["t1","t2"]',
          content: "an aged row",
          trust_tier: tier,
          source: "tool",
          created_at,
          embedding,
          archived_at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/),
          max_age_days: maxAgeDays,
        },
      ]);
    },
  );

  it("a row with no vector is archived with a NULL embedding", async () => {
    const id = seed({ ageDays: 181 });
    expect((await runConsolidation()).pruned).toBe(1);
    expect(liveIds()).toEqual([]);
    expect(archive()).toMatchObject([{ conversation_id: id, embedding: null }]);
  });

  it("a row inside its tier's limit, a verified row and a row of the protected bank stay, with no archive row", async () => {
    const ids = [
      seed({ ageDays: 179 }),
      seed({ tier: 1, ageDays: 400 }),
      seed({ bank: "mc-system", ageDays: 400 }),
    ];
    expect((await runConsolidation()).pruned).toBe(0);
    expect(liveIds()).toEqual(ids);
    expect(archive()).toEqual([]);
  });

  it("the duplicate phase removes one of two exact copies and writes no archive row", async () => {
    seed({ content: "same text" });
    seed({ content: "same text" });
    expect(await runConsolidation()).toMatchObject({ duplicatesRemoved: 1, pruned: 0 });
    expect(liveIds()).toHaveLength(1);
    expect(archive()).toEqual([]);
  });

  it("the report's pruned is the number of archive rows the run wrote; a second run writes none", async () => {
    seed({ tier: 4, ageDays: 61 });
    seed({ tier: 4, ageDays: 70 });
    seed({ tier: 3, ageDays: 181 });
    seed({ tier: 2, ageDays: 366 });
    expect((await runConsolidation()).pruned).toBe(4);
    expect(archive()).toHaveLength(4);
    expect((await runConsolidation()).pruned).toBe(0);
    expect(archive()).toHaveLength(4);
  });

  it("when the archive takes no row the run rejects with both counts and the rows stay", async () => {
    const ids = [seed({ ageDays: 181 }), seed({ ageDays: 200 })];
    getDatabase().exec(
      "CREATE TRIGGER archive_ignores BEFORE INSERT ON conversations_archive BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(runConsolidation()).rejects.toThrow("tier 3: 0 archived, 2 deleted");
    expect(liveIds()).toEqual(ids);
    expect(archive()).toEqual([]);
  });

  it("when the DELETE takes no row the run rejects with both counts, the row stays and the archive is empty", async () => {
    const id = seed({ ageDays: 181 });
    getDatabase().exec(
      "CREATE TRIGGER conversations_keep BEFORE DELETE ON conversations BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(runConsolidation()).rejects.toThrow("tier 3: 1 archived, 0 deleted");
    expect(liveIds()).toEqual([id]);
    expect(archive()).toEqual([]);
  });

  it("without the archive table the run rejects and the aged row stays", async () => {
    const id = seed({ ageDays: 181 });
    getDatabase().exec("DROP TABLE conversations_archive");
    await expect(runConsolidation()).rejects.toThrow(/no such table/);
    expect(liveIds()).toEqual([id]);
  });
});

describe("conversation recall and the archive", () => {
  /** A unit vector at `deg` degrees from the query vector at(0). */
  const at = (deg: number) => new Float32Array([Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)]);
  const recallOptions = { bank: "b1" as string } as RecallOptions;
  /** The sorted contents recall returns for a query whose vector is `vec`. */
  const recall = async (query: string, vec: Float32Array | null) => {
    embedSpy.mockResolvedValue(vec);
    return (await new SqliteMemoryBackend(false).recall(query, recallOptions)).map((m) => m.content).sort();
  };

  it("recall returns nothing for a row held only by the archive, and returns it once conversations holds it", async () => {
    const text = "The harbor lantern schedule changed";
    const embedding = serializeEmbedding(at(0));
    // The archived row's ids are those of an unrelated live row, which has no vector: a leg that
    // scored the archive's vector under either id would return that live row.
    const sharedId = seed({ content: "Breakfast was porridge" });
    // Matches each query below weakly, so every leg has a live result and recall does not list the newest rows.
    const anchor = "The harbor banter went on";
    seed({ content: anchor, embedding: serializeEmbedding(at(60)) });
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]) {
      seed({ content: `Walked home on ${day}` });
    }
    getDatabase()
      .prepare(
        "INSERT INTO conversations_archive (id, conversation_id, bank, tags, content, trust_tier, source, created_at, embedding, max_age_days) VALUES (?, ?, 'b1', '[]', ?, 3, 'agent', datetime('now'), ?, 180)",
      )
      .run(sharedId, sharedId, text, embedding);

    const recalled = async () => ({
      vector: await recall("zzzz yyyy", at(0)),
      hybrid: await recall("harbor lantern", at(0)),
      keyword: await recall("harbor lantern", null),
      // Inside a word of both texts, so only the substring search finds it.
      substring: await recall("anter", null),
    });
    expect(await recalled()).toEqual({ vector: [anchor], hybrid: [anchor], keyword: [anchor], substring: [anchor] });

    expect(seed({ content: text, embedding })).not.toBe(sharedId);
    const both = [anchor, text];
    expect(await recalled()).toEqual({ vector: both, hybrid: both, keyword: both, substring: both });
  });

  it("after a run that prunes a row, a new row under its id is scored by its own vector", async () => {
    // Near at(0) and far from at(90), so a recall with at(0) has a live result and does not list the newest rows.
    seed({ content: "a kept row", embedding: serializeEmbedding(at(10)) });
    const id = seed({ id: 500, content: "an aged row", tier: 2, ageDays: 366, embedding: serializeEmbedding(at(0)) });
    expect(await recall("zzzz yyyy", at(0))).toEqual(["a kept row", "an aged row"]);

    expect(await runConsolidation()).toMatchObject({ duplicatesRemoved: 0, pruned: 1 });
    expect(liveIds()).not.toContain(id);
    expect(archive()).toMatchObject([{ conversation_id: id, content: "an aged row" }]);

    seed({ id, content: "a new row", embedding: serializeEmbedding(at(90)) });
    expect(await recall("zzzz yyyy", at(90))).toEqual(["a new row"]);
    expect(await recall("zzzz yyyy", at(0))).toEqual(["a kept row"]);
  });

  it("after a run that rejects in a later tier, a new row under a pruned row's id is scored by its own vector", async () => {
    // Near at(0) and far from at(90), so a recall with at(0) has a live result and does not list the newest rows.
    seed({ content: "a kept row", embedding: serializeEmbedding(at(10)) });
    const id = seed({ id: 500, content: "an aged row", tier: 2, ageDays: 366, embedding: serializeEmbedding(at(0)) });
    seed({ content: "a row the trigger keeps", tier: 3, ageDays: 181 });
    expect(await recall("zzzz yyyy", at(0))).toEqual(["a kept row", "an aged row"]);

    getDatabase().exec(
      "CREATE TRIGGER tier3_keep BEFORE DELETE ON conversations WHEN OLD.trust_tier = 3 BEGIN SELECT RAISE(IGNORE); END",
    );
    await expect(runConsolidation()).rejects.toThrow("tier 3: 1 archived, 0 deleted");
    expect(liveIds()).not.toContain(id);
    expect(archive()).toMatchObject([{ conversation_id: id, content: "an aged row" }]);

    seed({ id, content: "a new row", embedding: serializeEmbedding(at(90)) });
    expect(await recall("zzzz yyyy", at(90))).toEqual(["a new row"]);
    expect(await recall("zzzz yyyy", at(0))).toEqual(["a kept row"]);
  });

  it("a failure after the duplicate clean-up leaves no cached vector for a removed row", async () => {
    // Near at(0) and far from at(90), so a recall with at(0) has a live result and does not list the newest rows.
    const kept = seed({ content: "a kept row", embedding: serializeEmbedding(at(10)) });
    // The more trusted copy survives; it has no vector, so the first recall finds the text through the other copy's.
    const survivor = seed({ content: "a doubled row", tier: 2 });
    const id = seed({ id: 500, content: "a doubled row", tier: 3, embedding: serializeEmbedding(at(0)) });
    expect(await recall("zzzz yyyy", at(0))).toEqual(["a doubled row", "a kept row"]);

    // The count of stale candidates is the first database statement after the duplicate phase; only it throws.
    const db = getDatabase();
    const prepare = db.prepare.bind(db);
    const failure = new Error("the stale count failed");
    const prepareSpy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.startsWith("SELECT COUNT(*) as cnt FROM conversations") && sql.includes("trust_tier = ?")) throw failure;
      return prepare(sql);
    });
    try {
      await expect(runConsolidation()).rejects.toBe(failure);
    } finally {
      prepareSpy.mockRestore();
    }
    expect(liveIds()).toEqual([kept, survivor]);

    seed({ id, content: "a new row", embedding: serializeEmbedding(at(90)) });
    expect(await recall("zzzz yyyy", at(90))).toEqual(["a new row"]);
    expect(await recall("zzzz yyyy", at(0))).toEqual(["a kept row"]);
  });
});
