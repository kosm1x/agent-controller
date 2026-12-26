/**
 * JME — a near-identical fact whose figure changed is a correction: upsertFact
 * replaces the stored row instead of treating the incoming fact as a repeat.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";

vi.mock("../inference/adapter.js", () => ({ infer: vi.fn() }));
vi.mock("../inference/claude-sdk.js", () => ({
  HAIKU_MODEL_ID: "claude-haiku-test",
}));

let mockDb: Database.Database;
vi.mock("../db/index.js", () => ({
  getDatabase: () => mockDb,
  writeWithRetry: (fn: () => void) => fn(),
}));

/** Unit vector per fact text. */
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

const tombstoneMock = vi.fn();
vi.mock("./tombstones.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tombstones.js")>()),
  recordTombstone: (...args: unknown[]) => tombstoneMock(...args),
}));

import { hasChangedFigure } from "./changed-figure.js";
import {
  POSSIBLE_CORRECTION_TASK_ID,
  upsertFact,
  writeFact,
  type JmeFact,
} from "./jme.js";

const DAY_MS = 86_400_000;
const RUN = Date.parse("2026-03-11T08:45:00Z");
/** When the stored fact and the incoming fact were stated. */
const STORED_AT = RUN - DAY_MS;
const SAID_AT = RUN - 5 * 3_600_000;
const EVENT_TTL = 30 * DAY_MS;

const FORTY = "The barn roof costs 40 coins";
const FIFTY_FIVE = "The barn roof costs 55 coins";

beforeEach(() => {
  mockDb = new Database(":memory:");
  mockDb.exec(`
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
  tombstoneMock.mockReset();
  vi.stubEnv("MEMORY_TOMBSTONES", "off");
  vi.useFakeTimers({ toFake: ["Date"], now: RUN });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  mockDb.close();
});

/** Stores `stored`, then upserts `incoming` at cosine 0.96 (1 if same text). */
async function restate(
  stored: string,
  incoming: string,
  over: { stored?: Partial<JmeFact>; incoming?: Partial<JmeFact> } = {},
): Promise<string> {
  vectors.set(incoming, [0.96, 0.28]);
  vectors.set(stored, stored === incoming ? [0.96, 0.28] : [1, 0]);
  const base = { sourceTask: "t", category: "event", confidence: 0.9 } as const;
  await writeFact({
    ...base,
    factText: stored,
    statedAt: STORED_AT,
    ...over.stored,
  });
  return upsertFact({
    ...base,
    factText: incoming,
    statedAt: SAID_AT,
    ...over.incoming,
  });
}

function rows(): unknown[] {
  return mockDb
    .prepare(`SELECT id, fact_text, ts, expires_at FROM jme_facts ORDER BY id`)
    .all();
}

function signals(): unknown[] {
  return mockDb.prepare(`SELECT task_id, ts, snippet FROM jme_signals`).all();
}

function saidAgain(): unknown[] {
  return (
    mockDb
      .prepare(
        `SELECT attrs FROM task_trace_events WHERE name = 'memory.said_again' ORDER BY id`,
      )
      .all() as Array<{ attrs: string }>
  ).map((r) => JSON.parse(r.attrs) as unknown);
}

function event(kind: "repeat" | "replace", similarity = 0.96) {
  return { factId: 1, kind, similarity, statedAt: SAID_AT };
}

describe("JME — a restated fact whose figure changed", () => {
  it.each([
    ["1: lower", 0.6],
    ["2: higher", 0.95],
  ])(
    "case %s incoming confidence: the new figure replaces the old row",
    async (_l, confidence) => {
      expect(await restate(FORTY, FIFTY_FIVE, { incoming: { confidence } })).toBe(
        "superseded",
      );

      expect(rows()).toEqual([
        { id: 1, fact_text: FORTY, ts: STORED_AT, expires_at: RUN },
        {
          id: 2,
          fact_text: FIFTY_FIVE,
          ts: SAID_AT,
          expires_at: SAID_AT + EVENT_TTL,
        },
      ]);
      expect(saidAgain()).toEqual([event("replace")]);
    },
  );

  it.each([
    [
      "3: other wording, same figures",
      FORTY,
      "The roof of the barn costs 40 coins",
      0.96,
    ],
    [
      "4: a figure only added",
      "The barn roof costs coins",
      FORTY,
      0.96,
    ],
    [
      "4: a figure only dropped",
      FORTY,
      "The barn roof costs coins",
      0.96,
    ],
    ["6: identical text", FORTY, FORTY, 1],
    [
      "7: only the thousands separator differs",
      "The granary holds 1500 sacks",
      "The granary holds 1,500 sacks",
      0.96,
    ],
  ])("case %s: a repeat", async (_l, stored, incoming, similarity) => {
    expect(await restate(stored, incoming)).toBe("skipped");

    expect(rows()).toEqual([
      {
        id: 1,
        fact_text: incoming,
        ts: STORED_AT,
        expires_at: RUN + EVENT_TTL,
      },
    ]);
    expect(saidAgain()).toEqual([event("repeat", similarity)]);
  });

  it("case 3: other wording, same figures, lower confidence: a repeat that keeps the stored text", async () => {
    expect(
      await restate(FORTY, "The roof of the barn costs 40 coins", {
        incoming: { confidence: 0.6 },
      }),
    ).toBe("skipped");

    expect(rows()).toEqual([
      { id: 1, fact_text: FORTY, ts: STORED_AT, expires_at: RUN + EVENT_TTL },
    ]);
    expect(saidAgain()).toEqual([event("repeat")]);
  });

  it("case 5: a confirmed preference stays and the changed figure is left as a possible correction", async () => {
    expect(
      await restate(FORTY, FIFTY_FIVE, {
        stored: { category: "preference", confidence: 1 },
        incoming: { category: "preference" },
      }),
    ).toBe("skipped");

    expect(rows()).toEqual([
      { id: 1, fact_text: FORTY, ts: STORED_AT, expires_at: null },
    ]);
    expect(signals()).toEqual([
      {
        task_id: POSSIBLE_CORRECTION_TASK_ID,
        ts: RUN,
        snippet: `#1 cos=0.960 new: ${FIFTY_FIVE}`,
      },
    ]);
    expect(saidAgain()).toEqual([event("repeat")]);
  });

  it("case 8: with the tombstone mode on, the replaced row gets its tombstone", async () => {
    vi.stubEnv("MEMORY_TOMBSTONES", "on");

    expect(await restate(FORTY, FIFTY_FIVE)).toBe("superseded");

    expect(tombstoneMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tombstoneMock.mock.calls[0])).toContain(FORTY);
    expect(rows()).toEqual([
      { id: 1, fact_text: FORTY, ts: STORED_AT, expires_at: RUN },
      {
        id: 2,
        fact_text: FIFTY_FIVE,
        ts: SAID_AT,
        expires_at: SAID_AT + EVENT_TTL,
      },
    ]);
    expect(saidAgain()).toEqual([event("replace")]);
  });

  /** Stores a first row at cosine 0.936 to the incoming text of `restate`. */
  async function storeLessSimilar(factText: string): Promise<void> {
    vectors.set(factText, [0.8, 0.6]);
    await writeFact({
      sourceTask: "t",
      factText,
      category: "event",
      confidence: 0.9,
      statedAt: STORED_AT,
    });
  }

  it("two stored rows, the most similar one holds the same figure: a repeat", async () => {
    await storeLessSimilar(FIFTY_FIVE);
    const incoming = "The roof of the barn costs 40 coins";

    expect(await restate(FORTY, incoming)).toBe("skipped");

    expect(rows()).toEqual([
      {
        id: 1,
        fact_text: FIFTY_FIVE,
        ts: STORED_AT,
        expires_at: STORED_AT + EVENT_TTL,
      },
      { id: 2, fact_text: incoming, ts: STORED_AT, expires_at: RUN + EVENT_TTL },
    ]);
    expect(saidAgain()).toEqual([{ ...event("repeat"), factId: 2 }]);
  });

  it("two stored rows, the most similar one holds another figure: both are replaced", async () => {
    const other = "The roof of the barn costs 55 coins";
    await storeLessSimilar(other);

    expect(await restate(FORTY, FIFTY_FIVE)).toBe("superseded");

    expect(rows()).toEqual([
      { id: 1, fact_text: other, ts: STORED_AT, expires_at: RUN },
      { id: 2, fact_text: FORTY, ts: STORED_AT, expires_at: RUN },
      {
        id: 3,
        fact_text: FIFTY_FIVE,
        ts: SAID_AT,
        expires_at: SAID_AT + EVENT_TTL,
      },
    ]);
    expect(saidAgain()).toEqual([
      event("replace", 0.936),
      { ...event("replace"), factId: 2 },
    ]);
  });
});

describe("hasChangedFigure", () => {
  it.each([
    ["a changed decimal", "rate 1.5", "rate 1.6", true],
    ["a decimal against its whole part", "rate 1.5", "rate 1", true],
    ["a changed percentage", "up 40%", "up 45%", true],
    ["a number that became a percentage", "up 40", "up 40%", true],
    ["a changed date", "due 2026-03-11", "due 2026-03-12", true],
    ["a changed time", "at 9:30", "at 9:45", true],
    ["a dashed date with month and day swapped", "due 2026-03-11", "due 2026-11-03", true],
    ["a slashed date with its parts swapped", "due 10/12", "due 12/10", true],
    ["a time with its parts swapped", "at 12:05", "at 05:12", true],
    ["the same date", "due 11/03/2026", "it is due 11/03/2026", false],
    ["one of two figures changed", "3 carts, 40 sacks", "3 carts, 55 sacks", true],
    ["the same figures in another order", "3 carts, 40 sacks", "40 sacks, 3 carts", false],
    ["a full stop after the figure", "it costs 40.", "it costs 40 now", false],
    ["a thousands separator", "1,500 sacks", "1500 sacks", false],
    ["a figure only in the stored text", "40 sacks", "some sacks", false],
    ["a figure only in the incoming text", "some sacks", "40 sacks", false],
    ["no figures", "some sacks", "many sacks", false],
  ])("%s", (_l, stored, incoming, changed) => {
    expect(hasChangedFigure(stored, incoming)).toBe(changed);
  });
});
