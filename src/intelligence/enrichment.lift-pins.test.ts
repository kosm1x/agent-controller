/**
 * Pins for enrichContext: the order of the appended blocks, each block's own
 * content, the arguments each source receives, the drift check running before
 * the tool hints join, and the cap. Every outside source is a stand-in.
 *
 * Expected blocks are taken from runs with ONE source on, so the all-sources
 * case is compared exactly without restating any prompt text here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const GONE = "/tmp/zz-enr1-gone/notes.md";
  const GONE_TOOL = "/tmp/zz-enr1-tool-gone";
  const LIVE = new URL(import.meta.url).pathname;
  const USER_ROWS = [
    `zz-user-a mentions ${GONE} and ${LIVE} here`,
    `zz-user-b ${"u".repeat(450)}`,
  ];
  const FENCE_ROW = "zz-user-fence\n```zz-code\nzz-inside-fence";
  const OPS_ROWS = ["zz-ops-a", "zz-ops-b"];
  const PG_ROWS = [
    { combined_score: 0.5, title: "zz-pg-low", content: "zz-pg-c1", path: "zz/a.md", stale: false, source_task_id: "zz-t1" },
    { combined_score: 0.9, title: "zz-pg-top", content: `zz-pg-c2 ${"p".repeat(250)}`, path: "zz/b.md", stale: true, source_task_id: "zz-t1" },
    { combined_score: 0.8, title: "zz-pg-third-same-task", content: "zz-pg-c3", path: "zz/c.md", stale: false, source_task_id: "zz-t1" },
    { combined_score: 0.7, title: "zz-pg-dup-path", content: "zz-pg-c4", path: "zz/a.md", stale: false, source_task_id: "zz-t2" },
    { combined_score: 0.1, title: "zz-pg-weak", content: "zz-pg-c5", path: "zz/d.md", stale: false, source_task_id: "zz-t2" },
    { combined_score: 0.6, title: "zz-pg-other", content: "zz-pg-c6", path: "zz/e.md", stale: false },
  ];
  const mode = {
    skill: "none" as "hit" | "long" | "none" | "throw",
    user: "none" as "rows" | "fence" | "none" | "throw",
    ops: "none" as "rows" | "none" | "throw",
    pg: "off" as "rows" | "off" | "throw" | "hang",
    outcomes: "none" as "rows" | "none" | "throw",
  };
  const recall = vi.fn(async (_query: string, opts: { tags?: string[] }) => {
    const m = opts.tags ? mode.user : mode.ops;
    if (m === "throw") throw new Error("zz recall down");
    if (m === "none") return [];
    const rows = !opts.tags ? OPS_ROWS : m === "fence" ? [...USER_ROWS, FENCE_ROW] : USER_ROWS;
    return rows.map((content) => ({ content }));
  });
  const retrieveSkills = vi.fn(async (_text: string, _opts: unknown) => {
    if (mode.skill === "throw") throw new Error("zz skills down");
    if (mode.skill === "none") return [];
    return [{ skillId: "zz-skill-1", name: "zz-skill-name", description: "zz", similarity: 0.9, source: "vector" }];
  });
  const getSkill = vi.fn((_id: string) => ({
    id: 1,
    skill_id: "zz-skill-1",
    name: "zz-skill-name",
    description: "zz-desc",
    trigger_text: "zz-trigger",
    steps: JSON.stringify(
      mode.skill === "long"
        ? [1, 2, 3, 4].map((n) => `zz-step-${n} ${"s".repeat(890)}`)
        : ["zz-step-one"],
    ),
    tools: JSON.stringify(["zz_tool_a"]),
    use_count: 4,
    success_count: 4,
    source: "manual",
    active: 1,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  }));
  const queryOutcomes = vi.fn((_opts: unknown) => {
    if (mode.outcomes === "throw") throw new Error("zz outcomes down");
    if (mode.outcomes === "none") return [];
    return Array.from({ length: 10 }, (_, i) => ({
      id: i,
      task_id: `task-zz-${i}`,
      classified_as: "fast",
      ran_on: "fast",
      tools_used: JSON.stringify([
        "zz_tool_a",
        ...(i < 6 ? ["zz_tool_b"] : []),
        ...(i < 3 ? [GONE_TOOL] : []),
      ]),
      duration_ms: 1000,
      success: 1,
      feedback_signal: "none",
      tags: "[]",
      model_tier: null,
      concern_reason: null,
      concern_detail: null,
      created_at: "2026-01-01",
    }));
  });
  const pgEnabled = vi.fn(() => mode.pg !== "off");
  // "hang": the search stays pending until the test releases it; its rows
  // count every read of `title`, which only the rendering step makes.
  const late = { release: null as null | (() => void), titleReads: 0 };
  const pgSearch = vi.fn(async (_embedding: number[], _text: string) => {
    if (mode.pg === "throw") throw new Error("zz pg down");
    if (mode.pg === "hang") {
      await new Promise<void>((resolve) => {
        late.release = resolve;
      });
      return PG_ROWS.map((r) => {
        const row = { ...r };
        Object.defineProperty(row, "title", {
          get() {
            late.titleReads++;
            return r.title;
          },
          enumerable: true,
        });
        return row;
      });
    }
    return PG_ROWS.map((r) => ({ ...r }));
  });
  const logInfo = vi.fn();
  return {
    GONE,
    GONE_TOOL,
    LIVE,
    USER_ROWS,
    OPS_ROWS,
    mode,
    recall,
    retrieveSkills,
    getSkill,
    queryOutcomes,
    pgEnabled,
    pgSearch,
    late,
    logInfo,
  };
});

// The enrichment module's logger keeps the real child; only its `info` is a spy.
vi.mock("../lib/logger.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/logger.js")>();
  return {
    ...real,
    createLogger: (module: string) => {
      const child = real.createLogger(module);
      if (module === "enrichment") child.info = h.logInfo as unknown as typeof child.info;
      return child;
    },
  };
});

vi.mock("../memory/index.js", () => ({
  getMemoryService: vi.fn(() => ({ backend: "sqlite", recall: h.recall })),
}));
vi.mock("../memory/precedents.js", () => ({
  precedentsMode: vi.fn(() => "off"),
  shadowLogPrecedents: vi.fn(),
}));
vi.mock("../db/task-outcomes.js", () => ({ queryOutcomes: h.queryOutcomes }));
vi.mock("../db/skills.js", () => ({ getSkill: h.getSkill }));
vi.mock("../skills/retrieval.js", () => ({ retrieveSkills: h.retrieveSkills }));
vi.mock("../db/pgvector.js", () => ({
  isPgvectorEnabled: h.pgEnabled,
  pgHybridSearch: h.pgSearch,
  pgRecordAccess: vi.fn(async () => {}),
}));
vi.mock("../inference/embeddings.js", () => ({
  generateEmbedding: vi.fn(async () => [0.1, 0.2]),
}));
const mockInfer = vi.hoisted(() => vi.fn());
vi.mock("../inference/adapter.js", () => ({ infer: mockInfer }));

import { enrichContext } from "./enrichment.js";
import { closeOpenFence } from "../messaging/kb-injection.js";

// A data question (one tool-first rule matches) with no path in it.
const MSG = "zz-msg qué metas hay en zz-proyecto";
const CHANNEL = "zz-channel";
type Mode = typeof h.mode;
const OFF: Mode = { skill: "none", user: "none", ops: "none", pg: "off", outcomes: "none" };
const ALL: Mode = { skill: "hit", user: "rows", ops: "rows", pg: "rows", outcomes: "rows" };

async function run(m: Partial<Mode>, text = MSG) {
  Object.assign(h.mode, OFF, m);
  return enrichContext(text, CHANNEL);
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** The reminder block alone, then each source's block from a run with only that source on. */
async function pieces(extra: { skill?: Mode["skill"]; user?: Mode["user"] } = {}) {
  const r = (await run({})).contextBlock;
  expect(r.startsWith("\n\n## ")).toBe(true);
  const R = r.slice(2);
  const one = async (m: Partial<Mode>) => {
    const b = (await run(m)).contextBlock;
    const pre = `\n\n${R}\n\n`;
    expect(b.startsWith(pre)).toBe(true);
    expect(b.length).toBeLessThan(5000);
    return b.slice(pre.length);
  };
  return {
    R,
    S: await one({ skill: extra.skill ?? "hit" }),
    U: await one({ user: extra.user ?? "rows" }),
    O: await one({ ops: "rows" }),
    P: await one({ pg: "rows" }),
    H: await one({ outcomes: "rows" }),
  };
}

describe("enrichContext lift pins", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(h.mode, OFF);
  });

  it("each single-source block carries its own rows in its own form", async () => {
    const { R, S, U, O, P, H } = await pieces();
    expect(R).not.toContain("zz");

    // Skill block: name, trigger, step and tool, in that order.
    const sIdx = ["zz-skill-name", "zz-trigger", "zz-step-one", "zz_tool_a"].map((t) => S.indexOf(t));
    expect(sIdx.every((i) => i >= 0)).toBe(true);
    expect([...sIdx].sort((a, b) => a - b)).toEqual(sIdx);

    // User block: heading, both rows (the second capped at 400 chars), then
    // the drift note naming only the missing path.
    const u = U.split("\n");
    expect(u).toHaveLength(4);
    expect(u[0]!.startsWith("## ")).toBe(true);
    expect(u[1]).toBe(`- ${h.USER_ROWS[0]}`);
    expect(u[2]).toBe(`- ${h.USER_ROWS[1]!.slice(0, 400)}…`);
    expect(u[3]).toContain(h.GONE);
    expect(u[3]).not.toContain(h.LIVE);
    expect(count(U, h.GONE)).toBe(2);
    expect(count(U, h.LIVE)).toBe(1);

    // Operational block: heading and the two rows.
    const o = O.split("\n");
    expect(o[0]!.startsWith("## ")).toBe(true);
    expect(o.slice(1)).toEqual(["- zz-ops-a", "- zz-ops-b"]);

    // pgvector block: dedupe by path, at most two per source task, the weak
    // row dropped, sorted by score, content cut at 200, stale marked.
    const p = P.split("\n");
    expect(p).toHaveLength(4);
    expect(p[0]!.startsWith("## ")).toBe(true);
    const top = `- [0.90] **zz-pg-top**: ${`zz-pg-c2 ${"p".repeat(250)}`.slice(0, 200)}`;
    expect(p[1]!.startsWith(top)).toBe(true);
    expect(p[1]!.length).toBeGreaterThan(top.length);
    expect(p[1]!.slice(top.length)).not.toContain("p");
    expect(p[2]).toBe("- [0.60] **zz-pg-other**: zz-pg-c6");
    expect(p[3]).toBe("- [0.50] **zz-pg-low**: zz-pg-c1");

    // Tool hints block: tools by frequency; the path-like tool name is not
    // drift-checked (the hints join after the drift check).
    const hh = H.split("\n");
    expect(hh).toHaveLength(5);
    expect(hh[0]!.startsWith("## ")).toBe(true);
    expect(hh[2]!.startsWith("- zz_tool_a: ")).toBe(true);
    expect(hh[3]!.startsWith("- zz_tool_b: ")).toBe(true);
    expect(hh[4]!.startsWith(`- ${h.GONE_TOOL}: `)).toBe(true);
    expect(count(H, h.GONE_TOOL)).toBe(1);

    expect(new Set([u[0], o[0], p[0], hh[0]]).size).toBe(4);
  });

  it("all sources present: exact output, blocks in order, hints and skill ids returned", async () => {
    const { R, S, U, O, P, H } = await pieces();
    const res = await run(ALL);
    expect(res.contextBlock).toBe("\n\n" + [R, S, U, O, P, H].join("\n\n"));
    expect(count(res.contextBlock, h.GONE_TOOL)).toBe(1);
    expect(count(res.contextBlock, h.GONE)).toBe(2);
    expect(res.toolHints).toEqual(["zz_tool_a", "zz_tool_b", h.GONE_TOOL]);
    expect(res.matchedSkillIds).toEqual(["zz-skill-1"]);
    expect(res.confidence).toBe("high");
  });

  it("one source throwing or empty: the others still append, in order", async () => {
    const { R, S, U, O, P, H } = await pieces();
    const cases: [Partial<Mode>, string[]][] = [
      [{ user: "throw" }, [R, S, O, P, H]],
      [{ user: "none" }, [R, S, O, P, H]],
      [{ ops: "throw" }, [R, S, U, P, H]],
      [{ ops: "none" }, [R, S, U, P, H]],
      [{ pg: "throw" }, [R, S, U, O, H]],
      [{ pg: "off" }, [R, S, U, O, H]],
      [{ outcomes: "throw" }, [R, S, U, O, P]],
      [{ outcomes: "none" }, [R, S, U, O, P]],
      [{ skill: "throw" }, [R, U, O, P, H]],
      [{ skill: "none" }, [R, U, O, P, H]],
    ];
    for (const [m, parts] of cases) {
      const res = await run({ ...ALL, ...m });
      expect(res.contextBlock, JSON.stringify(m)).toBe("\n\n" + parts.join("\n\n"));
    }
    const noHints = await run({ ...ALL, outcomes: "throw" });
    expect(noHints.toolHints).toEqual([]);
    const noSkill = await run({ ...ALL, skill: "throw" });
    expect(noSkill.matchedSkillIds).toEqual([]);
    expect(noSkill.confidence).toBe("low");
  });

  it("sources start in order and each gets the message (and the channel only the user recall)", async () => {
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      await run(ALL);
      const timerIdx = setSpy.mock.calls.findIndex((c) => c[1] === 1500);
      expect(timerIdx).toBeGreaterThanOrEqual(0);
      const order = [
        h.retrieveSkills.mock.invocationCallOrder[0]!,
        h.recall.mock.invocationCallOrder[0]!,
        h.recall.mock.invocationCallOrder[1]!,
        setSpy.mock.invocationCallOrder[timerIdx]!,
        h.pgEnabled.mock.invocationCallOrder[0]!,
        h.pgSearch.mock.invocationCallOrder[0]!,
        h.queryOutcomes.mock.invocationCallOrder[0]!,
      ];
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    } finally {
      setSpy.mockRestore();
    }
    expect(h.retrieveSkills.mock.calls[0]![0]).toBe(MSG);
    expect(h.recall).toHaveBeenCalledTimes(2);
    expect(h.recall.mock.calls[0]![0]).toBe(MSG);
    expect(h.recall.mock.calls[0]![1].tags).toEqual([CHANNEL]);
    expect(h.recall.mock.calls[1]![0]).toBe(MSG);
    expect(h.recall.mock.calls[1]![1].tags).toBeUndefined();
    expect(h.pgSearch.mock.calls[0]![1]).toBe(MSG);
    expect(h.queryOutcomes).toHaveBeenCalledTimes(1);
  });

  it("over the cap: cut at 5000, an open fence closed, then the omission note", async () => {
    const { R, S, U, O, P, H } = await pieces({ skill: "long", user: "fence" });
    const full = "\n\n" + [R, S, U, O, P, H].join("\n\n");
    expect(full.length).toBeGreaterThan(5000);
    expect(full.indexOf("\n```zz-code")).toBeLessThan(5000);
    const head = closeOpenFence(full.slice(0, 5000));
    expect(head).not.toBe(full.slice(0, 5000));

    const res = await run({ ...ALL, skill: "long", user: "fence" });
    expect(res.contextBlock.startsWith(head)).toBe(true);
    const tail = res.contextBlock.slice(head.length);
    expect(tail.startsWith("\n")).toBe(true);
    expect(tail.length).toBeGreaterThan(1);
    expect(tail.length).toBeLessThan(100);
    expect(tail).not.toContain("zz");
    expect(tail).not.toContain("```");
  });

  it("no source and no data question: empty result", async () => {
    const res = await run({}, "zz hola");
    expect(res).toEqual({ contextBlock: "", toolHints: [], matchedSkillIds: [], confidence: "low" });
  });

  it("each block's first line is its own heading", async () => {
    const { R, S, U, O, P, H } = await pieces();
    const first = (block: string) => block.split("\n")[0]!;
    expect(first(R)).toContain("OBLIGATORIO");
    expect(first(S)).toContain("Procedimientos");
    expect(first(U)).toContain("usuario");
    expect(first(O)).toContain("Aprendizajes");
    expect(first(P)).toContain("pgvector");
    expect(first(H)).toContain("efectivas");
  });
});

describe("enrichContext pgvector time limit (fake timers)", () => {
  const LIMIT_MS = 1500;
  /** Lets pending promises and dynamic imports settle; setImmediate stays real. */
  const flush = async (rounds = 30) => {
    for (let i = 0; i < rounds; i++) await new Promise<void>((r) => setImmediate(r));
  };
  const infos = (fragment: string) =>
    h.logInfo.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(fragment));

  beforeEach(() => {
    vi.clearAllMocks();
    Object.assign(h.mode, OFF);
    h.late.release = null;
    h.late.titleReads = 0;
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a search slower than the limit: returns at the limit without the vector block and never appends late", async () => {
    const { R, S, U, O, H } = await pieces();
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    let settled = false;
    const pending = run({ ...ALL, pg: "hang" }).then((r) => {
      settled = true;
      return r;
    });
    await flush();
    expect(h.pgSearch).toHaveBeenCalledTimes(1);
    expect(h.late.release).not.toBeNull();
    expect(vi.getTimerCount()).toBe(1);

    // Not before the limit.
    await vi.advanceTimersByTimeAsync(LIMIT_MS - 1);
    await flush();
    expect(settled).toBe(false);

    // At the limit, while the search is still pending.
    await vi.advanceTimersByTimeAsync(1);
    await flush();
    expect(settled).toBe(true);
    const res = await pending;
    expect(res.contextBlock).toBe("\n\n" + [R, S, U, O, H].join("\n\n"));
    expect(res.contextBlock).not.toContain("zz-pg-");
    expect(infos("timed out")).toHaveLength(1);

    // The search answers late: its rows are never rendered or logged.
    h.late.release!();
    await flush();
    expect(h.late.titleReads).toBe(0);
    expect(infos("hits")).toHaveLength(0);
    expect(infos("timed out")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a search inside the limit: block present, no timeout line, no timer left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = run({ pg: "rows" });
    await flush();
    const res = await pending;
    expect(res.contextBlock).toContain("zz-pg-top");
    expect(infos("timed out")).toHaveLength(0);
    expect(infos("hits")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
