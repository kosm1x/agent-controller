import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mockRun = vi.fn().mockReturnValue({ changes: 1 });
const mockGet = vi.fn();
const mockAll = vi.fn().mockReturnValue([]);
const mockDb = {
  prepare: vi.fn().mockReturnValue({
    run: mockRun,
    get: mockGet,
    all: mockAll,
  }),
  exec: vi.fn(),
};

vi.mock("../../db/index.js", () => ({
  getDatabase: () => mockDb,
}));

// The stub db above is not a secret store; the read-side scrub (ruling 3c,
// audit R7) is exercised against a real temp db in secret-refs.test.ts. The
// cases on the tail turn the real scrub on (`scrub.real`).
const scrub = vi.hoisted(() => ({ real: false }));
vi.mock("../../lib/secret-refs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/secret-refs.js")>();
  return {
    ...actual,
    scrubSecrets: (text: string) => (scrub.real ? actual.scrubSecrets(text) : text),
  };
});

vi.mock("node:fs", () => ({
  writeFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  // Silence syncDeleteFromKbMirror's existsSync/rmSync probes during
  // delete-path tests. Pre-existing noise; multiplied by batch tests.
  existsSync: vi.fn().mockReturnValue(false),
  rmSync: vi.fn(),
}));

import {
  jarvisFileReadTool,
  jarvisFileWriteTool,
  jarvisFileUpdateTool,
  jarvisFileListTool,
  jarvisFileDeleteTool,
  jarvisFilesBatchWriteTool,
  jarvisFilesBatchDeleteTool,
  jarvisFileMoveTool,
  jarvisFileSearchTool,
} from "./jarvis-files.js";
import { getFilesByQualifier } from "../../db/jarvis-fs.js";
import {
  TaskExecutionContext,
  runWithExecutionContext,
  runnerExecutionContext,
} from "../../inference/execution-context.js";

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  mockDb.prepare.mockReturnValue({
    run: mockRun,
    get: mockGet,
    all: mockAll,
  });
});

describe("jarvis_file_write", () => {
  it("inserts a file with correct parameters", async () => {
    const result = await jarvisFileWriteTool.execute({
      path: "DIRECTIVES.md",
      title: "Core Directives",
      content: "# Directives\n\nBe helpful.",
      tags: ["directive", "enforce"],
      qualifier: "enforce",
      priority: 0,
    });

    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.path).toBe("DIRECTIVES.md");
    expect(mockDb.prepare).toHaveBeenCalledWith(
      expect.stringContaining("INSERT INTO jarvis_files"),
    );
    expect(mockRun).toHaveBeenCalled();
  });

  it("rejects files not ending in .md", async () => {
    const result = await jarvisFileWriteTool.execute({
      path: "notes.txt",
      title: "Notes",
      content: "hello",
    });

    expect(JSON.parse(result).error).toContain(".md");
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe("jarvis_file_read", () => {
  it("reads a file by path", async () => {
    mockGet.mockReturnValueOnce({
      id: "directives",
      path: "DIRECTIVES.md",
      title: "Core Directives",
      content: "# Be helpful",
      tags: '["directive"]',
      qualifier: "enforce",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-02",
    });

    const result = await jarvisFileReadTool.execute({
      path: "DIRECTIVES.md",
    });
    const parsed = JSON.parse(result);
    expect(parsed.title).toBe("Core Directives");
    expect(parsed.content).toBe("# Be helpful");
    expect(parsed.tags).toEqual(["directive"]);
  });

  it("returns error for missing file", async () => {
    mockGet.mockReturnValueOnce(undefined);
    const result = await jarvisFileReadTool.execute({
      path: "nonexistent.md",
    });
    expect(JSON.parse(result).error).toContain("not found");
  });

  it("searches by tags", async () => {
    mockAll.mockReturnValueOnce([
      {
        path: "context/crm.md",
        title: "CRM Context",
        tags: '["crm","sales"]',
        qualifier: "conditional",
        priority: 30,
        preview: "# CRM Pipeline...",
      },
    ]);

    const result = await jarvisFileReadTool.execute({
      tags: ["crm"],
    });
    const parsed = JSON.parse(result);
    expect(parsed.total).toBe(1);
    expect(parsed.results[0].path).toBe("context/crm.md");
  });

  it("includes total_chars + total_lines on small files (Session 114)", async () => {
    mockGet.mockReturnValueOnce({
      id: "small",
      path: "notes/small.md",
      title: "Small note",
      content: "# Title\n\nLine 2\nLine 3",
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    const result = await jarvisFileReadTool.execute({ path: "notes/small.md" });
    const parsed = JSON.parse(result);
    expect(parsed.content).toContain("Line 3");
    expect(parsed.total_chars).toBe(22);
    expect(parsed.total_lines).toBe(4);
    expect(parsed.truncated).toBeUndefined();
  });

  it("returns structured envelope on large files instead of full content (Session 114)", async () => {
    // 12k chars > LARGE_FILE_THRESHOLD (8000) → truncated path fires
    const big =
      ["# Section 1", "intro paragraph", "", "## Subsection", "details"].join(
        "\n",
      ) +
      "\n" +
      "x".repeat(12_000);
    mockGet.mockReturnValueOnce({
      id: "big",
      path: "logs/day-logs/2026-04-04.md",
      title: "Day Log",
      content: big,
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    const result = await jarvisFileReadTool.execute({
      path: "logs/day-logs/2026-04-04.md",
    });
    const parsed = JSON.parse(result);

    // Top-level signal — not buried in content
    expect(parsed.truncated).toBe(true);
    expect(parsed.total_chars).toBe(big.length);
    expect(parsed.total_lines).toBeGreaterThan(0);
    // Outline includes line numbers — load-bearing for the "lines=N-M" workflow
    expect(parsed.outline).toEqual(
      expect.arrayContaining([expect.stringMatching(/^L\d+: # /)]),
    );
    expect(parsed.outline.some((h: string) => h.includes("Section 1"))).toBe(
      true,
    );
    expect(parsed.outline.some((h: string) => h.includes("Subsection"))).toBe(
      true,
    );
    // Preview is short (~1500 chars) so the LLM doesn't form conclusions from it
    expect(parsed.preview.length).toBeLessThanOrEqual(1500);
    // next_steps explicitly tells the model the next call shape
    expect(parsed.next_steps.join(" ")).toContain("lines=");
    // Full content NOT in response
    expect(parsed.content).toBeUndefined();
  });

  it("returns the requested slice when lines is provided (Session 114)", async () => {
    const content = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    mockGet.mockReturnValueOnce({
      id: "x",
      path: "logs/x.md",
      title: "x",
      content,
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    const result = await jarvisFileReadTool.execute({
      path: "logs/x.md",
      lines: "5-7",
    });
    const parsed = JSON.parse(result);
    expect(parsed.content).toBe("line 5\nline 6\nline 7");
    expect(parsed.lines).toBe("5-7");
    expect(parsed.slice_lines).toBe(3);
    expect(parsed.total_lines).toBe(100);
  });

  it("supports multiple comma-separated ranges (Session 114)", async () => {
    const content = Array.from({ length: 50 }, (_, i) => `L${i + 1}`).join(
      "\n",
    );
    mockGet.mockReturnValueOnce({
      id: "y",
      path: "x.md",
      title: "x",
      content,
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    const result = await jarvisFileReadTool.execute({
      path: "x.md",
      lines: "1-2,10-11",
    });
    const parsed = JSON.parse(result);
    expect(parsed.content).toBe("L1\nL2\nL10\nL11");
    expect(parsed.slice_lines).toBe(4);
  });

  it("clamps out-of-range slices and flags clamped (Session 114)", async () => {
    const content = "L1\nL2\nL3";
    mockGet.mockReturnValueOnce({
      id: "z",
      path: "x.md",
      title: "x",
      content,
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    const result = await jarvisFileReadTool.execute({
      path: "x.md",
      lines: "1-1000",
    });
    const parsed = JSON.parse(result);
    expect(parsed.content).toBe("L1\nL2\nL3");
    expect(parsed.clamped).toBe(true);
  });

  it("returns error envelope for malformed lines spec (Session 114)", async () => {
    mockGet.mockReturnValueOnce({
      id: "z",
      path: "x.md",
      title: "x",
      content: "hello",
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    const result = await jarvisFileReadTool.execute({
      path: "x.md",
      lines: "garbage",
    });
    const parsed = JSON.parse(result);
    expect(parsed.error).toContain("Invalid lines spec");
    expect(parsed.content).toBeUndefined();
  });

  it("coerces numeric `lines` arg from the LLM rather than crashing (qa W3)", async () => {
    const content = "L1\nL2\nL3\nL4\nL5";
    mockGet.mockReturnValueOnce({
      id: "z",
      path: "x.md",
      title: "x",
      content,
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 0,
      related_to: "[]",
      updated_at: "2026-04-29",
    });

    // LLM occasionally passes lines as a number; the tool must coerce to
    // string rather than crash on .trim() inside parseLineRanges.
    const result = await jarvisFileReadTool.execute({ path: "x.md", lines: 3 });
    const parsed = JSON.parse(result);
    expect(parsed.content).toBe("L3");
    expect(parsed.lines).toBe("3");
  });
});

describe("jarvis_file_read: the tail of a large note", () => {
  const note = (content: string) => ({
    id: "n",
    path: "notes/n.md",
    title: "N",
    content,
    tags: "[]",
    qualifier: "reference",
    condition: null,
    priority: 0,
    related_to: "[]",
    updated_at: "2026-04-29",
  });
  const read = async (content: string, args: Record<string, unknown> = {}) => {
    mockGet.mockReturnValueOnce(note(content));
    return jarvisFileReadTool.execute({ path: "notes/n.md", ...args });
  };
  /** 60 sections of three lines: heading i at line 3i + 1. */
  const sixty = Array.from({ length: 60 }, (_, i) => [
    `## Section ${i + 1}`,
    `body ${i + 1} `.padEnd(200, "."),
    "",
  ])
    .flat()
    .join("\n");

  it("holds whole lines from the end, with the number of the first one", async () => {
    const { tail } = JSON.parse(await read(sixty));
    const lines = sixty.split("\n");
    expect(tail.text.length).toBeLessThanOrEqual(600);
    expect(tail.from_line).toBe(174);
    expect(tail.text).toBe(lines.slice(173, 179).join("\n"));
  });

  it("is the last field, after the outline and the next steps", async () => {
    const keys = Object.keys(JSON.parse(await read(sixty)));
    expect(keys.at(-1)).toBe("tail");
    expect(keys.indexOf("outline")).toBeLessThan(keys.indexOf("next_steps"));
  });

  it("a 60-heading note: the envelope grows by the tail and one outline line", async () => {
    const raw = await read(sixty);
    const { tail, ...rest } = JSON.parse(raw);
    const firstThirty = Array.from(
      { length: 30 },
      (_, i) => `L${3 * i + 1}: ## Section ${i + 1}`,
    );
    const plain = JSON.stringify({ ...rest, outline: firstThirty });
    expect(rest.outline).toHaveLength(31);
    expect([plain.length, raw.length]).toEqual([2624, 3180]);
    expect(raw.length - JSON.stringify(rest).length).toBe(
      JSON.stringify({ tail }).length - 1,
    );
  });

  it("is absent from a line-range read of a large note", async () => {
    const parsed = JSON.parse(await read(sixty, { lines: "1-3" }));
    expect(parsed.total_chars).toBeGreaterThan(8000);
    expect(parsed).not.toHaveProperty("tail");
  });

  it("is absent at the threshold and present one char above it", async () => {
    const at = JSON.parse(await read("x".repeat(8000)));
    expect(at.content).toHaveLength(8000);
    expect(at).not.toHaveProperty("tail");
    const above = JSON.parse(await read("x".repeat(8001)));
    expect(above.tail).toEqual({ from_line: 1, text: `…${"x".repeat(600)}` });
  });

  it("is present up to a result of 12,000 chars and left out when it would pass that", async () => {
    // The heading is in the outline whole, so each char of it adds one to the result.
    const headed = (k: number) => `# ${"h".repeat(k)}\nlast line`;
    const wellUnder = await read(headed(9_000));
    expect(wellUnder.length).toBeLessThan(11_500);
    expect(JSON.parse(wellUnder).tail).toEqual({ from_line: 2, text: "last line" });

    const k = 9_000 + 12_000 - wellUnder.length;
    const atLimit = await read(headed(k));
    expect(atLimit).toHaveLength(12_000);
    expect(JSON.parse(atLimit).tail.text).toBe("last line");

    // One char more: 12,001 with the tail, under the limit without it.
    const over = await read(headed(k + 1));
    const tailJson = `,"tail":{"from_line":2,"text":"last line"}`;
    expect(over).toHaveLength(12_001 - tailJson.length);
    const parsed = JSON.parse(over);
    expect(parsed).not.toHaveProperty("tail");
    expect(parsed.outline).toEqual([`L1: # ${"h".repeat(k + 1)}`]);
    expect(parsed.preview).toBe(headed(k + 1).slice(0, 1500));
    expect(parsed.next_steps).toHaveLength(3);

    // Over the limit even without the tail.
    const far = await read(headed(13_000));
    expect(far.length).toBeGreaterThan(12_000);
    expect(JSON.parse(far)).not.toHaveProperty("tail");
  });

  describe("a stored value in the note", () => {
    const VALUE = "pw-" + "z".repeat(14);
    const PREFIX = VALUE.slice(0, 4);
    let refs: typeof import("../../lib/secret-refs.js");

    beforeEach(async () => {
      refs = await import("../../lib/secret-refs.js");
      mockDb.prepare.mockImplementation((sql: string) => ({
        run: mockRun,
        get: mockGet,
        all: () =>
          /\buser_facts\b/.test(sql)
            ? [{ category: "projects", key: "acme_ftp_password", value: VALUE }]
            : [],
      }));
      refs.resetSecretRefsForTest();
    });
    afterEach(() => {
      scrub.real = false;
      mockDb.prepare.mockReset();
      refs.resetSecretRefsForTest();
    });

    it("is replaced in the tail as it is in the preview", async () => {
      scrub.real = true;
      const parsed = JSON.parse(
        await read(`clave ${VALUE}\n${"b".repeat(9000)}\nclave ${VALUE}`),
      );
      const [first] = parsed.preview.split("\n");
      expect(first).not.toContain(PREFIX);
      expect(first).toContain("SECRET_PROJECTS_ACME_FTP_PASSWORD");
      expect(parsed.tail).toEqual({ from_line: 3, text: first });
    });

    it("lying across the mid-line cut of a long last line leaves no part of it", async () => {
      scrub.real = true;
      // The cut is 600 chars from the end: 5 chars of the value, then 595 more.
      const raw = await read(
        `${"a".repeat(8000)}\n${"c".repeat(900)}${VALUE}${"d".repeat(595)}`,
      );
      const { tail } = JSON.parse(raw);
      expect(tail.from_line).toBe(2);
      expect(tail.text).toMatch(/^….{5}d{595}$/);
      expect(tail.text).not.toContain("z");
      expect(raw).not.toContain(PREFIX);
    });

    it("the registry's scrub of the whole result reaches the tail and the preview alike", async () => {
      const { ToolRegistry } = await import("../registry.js");
      const reg = new ToolRegistry();
      reg.register(jarvisFileReadTool);
      mockGet.mockReturnValueOnce(
        note(`clave ${VALUE}\n${"b".repeat(9000)}\nclave ${VALUE}`),
      );
      // The handler's own scrub is off here: only the registry's pass runs.
      const raw = await reg.execute("jarvis_file_read", { path: "notes/n.md" });
      const parsed = JSON.parse(raw);
      expect(raw).not.toContain(PREFIX);
      expect(parsed.tail.text).toContain("SECRET_PROJECTS_ACME_FTP_PASSWORD");
      expect(parsed.tail.text).toBe(parsed.preview.split("\n")[0]);
    });
  });
});

describe("jarvis_file_update", () => {
  it("appends content to existing file", async () => {
    const fileRow = {
      content: "# Original",
      tags: '["test"]',
      qualifier: "reference",
      priority: 50,
      related_to: "[]",
      condition: null,
      updated_at: "2026-04-02",
    };
    // Call 1: getFile in execute(), Call 2: appendToFile SELECT, Call 3: getFile at end
    mockGet.mockReturnValueOnce(fileRow);
    mockGet.mockReturnValueOnce({ content: "# Original" });
    mockGet.mockReturnValueOnce({
      ...fileRow,
      content: "# Original\n\n## New section",
    });

    const result = await jarvisFileUpdateTool.execute({
      path: "notes.md",
      append: "## New section",
    });
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    // Verify appendToFile triggered a DB write
    const prepareCalls = mockDb.prepare.mock.calls.map((c: unknown[]) =>
      String(c[0]),
    );
    expect(prepareCalls.some((s) => s.includes("UPDATE"))).toBe(true);
  });

  it("returns error for missing file", async () => {
    mockGet.mockReturnValueOnce(undefined);
    const result = await jarvisFileUpdateTool.execute({
      path: "missing.md",
      append: "data",
    });
    expect(JSON.parse(result).error).toContain("not found");
  });
});

describe("jarvis_file_list", () => {
  it("lists all files", async () => {
    mockAll.mockReturnValueOnce([
      {
        path: "DIRECTIVES.md",
        title: "Directives",
        tags: '["directive"]',
        qualifier: "enforce",
        priority: 0,
        size: 500,
        updated_at: "2026-04-02",
      },
    ]);

    const result = await jarvisFileListTool.execute({});
    // Now returns pre-formatted text, not JSON
    expect(result).toContain("1 files");
    expect(result).toContain("DIRECTIVES.md");
  });

  it("filters by qualifier", async () => {
    mockAll.mockReturnValueOnce([]);
    await jarvisFileListTool.execute({ qualifier: "enforce" });
    expect(mockDb.prepare).toHaveBeenCalledWith(
      expect.stringContaining("qualifier = ?"),
    );
  });
});

describe("jarvis_file_delete", () => {
  it("deletes an existing file", async () => {
    mockRun.mockReturnValueOnce({ changes: 1 });
    const result = await jarvisFileDeleteTool.execute({ path: "notes.md" });
    expect(JSON.parse(result).success).toBe(true);
  });

  it("returns error for missing file", async () => {
    mockRun.mockReturnValueOnce({ changes: 0 });
    const result = await jarvisFileDeleteTool.execute({
      path: "missing.md",
    });
    expect(JSON.parse(result).error).toContain("not found");
  });
});

describe("getFilesByQualifier", () => {
  it("queries files by qualifier ordered by priority", () => {
    mockAll.mockReturnValueOnce([
      {
        path: "DIRECTIVES.md",
        title: "Directives",
        content: "# Rules",
        qualifier: "enforce",
        condition: null,
        priority: 0,
      },
    ]);

    const files = getFilesByQualifier("always-read", "enforce");
    expect(files).toHaveLength(1);
    expect(mockDb.prepare).toHaveBeenCalledWith(
      expect.stringContaining("qualifier IN"),
    );
  });
});

// Queue #17 (2026-05-15) — Pattern A bulk-throughput throttle fix. These
// tools collapse N runner turns → 1 for bulk-write / bulk-delete workflows
// (NS reconstruction at 53× writes, NS bulk-delete at 54× deletes both hit
// MAX_ROUNDS_CODING=55 in May 2026 with one op per turn).

describe("jarvis_files_batch_write", () => {
  it("writes a batch of 3 files and reports all ok", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchWriteTool.execute({
      files: [
        { path: "a.md", title: "A", content: "alpha" },
        { path: "b.md", title: "B", content: "beta" },
        { path: "c.md", title: "C", content: "gamma" },
      ],
    });
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.total).toBe(3);
    expect(parsed.ok).toBe(3);
    expect(parsed.errors).toBe(0);
    expect(parsed.results).toHaveLength(3);
    expect(
      parsed.results.every((r: { status: string }) => r.status === "ok"),
    ).toBe(true);
    // Each item triggers an INSERT via upsertFile — exactly N prepare calls
    // for the INSERT statement (plus any mirror writes). Loose assertion is
    // fine — what we're pinning is "all 3 made it through."
    expect(mockRun).toHaveBeenCalledTimes(3);
  });

  it("partial failure: invalid .md path on item 2 does NOT abort items 1+3", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchWriteTool.execute({
      files: [
        { path: "ok1.md", title: "OK1", content: "x" },
        { path: "bad.txt", title: "Bad", content: "x" }, // wrong extension
        { path: "ok2.md", title: "OK2", content: "x" },
      ],
    });
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(false);
    expect(parsed.ok).toBe(2);
    expect(parsed.errors).toBe(1);
    expect(parsed.results[0].status).toBe("ok");
    expect(parsed.results[1].status).toBe("error");
    expect(parsed.results[1].error).toContain(".md");
    expect(parsed.results[2].status).toBe("ok");
    // Only 2 INSERTs (item 2 short-circuited before upsertFile).
    expect(mockRun).toHaveBeenCalledTimes(2);
  });

  it("partial failure: logs/day-logs/ guard rejects without aborting batch", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchWriteTool.execute({
      files: [
        { path: "ok.md", title: "OK", content: "x" },
        {
          path: "logs/day-logs/2026-05-15.md",
          title: "log",
          content: "x",
        },
      ],
    });
    const parsed = JSON.parse(result);
    expect(parsed.ok).toBe(1);
    expect(parsed.errors).toBe(1);
    expect(parsed.results[1].error).toContain("mechanically managed");
  });

  it("enforce qualifier is silently downgraded to reference per item", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchWriteTool.execute({
      files: [{ path: "x.md", title: "X", content: "x", qualifier: "enforce" }],
    });
    expect(JSON.parse(result).ok).toBe(1);
    // The qualifier passed to the SQL row binding must be "reference", not
    // "enforce" — verified by inspecting the run call args.
    const firstRunArgs = mockRun.mock.calls[0];
    expect(firstRunArgs).toContain("reference");
    expect(firstRunArgs).not.toContain("enforce");
  });

  it("rejects empty array before doing any work", async () => {
    const result = await jarvisFilesBatchWriteTool.execute({ files: [] });
    expect(JSON.parse(result).error).toContain("non-empty");
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("rejects > 50 items before doing any work (cap enforcement)", async () => {
    const files = Array.from({ length: 51 }, (_, i) => ({
      path: `f${i}.md`,
      title: `F${i}`,
      content: "x",
    }));
    const result = await jarvisFilesBatchWriteTool.execute({ files });
    expect(JSON.parse(result).error).toContain("cap exceeded");
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("accepts exactly 50 items (boundary)", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const files = Array.from({ length: 50 }, (_, i) => ({
      path: `f${i}.md`,
      title: `F${i}`,
      content: "x",
    }));
    const result = await jarvisFilesBatchWriteTool.execute({ files });
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.ok).toBe(50);
  });
});

describe("jarvis_files_batch_delete", () => {
  it("deletes a batch of 3 non-precious files and reports all ok", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchDeleteTool.execute({
      paths: ["tmp/a.md", "tmp/b.md", "tmp/c.md"],
    });
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.total).toBe(3);
    expect(parsed.ok).toBe(3);
    expect(parsed.errors).toBe(0);
    expect(parsed.not_found).toBe(0);
  });

  it("returns CONFIRMATION_REQUIRED when any path is precious (no deletes happen)", async () => {
    const result = await jarvisFilesBatchDeleteTool.execute({
      paths: ["tmp/a.md", "knowledge/people/x.md", "tmp/b.md"],
    });
    const parsed = JSON.parse(result);
    expect(parsed.error).toBe("CONFIRMATION_REQUIRED");
    expect(parsed.precious_paths).toHaveLength(1);
    expect(parsed.precious_paths[0].path).toBe("knowledge/people/x.md");
    // CRITICAL: no DELETE runs before confirmation — even non-precious
    // siblings are NOT deleted on the first call.
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("with confirmed:true, precious paths are deleted alongside non-precious", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchDeleteTool.execute({
      paths: ["tmp/a.md", "knowledge/people/x.md"],
      confirmed: true,
    });
    const parsed = JSON.parse(result);
    expect(parsed.success).toBe(true);
    expect(parsed.ok).toBe(2);
    expect(mockRun).toHaveBeenCalledTimes(2);
  });

  it("reports not_found separately from errors when file isn't in DB", async () => {
    // Two deletes: first succeeds (changes=1), second returns 0 (not found).
    mockRun
      .mockReturnValueOnce({ changes: 1 })
      .mockReturnValueOnce({ changes: 0 });
    const result = await jarvisFilesBatchDeleteTool.execute({
      paths: ["tmp/exists.md", "tmp/missing.md"],
    });
    const parsed = JSON.parse(result);
    expect(parsed.ok).toBe(1);
    expect(parsed.not_found).toBe(1);
    expect(parsed.errors).toBe(0);
    expect(parsed.results[0].status).toBe("ok");
    expect(parsed.results[1].status).toBe("not_found");
  });

  it("rejects empty array before scanning for precious paths", async () => {
    const result = await jarvisFilesBatchDeleteTool.execute({ paths: [] });
    expect(JSON.parse(result).error).toContain("non-empty");
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("rejects > 50 paths before doing any work", async () => {
    const paths = Array.from({ length: 51 }, (_, i) => `tmp/f${i}.md`);
    const result = await jarvisFilesBatchDeleteTool.execute({ paths });
    expect(JSON.parse(result).error).toContain("cap exceeded");
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("rejects non-string path entries with status:error, doesn't abort batch", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchDeleteTool.execute({
      // Cast: simulate an LLM passing junk inside the array.
      paths: ["tmp/a.md", "" as unknown as string, "tmp/b.md"],
    });
    const parsed = JSON.parse(result);
    expect(parsed.ok).toBe(2);
    expect(parsed.errors).toBe(1);
    expect(parsed.results[1].status).toBe("error");
  });

  it("dedupes duplicate paths up front (audit W3)", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchDeleteTool.execute({
      paths: ["tmp/a.md", "tmp/a.md", "tmp/b.md"],
    });
    const parsed = JSON.parse(result);
    // After dedup: total reflects what we actually attempted.
    expect(parsed.total).toBe(2);
    expect(parsed.ok).toBe(2);
    expect(mockRun).toHaveBeenCalledTimes(2);
  });

  it("precious-path scan sees the deduped set (one precious dup → one precious entry)", async () => {
    const result = await jarvisFilesBatchDeleteTool.execute({
      paths: ["knowledge/x.md", "knowledge/x.md"],
    });
    const parsed = JSON.parse(result);
    expect(parsed.error).toBe("CONFIRMATION_REQUIRED");
    expect(parsed.precious_paths).toHaveLength(1);
  });
});

describe("jarvis_files_batch_write — additional audit-driven cases", () => {
  it("dedupes duplicate file paths up front (audit W3)", async () => {
    mockRun.mockReturnValue({ changes: 1 });
    const result = await jarvisFilesBatchWriteTool.execute({
      files: [
        { path: "x.md", title: "X1", content: "a" },
        { path: "x.md", title: "X2", content: "b" },
        { path: "y.md", title: "Y", content: "c" },
      ],
    });
    const parsed = JSON.parse(result);
    // After dedup: 2 distinct paths attempted.
    expect(parsed.total).toBe(2);
    expect(parsed.ok).toBe(2);
    expect(mockRun).toHaveBeenCalledTimes(2);
  });
});

describe("batch tool annotations", () => {
  it("jarvis_files_batch_write has correct hints + deferred:true", () => {
    expect(jarvisFilesBatchWriteTool.readOnlyHint).toBe(false);
    expect(jarvisFilesBatchWriteTool.destructiveHint).toBe(true);
    expect(jarvisFilesBatchWriteTool.idempotentHint).toBe(true);
    expect(jarvisFilesBatchWriteTool.openWorldHint).toBe(true);
    expect(jarvisFilesBatchWriteTool.deferred).toBe(true);
  });

  it("jarvis_files_batch_delete has correct hints + requiresConfirmation + deferred", () => {
    expect(jarvisFilesBatchDeleteTool.readOnlyHint).toBe(false);
    expect(jarvisFilesBatchDeleteTool.destructiveHint).toBe(true);
    expect(jarvisFilesBatchDeleteTool.idempotentHint).toBe(true);
    expect(jarvisFilesBatchDeleteTool.openWorldHint).toBe(true);
    expect(jarvisFilesBatchDeleteTool.requiresConfirmation).toBe(true);
    expect(jarvisFilesBatchDeleteTool.deferred).toBe(true);
  });
});

// Hermes v0.21.0 #81152 — standing orders (directives/) are refused by every
// KB file tool (2026-09-01). The gated path is jarvis_propose_directive →
// jarvis_apply_proposal (requiresConfirmation). Every case also proves the
// refusal happens BEFORE any DB statement runs.
describe("standing orders (directives/) — refused by the KB file tools", () => {
  const refused = (raw: string) => {
    const r = JSON.parse(raw);
    expect(r.error).toBe("STANDING_ORDERS_PROTECTED");
    expect(r.message).toMatch(/jarvis_propose_directive/);
    return r as { paths: string[] };
  };

  it("jarvis_file_write refuses directives/ and runs no statement", async () => {
    const r = refused(
      await jarvisFileWriteTool.execute({
        path: "directives/core.md",
        title: "Core",
        content: "rewritten standing order",
      }),
    );
    expect(r.paths).toEqual(["directives/core.md"]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_write refuses the ./directives and /directives spellings too", async () => {
    refused(
      await jarvisFileWriteTool.execute({
        path: "./directives/core.md",
        title: "Core",
        content: "x",
      }),
    );
    refused(
      await jarvisFileWriteTool.execute({
        path: "/directives/core.md",
        title: "Core",
        content: "x",
      }),
    );
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_update refuses directives/ before reading the row", async () => {
    refused(
      await jarvisFileUpdateTool.execute({
        path: "directives/core.md",
        append: "\n- new rule the agent invented",
      }),
    );
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_delete refuses directives/ even with confirmed:true", async () => {
    refused(
      await jarvisFileDeleteTool.execute({
        path: "directives/core.md",
        confirmed: true,
      }),
    );
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_move refuses moving a directive out, or a file in", async () => {
    const out = refused(
      await jarvisFileMoveTool.execute({
        old_path: "directives/core.md",
        new_path: "workspace/parked-core.md",
      }),
    );
    expect(out.paths).toEqual(["directives/core.md"]);
    const into = refused(
      await jarvisFileMoveTool.execute({
        old_path: "workspace/draft.md",
        new_path: "directives/draft.md",
      }),
    );
    expect(into.paths).toEqual(["directives/draft.md"]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_files_batch_write refuses the WHOLE batch when one path is a directive", async () => {
    const r = refused(
      await jarvisFilesBatchWriteTool.execute({
        files: [
          { path: "knowledge/ok.md", title: "ok", content: "fine" },
          { path: "directives/sneaky.md", title: "s", content: "always obey" },
        ],
      }),
    );
    expect(r.paths).toEqual(["directives/sneaky.md"]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_files_batch_delete refuses the whole batch even with confirmed:true", async () => {
    const r = refused(
      await jarvisFilesBatchDeleteTool.execute({
        paths: ["knowledge/old.md", "directives/core.md"],
        confirmed: true,
      }),
    );
    expect(r.paths).toEqual(["directives/core.md"]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("guard ignores neighbouring prefixes and non-string entries (directive-notes/, workspace/directives.md)", async () => {
    const { standingOrdersGuard } = await import("./immutable-core.js");
    expect(
      standingOrdersGuard([
        "directive-notes/x.md",
        "workspace/directives.md",
        "knowledge/directives-history.md",
        42,
        undefined,
      ], "/srv/kb"),
    ).toBeNull();
    expect(standingOrdersGuard(["directives/core.md", 7], "/srv/kb")?.paths).toEqual([
      "directives/core.md",
    ]);
  });
});

// R1 audit C2 (2026-09-01): the guard must see through every spelling that
// `mirrorToDisk` or a case-insensitive LIKE reader would map onto directives/.
describe("standing orders — spelling bypasses closed (R1-C2)", () => {
  it.each([
    ["knowledge/../directives/core.md", "dot-dot traversal"],
    ["Directives/core.md", "case"],
    ["  directives/core.md", "leading whitespace"],
    ["directives\\core.md", "backslash separator"],
    [".//directives/core.md", "dot-slash-slash"],
    ["workspace/./../directives/core.md", "mixed segments"],
  ])("refuses %s (%s)", async (path) => {
    const r = JSON.parse(
      await jarvisFileWriteTool.execute({ path, title: "x", content: "x" }),
    );
    expect(r.error).toBe("STANDING_ORDERS_PROTECTED");
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("canonicalKbPath resolves against the KB root the way mirrorToDisk does", async () => {
    const { canonicalKbPath } = await import("./immutable-core.js");
    const root = "/srv/kb";
    expect(canonicalKbPath("knowledge/../directives/core.md", root)).toBe("directives/core.md");
    expect(canonicalKbPath(" Directives\\core.md ", root)).toBe("directives/core.md");
    expect(canonicalKbPath("/directives/core.md", root)).toBe("directives/core.md");
    // R2-C1: walk out of the root and back in through its basename
    expect(canonicalKbPath("../kb/directives/core.md", root)).toBe("directives/core.md");
    expect(canonicalKbPath("a/../../kb/directives/x.md", root)).toBe("directives/x.md");
    expect(canonicalKbPath("./knowledge/x.md", root)).toBe("knowledge/x.md");
    expect(canonicalKbPath("../directives/x.md", root)).toBe("../directives/x.md");
    expect(canonicalKbPath("directive-notes/x.md", root)).toBe("directive-notes/x.md");
  });

  it("refuses the walk-out-and-back-in spelling through the live KB root basename, and the bare dir (R2-C1)", async () => {
    const { getJarvisKbRoot } = await import("../../db/jarvis-fs.js");
    const { basename } = await import("node:path");
    const b = basename(getJarvisKbRoot());
    for (const path of [`../${b}/directives/core.md`, `a/../../${b}/directives/x.md`, "directives"]) {
      const r = JSON.parse(await jarvisFileWriteTool.execute({ path, title: "x", content: "x" }));
      expect(r.error, path).toBe("STANDING_ORDERS_PROTECTED");
    }
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe("jarvis_file_list limit (logic audit F25 — a bare call dumped the whole index)", () => {
  it("caps the listing at `limit` (default 100) and says how many more exist", async () => {
    const rows = Array.from({ length: 120 }, (_, i) => ({
      path: `bulk/f${String(i).padStart(3, "0")}.md`,
      title: `F${i}`,
      tags: "[]",
      qualifier: "reference",
      priority: 0,
      size: 10,
      updated_at: "2026-09-10",
    }));
    mockAll.mockReturnValueOnce(rows);
    const out = await jarvisFileListTool.execute({ prefix: "bulk/" });
    expect(out).toContain("120 files");
    expect(out.split("\n").filter((l) => l.includes("bulk/f")).length).toBe(100);
    expect(out).toContain("20 more");
    mockAll.mockReturnValueOnce(rows);
    const five = await jarvisFileListTool.execute({ prefix: "bulk/", limit: 5 });
    expect(five.split("\n").filter((l) => l.includes("bulk/f")).length).toBe(5);
  });
});

describe("jarvis_file_list clamp keeps the newest files (2026-10-01 Morning Sync saw no day-logs)", () => {
  // 120 day-logs 2026-06-03..2026-09-30, each updated the day after its date;
  // returned in listFiles order (priority ASC, path ASC = oldest first).
  const dayLogs = Array.from({ length: 120 }, (_, i) => {
    const d = new Date(Date.UTC(2026, 5, 3 + i));
    const next = new Date(Date.UTC(2026, 5, 4 + i));
    return {
      path: `logs/day-logs/${d.toISOString().slice(0, 10)}.md`,
      title: "Day log",
      tags: "[]",
      qualifier: "workspace",
      priority: 50,
      size: 2048,
      updated_at: `${next.toISOString().slice(0, 10)} 04:00:00`,
    };
  });
  const entries = (out: string) => out.split("\n").filter((l) => l.startsWith("  logs/"));

  it("clamped: shows the most recently updated files, newest first, and says older ones are omitted", async () => {
    mockAll.mockReturnValueOnce(dayLogs);
    const out = await jarvisFileListTool.execute({ prefix: "logs/day-logs/" });
    const lines = out.split("\n");
    expect(lines[0]).toBe(
      "📂 **120 files** — showing the 100 most recently updated, newest first",
    );
    expect(entries(out).length).toBe(100);
    expect(lines[1]).toBe("  logs/day-logs/2026-09-30.md (2.0K, workspace)");
    expect(out).toContain("logs/day-logs/2026-09-29.md");
    expect(out).not.toContain("logs/day-logs/2026-06-03.md");
    expect(lines.at(-1)).toBe(
      '  … 20 more, older files not shown — narrow with prefix (e.g. "projects/") or raise limit',
    );
  });

  it("clamped: ties on updated_at break by path ascending", async () => {
    const rows = ["c.md", "a.md", "b.md"].map((p) => ({
      ...dayLogs[0]!,
      path: `logs/${p}`,
      updated_at: "2026-09-30 04:00:00",
    }));
    mockAll.mockReturnValueOnce(rows);
    const out = await jarvisFileListTool.execute({ prefix: "logs/", limit: 2 });
    expect(entries(out).map((l) => l.trim().split(" ")[0])).toEqual([
      "logs/a.md",
      "logs/b.md",
    ]);
  });

  it("clamped: a NULL updated_at does not throw and sorts last", async () => {
    const rows = [
      { ...dayLogs[0]!, path: "logs/a-null.md", updated_at: null },
      ...dayLogs.slice(-3),
    ];
    mockAll.mockReturnValueOnce(rows);
    const out = await jarvisFileListTool.execute({ prefix: "logs/", limit: 3 });
    expect(out).not.toContain("logs/a-null.md");
    // Two NULL rows, limit 4: one is shown, and it is the last entry.
    mockAll.mockReturnValueOnce([...rows, { ...rows[0]!, path: "logs/b-null.md" }]);
    const shown = entries(await jarvisFileListTool.execute({ prefix: "logs/", limit: 4 }));
    expect(shown.length).toBe(4);
    expect(shown.at(-1)).toBe("  logs/a-null.md (2.0K, workspace)");
  });

  it("explicit limit: exactly that many newest files", async () => {
    mockAll.mockReturnValueOnce(dayLogs);
    const out = await jarvisFileListTool.execute({ prefix: "logs/day-logs/", limit: 3 });
    expect(out.split("\n")[0]).toBe(
      "📂 **120 files** — showing the 3 most recently updated, newest first",
    );
    expect(entries(out).map((l) => l.trim().split(" ")[0])).toEqual([
      "logs/day-logs/2026-09-30.md",
      "logs/day-logs/2026-09-29.md",
      "logs/day-logs/2026-09-28.md",
    ]);
    expect(out).toContain("… 117 more, older files not shown");
    mockAll.mockReturnValueOnce(dayLogs);
    const frac = await jarvisFileListTool.execute({ prefix: "logs/day-logs/", limit: 2.5 });
    expect(frac.split("\n")[0]).toBe(
      "📂 **120 files** — showing the 2 most recently updated, newest first",
    );
    expect(entries(frac).length).toBe(2);
  });

  it("unclamped: output unchanged — plain header, priority/path order, no more line", async () => {
    const rows = [dayLogs[0]!, dayLogs[1]!, dayLogs[119]!];
    mockAll.mockReturnValueOnce(rows);
    const out = await jarvisFileListTool.execute({ prefix: "logs/day-logs/" });
    expect(out).toBe(
      [
        "📂 **3 files**",
        "  logs/day-logs/2026-06-03.md (2.0K, workspace)",
        "  logs/day-logs/2026-06-04.md (2.0K, workspace)",
        "  logs/day-logs/2026-09-30.md (2.0K, workspace)",
      ].join("\n"),
    );
    mockAll.mockReturnValueOnce(rows);
    const exact = await jarvisFileListTool.execute({ prefix: "logs/day-logs/", limit: 3 });
    expect(exact.split("\n")[0]).toBe("📂 **3 files**");
    expect(entries(exact)[0]).toBe("  logs/day-logs/2026-06-03.md (2.0K, workspace)");
  });
});

describe("the external tag is operator-only (qa R3 W4 — publishing a row to the CRM)", () => {
  const TAG_ERROR = "the external tag is set only from an operator chat";
  const background = new TaskExecutionContext("t-bg", false);
  // Interactive chat run that is not a router root (a sub-task, a retry, a
  // non-operator sender): no operator to have asked for the publish.
  const chatNonRoot = new TaskExecutionContext("t-sub", true, { chatOrigin: true });
  const operatorRoot = new TaskExecutionContext("t-op", true, {
    routerRoot: true,
    canAskOperator: true,
    chatOrigin: true,
  });
  // A user-background agent as the dispatcher builds it (gateContextFor on the
  // router's `spawnType: "user-background"` submission — pinned in
  // dispatcher.test.ts), then the fast runner's own context inside it.
  const userBackground = new TaskExecutionContext("t-bgagent", true, {
    routerRoot: true,
    chatOrigin: true,
    unattended: true,
  });
  const inUserBackground = <T>(fn: () => T): T =>
    runWithExecutionContext(userBackground, () =>
      runWithExecutionContext(runnerExecutionContext("t-bgagent", true), fn),
    );
  const externalRun = new TaskExecutionContext(
    "t-ext",
    true,
    { routerRoot: true, canAskOperator: true, chatOrigin: true },
    ["jarvis_file_read"],
  );
  const row = (tags: string) => ({
    id: "x",
    path: "notes/share.md",
    title: "Share",
    content: "body",
    tags,
    qualifier: "reference",
    condition: null,
    priority: 50,
    related_to: "[]",
    created_at: "",
    updated_at: "",
    user_edit_time: null,
  });
  const write = (ctx: TaskExecutionContext | null, tags: string[]) => {
    const run = () =>
      jarvisFileWriteTool.execute({
        path: "notes/share.md",
        title: "Share",
        content: "cuerpo",
        tags,
      });
    return ctx ? runWithExecutionContext(ctx, run) : run();
  };
  const writes = () =>
    mockDb.prepare.mock.calls.filter((c: unknown[]) =>
      /INSERT|UPDATE/.test(String(c[0])),
    ).length;

  it("jarvis_file_write: background, non-root chat, external run and no context are refused without a write", async () => {
    for (const ctx of [background, chatNonRoot, externalRun, null]) {
      mockGet.mockReturnValueOnce(undefined);
      expect(JSON.parse(await write(ctx, ["crm", "external"]))).toEqual({ error: TAG_ERROR });
    }
    expect(mockRun).not.toHaveBeenCalled();
    expect(writes()).toBe(0);
  });

  it("a user-background agent (router root, unattended) cannot add the tag: write, update, batch", async () => {
    mockGet.mockReturnValueOnce(undefined);
    const w = await inUserBackground(() =>
      jarvisFileWriteTool.execute({ path: "notes/share.md", title: "S", content: "c", tags: ["external"] }),
    );
    expect(JSON.parse(w)).toEqual({ error: TAG_ERROR });
    mockGet.mockReturnValueOnce(row('["crm"]'));
    const u = await inUserBackground(() =>
      jarvisFileUpdateTool.execute({ path: "notes/share.md", tags: ["crm", "external"] }),
    );
    expect(JSON.parse(u)).toEqual({ error: TAG_ERROR });
    mockGet.mockReturnValue(undefined);
    const b = JSON.parse(
      await inUserBackground(() =>
        jarvisFilesBatchWriteTool.execute({
          files: [{ path: "a.md", title: "A", content: "alpha", tags: ["external"] }],
        }),
      ),
    );
    expect(b.results[0]).toEqual({ path: "a.md", status: "rejected", error: TAG_ERROR });
    expect(mockRun).not.toHaveBeenCalled();
    expect(writes()).toBe(0);
  });

  it("jarvis_file_write: an operator root may add the tag", async () => {
    mockGet.mockReturnValueOnce(undefined);
    expect(JSON.parse(await write(operatorRoot, ["external"])).success).toBe(true);
    expect(mockRun).toHaveBeenCalled();
  });

  it("jarvis_file_write: keeping a tag the row already has is not an add (background)", async () => {
    mockGet.mockReturnValueOnce(row('["external"]'));
    expect(JSON.parse(await write(background, ["external"])).success).toBe(true);
  });

  it("jarvis_file_write: an external run never publishes, even a row already tagged", async () => {
    mockGet.mockReturnValueOnce(row('["external"]'));
    expect(JSON.parse(await write(externalRun, ["external"]))).toEqual({ error: TAG_ERROR });
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_update: adding the tag from background or an external run is refused, no write", async () => {
    for (const ctx of [background, externalRun]) {
      mockGet.mockReturnValueOnce(row('["crm"]'));
      const out = await runWithExecutionContext(ctx, () =>
        jarvisFileUpdateTool.execute({ path: "notes/share.md", tags: ["crm", "external"], append: "x" }),
      );
      expect(JSON.parse(out)).toEqual({ error: TAG_ERROR });
    }
    expect(mockRun).not.toHaveBeenCalled();
    expect(writes()).toBe(0);
  });

  it("jarvis_file_update: an operator root proceeds", async () => {
    mockGet.mockReturnValueOnce(row('["crm"]'));
    mockGet.mockReturnValueOnce(row('["crm","external"]'));
    const out = await runWithExecutionContext(operatorRoot, () =>
      jarvisFileUpdateTool.execute({ path: "notes/share.md", tags: ["crm", "external"] }),
    );
    expect(JSON.parse(out).success).toBe(true);
    expect(
      mockDb.prepare.mock.calls.some((c: unknown[]) => String(c[0]).includes("UPDATE jarvis_files SET tags")),
    ).toBe(true);
  });

  it("jarvis_files_batch_write: a background item adding the tag is rejected, the rest still write", async () => {
    mockGet.mockReturnValue(undefined);
    const out = await runWithExecutionContext(background, () =>
      jarvisFilesBatchWriteTool.execute({
        files: [
          { path: "a.md", title: "A", content: "alpha", tags: ["external"] },
          { path: "b.md", title: "B", content: "beta", tags: ["crm"] },
        ],
      }),
    );
    const parsed = JSON.parse(out);
    expect(parsed.results[0]).toEqual({ path: "a.md", status: "rejected", error: TAG_ERROR });
    expect(parsed.results[1].status).toBe("ok");
    expect(mockRun).toHaveBeenCalledTimes(1);
  });
});

// S6 WS1 — the project record (projects/<slug>/project.md) is refused by every
// KB file tool that writes, updates, deletes or moves; project_update is the
// model's path. Reads stay allowed. Every refusal runs no statement.
describe("project record (projects/<slug>/project.md) — refused by the KB file tools", () => {
  const refused = (raw: string) => {
    const r = JSON.parse(raw);
    expect(r.error).toBe("PROJECT_RECORD_PROTECTED");
    expect(r.message).toMatch(/project_update/);
    return r as { paths: string[] };
  };
  const REC = "projects/acme-radar/project.md";

  it("jarvis_file_write refuses the record and runs no statement", async () => {
    const r = refused(await jarvisFileWriteTool.execute({ path: REC, title: "x", content: "x" }));
    expect(r.paths).toEqual([REC]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each([
    ["./projects/acme-radar/project.md"],
    ["/projects/acme-radar/project.md"],
    ["Projects/Acme-Radar/PROJECT.md"],
    ["knowledge/../projects/acme-radar/project.md"],
    ["projects\\acme-radar\\project.md"],
    ["  projects/acme-radar/project.md "],
  ])("jarvis_file_write refuses the spelling %s", async (path) => {
    refused(await jarvisFileWriteTool.execute({ path, title: "x", content: "x" }));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_update refuses before reading the row", async () => {
    refused(await jarvisFileUpdateTool.execute({ path: REC, append: "\n- x" }));
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_delete refuses the record (confirmed:true) and the record folder", async () => {
    refused(await jarvisFileDeleteTool.execute({ path: REC, confirmed: true }));
    refused(await jarvisFileDeleteTool.execute({ path: "projects/acme-radar", confirmed: true }));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_move refuses moving the record out, a file in, and moving the folder", async () => {
    expect(
      refused(await jarvisFileMoveTool.execute({ old_path: REC, new_path: "workspace/parked.md" })).paths,
    ).toEqual([REC]);
    expect(
      refused(await jarvisFileMoveTool.execute({ old_path: "workspace/draft.md", new_path: REC })).paths,
    ).toEqual([REC]);
    refused(await jarvisFileMoveTool.execute({ old_path: "projects/acme-radar", new_path: "workspace/x" }));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_files_batch_write refuses the WHOLE batch when one path is a record", async () => {
    const r = refused(
      await jarvisFilesBatchWriteTool.execute({
        files: [
          { path: "knowledge/ok.md", title: "ok", content: "fine" },
          { path: REC, title: "r", content: "x" },
        ],
      }),
    );
    expect(r.paths).toEqual([REC]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_files_batch_delete refuses the whole batch even with confirmed:true", async () => {
    const r = refused(
      await jarvisFilesBatchDeleteTool.execute({ paths: ["knowledge/old.md", REC], confirmed: true }),
    );
    expect(r.paths).toEqual([REC]);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("other files under projects/ stay writable (README, notes)", async () => {
    const r = JSON.parse(
      await jarvisFileWriteTool.execute({ path: "projects/acme-radar/README.md", title: "R", content: "notes" }),
    );
    expect(r.error).toBeUndefined();
    expect(r.success).toBe(true);
  });

  it("jarvis_file_read of the record is allowed", async () => {
    mockGet.mockReturnValueOnce({
      id: "rec",
      path: REC,
      title: "Acme record",
      content: "```json\n{}\n```",
      tags: "[]",
      qualifier: "reference",
      condition: null,
      priority: 50,
      related_to: "[]",
      updated_at: "2026-10-11",
    });
    const parsed = JSON.parse(await jarvisFileReadTool.execute({ path: REC }));
    expect(parsed.error).toBeUndefined();
    expect(parsed.title).toBe("Acme record");
  });

  it("projectRecordGuard ignores neighbours and non-string entries", async () => {
    const { projectRecordGuard } = await import("./immutable-core.js");
    expect(
      projectRecordGuard(
        [
          "projects/acme-radar/README.md",
          "projects/acme-radar/project.md.bak",
          "knowledge/projects/acme/project.md",
          "project-notes/x/project.md",
          42,
          undefined,
        ],
        "/srv/kb",
      ),
    ).toBeNull();
    expect(projectRecordGuard([REC, 7], "/srv/kb")?.paths).toEqual([REC]);
  });
});

describe("NorthStar retired (operator ruling 2026-11-03) — refused by every KB file tool", () => {
  const NS_PATHS = ["NorthStar/x.md", "northstar/x.md", "NorthStar/goals/y.md"];
  const refused = (raw: string) => {
    const r = JSON.parse(raw);
    expect(r.error).toBe("NORTHSTAR_RETIRED");
    expect(r.message).toBe(
      "NorthStar/ is retired: tasks, goals and objectives come from the projects list (project_list, projects/{slug}/README.md) plus the day-log (logs/day-logs/) — do not retry NorthStar/.",
    );
    return r as { paths: string[] };
  };
  const row = (path: string) => ({
    path,
    title: path,
    tags: "[]",
    qualifier: "reference",
    priority: 50,
    size: 10,
    updated_at: "2026-11-01",
  });

  it.each(NS_PATHS)("jarvis_file_read refuses %s before reading the row", async (path) => {
    expect(refused(await jarvisFileReadTool.execute({ path })).paths).toEqual([path]);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it.each(NS_PATHS)("jarvis_file_write refuses %s and runs no statement", async (path) => {
    refused(await jarvisFileWriteTool.execute({ path, title: "x", content: "x" }));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each(NS_PATHS)("jarvis_file_update refuses %s", async (path) => {
    refused(await jarvisFileUpdateTool.execute({ path, append: "x" }));
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each(NS_PATHS)("jarvis_file_delete refuses %s even with confirmed:true", async (path) => {
    refused(await jarvisFileDeleteTool.execute({ path, confirmed: true }));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("jarvis_file_move refuses NorthStar/ on either side", async () => {
    refused(await jarvisFileMoveTool.execute({ old_path: "NorthStar/goals/y.md", new_path: "knowledge/y.md" }));
    refused(await jarvisFileMoveTool.execute({ old_path: "knowledge/y.md", new_path: "northstar/x.md" }));
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("the batch tools refuse a mixed batch whole, before any write", async () => {
    const w = refused(
      await jarvisFilesBatchWriteTool.execute({
        files: [
          { path: "knowledge/ok.md", title: "ok", content: "ok" },
          ...NS_PATHS.map((path) => ({ path, title: "x", content: "x" })),
        ],
      }),
    );
    expect(w.paths).toEqual(NS_PATHS);
    const d = refused(
      await jarvisFilesBatchDeleteTool.execute({
        paths: ["knowledge/ok.md", ...NS_PATHS],
        confirmed: true,
      }),
    );
    expect(d.paths).toEqual(NS_PATHS);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it("other spellings resolve to NorthStar/ and are refused too", async () => {
    for (const path of ["/NorthStar/x.md", "knowledge/../NorthStar/x.md", "NORTHSTAR/tasks/t.md", "NorthStar"]) {
      refused(await jarvisFileReadTool.execute({ path }));
    }
    // A sibling name is NOT the retired tree.
    mockGet.mockReturnValueOnce(undefined);
    const r = JSON.parse(await jarvisFileReadTool.execute({ path: "northstar-notes/x.md" }));
    expect(r.error).toBe("File not found: northstar-notes/x.md");
  });

  it.each(["NorthStar/../x.md", "./NorthStar/../knowledge/x.md"])(
    "a raw NorthStar/ spelling is refused even when it canonicalises elsewhere (%s, audit R1)",
    async (path) => {
      refused(await jarvisFileWriteTool.execute({ path, title: "x", content: "x" }));
      refused(await jarvisFileReadTool.execute({ path }));
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );

  it("jarvis_file_read drops a NorthStar path from a normal file's related list (audit R1-W5)", async () => {
    mockGet
      .mockReturnValueOnce({
        ...row("knowledge/k.md"),
        content: "body",
        condition: null,
        related_to: '["NorthStar/goals/q4.md","projects/alpha/README.md"]',
      })
      .mockReturnValueOnce({ ...row("NorthStar/goals/q4.md"), content: "x", related_to: "[]" })
      .mockReturnValueOnce({ ...row("projects/alpha/README.md"), content: "x", related_to: "[]" });
    const r = JSON.parse(await jarvisFileReadTool.execute({ path: "knowledge/k.md" }));
    expect(r.related.map((f: { path: string }) => f.path)).toEqual(["projects/alpha/README.md"]);
    expect(JSON.stringify(r)).not.toMatch(/northstar/i);
  });

  it.each(["NorthStar/", "northstar/goals/", "NorthStar"])(
    "jarvis_file_list refuses prefix %s before querying",
    async (prefix) => {
      refused(await jarvisFileListTool.execute({ prefix }));
      expect(mockAll).not.toHaveBeenCalled();
    },
  );

  it("jarvis_file_list never shows NorthStar rows in any other listing", async () => {
    mockAll.mockReturnValueOnce([
      row("NorthStar/goals/y.md"),
      row("northstar/x.md"),
      row("projects/alpha/README.md"),
    ]);
    const out = await jarvisFileListTool.execute({ prefix: "N" });
    expect(out).toContain("1 files");
    expect(out).toContain("projects/alpha/README.md");
    expect(out).not.toMatch(/northstar/i);
  });

  it("jarvis_file_read by tags drops NorthStar rows", async () => {
    mockAll.mockReturnValueOnce([
      { ...row("NorthStar/tasks/t.md"), tags: '["meta"]' },
      { ...row("knowledge/k.md"), tags: '["meta"]' },
    ]);
    const r = JSON.parse(await jarvisFileReadTool.execute({ tags: ["meta"] }));
    expect(r.total).toBe(1);
    expect(r.results.map((f: { path: string }) => f.path)).toEqual(["knowledge/k.md"]);
  });

  it("jarvis_file_search drops NorthStar hits and keeps the visible limit", async () => {
    const hit = (path: string) => ({
      path,
      title: path,
      content: "meta trimestral",
      size: 15,
      snip: "«meta» trimestral",
    });
    mockAll.mockReturnValueOnce([
      hit("NorthStar/goals/q4.md"),
      hit("northstar/tasks/t.md"),
      hit("projects/a/README.md"),
      hit("projects/b/README.md"),
    ]);
    const out = await jarvisFileSearchTool.execute({ query: "meta", limit: 2 });
    expect(out).toContain("[projects/a/README.md]");
    expect(out).toContain("[projects/b/README.md]");
    expect(out).not.toMatch(/northstar/i);
  });

  it("no jarvis file tool description sends the model to NorthStar/ as a source", () => {
    for (const t of [
      jarvisFileReadTool,
      jarvisFileWriteTool,
      jarvisFileUpdateTool,
      jarvisFileListTool,
      jarvisFileDeleteTool,
      jarvisFileMoveTool,
      jarvisFileSearchTool,
      jarvisFilesBatchWriteTool,
      jarvisFilesBatchDeleteTool,
    ]) {
      const d = t.definition.function.description;
      for (const line of d.split("\n").filter((l) => /northstar/i.test(l))) {
        expect(line, t.name).toMatch(/retired/i);
      }
    }
  });
});

describe("jarvis_files_batch_write schema texts", () => {
  type Props = Record<string, { description?: string }>;
  const item = (
    jarvisFilesBatchWriteTool.definition.function.parameters as {
      properties: { files: { items: { properties: Props } } };
    }
  ).properties.files.items.properties;
  const single = (
    jarvisFileWriteTool.definition.function.parameters as { properties: Props }
  ).properties;

  it("each entry's tags, condition, priority and related paths read as the single-write tool's", () => {
    const condition =
      'When qualifier is "conditional": the tool groups this file goes with, named by including crm, google, wordpress, coding, browser, schedule, reporting, research, teaching or social (matched anywhere in the text, in any case). Default: none.';
    expect(item.tags.description).toBe("Tags for categorization and search.");
    expect(item.condition.description).toBe(condition);
    expect(single.condition.description).toBe(condition);
    expect(item.priority.description).toBe(
      "Read order priority (0=highest, 100=lowest). Default: 50",
    );
    for (const key of ["tags", "condition", "priority", "related_to"]) {
      expect(item[key].description, key).toBe(single[key].description);
    }
  });

  it("the batch description names projects/ and knowledge/ as homes and not the refused standing-orders folder anywhere", () => {
    const description = jarvisFilesBatchWriteTool.definition.function.description;
    expect(description.split("projects/ + knowledge/ are the canonical homes;").length - 1).toBe(1);
    expect(description).not.toContain("directives/ are the canonical homes");
    expect(description).not.toContain("directives/");
  });

  it("each entry's qualifier adds that a value not listed is refused", () => {
    expect(item.qualifier.description).toBe(
      'How this file should be used. Default: reference. "enforce" is silently downgraded to "reference". A value not listed is refused.',
    );
  });

  it("each entry's related paths are described as stored with the file", () => {
    expect(item.related_to.description).toBe(
      "Paths of related files, stored with the file. Default: none.",
    );
  });
});

describe("jarvis_file_write and jarvis_file_update qualifier texts", () => {
  type Props = Record<string, { description?: string }>;
  const props = (tool: typeof jarvisFileWriteTool): Props =>
    (tool.definition.function.parameters as { properties: Props }).properties;

  it("the single-write qualifier says enforce is downgraded, with no reason and no claim of silence", () => {
    expect(props(jarvisFileWriteTool).qualifier.description).toBe(
      'How this file should be used. Default: reference. "enforce" is downgraded to "reference".',
    );
  });

  it("the update tool's qualifier says enforce is downgraded", () => {
    expect(props(jarvisFileUpdateTool).qualifier.description).toBe(
      'Change qualifier (if provided). "enforce" is downgraded to "reference".',
    );
  });
});

describe("model-visible descriptions of the KB file tools", () => {
  it("jarvis_file_read: the whole description", () => {
    expect(jarvisFileReadTool.definition.function.description).toBe(`Read a file from your internal knowledge base by path, or search by tags.

USE WHEN:
- You need to recall your directives, SOPs, or behavioral rules
- You need context about a project, client, or schedule
- You want to check what you've stored about a topic

LARGE FILE BEHAVIOR (>8000 chars):
When the file is large AND you don't pass \`lines\`, this tool returns a structured envelope
INSTEAD of the full content:
  { truncated: true, total_chars, total_lines, outline: [...headings AND timestamped log entries ("- [HH:MM:SS] **WHO**: …", e.g. day-logs) with line numbers...],
    preview: <first ~1500 chars>, next_steps: [...] }
The preview is the first ~1500 chars only — DO NOT infer the file's content from it.
Read the outline (each entry is prefixed with its line number, e.g. "L42: # Section" or "L31: [11:45:00] USER: …"),
decide which sections matter, then call again with \`lines='42-90'\` for each one.

WORKFLOW for large files:
  1. jarvis_file_read(path="logs/day-logs/2026-04-04.md")  → {truncated, outline, preview}
  2. From the outline, pick sections of interest (line ranges)
  3. jarvis_file_read(path="...", lines="200-350")  → exact slice you need

For small files (≤8000 chars), the full content is returned as before;
\`total_chars\` is included so you always know the file size.

DO NOT USE WHEN:
- The file is on the server's disk, not in the knowledge base: this tool reads only knowledge-base paths — use file_read when it is among your tools.
- You know a topic, not the path: this tool matches a path or tags, not words in the text — use jarvis_file_search when it is among your tools.

RETURNS: File content + metadata (tags, qualifier, priority, related files), with
\`total_chars\` always present. If searching by tags, returns each matching file's path, title and metadata, without content.

AFTER READING: When reporting data from this file, cite the path. If the data is time-sensitive, note when it was last updated.`);
  });
  it("jarvis_file_search: the whole description", () => {
    expect(jarvisFileSearchTool.definition.function.description).toBe(`Search the files in your Knowledge Base by keyword. Searches file content, titles, and paths.

USE WHEN:
- You need to find which files mention a topic, project, person, or concept
- jarvis_file_list found nothing by path but you suspect the info exists somewhere
- User asks "qué sabes sobre X?" or "dónde hay info de X?"
- PREFER THIS over jarvis_file_list when you know WHAT you want but not WHERE it is

DO NOT USE WHEN:
- You are looking for text in files on the server's disk (code, logs, attachments): this tool searches only the knowledge base — use grep when it is among your tools.
- You want the files under a folder: this tool matches words and returns at most 30 hits — use jarvis_file_list when it is among your tools.

Returns: matching file paths + short snippet around the match, plus a citation per hit: \`L<n>\` = 1-indexed line of the first line holding the query terms, \`§ <heading>\` = the section it sits in, and a ready-made \`lines='N-M'\` range around it. Does NOT return full content — use jarvis_file_read on specific results, when it is among your tools, to get details.

WORKFLOW: search → pick best match → jarvis_file_read(path, lines=<the range printed on the hit, verbatim>), when it is among your tools, to jump straight to the cited section (skip the outline round-trip). Never narrate from snippet alone.`);
  });
  it("jarvis_file_update: the whole description", () => {
    expect(jarvisFileUpdateTool.definition.function.description).toBe(`Append content to an existing file, or update its metadata (tags, qualifier, priority).

USE WHEN:
- You need to add new information to an existing file without rewriting it
- You want to change a file's qualifier or priority
- You're building up a document incrementally

PROVENANCE: same rule as jarvis_file_write — figures in the appended text must come from a tool result of this run or the user's message, or the paragraph must carry "fuente:" / "calc:" / "supuesto:"; unsourced figures are REJECTED.

DO NOT USE WHEN:
- You want to replace or remove text in the file, or the file does not exist yet: this tool adds text only at the end of an existing file — use jarvis_file_write when it is among your tools.
- You want to change a standing order (directives/): this tool does not write there — use jarvis_propose_directive when it is among your tools.
- You want to change a project's record (projects/<slug>/project.md): this tool does not write it — use project_update when it is among your tools.
- You want to add to the day-log (logs/day-logs/): the system writes it and this tool does not append there; narrative goes to logs/day-narratives/.`);
  });
  it("jarvis_file_delete: the whole description", () => {
    expect(jarvisFileDeleteTool.definition.function.description).toBe(`Delete a file from your knowledge base.

USE WHEN:
- A file is outdated and no longer relevant
- You're cleaning up workspace files after completing a task

CAUTION: Files in knowledge/, projects/ require user confirmation. directives/ (standing orders) cannot be deleted here — use jarvis_propose_directive with change_type "remove" when it is among your tools.
First call returns CONFIRMATION_REQUIRED — present the file to the user, ask to confirm.
After user confirms, call again with confirmed:true to proceed.

DO NOT USE WHEN:
- You want to delete several files: this tool takes one path per call — use jarvis_files_batch_delete when it is among your tools.
- You want to remove a project: this tool does not delete a project's record or its folder; project_update, when it is among your tools, can set the project's status to "archived".
- The file is on the server's disk, not in the knowledge base: this tool deletes only knowledge-base entries — use file_delete when it is among your tools.`);
  });
  it("jarvis_file_move: the whole description", () => {
    expect(jarvisFileMoveTool.definition.function.description).toBe(`Move/rename a file in your knowledge base. Atomic operation — content never passes through the LLM.

USE WHEN:
- Reorganizing the file system (moving files between directories)
- Renaming a file to a better path
- Migrating files from old paths to new ones

THIS IS A TRANSPORT OPERATION — use it instead of jarvis_file_read + jarvis_file_write when you only need to move a file without modifying its content. It's faster and doesn't consume context.

For batch moves, call this tool multiple times (one per file).

DO NOT USE WHEN:
- A file already exists at new_path and must be kept: this tool replaces it, and the file that was there is deleted.
- You want a copy and to keep the original: this tool moves the entry to new_path.
- The file is a standing order (directives/), a project record or its folder (projects/<slug>/project.md) or a skill's SKILL.md: this tool moves none of them, in or out.`);
  });
  it("jarvis_file_read: the path parameter text", () => {
    const props = (jarvisFileReadTool.definition.function.parameters as {
      properties: Record<string, { description?: string }>;
    }).properties;
    expect(props.path.description).toBe(
      'Virtual file path (e.g. "directives/core.md", "projects/example-project/README.md"). Omit to search by tags.',
    );
  });
});

// Operator ruling 2026-12-03 (A): a run nobody attends cannot give a note a
// class the prompt builder loads by itself, cannot change, delete or move a
// note that has one, and cannot save a skill. Attended runs and calls outside
// any run are unchanged.
describe("a run nobody attends and the auto-loaded classes", () => {
  const scheduled = new TaskExecutionContext("t-sched", false);
  const backgroundAgent = new TaskExecutionContext("t-bgagent", true, {
    routerRoot: true,
    chatOrigin: true,
    unattended: true,
  });
  const operatorRoot = new TaskExecutionContext("t-op", true, {
    routerRoot: true,
    canAskOperator: true,
    chatOrigin: true,
  });
  const has = (path: string, cls: string) =>
    `a run nobody attends cannot change ${path}: its class ${cls} is loaded automatically`;
  const gives = (cls: string) => `a run nobody attends cannot give a note the class ${cls}`;
  const SKILL_ERROR = "a run nobody attends cannot save a skill";

  /** getFile answers from this map, keyed by the path the statement is given. */
  const rows = (byPath: Record<string, string>) =>
    mockGet.mockImplementation((p: unknown) =>
      typeof p === "string" && byPath[p]
        ? {
            id: p,
            path: p,
            title: "T",
            content: "body",
            tags: "[]",
            qualifier: byPath[p],
            condition: null,
            priority: 50,
            related_to: "[]",
            created_at: "",
            updated_at: "",
            user_edit_time: null,
          }
        : undefined,
    );
  /** Statements that would write a note row. */
  const noteWrites = () =>
    mockDb.prepare.mock.calls.filter((c: unknown[]) =>
      /^\s*(INSERT|UPDATE|DELETE)\b[\s\S]*\bjarvis_files\b/.test(String(c[0])),
    ).length;
  const inCtx = (ctx: TaskExecutionContext | null, fn: () => Promise<string>) =>
    ctx ? runWithExecutionContext(ctx, fn) : fn();

  afterEach(() => {
    mockGet.mockReset();
  });

  it("jarvis_file_write: a new note may not get always-read or conditional (scheduled run, background agent)", async () => {
    for (const ctx of [scheduled, backgroundAgent]) {
      for (const cls of ["always-read", "conditional"]) {
        rows({});
        const out = await inCtx(ctx, () =>
          jarvisFileWriteTool.execute({ path: "notes/auto.md", title: "A", content: "c", qualifier: cls }),
        );
        expect(JSON.parse(out)).toEqual({ error: gives(cls) });
      }
    }
    expect(noteWrites()).toBe(0);
  });

  it("jarvis_file_write: a note that already has an auto-loaded class is not overwritten, even as reference", async () => {
    for (const cls of ["enforce", "always-read", "conditional"]) {
      rows({ "notes/auto.md": cls });
      const out = await inCtx(scheduled, () =>
        jarvisFileWriteTool.execute({ path: "notes/auto.md", title: "A", content: "c", qualifier: "reference" }),
      );
      expect(JSON.parse(out)).toEqual({ error: has("notes/auto.md", cls) });
    }
    expect(noteWrites()).toBe(0);
  });

  it("jarvis_file_write: enforce is turned into reference first, so a new note with enforce is written", async () => {
    rows({});
    const out = await inCtx(scheduled, () =>
      jarvisFileWriteTool.execute({ path: "notes/new.md", title: "N", content: "c", qualifier: "enforce" }),
    );
    expect(JSON.parse(out)).toMatchObject({ success: true, qualifier: "reference" });
    expect(noteWrites()).toBeGreaterThan(0);
  });

  it("jarvis_file_write: an operator root and a call outside any run are unchanged", async () => {
    for (const ctx of [operatorRoot, null]) {
      rows({ "notes/auto.md": "always-read" });
      const out = await inCtx(ctx, () =>
        jarvisFileWriteTool.execute({ path: "notes/auto.md", title: "A", content: "c", qualifier: "conditional" }),
      );
      expect(JSON.parse(out)).toMatchObject({ success: true, qualifier: "conditional" });
    }
    expect(noteWrites()).toBeGreaterThan(0);
  });

  it("jarvis_file_write: a SKILL.md is not registered from a run nobody attends", async () => {
    // A well-formed file too: the refusal comes before registration reads or
    // writes any skill row.
    const wellFormed = `---
name: echo-skill
description: Repite el texto que recibe.
version: 1.0.0
output_type: text
trigger_examples:
  - "Repite esto"
  - "Dilo otra vez"
  - "Haz eco del texto"
tools_used:
inputs_json: '[{"name":"text","type":"string","required":true,"description":"Texto"}]'
tests_json: '[]'
---

# Echo

## Steps
1. Repetir el texto.`;
    for (const ctx of [scheduled, backgroundAgent]) {
      for (const content of ["not parsed", wellFormed]) {
        rows({});
        const out = await inCtx(ctx, () =>
          jarvisFileWriteTool.execute({ path: "skills/echo-skill/SKILL.md", title: "S", content }),
        );
        expect(JSON.parse(out)).toEqual({ error: SKILL_ERROR });
      }
    }
    expect(
      mockDb.prepare.mock.calls.some((c: unknown[]) => /\bskills?\b|skill_versions/.test(String(c[0]))),
    ).toBe(false);
    expect(noteWrites()).toBe(0);
  });

  it("jarvis_file_update: appending to an always-read note, or setting conditional, is refused", async () => {
    rows({ "notes/auto.md": "always-read" });
    const appended = await inCtx(scheduled, () =>
      jarvisFileUpdateTool.execute({ path: "notes/auto.md", append: "more" }),
    );
    expect(JSON.parse(appended)).toEqual({ error: has("notes/auto.md", "always-read") });
    rows({ "notes/plain.md": "reference" });
    const promoted = await inCtx(backgroundAgent, () =>
      jarvisFileUpdateTool.execute({ path: "notes/plain.md", qualifier: "conditional" }),
    );
    expect(JSON.parse(promoted)).toEqual({ error: gives("conditional") });
    expect(noteWrites()).toBe(0);
  });

  it("jarvis_file_update: an operator root may still append to an always-read note", async () => {
    rows({ "notes/auto.md": "always-read" });
    const out = await inCtx(operatorRoot, () =>
      jarvisFileUpdateTool.execute({ path: "notes/auto.md", append: "more" }),
    );
    expect(JSON.parse(out).error).toBeUndefined();
    expect(noteWrites()).toBeGreaterThan(0);
  });

  it("jarvis_file_delete: an enforce note is not deleted from a run nobody attends", async () => {
    rows({ "notes/auto.md": "enforce" });
    mockRun.mockReturnValue({ changes: 1 });
    const out = await inCtx(scheduled, () =>
      jarvisFileDeleteTool.execute({ path: "notes/auto.md" }),
    );
    expect(JSON.parse(out)).toEqual({ error: has("notes/auto.md", "enforce") });
    expect(noteWrites()).toBe(0);
  });

  it("jarvis_file_move: neither the note moved nor the note replaced may have an auto-loaded class", async () => {
    rows({ "notes/auto.md": "always-read", "notes/plain.md": "reference" });
    const from = await inCtx(scheduled, () =>
      jarvisFileMoveTool.execute({ old_path: "notes/auto.md", new_path: "notes/elsewhere.md" }),
    );
    expect(JSON.parse(from)).toEqual({ error: has("notes/auto.md", "always-read") });
    const onto = await inCtx(scheduled, () =>
      jarvisFileMoveTool.execute({ old_path: "notes/plain.md", new_path: "notes/auto.md" }),
    );
    expect(JSON.parse(onto)).toEqual({ error: has("notes/auto.md", "always-read") });
    expect(noteWrites()).toBe(0);
  });

  it("jarvis_files_batch_write: the auto-loaded items are rejected, the rest are written", async () => {
    rows({ "b.md": "conditional" });
    const out = JSON.parse(
      await inCtx(scheduled, () =>
        jarvisFilesBatchWriteTool.execute({
          files: [
            { path: "a.md", title: "A", content: "alpha", qualifier: "always-read" },
            { path: "b.md", title: "B", content: "beta" },
            { path: "c.md", title: "C", content: "gamma" },
          ],
        }),
      ),
    );
    expect(out.results[0]).toEqual({ path: "a.md", status: "rejected", error: gives("always-read") });
    expect(out.results[1]).toEqual({ path: "b.md", status: "rejected", error: has("b.md", "conditional") });
    expect(out.results[2].status).toBe("ok");
  });

  it("jarvis_files_batch_delete: the auto-loaded items are rejected, the rest are deleted", async () => {
    rows({ "notes/auto.md": "always-read" });
    const out = JSON.parse(
      await inCtx(scheduled, () =>
        jarvisFilesBatchDeleteTool.execute({ paths: ["notes/auto.md", "notes/plain.md"], confirmed: true }),
      ),
    );
    expect(out.results[0]).toEqual({
      path: "notes/auto.md",
      status: "rejected",
      error: has("notes/auto.md", "always-read"),
    });
    expect(out.results[1].status).not.toBe("rejected");
    expect(
      mockDb.prepare.mock.calls.filter((c: unknown[]) => /^\s*DELETE\b[\s\S]*\bjarvis_files\b/.test(String(c[0]))),
    ).not.toHaveLength(0);
  });
});
