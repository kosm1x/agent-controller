/**
 * logRecall writes `recall_audit.caller`: the name it is given, NULL without
 * one; a recall through the real SQLite backend stores its caller option the
 * same way. Runs on an in-memory database set up by the real initDatabase.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// No embedding provider and no stored secrets: recall uses its FTS layer.
vi.mock("./embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embeddings.js")>()),
  embed: async () => null,
}));
vi.mock("../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => t,
}));

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { logRecall } from "./recall-utility.js";
import { SqliteMemoryBackend } from "./sqlite-backend.js";
import type { RecallCaller } from "./types.js";

/** Every name of the union; a name added to the type fails the typecheck here. */
const CALLERS: Record<RecallCaller, true> = {
  "chat-enrichment": true,
  "memory-tool": true,
  planner: true,
  executor: true,
  "external-client": true,
  "chat-facts": true,
  precedents: true,
};

const row = {
  bank: "mc-jarvis",
  query: "zz invented",
  source: "sqlite-primary" as const,
  results: [],
  latencyMs: 3,
  mode: "coherence" as const,
};

const stored = () =>
  getDatabase()
    .prepare("SELECT query, latency_ms, mode, snippet_counts, caller FROM recall_audit ORDER BY id")
    .all() as Array<Record<string, unknown>>;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

describe("logRecall — caller", () => {
  it("the row holds the caller it was given, for every name", () => {
    const callers = Object.keys(CALLERS) as RecallCaller[];
    for (const caller of callers) logRecall({ ...row, caller });
    expect(stored().map((r) => r.caller)).toEqual(callers);
  });

  it("without a caller the column is NULL and the other columns keep their values", () => {
    logRecall(row);
    expect(stored()).toEqual([
      { query: "zz invented", latency_ms: 3, mode: "coherence", snippet_counts: null, caller: null },
    ]);
  });
});

describe("SqliteMemoryBackend.recall — caller", () => {
  it("the stored row holds the caller of the recall, NULL without one, and both recalls return the same content", async () => {
    const insert = getDatabase().prepare(
      "INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES ('mc-jarvis', '[]', ?, 2, 'agent', '2026-01-01 00:00:00')",
    );
    // One row holds the query's word; the others make that word rare in the bank.
    const match = "nota inventada sobre el zafiro";
    insert.run(match);
    for (let i = 0; i < 9; i++) insert.run(`nota inventada de relleno ${i}`);

    const backend = new SqliteMemoryBackend();
    const named = await backend.recall("zafiro", { bank: "mc-jarvis", caller: "planner" });
    const unnamed = await backend.recall("zafiro", { bank: "mc-jarvis" });

    expect(named.map((m) => m.content)).toEqual([match]);
    expect(unnamed.map((m) => m.content)).toEqual([match]);
    expect(stored().map((r) => r.caller)).toEqual(["planner", null]);
  });
});
