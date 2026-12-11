import { describe, expect, it } from "vitest";
import { buildDigest, renderDigest, type TaskRow } from "./digest.js";
import { parseLedger, type Prediction } from "./ledger.js";
import {
  currentTextRows,
  guardCandidates,
  instructionText,
  PREDICTION,
  proposalTypes,
  renderPackets,
  SCHEDULE_MIN_RUNS,
  SELF_KEY,
  NOT_A_GUARD,
  textChangedLines,
  type NewestRun,
} from "./proposals.js";

const NOW = "2026-11-25T12:00:00.000Z";
const STATUS: Record<string, string> = { ".": "completed", C: "completed_with_concerns", F: "failed", R: "running" };

function row(over: Partial<TaskRow> = {}): TaskRow {
  return {
    task_id: "t",
    status: "completed",
    created_at: "2026-11-10 12:00:00",
    ritual_id: "alpha",
    schedule_id: null,
    schedule_name: null,
    tools: "{}",
    completed_at: "2026-11-10 12:01:00",
    guard_tools: '{"tool_a":1}',
    has_audit: 0,
    unverified: null,
    concern_detail: null,
    reply_tail: null,
    ...over,
  };
}

/** One run of `ritual` per day from 2026-11-10 on; counts[i] = that run's guard_tools (null: none). */
function runs(ritual: string, letters: string, counts: (Record<string, number> | null)[] = []): TaskRow[] {
  return [...letters].map((c, i) => {
    const day = String(10 + i).padStart(2, "0");
    return row({
      task_id: `${ritual}-${String(i).padStart(2, "0")}`,
      ritual_id: ritual,
      status: STATUS[c],
      created_at: `2026-11-${day} 12:00:00`,
      completed_at: c === "R" ? null : `2026-11-${day} 12:01:00`,
      guard_tools: counts[i] === undefined ? '{"tool_a":1}' : counts[i] === null ? null : JSON.stringify(counts[i]),
      concern_detail: c === "C" ? `concern text ${i}` : null,
    });
  });
}

const BASE = { id: "p1", type: "ritual:alpha", since: "2026-11-01T00:00:00Z", maxComplaints: 2, runs: 7, change: "ask for one report  per run", baseline: "a baseline" };
const CLOSED = { state: "REFUTED", checkedAt: "2026-11-05T00:00:00Z", line: "p1 REFUTED" };
const ledgerOf = (...objs: object[]): { src: string; predictions: Prediction[] } => {
  const src = objs.map((o) => JSON.stringify(o)).join("\n") + "\n";
  const { predictions, problems } = parseLedger(src, NOW);
  expect(problems).toEqual([]);
  return { src, predictions };
};
const NEWEST: NewestRun = { description: "Do the thing.\nThen report.", tools: ["tool_b", "tool_a"], stored: false };

describe("eligible types", () => {
  it("a triggered type with an open ledger row is not eligible", () => {
    const { predictions } = ledgerOf(BASE);
    expect(proposalTypes(runs("alpha", "CCCCCCC"), predictions, NOW)).toEqual({ covered: [], notCovered: [] });
  });

  it("a triggered type whose rows are all closed is eligible; a type under the trigger is not", () => {
    const { predictions } = ledgerOf({ ...BASE, closed: CLOSED, answer: "the outputs read worse" });
    const rows = [...runs("alpha", "CCCCCCC"), ...runs("beta", "CCCC...")];
    expect(proposalTypes(rows, predictions, NOW)).toEqual({ covered: [{ key: "ritual:alpha", newestTaskId: "alpha-06" }], notCovered: [] });
  });

  it("this ritual's own type is never eligible", () => {
    expect(SELF_KEY).toBe("ritual:complaints-proposals");
    const rows = [...runs("complaints-proposals", "CCCCCCC"), ...runs("alpha", "CCCCC..")];
    expect(proposalTypes(rows, [], NOW)).toEqual({ covered: [{ key: "ritual:alpha", newestTaskId: "alpha-06" }], notCovered: [] });
  });

  it("orders by complaints in the last 7, then by key, and covers 3", () => {
    const rows = [
      ...runs("delta", "CCCCC.."),
      ...runs("beta", "CCCCCCC"),
      ...runs("gamma", "CCCCCC."),
      ...runs("alpha", "CCCCCC."),
      ...runs("epsilon", "...."),
    ];
    expect(proposalTypes(rows, [], NOW)).toEqual({
      covered: [
        { key: "ritual:beta", newestTaskId: "beta-06" },
        { key: "ritual:alpha", newestTaskId: "alpha-06" },
        { key: "ritual:gamma", newestTaskId: "gamma-06" },
      ],
      notCovered: ["ritual:delta"],
    });
    expect(renderPackets(rows, [], "", {}, NOW).map((p) => p.key)).toEqual(["ritual:beta", "ritual:alpha", "ritual:gamma"]);
  });
});

describe("instruction text", () => {
  it("is cut before the first line that starts a data fence", () => {
    const d = 'Step one.\nA line quoting "⟦BEGIN" mid-line stays.\n\n⟦BEGIN DAY-LOG x — p — 3 chars, complete⟧\ndata\n⟦END DAY-LOG x⟧';
    expect(instructionText(d)).toBe('Step one.\nA line quoting "⟦BEGIN" mid-line stays.');
  });

  it("is cut at the cap with one marker line, and left whole at the cap", () => {
    expect(instructionText("x".repeat(6_000))).toBe("x".repeat(6_000));
    expect(instructionText("x".repeat(6_001))).toBe(`${"x".repeat(6_000)}\n[cut at 6,000 characters: the rest of the instruction text is not shown]`);
  });
});

describe("guard candidates", () => {
  const ten = (c: Record<string, number>) => Array.from({ length: 10 }, () => c);

  it("a tool called in every run is a candidate; a tool missing from one run is not", () => {
    const counts = ten({ tool_a: 2, tool_b: 1 });
    counts[4] = { tool_a: 1 };
    const g = guardCandidates(runs("alpha", "CCCCC.CCCC", counts), "ritual:alpha", NOW);
    expect(g.guards).toEqual([{ tool: "tool_a", min: 1, maxBelow: 0 }]);
    expect(g.ranges).toEqual([{ tool: "tool_a", min: 1, max: 2 }, { tool: "tool_b", min: 0, max: 1 }]);
    expect(g.runs).toBe(10);
  });

  it("ToolSearch is never a candidate, even when called in every run; its calls still show in the ranges", () => {
    expect(NOT_A_GUARD).toBe("ToolSearch");
    const g = guardCandidates(runs("alpha", "CCCCC", ten({ ToolSearch: 1, tool_a: 1 })), "ritual:alpha", NOW);
    expect(g.guards).toEqual([{ tool: "tool_a", min: 1, maxBelow: 0 }]);
    expect(g.ranges).toEqual([{ tool: "ToolSearch", min: 1, max: 1 }, { tool: "tool_a", min: 1, max: 1 }]);
  });

  it("the read pair is one set guard when neither tool is in every run but their sum is", () => {
    const counts = Array.from({ length: 6 }, (_, i): Record<string, number> => (i % 2 ? { file_read: 1 } : { jarvis_file_read: 2 }));
    expect(guardCandidates(runs("alpha", "CCCCCC", counts), "ritual:alpha", NOW).guards).toEqual([
      { tools: ["file_read", "jarvis_file_read"], min: 1, maxBelow: 0 },
    ]);
    // One of the pair in every run alone: that tool, and no set.
    const both = Array.from({ length: 6 }, (_, i): Record<string, number> => (i % 2 ? { file_read: 1, jarvis_file_read: 1 } : { jarvis_file_read: 1 }));
    expect(guardCandidates(runs("alpha", "CCCCCC", both), "ritual:alpha", NOW).guards).toEqual([{ tool: "jarvis_file_read", min: 1, maxBelow: 0 }]);
  });

  it("needs 5 finished runs with counts; in-flight runs, runs without counts and older runs are left out", () => {
    // 4 finished with counts, 1 without counts, 1 in flight: no candidates.
    expect(guardCandidates(runs("alpha", "CCCCCR", [{ x: 1 }, { x: 1 }, { x: 1 }, { x: 1 }, null]), "ritual:alpha", NOW))
      .toEqual({ runs: 4, ranges: [{ tool: "x", min: 1, max: 1 }], guards: [] });
    // 12 runs: only the last 10 count, so the two early runs without tool_b do not matter.
    const twelve = [{ tool_a: 1 }, { tool_a: 1 }, ...ten({ tool_a: 1, tool_b: 3 })];
    expect(guardCandidates(runs("alpha", "CCCCCCCCCCCC", twelve), "ritual:alpha", NOW).guards).toEqual([
      { tool: "tool_a", min: 1, maxBelow: 0 },
      { tool: "tool_b", min: 1, maxBelow: 0 },
    ]);
    // A run that finished in the second of `now` is not judged yet.
    const late = runs("alpha", "CCCCC").map((r, i) => (i === 4 ? { ...r, completed_at: "2026-11-25 12:00:00" } : r));
    expect(guardCandidates(late, "ritual:alpha", NOW).runs).toBe(4);
  });

  it("candidates round-trip through parseLedger as a row's guards", () => {
    const counts = Array.from({ length: 5 }, (_, i): Record<string, number> => (i % 2 ? { file_read: 1, tool_a: 1 } : { jarvis_file_read: 1, tool_a: 4 }));
    const { guards } = guardCandidates(runs("alpha", "CCCCC", counts), "ritual:alpha", NOW);
    expect(guards).toHaveLength(2);
    const { predictions } = ledgerOf({ ...BASE, guards });
    expect(predictions[0].guards).toEqual(guards);
  });
});

describe("packets", () => {
  const rows = [
    ...runs("alpha", ".FCCCCCC", [...Array.from({ length: 7 }, () => ({ tool_a: 1, tool_b: 2 })), { tool_a: 3 }]),
    ...runs("beta", "CCCCCCC"),
  ];
  const ledger = ledgerOf(
    { ...BASE, closed: CLOSED, answer: "outputs since the change read worse" },
    { ...BASE, id: "p2", type: "ritual:beta" },
  );
  const newest = { "ritual:alpha": NEWEST };

  it("renders the parts in fixed order, prior rows with the read word only", () => {
    const [p] = renderPackets(rows, ledger.predictions, ledger.src, newest, NOW);
    expect(p.key).toBe("ritual:alpha");
    expect(p.text).toContain("- p1: closed REFUTED; operator's read: worse\n  change: ask for one report per run\n");
    expect(p.text).not.toContain("outputs since the change");
    const order = [
      "type ritual:alpha  name alpha",
      "== complaints digest (code output)\nComplaints digest: 30 days to 2026-11-25T12:00:00.000Z",
      "== earlier predictions on this type",
      "== instruction text of the newest run (alpha-07); parts of it are data computed for that run\nDo the thing.\nThen report.\n",
      "== tools the task is given\ntool_a, tool_b\n",
      "== calls per run: fewest-most over the last 8 finished run(s) with counts (calls with no did-not-run gate row)\ntool_a 1-3\ntool_b 0-2\n",
      `== computed prediction (copy unchanged)\nprediction: ${PREDICTION}\nbaseline: 6 of 8 runs ended with concerns and 1 failed in the 30 days to 2026-11-25; last 7: 7 of 7 ended with concerns or failed\n`,
      '== guard candidates (computed; a ledger row takes 1 to 3 guards: copy the chosen ones unchanged)\n{"tool":"tool_a","min":1,"maxBelow":0}\n',
    ].map((s) => p.text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(PREDICTION).toBe("at most 2 of the next 7 runs end as a complaint");
  });

  it("states the baseline without failed runs in the ledger's wording, and a run with no declared list", () => {
    const only = runs("gamma", "CCCCCCC");
    const [p] = renderPackets(only, [], "", { "ritual:gamma": { description: "x", tools: null, stored: false } }, NOW);
    expect(p.text).toContain("baseline: 7 of 7 runs ended with concerns in the 30 days to 2026-11-25; last 7: 7 of 7\n");
    expect(p.text).toContain("== tools the task is given\nno list declared: the run is offered every tool that exists\n");
    expect(p.text).toContain("== earlier predictions on this type\nnone\n");
  });

  const sched = Array.from({ length: 7 }, (_, i) =>
    row({ task_id: `s-${i}`, ritual_id: null, schedule_id: "s-one", schedule_name: "one", status: "completed_with_concerns", created_at: `2026-11-1${i} 12:00:00`, completed_at: `2026-11-1${i} 12:01:00` }),
  );

  it("names a stored task text as such", () => {
    const [p] = renderPackets(sched, [], "", { "schedule:s-one": { description: "Stored text.", tools: [], stored: true } }, NOW);
    expect(p.text).toContain("\n== stored instruction text of the task (the current text; the digest holds only runs made under this text)\nStored text.\n\n== tools the task is given\nnone\n");
    expect(p.text).not.toContain("newest run");
  });

  it("cuts a stored text at its first fence line and at the cap, as a run's", () => {
    const fenced = "Stored step.\n\n⟦BEGIN DATA x — p — 1 chars, complete⟧\nz\n⟦END DATA x⟧";
    const long = "y".repeat(6_001);
    for (const [description, want] of [
      [fenced, "Stored step."],
      [long, `${"y".repeat(6_000)}\n[cut at 6,000 characters: the rest of the instruction text is not shown]`],
    ]) {
      const [p] = renderPackets(sched, [], "", { "schedule:s-one": { description, tools: [], stored: true } }, NOW);
      expect(p.text).toContain(`(the current text; the digest holds only runs made under this text)\n${want}\n\n== tools the task is given`);
      expect(p.text).not.toContain("⟦");
    }
  });

  it("is byte-identical under shuffled rows", () => {
    const a = renderPackets(rows, ledger.predictions, ledger.src, newest, NOW);
    const b = renderPackets([...rows].reverse(), ledger.predictions, ledger.src, newest, NOW);
    const c = renderPackets([...rows.slice(3), ...rows.slice(0, 3)], ledger.predictions, ledger.src, newest, NOW);
    expect(b).toEqual(a);
    expect(c).toEqual(a);
  });
});

describe("runs under the current text (schedule types)", () => {
  /** One run of schedule `id` per day from 2026-11-10 on. */
  const sched = (id: string, letters: string, name: string | null = "one"): TaskRow[] =>
    [...letters].map((c, i) =>
      row({
        task_id: `${id}-${String(i).padStart(2, "0")}`,
        ritual_id: null,
        schedule_id: id,
        schedule_name: name,
        status: STATUS[c],
        created_at: `2026-11-${String(10 + i).padStart(2, "0")} 12:00:00`,
        completed_at: `2026-11-${String(10 + i).padStart(2, "0")} 12:01:00`,
      }),
    );
  /** The recorded hashes of `rows` by task id, in row order. */
  const runHash = (rows: TaskRow[], hashes: (string | undefined)[]): Map<string, string> =>
    new Map(rows.flatMap((r, i) => (hashes[i] === undefined ? [] : [[r.task_id, hashes[i]] as [string, string]])));
  const ids = (rows: TaskRow[]): string[] => rows.map((r) => r.task_id);

  it("a run with no recorded hash never counts as under the current text, and gets no line", () => {
    const rows = sched("s-one", "CCCCCCC");
    const f = currentTextRows(rows, new Map(), new Map([["schedule:s-one", "new"]]));
    expect(f.rows).toEqual([]);
    expect(f.schedules).toEqual([{ key: "schedule:s-one", current: 0, changed: false }]);
    expect(textChangedLines(f.schedules)).toEqual([]);
  });

  it("mixed old and new hashes: only the new ones are kept, and the schedule is marked changed", () => {
    const rows = sched("s-one", "CCCCC..");
    const hashes = ["old", "old", "old", undefined, "new", "new", "new"];
    const f = currentTextRows(rows, runHash(rows, hashes), new Map([["schedule:s-one", "new"]]));
    expect(ids(f.rows)).toEqual(["s-one-04", "s-one-05", "s-one-06"]);
    expect(f.schedules).toEqual([{ key: "schedule:s-one", current: 3, changed: true }]);
    expect(textChangedLines(f.schedules)).toEqual(["schedule:s-one: text changed recently — 3 of 5 runs under the current text"]);
    expect(SCHEDULE_MIN_RUNS).toBe(5);
  });

  it("the line goes away at 5 runs under the current text, and is never there for a schedule with only unknown runs", () => {
    const rows = sched("s-one", "CCCCCCC");
    const five = currentTextRows(rows, runHash(rows, ["old", "old", "new", "new", "new", "new", "new"]), new Map([["schedule:s-one", "new"]]));
    expect(five.schedules).toEqual([{ key: "schedule:s-one", current: 5, changed: true }]);
    expect(textChangedLines(five.schedules)).toEqual([]);
    const unknownAndCurrent = currentTextRows(rows, runHash(rows, [undefined, undefined, undefined, "new", "new"]), new Map([["schedule:s-one", "new"]]));
    expect(unknownAndCurrent.schedules).toEqual([{ key: "schedule:s-one", current: 2, changed: false }]);
    expect(textChangedLines(unknownAndCurrent.schedules)).toEqual([]);
  });

  it("a schedule with no stored row has no current text: its runs are left out and it gets no line", () => {
    const rows = sched("s-gone", "CCCCCCC");
    const f = currentTextRows(rows, runHash(rows, Array(7).fill("h")), new Map());
    expect(f.rows).toEqual([]);
    expect(f.schedules).toEqual([{ key: "schedule:s-gone", current: 0, changed: false }]);
    expect(textChangedLines(f.schedules)).toEqual([]);
  });

  it("ritual rows pass unchanged, in their order, whatever is recorded for them", () => {
    const rituals = runs("alpha", "CC.CC");
    const rows = [...rituals, ...sched("s-one", "CC")];
    const f = currentTextRows(rows, new Map([["alpha-00", "x"], ["s-one-00", "new"], ["s-one-01", "old"]]), new Map([["schedule:s-one", "new"]]));
    expect(f.rows.slice(0, 5)).toEqual(rituals);
    expect(ids(f.rows)).toEqual([...ids(rituals), "s-one-00"]);
    expect(f.schedules.map((s) => s.key)).toEqual(["schedule:s-one"]);
  });

  it("lines are sorted by key, carry no schedule name, and are byte-identical under shuffled rows", () => {
    const rows = [...sched("s-b", "CC", "bee name"), ...sched("s-a", "CCC", "first name")];
    const hashes = new Map([["s-b-00", "old"], ["s-b-01", "nb"], ["s-a-00", "old"], ["s-a-01", "na"], ["s-a-02", "na"]]);
    const current = new Map([["schedule:s-a", "na"], ["schedule:s-b", "nb"]]);
    const want = [
      "schedule:s-a: text changed recently — 2 of 5 runs under the current text",
      "schedule:s-b: text changed recently — 1 of 5 runs under the current text",
    ];
    for (const order of [rows, [...rows].reverse(), [...rows.slice(2), ...rows.slice(0, 2)]]) {
      const f = currentTextRows(order, hashes, current);
      expect(textChangedLines(f.schedules)).toEqual(want);
      expect(ids(f.rows).sort()).toEqual(["s-a-01", "s-a-02", "s-b-01"]);
    }
  });

  it("a schedule type is judged from 5 runs, among all of them under 7; a ritual type still needs 7", () => {
    const covered = (rows: TaskRow[]): string[] => proposalTypes(rows, [], NOW).covered.map((c) => c.key);
    expect(covered(sched("s-one", "CCCC"))).toEqual([]);
    expect(covered(sched("s-one", "CCCCC"))).toEqual(["schedule:s-one"]);
    expect(covered(sched("s-one", "CC..CC"))).toEqual([]);
    expect(covered(sched("s-one", "C.CCCC"))).toEqual(["schedule:s-one"]);
    // Seven or more: the last 7, as before.
    expect(covered(sched("s-one", "CCCCC....."))).toEqual([]);
    expect(covered(sched("s-one", "...CCCCC.."))).toEqual(["schedule:s-one"]);
    // Ritual types keep the rule of 7 runs.
    expect(covered(runs("alpha", "CCCCC"))).toEqual([]);
    expect(covered(runs("alpha", "CCCCCC"))).toEqual([]);
    expect(covered(runs("alpha", "CCCCCCC"))).toEqual(["ritual:alpha"]);
  });

  it("the digest names the floor a type missed: 5 for a schedule when set, 7 for a ritual and when unset", () => {
    const opts = { now: NOW, days: 30, last: 7, min: 5 };
    const rows = [...sched("s-one", "CCCC"), ...runs("alpha", "CCCC")];
    const withFloor = buildDigest(rows, { ...opts, scheduleMinRuns: SCHEDULE_MIN_RUNS });
    expect(withFloor.scheduleMinRuns).toBe(5);
    const text = renderDigest(withFloor);
    expect(text).toContain("schedule:s-one  one\n  runs 4  concerns 4  failed 0\n  last 7: [CCCC]  complaints 4/4  TRIGGER no (too few runs: 4 < 5)\n");
    expect(text).toContain("ritual:alpha  alpha\n  runs 4  concerns 4  failed 0\n  last 7: [CCCC]  complaints 4/4  TRIGGER no (too few runs: 4 < 7)\n");
    const without = buildDigest(rows, opts);
    expect(without).not.toHaveProperty("scheduleMinRuns");
    expect(renderDigest(without)).toContain("schedule:s-one  one\n  runs 4  concerns 4  failed 0\n  last 7: [CCCC]  complaints 4/4  TRIGGER no (too few runs: 4 < 7)\n");
  });

  it("a packet of a schedule with 5 runs shows its trigger and the baseline over those 5", () => {
    const [p] = renderPackets(sched("s-one", "CCCCC"), [], "", {}, NOW);
    expect(p.key).toBe("schedule:s-one");
    expect(p.text).toContain("  last 7: [CCCCC]  complaints 5/5  TRIGGER yes\n");
    expect(p.text).toContain("baseline: 5 of 5 runs ended with concerns in the 30 days to 2026-11-25; last 7: 5 of 5\n");
  });
});
