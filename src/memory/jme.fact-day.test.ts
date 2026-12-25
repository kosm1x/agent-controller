/**
 * JME — the day of an extraction and the time of a fact: consolidateAll works
 * one Mexico City calendar day at a time, the prompt's date is that day, and a
 * stored fact carries the time of the day's newest turn.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { mexDay } from "../lib/timezone.js";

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

const recordRitualFailureMock = vi.fn();
vi.mock("../rituals/scheduler.js", () => ({
  recordRitualFailure: (...args: unknown[]) => recordRitualFailureMock(...args),
}));

import {
  consolidateAll,
  queryMemory,
  upsertFact,
  writeFact,
  writeFacts,
} from "./jme.js";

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
    CREATE VIRTUAL TABLE jme_facts_fts USING fts5(
      fact_text, content='jme_facts', content_rowid='id'
    );
    CREATE TRIGGER jme_facts_ai AFTER INSERT ON jme_facts BEGIN
      INSERT INTO jme_facts_fts(rowid, fact_text) VALUES (new.id, new.fact_text);
    END;
  `);
  vectors.clear();
  inferMock.mockReset();
  recordRitualFailureMock.mockReset();
  vi.useFakeTimers({ toFake: ["Date"], now: RUN });
});

afterEach(() => {
  vi.useRealTimers();
  mockDb.close();
});

/** Stores a turn written at the UTC time `iso`; returns its epoch ms. */
function turnAt(iso: string, content = "a line of chat"): number {
  const ts = Date.parse(iso);
  storeTurn(ts, content);
  return ts;
}

function storeTurn(ts: number, content: string): void {
  mockDb
    .prepare(
      `INSERT INTO jme_turns (task_id, ts, role, content) VALUES ('t', ?, 'user', ?)`,
    )
    .run(ts, content);
}

/** One extractor reply holding the given event facts. */
function reply(...texts: string[]): { content: string } {
  return {
    content: JSON.stringify(
      texts.map((factText) => ({ factText, category: "event", confidence: 0.9 })),
    ),
  };
}

/** The date each extraction call was given, in call order. */
function promptDates(): Array<string | undefined> {
  return inferMock.mock.calls.map(([req]) => {
    const { messages } = req as { messages: Array<{ content: string }> };
    return /Today's date is (\d{4}-\d{2}-\d{2})/.exec(messages[0].content)?.[1];
  });
}

function storedFacts(): Array<{ fact_text: string; ts: number }> {
  return mockDb
    .prepare(`SELECT fact_text, ts FROM jme_facts ORDER BY id`)
    .all() as Array<{ fact_text: string; ts: number }>;
}

function turnTimes(): number[] {
  return (
    mockDb.prepare(`SELECT ts FROM jme_turns ORDER BY ts, id`).all() as Array<{
      ts: number;
    }>
  ).map((r) => r.ts);
}

describe("JME — the day of an extraction", () => {
  it("mexDay gives the Mexico City day of epoch milliseconds", () => {
    expect(mexDay(Date.parse("2026-03-11T05:59:59.999Z"))).toBe("2026-03-10");
    expect(mexDay(Date.parse("2026-03-11T06:00:00.000Z"))).toBe("2026-03-11");
    expect(mexDay(0)).toBeNull();
  });

  it("an evening's turns are one call dated that evening, and the fact carries the newest turn's time", async () => {
    turnAt("2026-03-11T02:00:00Z");
    const newest = turnAt("2026-03-11T02:05:00Z");
    inferMock.mockResolvedValueOnce(reply("The greenhouse door was painted"));

    await consolidateAll();

    expect(promptDates()).toEqual(["2026-03-10"]);
    expect(storedFacts()).toEqual([
      { fact_text: "The greenhouse door was painted", ts: newest },
    ]);
  });

  it("turns on both sides of the local midnight are two calls, the earlier day first", async () => {
    const before = turnAt("2026-03-11T05:59:00Z", "before midnight");
    const after = turnAt("2026-03-11T06:01:00Z", "after midnight");
    inferMock
      .mockResolvedValueOnce(reply("The kiln was lit"))
      .mockResolvedValueOnce(reply("The kiln was cooled"));

    await consolidateAll();

    expect(promptDates()).toEqual(["2026-03-10", "2026-03-11"]);
    const transcripts = inferMock.mock.calls.map(([req]) => {
      const { messages } = req as { messages: Array<{ content: string }> };
      return ["before midnight", "after midnight"].filter((line) =>
        messages[1].content.includes(line),
      );
    });
    expect(transcripts).toEqual([["before midnight"], ["after midnight"]]);
    expect(storedFacts()).toEqual([
      { fact_text: "The kiln was lit", ts: before },
      { fact_text: "The kiln was cooled", ts: after },
    ]);
  });

  it("three days in one window are three calls in day order and all turns are deleted", async () => {
    turnAt("2026-03-10T18:00:00Z");
    turnAt("2026-03-08T18:00:00Z");
    turnAt("2026-03-09T18:00:00Z");
    inferMock.mockResolvedValue({ content: "[]" });

    await consolidateAll();

    expect(promptDates()).toEqual(["2026-03-08", "2026-03-09", "2026-03-10"]);
    expect(turnTimes()).toEqual([]);
    expect(recordRitualFailureMock).not.toHaveBeenCalled();
  });

  it("a first turn without a computable day takes the run's Mexico City day", async () => {
    vi.setSystemTime(Date.parse("2026-03-11T03:00:00Z"));
    storeTurn(0, "no usable time");
    inferMock.mockResolvedValueOnce(reply("The well was covered"));

    await consolidateAll();

    expect(promptDates()).toEqual(["2026-03-10"]);
    expect(storedFacts()).toEqual([
      {
        fact_text: "The well was covered",
        ts: Date.parse("2026-03-11T03:00:00Z"),
      },
    ]);
    expect(turnTimes()).toEqual([]);
  });

  it("opts.today is the date of every call; the facts keep their day's newest turn time", async () => {
    const first = turnAt("2026-03-09T18:00:00Z");
    const second = turnAt("2026-03-10T18:00:00Z");
    inferMock
      .mockResolvedValueOnce(reply("The canoe was sold"))
      .mockResolvedValueOnce(reply("The trailer was sold"));

    await consolidateAll({ today: "2025-06-01" });

    expect(promptDates()).toEqual(["2025-06-01", "2025-06-01"]);
    expect(storedFacts().map((f) => f.ts)).toEqual([first, second]);
  });

  it.each([
    ["an empty reply", { content: "" }, /^extract: /],
    ["an unparseable reply", { content: "no json {{" }, /^extract: /],
    ["a failed store step", reply("The unstorable barn"), /^upsert: /],
  ])("%s on the second of three days ends the run there", async (_l, second, message) => {
    mockDb.exec(`CREATE TRIGGER refuse BEFORE INSERT ON jme_facts
      WHEN new.fact_text LIKE '%unstorable%' BEGIN SELECT RAISE(ABORT, 'refused'); END;`);
    const first = turnAt("2026-03-08T18:00:00Z");
    const kept = [
      turnAt("2026-03-09T18:00:00Z"),
      turnAt("2026-03-09T18:01:00Z"),
      turnAt("2026-03-10T18:00:00Z"),
    ];
    inferMock
      .mockResolvedValueOnce(reply("The orchard was pruned"))
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce(reply("The fence was mended"));

    await consolidateAll();

    expect(promptDates()).toEqual(["2026-03-08", "2026-03-09"]);
    expect(storedFacts()).toEqual([
      { fact_text: "The orchard was pruned", ts: first },
    ]);
    expect(turnTimes()).toEqual(kept);
    await vi.waitFor(() => expect(recordRitualFailureMock).toHaveBeenCalled());
    expect(recordRitualFailureMock).toHaveBeenCalledTimes(1);
    expect((recordRitualFailureMock.mock.calls[0][1] as Error).message).toMatch(
      message,
    );
  });

  it("a rejected call on the second of three days is reported once and ends the run without throwing", async () => {
    const first = turnAt("2026-03-08T18:00:00Z");
    const kept = [
      turnAt("2026-03-09T18:00:00Z"),
      turnAt("2026-03-09T18:01:00Z"),
      turnAt("2026-03-10T18:00:00Z"),
    ];
    inferMock
      .mockResolvedValueOnce(reply("The orchard was pruned"))
      .mockRejectedValueOnce(new Error("call refused"))
      .mockResolvedValueOnce(reply("The fence was mended"));

    await expect(consolidateAll()).resolves.toMatchObject({
      turnsProcessed: 4,
      factsInserted: 1,
    });

    expect(promptDates()).toEqual(["2026-03-08", "2026-03-09"]);
    expect(storedFacts()).toEqual([
      { fact_text: "The orchard was pruned", ts: first },
    ]);
    expect(turnTimes()).toEqual(kept);
    await vi.waitFor(() => expect(recordRitualFailureMock).toHaveBeenCalled());
    expect(recordRitualFailureMock).toHaveBeenCalledTimes(1);
  });

  it("the fact counters are sums over the days; turnsProcessed is the window", async () => {
    turnAt("2026-03-09T18:00:00Z");
    turnAt("2026-03-09T18:01:00Z");
    turnAt("2026-03-10T18:00:00Z");
    vectors.set("The loom arrived", [1, 0]);
    vectors.set("The loom has arrived", [1, 0]);
    vectors.set("The loom arrived broken", [0.9, 0.43589]);
    vectors.set("The boat left", [-1, 0]);
    vectors.set("The boat has left", [-1, 0]);
    vectors.set("The boat left late", [-0.9, -0.43589]);
    const malformed = { category: "event" };
    const facts = (texts: string[]) => ({
      content: JSON.stringify([
        ...texts.map((factText) => ({
          factText,
          category: "event",
          confidence: 0.9,
        })),
        malformed,
      ]),
    });
    inferMock
      .mockResolvedValueOnce(
        facts([
          "The loom arrived",
          "The loom has arrived",
          "The loom arrived broken",
        ]),
      )
      .mockResolvedValueOnce(
        facts([
          "The boat left",
          "The boat has left",
          "The boat left late",
          "The lantern was found",
        ]),
      );

    expect(await consolidateAll()).toEqual({
      turnsProcessed: 3,
      factsExtracted: 9,
      factsInserted: 3,
      factsSkipped: 2,
      factsSuperseded: 2,
      factsDropped: 2,
    });
  });
});

describe("JME — the time of a fact", () => {
  const fact = {
    sourceTask: "t",
    factText: "The bridge was inspected",
    category: "event",
    confidence: 0.9,
  } as const;

  function rows(): Array<{ ts: number; expires_at: number | null }> {
    return mockDb
      .prepare(`SELECT ts, expires_at FROM jme_facts ORDER BY id`)
      .all() as Array<{ ts: number; expires_at: number | null }>;
  }

  it("writeFact and writeFacts store the write time when no said time is given", async () => {
    await writeFact(fact);
    await writeFacts([fact]);

    const atWrite = { ts: RUN, expires_at: RUN + 30 * DAY_MS };
    expect(rows()).toEqual([atWrite, atWrite]);
  });

  it.each([0, -1, NaN, Infinity])(
    "a said time of %s is treated as absent",
    async (statedAt) => {
      await writeFact({ ...fact, statedAt });

      expect(rows()).toEqual([{ ts: RUN, expires_at: RUN + 30 * DAY_MS }]);
    },
  );

  it("a fact extracted a day after its turns lives its category's lifetime from the said time", async () => {
    const said = turnAt("2026-03-10T07:00:00Z");
    inferMock.mockResolvedValueOnce(reply("The bridge was inspected"));

    await consolidateAll();

    expect(rows()).toEqual([{ ts: said, expires_at: said + 30 * DAY_MS }]);
  });

  it("an expiry given by the caller is stored as given next to the said time", async () => {
    const statedAt = RUN - DAY_MS;
    await writeFact({ ...fact, statedAt, expiresAt: RUN + 5 });
    await writeFact({ ...fact, statedAt, expiresAt: null });

    expect(rows()).toEqual([
      { ts: statedAt, expires_at: RUN + 5 },
      { ts: statedAt, expires_at: null },
    ]);
  });

  it("a superseding fact carries its said time; a near-identical one leaves the row's time", async () => {
    vectors.set("The mill is open", [1, 0]);
    vectors.set("The mill is now open", [1, 0]);
    vectors.set("The mill is open on Sundays", [0.9, 0.43589]);
    const upsert = (factText: string, statedAt: number) =>
      upsertFact({ ...fact, factText, statedAt });

    expect(await upsert("The mill is open", RUN - 3 * DAY_MS)).toBe("inserted");
    expect(await upsert("The mill is now open", RUN - 2 * DAY_MS)).toBe("skipped");
    expect(await upsert("The mill is open on Sundays", RUN - DAY_MS)).toBe(
      "superseded",
    );

    expect(rows().map((r) => r.ts)).toEqual([RUN - 3 * DAY_MS, RUN - DAY_MS]);
  });

  it("queryMemory returns the said time of a consolidated fact as ts", async () => {
    const said = turnAt("2026-03-11T02:00:00Z");
    inferMock.mockResolvedValueOnce(reply("The lighthouse was repainted"));
    await consolidateAll();

    const recalled = await queryMemory("lighthouse repainted");

    expect(recalled.map((r) => [r.factText, r.ts])).toEqual([
      ["The lighthouse was repainted", said],
    ]);
  });
});
