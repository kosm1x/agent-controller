/**
 * The record of two notes views (memory.notes_view): a search answered by its
 * any-word second try, and a long note read with or without its end.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LARGE_FILE_THRESHOLD,
  MAX_TOOL_RESULT_CHARS,
} from "../../config/constants.js";
import { initDatabase, closeDatabase } from "../../db/index.js";
import { upsertFile } from "../../db/jarvis-fs.js";
import {
  runWithExecutionContext,
  runnerExecutionContext,
} from "../../inference/execution-context.js";
import { emitTraceEvent } from "../../observability/task-trace.js";
import { enterRunToolContext } from "../rule-of-two.js";
import { jarvisFileReadTool, jarvisFileSearchTool } from "./jarvis-files.js";

vi.mock("../../observability/task-trace.js", async (orig) => ({
  ...(await orig<typeof import("../../observability/task-trace.js")>()),
  emitTraceEvent: vi.fn(),
}));

const TASK = "t-zz-view";
const LONG_PATH = "notes/long.md";
const FILLER = "a plain line of invented filler\n";
const LONG_NOTE = FILLER.repeat(
  Math.ceil(LARGE_FILE_THRESHOLD / FILLER.length) + 1,
);
/** No note holds all three words; two notes hold at least one. */
const PARTIAL_QUERY = "wombat quokka zzzabsent";

const views = () =>
  vi
    .mocked(emitTraceEvent)
    .mock.calls.map(([event]) => event)
    .filter((event) => event.name === "memory.notes_view");

const inTask = (run: () => Promise<string>) =>
  runWithExecutionContext(runnerExecutionContext(TASK, true), run);
const search = async (query: string, limit?: number) =>
  (await jarvisFileSearchTool.execute({ query, limit })) as string;
const read = async (path: string, lines?: string) =>
  (await jarvisFileReadTool.execute({ path, lines })) as string;

let kbDir: string;
beforeEach(() => {
  vi.mocked(emitTraceEvent).mockReset();
  kbDir = mkdtempSync(join(tmpdir(), "mc-jfs-view-"));
  process.env.JARVIS_KB_MIRROR_DIR = kbDir;
  initDatabase(":memory:");
  upsertFile("notes/both.md", "Log", "the wombat met a quokka\n");
  upsertFile("notes/one.md", "Log", "a wombat alone\n");
  upsertFile(LONG_PATH, "Long", LONG_NOTE);
});
afterEach(() => {
  closeDatabase();
  rmSync(kbDir, { recursive: true, force: true });
  delete process.env.JARVIS_KB_MIRROR_DIR;
});

describe("memory.notes_view — search", () => {
  it("records a second try that finds notes, with its hits and words", async () => {
    const out = await inTask(() => search(PARTIAL_QUERY));
    expect(out).toContain("[notes/both.md]");
    expect(out).toContain("[notes/one.md]");
    expect(views()).toEqual([
      {
        taskId: TASK,
        name: "memory.notes_view",
        attrs: { kind: "partial", hits: 2, words: 3 },
      },
    ]);
  });

  it("counts the hits after the cut to the limit", async () => {
    // The first case shows that this query finds two notes without the limit.
    await inTask(() => search(PARTIAL_QUERY, 1));
    expect(views().map((event) => event.attrs)).toEqual([
      { kind: "partial", hits: 1, words: 3 },
    ]);
  });

  it("records under the run's task id when there is no execution context", async () => {
    await enterRunToolContext("t-zz-run", () => search(PARTIAL_QUERY));
    expect(views()).toEqual([
      {
        taskId: "t-zz-run",
        name: "memory.notes_view",
        attrs: { kind: "partial", hits: 2, words: 3 },
      },
    ]);
  });

  it("records a second try that finds nothing", async () => {
    await inTask(() => search("zzzabsent zzzmissing"));
    expect(views().map((event) => event.attrs)).toEqual([
      { kind: "partial", hits: 0, words: 2 },
    ]);
  });

  it("records nothing for a search the exact form answers", async () => {
    const out = await inTask(() => search("wombat quokka"));
    expect(out).toContain("[notes/both.md]");
    expect(views()).toEqual([]);
  });
});

describe("memory.notes_view — read", () => {
  it("records a long note shown with its end", async () => {
    const out = await inTask(() => read(LONG_PATH));
    expect(JSON.parse(out)).toHaveProperty("tail");
    expect(views()).toEqual([
      {
        taskId: TASK,
        name: "memory.notes_view",
        attrs: { kind: "tail", fitted: true },
      },
    ]);
  });

  it("records a long note whose end was left out for the cap", async () => {
    // A title that brings the answer without the end to just under the cap.
    const { tail, ...envelope } = JSON.parse(await read(LONG_PATH));
    expect(tail).toBeDefined();
    const room = MAX_TOOL_RESULT_CHARS - JSON.stringify(envelope).length;
    upsertFile(LONG_PATH, "long ".repeat(Math.floor(room / 5)), LONG_NOTE);

    const out = await inTask(() => read(LONG_PATH));
    expect(JSON.parse(out)).toMatchObject({ path: LONG_PATH, truncated: true });
    expect(JSON.parse(out)).not.toHaveProperty("tail");
    expect(out.length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CHARS);
    expect(views().map((event) => event.attrs)).toEqual([
      { kind: "tail", fitted: false },
    ]);
  });

  it("records nothing for a line range of a long note", async () => {
    const out = await inTask(() => read(LONG_PATH, "1-5"));
    expect(JSON.parse(out)).toMatchObject({ path: LONG_PATH, lines: "1-5" });
    expect(views()).toEqual([]);
  });

  it("records nothing for a short note", async () => {
    const out = await inTask(() => read("notes/one.md"));
    expect(out).toContain("a wombat alone");
    expect(views()).toEqual([]);
  });
});

describe("memory.notes_view — never changes the call", () => {
  it("records nothing outside a task, and the texts are the same", async () => {
    const outside = [await search(PARTIAL_QUERY), await read(LONG_PATH)];
    expect(views()).toEqual([]);
    const inside = [
      await inTask(() => search(PARTIAL_QUERY)),
      await inTask(() => read(LONG_PATH)),
    ];
    expect(views()).toHaveLength(2);
    expect(inside).toEqual(outside);
  });

  it("a throwing emitter leaves both answers as they are", async () => {
    const outside = [await search(PARTIAL_QUERY), await read(LONG_PATH)];
    vi.mocked(emitTraceEvent).mockImplementation(() => {
      throw new Error("emitter down");
    });
    expect(await inTask(() => search(PARTIAL_QUERY))).toBe(outside[0]);
    expect(await inTask(() => read(LONG_PATH))).toBe(outside[1]);
    expect(views()).toHaveLength(2);
  });

  it("carries only numbers, booleans and its two fixed words", async () => {
    await inTask(() => search(PARTIAL_QUERY));
    await inTask(() => read(LONG_PATH));
    expect(views()).toHaveLength(2);
    const values = views().flatMap((event) => Object.values(event.attrs ?? {}));
    expect(values).toHaveLength(5);
    for (const value of values) {
      expect(
        typeof value === "number" ||
          typeof value === "boolean" ||
          value === "partial" ||
          value === "tail",
      ).toBe(true);
    }
  });
});
