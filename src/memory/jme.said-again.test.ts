/**
 * JME — a stored fact said again: upsertFact leaves one `memory.said_again`
 * trace event per stored row the incoming fact repeated or replaced.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";

const inferMock = vi.fn();
vi.mock("../inference/adapter.js", () => ({
  infer: (...args: unknown[]) => inferMock(...args),
}));
vi.mock("../inference/claude-sdk.js", () => ({
  HAIKU_MODEL_ID: "claude-haiku-test",
}));

let mockDb: Database.Database;
vi.mock("../db/index.js", () => ({
  getDatabase: () => mockDb,
  writeWithRetry: (fn: () => void) => fn(),
}));

/** Unit vector per fact text; a text without one is stored without embedding. */
const vectors = new Map<string, [number, number]>();
vi.mock("./embeddings.js", () => ({
  embed: async (text: string) => {
    const v = vectors.get(text);
    return v ? new Float32Array(v) : null;
  },
  cosineSimilarity: (a: Float32Array, b: Float32Array) =>
    a[0] * b[0] + a[1] * b[1],
  serializeEmbedding: (v: Float32Array) =>
    Buffer.from(v.buffer, v.byteOffset, v.byteLength),
  deserializeEmbedding: (b: Buffer) =>
    new Float32Array(new Uint8Array(b).buffer),
}));

vi.mock("./recall-utility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./recall-utility.js")>()),
  logRecall: () => {},
}));
vi.mock("../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => t,
}));
vi.mock("../rituals/scheduler.js", () => ({ recordRitualFailure: () => {} }));

import { consolidateAll, upsertFact, writeFact, type JmeFact } from "./jme.js";

const DAY_MS = 86_400_000;
/** 02:45 on 2026-03-11 in Mexico City. */
const RUN = Date.parse("2026-03-11T08:45:00Z");

beforeEach(() => {
  mockDb = new Database(":memory:");
  mockDb.exec(`
    CREATE TABLE jme_turns (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      ts      INTEGER NOT NULL,
      role    TEXT NOT NULL,
      content TEXT NOT NULL,
      channel TEXT DEFAULT 'unknown'
    );
    CREATE TABLE jme_facts (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      source_task TEXT NOT NULL,
      ts          INTEGER NOT NULL,
      fact_text   TEXT NOT NULL,
      category    TEXT NOT NULL,
      embedding   BLOB,
      expires_at  INTEGER,
      confidence  REAL NOT NULL DEFAULT 1.0
    );
    CREATE TABLE jme_signals (
      id      INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      ts      INTEGER NOT NULL,
      kind    TEXT NOT NULL,
      snippet TEXT NOT NULL
    );
    CREATE TABLE task_trace_events (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id    TEXT NOT NULL,
      run_id     TEXT,
      name       TEXT NOT NULL,
      round      INTEGER,
      tool       TEXT,
      tokens_in  INTEGER,
      tokens_out INTEGER,
      cost_usd   REAL,
      latency_ms INTEGER,
      attrs      TEXT
    );
  `);
  vectors.clear();
  // Cosines to INCOMING: TWIN 1, NEAR 0.9, FAR 0.889; OTHER is unrelated.
  vectors.set(INCOMING, [0.9, 0.43589]);
  vectors.set(TWIN, [0.9, 0.43589]);
  vectors.set(NEAR, [1, 0]);
  vectors.set(FAR, [0.6, 0.8]);
  vectors.set(OTHER, [-1, 0]);
  inferMock.mockReset();
  vi.stubEnv("MEMORY_TOMBSTONES", "off");
  vi.useFakeTimers({ toFake: ["Date"], now: RUN });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  mockDb.close();
});

const INCOMING = "The windmill turns slowly";
const TWIN = "The windmill is turning slowly";
const NEAR = "The windmill turns quickly";
const FAR = "The windmill stands still";
const OTHER = "The ferry was sold";

function fact(factText: string, over: Partial<JmeFact> = {}): JmeFact {
  return { sourceTask: "t", factText, category: "event", confidence: 0.9, ...over };
}

/** Stores a fact without dedup, a day before the run; returns its row id. */
async function store(factText: string, over: Partial<JmeFact> = {}): Promise<number> {
  await writeFact(fact(factText, { statedAt: RUN - DAY_MS, ...over }));
  return (
    mockDb.prepare(`SELECT MAX(id) AS id FROM jme_facts`).get() as { id: number }
  ).id;
}

/** Every stored trace row, in write order. */
function events(): Array<{
  task: string;
  name: string;
  attrs: Record<string, unknown>;
}> {
  return (
    mockDb
      .prepare(`SELECT task_id, name, attrs FROM task_trace_events ORDER BY id`)
      .all() as Array<{ task_id: string; name: string; attrs: string }>
  ).map((r) => ({
    task: r.task_id,
    name: r.name,
    attrs: JSON.parse(r.attrs) as Record<string, unknown>,
  }));
}

function saidAgain(
  factId: number,
  kind: "repeat" | "replace",
  similarity: number,
  statedAt = RUN,
) {
  return {
    task: "memory-said-again",
    name: "memory.said_again",
    attrs: { factId, kind, similarity, statedAt },
  };
}

function storedFacts(): unknown[] {
  return mockDb
    .prepare(`SELECT id, fact_text, expires_at FROM jme_facts ORDER BY id`)
    .all();
}

describe("JME — a stored fact said again", () => {
  it("a repeat leaves one event for the stored row, its similarity rounded to three decimals", async () => {
    await store(OTHER);
    const id = await store(NEAR);
    vectors.set(INCOMING, [0.97123, 0.23814]);

    expect(await upsertFact(fact(INCOMING))).toBe("skipped");

    expect(events()).toEqual([saidAgain(id, "repeat", 0.971)]);
  });

  it("a repeat with two stored rows in the cluster leaves one event, for the best row", async () => {
    await store(NEAR);
    const best = await store(TWIN);
    await store(FAR);

    expect(await upsertFact(fact(INCOMING))).toBe("skipped");

    expect(events()).toEqual([saidAgain(best, "repeat", 1)]);
  });

  it("a fact kept out by a confirmed preference leaves one repeat event for the confirmed row", async () => {
    await store(NEAR, { category: "preference", confidence: 0.6 });
    const confirmed = await store(FAR, { category: "preference", confidence: 1 });

    expect(await upsertFact(fact(INCOMING, { category: "preference" }))).toBe(
      "skipped",
    );

    expect(events()).toEqual([saidAgain(confirmed, "repeat", 0.889)]);
  });

  it("an inferred preference kept out by a stated one leaves one repeat event for the stated row, not the best row", async () => {
    await store(NEAR, { category: "preference", confidence: 0.6 });
    const stated = await store(FAR, { category: "preference", confidence: 0.9 });

    expect(
      await upsertFact(fact(INCOMING, { category: "preference", confidence: 0.6 })),
    ).toBe("skipped");

    expect(events()).toEqual([saidAgain(stated, "repeat", 0.889)]);
  });

  it.each([
    ["the insert of a replace", NEAR, "INSERT"],
    ["the expiry of a replace", NEAR, "UPDATE"],
    ["the refresh of a repeated row", TWIN, "UPDATE"],
  ])("when %s fails, upsertFact fails and leaves no event", async (_l, stored, write) => {
    await store(stored);
    mockDb.exec(`CREATE TRIGGER refuse BEFORE ${write} ON jme_facts
      BEGIN SELECT RAISE(ABORT, 'refused'); END;`);

    await expect(upsertFact(fact(INCOMING))).rejects.toThrow("refused");

    expect(events()).toEqual([]);
  });

  it("a replace leaves one event per replaced row, each with its own similarity", async () => {
    const near = await store(NEAR);
    const far = await store(FAR);
    await store(OTHER);

    expect(await upsertFact(fact(INCOMING))).toBe("superseded");

    expect(events()).toEqual([
      saidAgain(near, "replace", 0.9),
      saidAgain(far, "replace", 0.889),
    ]);
  });

  it.each([
    ["a plain insert", INCOMING, "inserted"],
    ["a fact without an embedding", "The well was covered", "inserted"],
    ["an empty fact", "   ", "skipped"],
    ["a fact that is only a placeholder", "0f1e2d3c-4b5a-4678-8c9d-0e1f2a3b4c5d", "dropped"],
  ])("%s leaves no event", async (_l, text, outcome) => {
    await store(OTHER);

    expect(await upsertFact(fact(text))).toBe(outcome);

    expect(events()).toEqual([]);
  });

  it("the events carry the incoming fact's said time", async () => {
    const statedAt = RUN - 5 * 3_600_000;
    const id = await store(NEAR);

    await upsertFact(fact(INCOMING, { statedAt }));
    await upsertFact(fact(TWIN, { statedAt: statedAt + 1 }));

    expect(events()).toEqual([
      saidAgain(id, "replace", 0.9, statedAt),
      saidAgain(id + 1, "repeat", 1, statedAt + 1),
    ]);
  });

  it.each([undefined, 0, -1, NaN, Infinity])(
    "with a said time of %s the event carries the write time",
    async (statedAt) => {
      const id = await store(TWIN);

      await upsertFact(fact(INCOMING, { statedAt }));

      expect(events()).toEqual([saidAgain(id, "repeat", 1, RUN)]);
    },
  );

  it("the event has exactly four attributes and no word of either text", async () => {
    await store(NEAR);
    await upsertFact(fact(INCOMING));
    await upsertFact(fact(TWIN));

    const all = events();
    expect(all.map((e) => e.attrs.kind)).toEqual(["replace", "repeat"]);
    const words = [NEAR, INCOMING, TWIN].flatMap((t) => t.toLowerCase().split(" "));
    for (const { attrs } of all) {
      expect(Object.keys(attrs).sort()).toEqual([
        "factId",
        "kind",
        "similarity",
        "statedAt",
      ]);
      const values = Object.values(attrs).join(" ").toLowerCase();
      expect(words.filter((w) => values.includes(w))).toEqual([]);
    }
  });

  it.each(["off", "record", "on"])(
    "the event is written with the tombstone mode %s",
    async (mode) => {
      vi.stubEnv("MEMORY_TOMBSTONES", mode);
      const id = await store(TWIN);

      await upsertFact(fact(INCOMING));

      expect(events().filter((e) => e.name === "memory.said_again")).toEqual([
        saidAgain(id, "repeat", 1),
      ]);
    },
  );

  it("a failed event write leaves the outcomes and the stored rows as they are", async () => {
    mockDb.exec(`DROP TABLE task_trace_events`);
    const expiry = RUN - DAY_MS + 30 * DAY_MS;
    const near = await store(NEAR);
    const pref = await store(FAR, { category: "preference", confidence: 1 });

    expect(await upsertFact(fact(INCOMING))).toBe("superseded");
    expect(await upsertFact(fact(TWIN, { confidence: 0.5 }))).toBe("skipped");
    expect(await upsertFact(fact(INCOMING, { category: "preference" }))).toBe(
      "skipped",
    );

    expect(storedFacts()).toEqual([
      { id: near, fact_text: NEAR, expires_at: RUN },
      { id: pref, fact_text: FAR, expires_at: null },
      { id: pref + 1, fact_text: INCOMING, expires_at: expiry + DAY_MS },
    ]);
  });

  it("a night that repeats a stored fact leaves one repeat event dated that day's newest turn", async () => {
    const id = await store(TWIN);
    const turn = mockDb.prepare(
      `INSERT INTO jme_turns (task_id, ts, role, content) VALUES ('t', ?, 'user', 'a line of chat')`,
    );
    const newest = Date.parse("2026-03-11T02:05:00Z");
    turn.run(Date.parse("2026-03-11T02:00:00Z"));
    turn.run(newest);
    inferMock.mockResolvedValueOnce({
      content: JSON.stringify([
        { factText: INCOMING, category: "event", confidence: 0.9 },
      ]),
    });

    await consolidateAll();

    expect(events()).toEqual([saidAgain(id, "repeat", 1, newest)]);
  });
});
