/**
 * Full-output pins for renderMarkdown: one hand-built model that fills every
 * section (tables with rows, present tables, every list) and one whose tables
 * are absent or empty, so each rendering step and its place in the report is
 * fixed byte for byte.
 */

import { describe, expect, it } from "vitest";
import { renderMarkdown, type Figure, type ReportModel } from "./report.js";

const f = (value: number | null, n: number, unit: Figure["unit"], notes: string[] = [], p90?: number): Figure => ({
  value,
  ...(p90 !== undefined && { p90 }),
  n,
  unit,
  notes,
});

function fullModel(): ReportModel {
  return {
    title: "Informe zz",
    window: { days: 30, since: "2026-01-01 00:00:00", generatedAt: "2026-01-31T00:00:00.000Z" },
    rows: {
      live: 11,
      liveDays: 90,
      liveDaysSource: "default",
      archiveRead: true,
      archiveFiles: 2,
      archiveSkippedFiles: 1,
      archiveBadLines: 3,
      archiveRowsInWindow: 4,
      archiveMerged: 5,
    },
    labelsLine: "labels zz",
    traceWindow: "traces zz",
    definitions: ["def zz one", "def zz two"],
    sides: [
      {
        side: "operator",
        agentType: "fast",
        terminal: 6,
        finished: f(0.5, 6, "rate"),
        wallClock: f(1.25, 3, "min", ["cz"], 2.5),
        toolCalls: f(2, 3, "calls", ["cz"], 4),
        toolSources: { trace: 1, "runs.tool_calls": 2, "output.toolCalls": 3, none: 4 },
        unverifiedNumbers: f(0.25, 4, "rate", ["tz"]),
        costPerFinished: f(0.5, 3, "usd"),
      },
      {
        side: "ritual",
        agentType: "heavy",
        terminal: 2,
        finished: f(null, 0, "rate", ["az"]),
        wallClock: f(null, 0, "min", ["cz", "az"]),
        toolCalls: f(null, 0, "calls", ["cz", "az"]),
        toolSources: { trace: 0, "runs.tool_calls": 0, "output.toolCalls": 0, none: 2 },
        unverifiedNumbers: f(null, 0, "rate", ["az"]),
        costPerFinished: f(null, 0, "usd", ["az"]),
      },
    ],
    orphanCost: "orphan zz",
    ledger: [
      {
        side: "operator",
        agentType: "fast",
        source: "shell",
        tasks: 4,
        allMet: f(0.75, 4, "rate"),
        anyFailed: f(0.25, 4, "rate"),
        abandoned: f(0, 4, "rate"),
      },
    ],
    gateWeeks: [{ week: "2026-W01", source: "shell", met: 1, failed: 2, abandoned: 3, pending: 4, tasks: 5 }],
    gateWeeksNotes: ["lz"],
    horizon: [
      {
        group: "all",
        tool: [{ bucket: "0-2", finished: f(0.5, 2, "rate", ["cz"]) }],
        toolLargest: "tool largest zz",
        toolUnknown: 1,
        wall: [{ bucket: "<1 min", finished: f(1, 3, "rate", ["cz"]) }],
        wallLargest: "wall largest zz",
        wallUnknown: 2,
        wallBeyond: 3,
      },
    ],
    w1: {
      labelled: 7,
      reallyDone: 5,
      notDone: 2,
      labelOverrides: 1,
      graded: 6,
      gradedMet: 4,
      gradedFailed: 2,
      vsLabel: { agreement: f(0.5, 4, "rate", ["tz"]), graderMetLabelNotDone: 3, graderFailedLabelReallyDone: 9 },
      vsLedger: f(0.8, 5, "rate", ["tz"]),
    },
    boundary: {
      approvals: [["approved", f(0.6, 5, "share")]],
      decisions: [["accepted", f(0.4, 5, "rate")]],
      overridden: f(2, 2, "count"),
      vetoed: f(null, 0, "count"),
      reverted: f(1, 1, "count"),
    },
    q4: {
      scheduleRuns: [["ok", f(0.9, 10, "rate", ["az"])]],
      triggers: [{ kind: "cron", fired: 3, skipped: 1, failed: 0, notes: ["az"] }],
      ritualGates: [["met", f(1, 2, "rate", ["az"])]],
      blocked: 2,
      needsContext: 3,
    },
    q1q3: {
      judgments: [{ week: "2026-W01", posture: "firm", confidence: "high", n: 2 }],
      judgmentsWithConcession: 4,
      decisionsWithJudgment: 5,
      feedbackExplicit: [["up", f(0.7, 10, "rate", ["tz"])]],
      outcomesWeekly: [{ week: "2026-W01", signal: "positive", n: 6 }],
      dayLogs: { files: 6, lines: 7 },
      linkLine: "link zz",
    },
    deadTables: [
      { name: "table_zz_a", rows: 0 },
      { name: "table_zz_b", rows: null },
    ],
  };
}

function absentModel(): ReportModel {
  const m = fullModel();
  return {
    ...m,
    rows: { ...m.rows, archiveRead: false },
    sides: [],
    ledger: [],
    gateWeeks: [],
    gateWeeksNotes: [],
    horizon: [],
    boundary: { ...m.boundary, approvals: [], decisions: [] },
    q4: { ...m.q4, scheduleRuns: [], triggers: null, ritualGates: [] },
    q1q3: {
      judgments: null,
      judgmentsWithConcession: null,
      decisionsWithJudgment: null,
      feedbackExplicit: [],
      outcomesWeekly: null,
      dayLogs: null,
      linkLine: "link zz",
    },
    deadTables: [],
  };
}

describe("renderMarkdown — full output (lift pins)", () => {
  it("renders every section of a filled model in order", () => {
    expect(renderMarkdown(fullModel())).toMatchInlineSnapshot(`
      "# Informe zz

      - window: 30 d (created_at ≥ 2026-01-01 00:00:00 UTC), generated 2026-01-31T00:00:00.000Z
      - rows: 11 live tasks (live retention 90 d (default), TASKS_RETENTION_DAYS); archive read (window > 90 d): 2 files read, 1 skipped, 3 bad lines; 4 archived rows in window, 5 merged after dedupe by task_id
      - labels zz
      - traces zz
      - def zz one
      - def zz two

      ## Per side × agent_type (Q2: operator vs delegated)

      | side | agent_type | terminal | finished | wall-clock (finished) | tool calls (finished) | tool src | unverified numbers | cost / finished |
      | --- | --- | --- | --- | --- | --- | --- | --- | --- |
      | operator | fast | 6 | 50.0 % (n=6) | p50 1.25 · p90 2.50 min (n=3) [cz] | p50 2 · p90 4 calls (n=3) [cz] | trace=1 runs=2 output=3 none=4 | 25.0 % (n=4) [tz] | $0.5000 (n=3) |
      | ritual | heavy | 2 | no population [az] | no population [cz] [az] | no population [cz] [az] | trace=0 runs=0 output=0 none=2 | no population [az] | no population [az] |

      - orphan zz

      ## Ledger per gate source (all rows incl. manual, grade rows excluded — see W1; task-level: failed > abandoned > all met; the finished verdict uses runnable rows only)

      | side | agent_type | source | tasks | all met | any failed | abandoned |
      | --- | --- | --- | --- | --- | --- | --- |
      | operator | fast | shell | 4 | 75.0 % (n=4) | 25.0 % (n=4) | 0.0 % (n=4) |

      ## Gate-definition date (task_gates.created_at week, %Y-W%W Monday-start UTC; gate rows in window, grade rows excluded) [lz]

      | week | source | met | failed | abandoned | pending | tasks |
      | --- | --- | --- | --- | --- | --- | --- |
      | 2026-W01 | shell | 1 | 2 | 3 | 4 | 5 |

      ## Time horizon (finished rate per bucket; no fit)

      ### all

      | tool calls | finished |
      | --- | --- |
      | 0-2 | 50.0 % (n=2) [cz] |
      - largest tool-call bucket still ≥ 50 % (contiguous from the lowest, n ≥ 5 each): tool largest zz [censored: 5/15-min runner timeouts]; no tool count: 1

      | wall-clock | finished |
      | --- | --- |
      | <1 min | 100.0 % (n=3) [cz] |
      - largest wall-clock bucket still ≥ 50 % (contiguous from the lowest, n ≥ 5 each): wall largest zz [censored: 5/15-min runner timeouts]; beyond 16 min: 3; wall-clock unknown: 2 (no timestamps or completed_at < started_at)

      ## W1: operator label, grader, ledger

      - labelled in window: 7 (really done 5, not done 2); label overrides of the gate-only verdict: 1
      - grader verdicts in window (GR-* gate rows first, else the newest real gates.graded trace; separate column, never decides finished): 6 (met 4, failed 2)
      - grader-vs-label agreement (labelled tasks with a grader verdict): 50.0 % (n=4) [tz]; grader met / label not done: 3; grader failed / label really done: 9
      - grader-vs-runnable-gates agreement (graded tasks with ≥ 1 runnable gate): 80.0 % (n=5) [tz]

      ## Boundary (§6)

      tool_approvals.decision per 100 gated actions:
      - approved: 60.0 per 100 (n=5)
      decisions.status shares:
      - accepted: 40.0 % (n=5)
      - overridden (operator_override_kind vetoed / accepted_with_modification): 2
      - vetoed (decisions.status): no population
      - reverted: 1

      ## Q4 sustainability

      schedule_runs.status shares:
      - ok: 90.0 % (n=10) [az]
      trigger_runs.outcome by trigger_kind:
      - cron: fired 3 · skipped 1 · failed 0 [az]
      ritual gates (task_gates.source = 'ritual') by state:
      - met: 100.0 % (n=2) [az]
      - tasks blocked: 2 · needs_context: 3

      ## Q1 / Q3 populations (counts and labels only)

      - link zz
      - decisions with a judgment_id: 5; judgments with concession_kind: 4
      judgments by posture × confidence per week:

      | week | posture | confidence | n |
      | --- | --- | --- | --- |
      | 2026-W01 | firm | high | 2 |

      feedback.explicit traces by signal:
      - up: 70.0 % (n=10) [tz]

      task_outcomes.feedback_signal per week (operator chat only):

      | week | signal | n |
      | --- | --- | --- |
      | 2026-W01 | positive | 6 |
      - day-log reach (logs/day-logs/YYYY-MM-DD.md dated in window): 6 files, 7 lines

      ## Dead / empty tables (reported, never pruned)

      - table_zz_a: 0 rows
      - table_zz_b: table absent
      "
    `);
  });

  it("renders absent and empty tables in every section in order", () => {
    expect(renderMarkdown(absentModel())).toMatchInlineSnapshot(`
      "# Informe zz

      - window: 30 d (created_at ≥ 2026-01-01 00:00:00 UTC), generated 2026-01-31T00:00:00.000Z
      - rows: 11 live tasks (live retention 90 d (default), TASKS_RETENTION_DAYS); archive not read (window ≤ 90 d)
      - labels zz
      - traces zz
      - def zz one
      - def zz two

      ## Per side × agent_type (Q2: operator vs delegated)

      (no population)

      - orphan zz

      ## Ledger per gate source (all rows incl. manual, grade rows excluded — see W1; task-level: failed > abandoned > all met; the finished verdict uses runnable rows only)

      (no population)

      ## Gate-definition date (task_gates.created_at week, %Y-W%W Monday-start UTC; gate rows in window, grade rows excluded)

      (no population)

      ## Time horizon (finished rate per bucket; no fit)

      ## W1: operator label, grader, ledger

      - labelled in window: 7 (really done 5, not done 2); label overrides of the gate-only verdict: 1
      - grader verdicts in window (GR-* gate rows first, else the newest real gates.graded trace; separate column, never decides finished): 6 (met 4, failed 2)
      - grader-vs-label agreement (labelled tasks with a grader verdict): 50.0 % (n=4) [tz]; grader met / label not done: 3; grader failed / label really done: 9
      - grader-vs-runnable-gates agreement (graded tasks with ≥ 1 runnable gate): 80.0 % (n=5) [tz]

      ## Boundary (§6)

      tool_approvals.decision per 100 gated actions:
      - tool_approvals: table absent
      decisions.status shares:
      - decisions: table absent
      - overridden (operator_override_kind vetoed / accepted_with_modification): 2
      - vetoed (decisions.status): no population
      - reverted: 1

      ## Q4 sustainability

      schedule_runs.status shares:
      - schedule_runs: table absent
      trigger_runs.outcome by trigger_kind:
      - trigger_runs: table absent
      ritual gates (task_gates.source = 'ritual') by state:
      - task_gates: table absent
      - tasks blocked: 2 · needs_context: 3

      ## Q1 / Q3 populations (counts and labels only)

      - link zz
      - decisions with a judgment_id: table absent; judgments with concession_kind: table absent
      judgments by posture × confidence per week:

      - judgments: table absent

      feedback.explicit traces by signal:
      - task_trace_events: table absent

      task_outcomes.feedback_signal per week (operator chat only):

      - task_outcomes: table absent
      - day-log reach (logs/day-logs/YYYY-MM-DD.md dated in window): jarvis_files: table absent

      ## Dead / empty tables (reported, never pruned)

      "
    `);
  });
});
