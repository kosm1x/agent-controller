/**
 * The instruction path list (SELF_IMPROVEMENT_ALLOWED) holds folders that
 * also hold protected files, so every text that quotes the list carries the
 * shared clause after it: the jarvis_diagnose description, its result, and
 * the improvement routine's task text. Stand-ins only: every child process
 * fails at once, the database and the improvement detector are stubs, and
 * no temp folder is created.
 */

import { describe, it, expect, vi, afterEach } from "vitest";

const stubs = vi.hoisted(() => {
  const refuse = () => new Error("no child process in this test");
  const execFile = Object.assign(
    vi.fn((...args: unknown[]) => {
      const cb = args.pop() as (err: Error) => void;
      setImmediate(() => cb(refuse()));
    }),
    {
      [Symbol.for("nodejs.util.promisify.custom")]: vi.fn(() =>
        Object.assign(Promise.reject(refuse()), {
          child: { stdin: { end: vi.fn() } },
        }),
      ),
    },
  );
  const execFileSync = vi.fn(() => {
    throw refuse();
  });
  // The routine's two reads: the daily PR count and the recent container runs.
  const db = {
    prepare: (sql: string) => {
      if (sql.includes("COUNT(*) as cnt")) return { get: () => ({ cnt: 0 }) };
      if (sql.includes("agent_type = 'nanoclaw'")) return { all: () => [] };
      throw new Error("no database in this test");
    },
  };
  return { execFile, execFileSync, db };
});
vi.mock("child_process", async (orig) => ({
  ...(await orig<typeof import("child_process")>()),
  execFile: stubs.execFile,
  execFileSync: stubs.execFileSync,
}));
vi.mock("fs", async (orig) => ({
  ...(await orig<typeof import("fs")>()),
  mkdtempSync: vi.fn(() => "/tmp/mc-gh-config-test"),
}));
vi.mock("./shell.js", () => ({ execGroupKill: vi.fn() }));
vi.mock("../../db/index.js", () => ({ getDatabase: vi.fn(() => stubs.db) }));
vi.mock("../../intelligence/improvement-detector.js", () => ({
  detectImprovements: vi.fn(async () => [
    {
      type: "scope-miss",
      severity: "high",
      frequency: 5,
      suggestedAction: "Anchor regex for foo",
    },
  ]),
  formatCandidates: vi.fn(() => "candidate text"),
}));

import {
  SELF_IMPROVEMENT_ALLOWED,
  SELF_IMPROVEMENT_PROTECTED_CLAUSE,
} from "./write-boundary.js";
import { IMMUTABLE_FILES, IMMUTABLE_PREFIXES } from "./immutable-core.js";
import { jarvisDiagnoseTool } from "./jarvis-self-repair.js";
import { createImprovementTask } from "../../rituals/autonomous-improvement.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("instruction path list vs the protected list", () => {
  it("at least one protected path lies under an entry of the instruction path list", () => {
    const under = [...IMMUTABLE_FILES, ...IMMUTABLE_PREFIXES].filter((p) =>
      SELF_IMPROVEMENT_ALLOWED.some((entry) =>
        entry.endsWith("/") ? p.startsWith(entry) : p === entry,
      ),
    );
    expect(under.length).toBeGreaterThan(0);
  });

  it("every text that quotes the list carries the shared clause right after it", async () => {
    const quoted = `${SELF_IMPROVEMENT_ALLOWED.join(", ")}. ${SELF_IMPROVEMENT_PROTECTED_CLAUSE}`;
    vi.stubEnv("AUTONOMOUS_IMPROVEMENT_ENABLED", "true");
    const task = await createImprovementTask();
    const texts = {
      diagnoseDescription: jarvisDiagnoseTool.definition.function.description,
      diagnoseResult: await jarvisDiagnoseTool.execute({}),
      improvementTask: task?.description,
    };
    expect({
      diagnoseDescription: String(texts.diagnoseDescription).includes(quoted),
      diagnoseResult: String(texts.diagnoseResult).includes(quoted),
      improvementTask: String(texts.improvementTask).includes(quoted),
    }).toEqual({
      diagnoseDescription: true,
      diagnoseResult: true,
      improvementTask: true,
    });
  });
});
