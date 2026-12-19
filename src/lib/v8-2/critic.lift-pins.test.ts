/**
 * Pins for the query-connection set-up of `runCritic`: which database the
 * read-only verification tools read (injected, a fresh readonly connection to
 * the main db file, or the in-memory main singleton), and that only a
 * connection the critic opened itself is closed when the call ends.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { queryClaudeSdk } from "../../inference/claude-sdk.js";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { runCritic, type CriticInput } from "./critic.js";

vi.mock("../../inference/claude-sdk.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../inference/claude-sdk.js")
  >("../../inference/claude-sdk.js");
  return { ...actual, queryClaudeSdk: vi.fn() };
});

const mockQuery = vi.mocked(queryClaudeSdk);

const COUNT_SQL = "SELECT COUNT(*) AS n FROM tasks";

const INPUT: CriticInput = {
  prose: "zz prose [1].",
  claims: [],
  ledger: [
    { kind: "task", id: "task-zz-1", excerpt: "zz", retrieved_at: "now" },
  ],
};

type Handler = (args: unknown, extra: unknown) => Promise<{
  content: Array<{ type: string; text: string }>;
}>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function findTool(opts: any, name: string): { handler: Handler } {
  return opts.extraTools.find((t: { name: string }) => t.name === name);
}

let seenDuringCall: string[] = [];
let sqlCheck: { handler: Handler } | undefined;

/** Stub the SDK: run one sql_check count, then submit an approved verdict. */
function installCountingCritic() {
  mockQuery.mockImplementation(async (o) => {
    sqlCheck = findTool(o, "sql_check");
    const r = await sqlCheck.handler({ query: COUNT_SQL }, {});
    seenDuringCall.push(r.content[0].text);
    await findTool(o, "submit_critic_verdict").handler(
      { verdict: "approved", critique: "zz ok" },
      {},
    );
    return {
      text: "",
      toolCalls: ["sql_check", "submit_critic_verdict"],
      numTurns: 2,
      usage: {
        promptTokens: 10,
        completionTokens: 3,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      costUsd: 0.001,
      costAuthoritative: true,
      durationMs: 5,
      model: "claude-sonnet-4-6",
    };
  });
}

async function sqlCheckAfterCall(): Promise<string> {
  const r = await sqlCheck!.handler({ query: COUNT_SQL }, {});
  return r.content[0].text;
}

beforeEach(() => {
  seenDuringCall = [];
  sqlCheck = undefined;
  initDatabase(":memory:");
});
afterEach(() => {
  vi.clearAllMocks();
  closeDatabase();
});

describe("runCritic lift pins — query connection", () => {
  it("an injected queryDb is what sql_check reads, and it stays open", async () => {
    const injected = new Database(":memory:");
    injected.exec("CREATE TABLE tasks (task_id TEXT)");
    injected.exec(
      "INSERT INTO tasks VALUES ('task-zz-1'), ('task-zz-2'), ('task-zz-3')",
    );
    installCountingCritic();
    const r = await runCritic(INPUT, { queryDb: injected });
    expect(r.verdict).toBe("approved");
    expect(seenDuringCall).toEqual(['1 row(s): [{"n":3}]']);
    expect(injected.open).toBe(true);
    expect(await sqlCheckAfterCall()).toBe('1 row(s): [{"n":3}]');
    expect(getDatabase().open).toBe(true);
    injected.close();
  });

  it("no queryDb and an in-memory main db: sql_check reads the main singleton, left open", async () => {
    installCountingCritic();
    const r = await runCritic(INPUT);
    expect(r.verdict).toBe("approved");
    expect(seenDuringCall).toEqual(['1 row(s): [{"n":0}]']);
    expect(getDatabase().open).toBe(true);
    expect(await sqlCheckAfterCall()).toBe('1 row(s): [{"n":0}]');
  });

  it("no queryDb and a file main db: a readonly connection is opened and closed after the call", async () => {
    closeDatabase();
    const dir = mkdtempSync(join(tmpdir(), "critic-pins-"));
    initDatabase(join(dir, "mc.db"));
    installCountingCritic();
    const r = await runCritic(INPUT);
    expect(r.verdict).toBe("approved");
    expect(seenDuringCall).toEqual(['1 row(s): [{"n":0}]']);
    // The main singleton stays open; the critic's own connection is closed.
    expect(getDatabase().open).toBe(true);
    expect(await sqlCheckAfterCall()).toMatch(/^sql_check error: /);
  });
});
