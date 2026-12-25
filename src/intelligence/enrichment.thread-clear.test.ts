/**
 * The recall made for a turn starts after the clear of the turn's channel; the
 * memory search tool searches everything. The store is the real schema in
 * memory behind the real SQLite backend; every other source is a stand-in.
 */

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { RecallOptions } from "../memory/types.js";

const h = vi.hoisted(() => ({ service: null as unknown }));

vi.mock("../memory/index.js", () => ({ getMemoryService: () => h.service }));
vi.mock("../memory/embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/embeddings.js")>()),
  embed: vi.fn(async () => null),
}));
vi.mock("../memory/precedents.js", () => ({
  precedentsMode: vi.fn(() => "off"),
  shadowLogPrecedents: vi.fn(),
}));
vi.mock("../skills/retrieval.js", () => ({ retrieveSkills: vi.fn(async () => []) }));
vi.mock("../db/pgvector.js", () => ({
  isPgvectorEnabled: vi.fn(() => false),
  pgHybridSearch: vi.fn(),
  pgRecordAccess: vi.fn(),
}));
vi.mock("../inference/embeddings.js", () => ({ generateEmbedding: vi.fn(async () => null) }));

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { SqliteMemoryBackend } from "../memory/sqlite-backend.js";
import { THREAD_CLEAR_KEY_PREFIX, rememberThreadClear } from "../messaging/thread-clear.js";
import { memorySearchTool } from "../tools/builtin/memory.js";
import { enrichContext } from "./enrichment.js";

const CLEAR = Date.parse("2026-01-20T12:00:00Z");
const ASK = "inventario";
const BEFORE = "zz-before inventario";
const SAME_SECOND = "zz-same inventario";
const AFTER = "zz-after inventario";
const OTHER = "zz-other inventario";

let recall: MockInstance<SqliteMemoryBackend["recall"]>;

const store = (content: string, channel: string, ms: number) =>
  getDatabase()
    .prepare(
      "INSERT INTO conversations (bank, tags, content, trust_tier, created_at) VALUES ('mc-jarvis', ?, ?, 2, ?)",
    )
    .run(
      JSON.stringify([channel]),
      content,
      new Date(CLEAR + ms).toISOString().slice(0, 19).replace("T", " "),
    );

/** Which of the stored rows a text holds. */
const held = (text: string) =>
  [BEFORE, SAME_SECOND, AFTER, OTHER].filter((row) => text.includes(row));
const recalled = async (channel: string) => held((await enrichContext(ASK, channel)).contextBlock);
const optionsSeen = (): RecallOptions[] => recall.mock.calls.map(([, options]) => options);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: CLEAR + 60_000 });
  initDatabase(":memory:");
  const service = new SqliteMemoryBackend();
  recall = vi.spyOn(service, "recall");
  h.service = service;
  // Rows without the word asked for: a word every row holds has no rank.
  for (let i = 0; i < 20; i++) store(`zz-filler ${i} reunion`, "zz-filler", -5000);
  store(BEFORE, "telegram", -5000);
  store(SAME_SECOND, "telegram", 0);
  store(AFTER, "telegram", 1000);
  store(OTHER, "whatsapp", -5000);
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  vi.useRealTimers();
});

describe("the recall for a turn", () => {
  it("leaves out what its channel stored up to the second of the clear", async () => {
    rememberThreadClear("telegram", CLEAR + 400);
    expect(await recalled("telegram")).toEqual([AFTER]);
    expect(optionsSeen()).toEqual([
      {
        bank: "mc-jarvis",
        tags: ["telegram"],
        maxResults: 5,
        caller: "chat-enrichment",
        createdFrom: "2026-01-20 12:00:01",
      },
      {
        bank: "mc-operational",
        tags: ["planning", "reflection"],
        maxResults: 3,
        caller: "chat-enrichment",
      },
    ]);
  });

  it("leaves out what the live thread holds; the bound reaches the main bank's recall only", async () => {
    const live = "2026-01-20 12:00:00";
    expect(held((await enrichContext(ASK, "telegram", live)).contextBlock)).toEqual([BEFORE]);
    expect(optionsSeen().map((o) => [o.bank, o.createdBefore])).toEqual([
      ["mc-jarvis", live],
      ["mc-operational", undefined],
    ]);
    expect(Object.keys(optionsSeen()[1]!)).toEqual(["bank", "tags", "maxResults", "caller"]);
  });

  it("holds the operational rows with a lesson tag and no other", async () => {
    const lesson = (content: string, tags: string[]) =>
      getDatabase()
        .prepare("INSERT INTO conversations (bank, tags, content, trust_tier) VALUES ('mc-operational', ?, ?, 2)")
        .run(JSON.stringify(tags), content);
    for (let i = 0; i < 20; i++) lesson(`zz-filler ${i} reunion`, ["reflection"]);
    lesson("zz-lesson inventario", ["reflection"]);
    lesson("zz-plan inventario", ["planning"]);
    lesson("zz-plain inventario", ["zz-tag"]);
    const { contextBlock } = await enrichContext(ASK, "telegram");
    expect(["zz-lesson", "zz-plan", "zz-plain"].map((row) => contextBlock.includes(row))).toEqual([true, true, false]);
  });

  it("of another channel is not cut by it, and passes the options without a bound", async () => {
    rememberThreadClear("telegram", CLEAR);
    expect(await recalled("whatsapp")).toEqual([OTHER]);
    expect(Object.keys(optionsSeen()[0]!)).toEqual(["bank", "tags", "maxResults", "caller"]);
  });

  it.each([
    ["there is no clear", null],
    ["the stored clear is a text", "zz-text"],
    ["the stored clear is a day ahead", String(CLEAR + 86_400_000)],
  ])("is not cut and passes no bound when %s", async (_name, value) => {
    if (value !== null) {
      getDatabase()
        .prepare("INSERT INTO safeguard_state (key, value) VALUES (?, ?)")
        .run(`${THREAD_CLEAR_KEY_PREFIX}telegram`, value);
    }
    expect(await recalled("telegram")).toEqual([BEFORE, SAME_SECOND, AFTER]);
    expect(Object.keys(optionsSeen()[0]!)).toEqual(["bank", "tags", "maxResults", "caller"]);
  });

  it("looks the clear up once", async () => {
    rememberThreadClear("telegram", CLEAR);
    const prepare = vi.spyOn(getDatabase(), "prepare");
    await enrichContext(ASK, "telegram");
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("safeguard_state"))).toHaveLength(1);
  });

  it("is recorded with what it returned; the cut rows are not counted as excluded", async () => {
    rememberThreadClear("telegram", CLEAR);
    await enrichContext(ASK, "telegram");
    expect(
      getDatabase()
        .prepare("SELECT result_count, excluded_count FROM recall_audit WHERE bank = 'mc-jarvis'")
        .all(),
    ).toEqual([{ result_count: 1, excluded_count: 0 }]);
  });
});

describe("the memory search tool", () => {
  it("still finds what was stored before the clear", async () => {
    rememberThreadClear("telegram", CLEAR);
    const found = await memorySearchTool.execute({ query: ASK, bank: "jarvis", max_results: 10 });
    expect(held(String(found))).toEqual([BEFORE, SAME_SECOND, AFTER, OTHER]);
    expect(optionsSeen()).toEqual([{ bank: "mc-jarvis", maxResults: 10, caller: "memory-tool" }]);
  });
});
