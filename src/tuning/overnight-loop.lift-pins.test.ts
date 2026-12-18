/**
 * Order and value pins for runOvernightTuning: one scripted run walks every
 * branch of the experiment loop (keep, gate rejection, staged rejection,
 * evaluation error, regression, unparsable proposal, discard, timeout) and
 * the test checks the exact sequence of store writes, evaluations, proposals
 * and log lines, plus the values each write carries. Evaluation is a scripted
 * stand-in and the meta-agent's inference is injected: no model call.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runOvernightTuning } from "./overnight-loop.js";
import { initDatabase, closeDatabase } from "../db/index.js";
import { ensureTuningTables, getLatestRun } from "./schema.js";
import { runEvaluation } from "./eval-runner.js";
import { computeCompositeScore } from "./scorer.js";
import { CODE_SCOPE_PATTERNS } from "../messaging/scope.js";
import { EST_COST_PER_INFERENCE_USD } from "./types.js";
import type {
  CaseScore,
  EvalFilter,
  EvalResult,
  SandboxConfig,
  TuningSurface,
} from "./types.js";
import type { MetaInferFunction } from "./meta-agent.js";

const h = vi.hoisted(() => ({
  events: [] as string[],
  rows: [] as Array<Record<string, unknown>>,
  updates: [] as Array<Record<string, unknown>>,
  variants: [] as Array<Record<string, unknown>>,
  ctxs: [] as Array<{
    compositeScore: number;
    worst: string[];
    history: number;
    surfaces: string[];
  }>,
}));

vi.mock("../config/constants.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/constants.js")>()),
  EXPERIMENT_TIMEOUT_MS: 30,
}));

vi.mock("./schema.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./schema.js")>();
  return {
    ...orig,
    insertRun: vi.fn((...a: Parameters<typeof orig.insertRun>) => {
      h.events.push("insertRun");
      return orig.insertRun(...a);
    }),
    updateRun: vi.fn((...a: Parameters<typeof orig.updateRun>) => {
      h.events.push(`updateRun:${Object.keys(a[1]).join(",")}`);
      h.updates.push({ ...a[1] });
      return orig.updateRun(...a);
    }),
    insertExperiment: vi.fn((...a: Parameters<typeof orig.insertExperiment>) => {
      h.events.push(`insertExperiment:${a[0].status}`);
      h.rows.push({ ...a[0] });
      return orig.insertExperiment(...a);
    }),
    insertVariant: vi.fn((...a: Parameters<typeof orig.insertVariant>) => {
      h.events.push("insertVariant");
      h.variants.push({ ...a[0] });
      return orig.insertVariant(...a);
    }),
    getExperimentsByRun: vi.fn(
      (...a: Parameters<typeof orig.getExperimentsByRun>) => {
        h.events.push("getExperimentsByRun");
        return orig.getExperimentsByRun(...a);
      },
    ),
    getRecentExperiments: vi.fn(
      (...a: Parameters<typeof orig.getRecentExperiments>) => {
        h.events.push("getRecentExperiments");
        return orig.getRecentExperiments(...a);
      },
    ),
  };
});

vi.mock("./eval-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./eval-runner.js")>()),
  runEvaluation: vi.fn(),
}));

vi.mock("./meta-agent.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("./meta-agent.js")>();
  return {
    ...orig,
    proposeMutation: vi.fn(
      async (...a: Parameters<typeof orig.proposeMutation>) => {
        h.events.push("propose");
        h.ctxs.push({
          compositeScore: a[0].compositeScore,
          worst: a[0].worstCases.map((c) => c.caseId),
          history: a[0].experimentHistory.length,
          surfaces: [...a[0].surfaces],
        });
        return orig.proposeMutation(...a);
      },
    ),
  };
});

// Log lines are recorded by the first marker they contain (order matters).
const LOG_TAGS = [
  "Starting",
  "Config",
  "baseline evaluation",
  "Baseline:",
  "=== Experiment",
  "Proposed",
  "GATE-",
  "Re-evaluating",
  "STAGED GATE",
  "Evaluation error",
  "KEEP",
  "REGRESSION",
  "DISCARD",
  "could not be parsed",
  "failed to propose",
  "Persisted variant",
  "Run complete",
  "wins",
  "Report stored",
];
const messages: { error: string[] } = { error: [] };
function tagOf(args: unknown[]): string {
  const msg = args.map(String).join(" ");
  return LOG_TAGS.find((t) => msg.includes(t)) ?? `other(${msg})`;
}

const sc = (score: number): CaseScore => ({
  caseId: "sc-1",
  category: "scope_accuracy",
  score,
  weight: 1,
  details: {},
});
const cl = (score: number): CaseScore => ({
  caseId: "cl-1",
  category: "classification",
  score,
  weight: 1,
  details: {},
});
function result(perCase: CaseScore[], cost: number): EvalResult {
  return {
    ...computeCompositeScore(perCase),
    perCase,
    reachability: {
      casesExcluded: 0,
      excludedCases: [],
      slotsOffered: 0,
      slotsNotRegistered: 0,
      slotsScopedOut: 0,
    },
    totalTokens: 0,
    estimatedCostUsd: cost,
    durationMs: 1,
  };
}

/** The coding pattern of the sandbox under test names the scripted outcome. */
function markerOf(sandbox: SandboxConfig): string {
  return (
    sandbox.scopePatternOverrides?.find((p) => p.group === "coding")?.pattern
      .source ?? "base"
  );
}
const TARGETED: Record<string, number> = {
  keep1: 1.0,
  regress: 0.8,
  discard: 0.9,
  cheapthrow: 0.6,
};
async function scriptedEval(
  sandbox: SandboxConfig = {},
  filter?: EvalFilter,
): Promise<EvalResult> {
  const m = markerOf(sandbox);
  if (!filter) {
    h.events.push("eval:all");
    return result([sc(0.6), cl(1)], 0.5);
  }
  if (filter.category === "scope_accuracy") {
    h.events.push("eval:scope");
    if (m === "cheapthrow") throw new Error("cheap eval failed");
    return result([sc(m === "stage" ? 0 : 1)], 0.125);
  }
  if (filter.category === "classification") {
    h.events.push("eval:class");
    return result([cl(1)], 0.125);
  }
  h.events.push(`eval:cases:${(filter.caseIds ?? []).join(",")}`);
  if (m === "boom") throw new Error("eval exploded");
  if (m === "hang") return new Promise<EvalResult>(() => {});
  return result([sc(TARGETED[m])], 0.25);
}

function scriptedMeta(steps: Array<string | null>): MetaInferFunction {
  let n = 0;
  return async () => {
    const step = steps[n++];
    const content =
      step === null
        ? "nothing to offer this round"
        : JSON.stringify({
            surface: "scope_rule",
            target: "coding",
            mutation_type: "adjust",
            mutated_value: step,
            hypothesis:
              step === "gate" ? "tighten case-7 only" : `probe ${step}`,
          });
    return { content, tokensUsed: 2000 };
  };
}

beforeEach(() => {
  initDatabase(":memory:");
  ensureTuningTables();
  h.events.length = 0;
  h.rows.length = 0;
  h.updates.length = 0;
  h.variants.length = 0;
  h.ctxs.length = 0;
  messages.error = [];
  vi.stubEnv("TUNING_COOLDOWN_HOURS", "0");
  vi.stubEnv("TUNING_SAFETY_KEYWORDS", "");
  vi.mocked(runEvaluation).mockImplementation(scriptedEval);
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    h.events.push(`log:${tagOf(a)}`);
  });
  vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
    h.events.push(`warn:${tagOf(a)}`);
  });
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    messages.error.push(a.map(String).join(" "));
    h.events.push(`error:${tagOf(a)}`);
  });
});

afterEach(() => {
  closeDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const START = [
  "log:Starting",
  "log:Config",
  "insertRun",
  "log:baseline evaluation",
  "eval:all",
  "updateRun:baseline_score,best_score,total_cost_usd",
  "log:Baseline:",
];
const OPENED = [
  "log:=== Experiment",
  "getRecentExperiments",
  "propose",
  "log:Proposed",
];
const STAGED = ["log:Re-evaluating", "eval:scope", "eval:class"];
const TALLY =
  "updateRun:best_score,experiments_run,experiments_won,total_cost_usd";
const UNPARSABLE = [
  "log:=== Experiment",
  "getRecentExperiments",
  "propose",
  "warn:could not be parsed",
  "warn:failed to propose",
];
const FINISH = [
  "getExperimentsByRun",
  "updateRun:status,best_score,experiments_run,experiments_won,total_cost_usd,report,completed_at",
  "log:Run complete",
  "log:wins",
  "log:Report stored",
];

const round1 = (x: unknown): unknown =>
  typeof x === "number" ? Math.round(x * 10) / 10 : x;

describe("runOvernightTuning — lift pins (order and values)", () => {
  it("walks every loop branch in order and records the values each branch writes", async () => {
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    const c = EST_COST_PER_INFERENCE_USD;

    const out = await runOvernightTuning({
      maxExperiments: 8,
      maxCostUsd: 100,
      stalledAfterN: 20,
      surfaces: ["scope_rule"] as TuningSurface[],
      metaInferFn: scriptedMeta([
        "keep1",
        "gate",
        "stage",
        "boom",
        "regress",
        null,
        "discard",
        "hang",
      ]),
    });

    expect(h.events).toEqual([
      ...START,
      // keep1
      ...OPENED,
      ...STAGED,
      "eval:cases:sc-1",
      "insertExperiment:passed",
      "log:KEEP",
      TALLY,
      // gate rejection
      ...OPENED,
      "log:GATE-",
      "insertExperiment:rejected",
      // staged rejection
      ...OPENED,
      ...STAGED,
      "log:STAGED GATE",
      "insertExperiment:regressed",
      // evaluation error
      ...OPENED,
      ...STAGED,
      "eval:cases:sc-1",
      "error:Evaluation error",
      "insertExperiment:error",
      // regression
      ...OPENED,
      ...STAGED,
      "eval:cases:sc-1",
      "insertExperiment:regressed",
      "log:REGRESSION",
      TALLY,
      // unparsable proposal
      ...UNPARSABLE,
      // discard
      ...OPENED,
      ...STAGED,
      "eval:cases:sc-1",
      "insertExperiment:regressed",
      "log:DISCARD",
      TALLY,
      // timeout
      ...OPENED,
      ...STAGED,
      "eval:cases:sc-1",
      "error:Evaluation error",
      "insertExperiment:error",
      // tail
      "insertVariant",
      TALLY,
      "log:Persisted variant",
      ...FINISH,
    ]);

    const runId = out.run_id;
    expect(runId).toMatch(/^tune-\d+$/);
    const coding = CODE_SCOPE_PATTERNS.find((p) => p.group === "coding");
    expect(
      h.rows.map((r) => [
        String(r.experiment_id).replace(runId, "R"),
        r.run_id === runId,
        r.surface,
        r.target,
        r.status,
        r.mutation_type,
        r.mutated_value,
        r.original_value === coding?.pattern.source,
        r.hypothesis,
        round1(r.baseline_score),
        round1(r.mutated_score),
        r.failure_source,
        typeof r.confidence_avg,
      ]),
    ).toEqual([
      ["R-exp-0", true, "scope_rule", "coding", "passed", "adjust", "keep1", true, "probe keep1", 38, 50, null, "number"],
      ["R-exp-1", true, "scope_rule", "coding", "rejected", "rejected", "gate", true, "tighten case-7 only", 50, 50, "skill", "undefined"],
      ["R-exp-2", true, "scope_rule", "coding", "regressed", "adjust", "stage", true, "probe stage", 50, 20, "skill", "number"],
      ["R-exp-3", true, "scope_rule", "coding", "error", "adjust", "boom", true, "probe boom", 50, null, "skill", "undefined"],
      ["R-exp-4", true, "scope_rule", "coding", "regressed", "adjust", "regress", true, "probe regress", 50, 44, "skill", "number"],
      ["R-exp-6", true, "scope_rule", "coding", "regressed", "adjust", "discard", true, "probe discard", 50, 47, "skill", "number"],
      ["R-exp-7", true, "scope_rule", "coding", "error", "adjust", "hang", true, "probe hang", 50, null, "env", "undefined"],
    ]);
    expect(h.rows[0].confidence_avg).toBe(1);
    expect(messages.error).toHaveLength(2);
    expect(messages.error[0]).toContain("eval exploded");
    expect(messages.error[1]).toContain("Experiment timeout");

    // The meta-agent always sees the best score so far and the history.
    expect(h.ctxs).toEqual([
      { compositeScore: expect.closeTo(38, 6), worst: ["sc-1"], history: 0, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 1, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 2, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 3, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 4, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 5, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 5, surfaces: ["scope_rule"] },
      { compositeScore: expect.closeTo(50, 6), worst: ["sc-1"], history: 6, surfaces: ["scope_rule"] },
    ]);

    // Run-record writes: running totals at each point.
    const cost = (metaCalls: number, evals: number) => 0.5 + metaCalls * c + evals;
    expect(h.updates).toEqual([
      {
        baseline_score: expect.closeTo(38, 6),
        best_score: expect.closeTo(38, 6),
        total_cost_usd: expect.closeTo(0.5, 9),
      },
      {
        best_score: expect.closeTo(50, 6),
        experiments_run: 1,
        experiments_won: 1,
        total_cost_usd: expect.closeTo(cost(1, 0.25), 9),
      },
      {
        best_score: expect.closeTo(50, 6),
        experiments_run: 5,
        experiments_won: 1,
        total_cost_usd: expect.closeTo(cost(5, 0.5), 9),
      },
      {
        best_score: expect.closeTo(50, 6),
        experiments_run: 6,
        experiments_won: 1,
        total_cost_usd: expect.closeTo(cost(7, 0.75), 9),
      },
      {
        best_score: expect.closeTo(50, 6),
        experiments_run: 7,
        experiments_won: 1,
        total_cost_usd: expect.closeTo(cost(8, 0.75), 9),
      },
      {
        status: "completed",
        best_score: expect.closeTo(50, 6),
        experiments_run: 7,
        experiments_won: 1,
        total_cost_usd: expect.closeTo(cost(8, 0.75), 9),
        report: expect.stringContaining("TUNING REPORT"),
        completed_at: expect.any(String),
      },
    ]);

    // The archived variant is the kept sandbox, not a later candidate.
    expect(h.variants).toHaveLength(1);
    const v = h.variants[0];
    expect(v.variant_id).toBe(`var-${runId}`);
    expect(v.run_id).toBe(runId);
    expect(v.parent_id).toBeNull();
    expect(v.generation).toBe(0);
    expect(v.composite_score).toBeCloseTo(50, 6);
    const cfgJson = JSON.parse(String(v.config_json)) as {
      scopePatternOverrides: Array<{ source: string; group: string }>;
    };
    expect(
      cfgJson.scopePatternOverrides.find((p) => p.group === "coding")?.source,
    ).toBe("keep1");
    expect(typeof v.code_fingerprint).toBe("string");

    // Returned run and stored run agree.
    expect(out).toEqual({
      run_id: runId,
      status: "completed",
      baseline_score: expect.closeTo(38, 6),
      best_score: expect.closeTo(50, 6),
      experiments_run: 7,
      experiments_won: 1,
      total_cost_usd: expect.closeTo(cost(8, 0.75), 9),
      report: expect.stringContaining("TUNING REPORT"),
      started_at: expect.any(String),
      completed_at: expect.any(String),
    });
    const stored = getLatestRun();
    expect(stored?.run_id).toBe(runId);
    expect(stored?.status).toBe("completed");
    expect(stored?.report).toBe(out.report);

    // Each targeted evaluation arms one timer; the three that settled clear it.
    const armed = setSpy.mock.calls
      .map((call, i) => ({ delay: call[1], handle: setSpy.mock.results[i]?.value }))
      .filter((t) => t.delay === 30)
      .map((t) => t.handle);
    expect(armed).toHaveLength(5);
    const cleared = clearSpy.mock.calls
      .map((call) => call[0])
      .filter((x) => armed.includes(x));
    expect(cleared).toHaveLength(3);
    expect(cleared).toEqual([armed[0], armed[2], armed[3]]);
  });

  it("a staged check that throws falls through to the full evaluation; no win keeps no variant", async () => {
    const out = await runOvernightTuning({
      maxExperiments: 2,
      maxCostUsd: 100,
      stalledAfterN: 20,
      surfaces: ["scope_rule"] as TuningSurface[],
      metaInferFn: scriptedMeta([null, "cheapthrow"]),
    });

    expect(h.events).toEqual([
      ...START,
      ...UNPARSABLE,
      ...OPENED,
      "log:Re-evaluating",
      "eval:scope",
      "eval:cases:sc-1",
      "insertExperiment:regressed",
      "log:DISCARD",
      TALLY,
      ...FINISH,
    ]);
    expect(h.variants).toEqual([]);
    expect(h.rows.map((r) => [round1(r.baseline_score), round1(r.mutated_score)])).toEqual([[38, 38]]);
    expect(out.status).toBe("completed");
    expect(out.experiments_run).toBe(1);
    expect(out.experiments_won).toBe(0);
    expect(out.best_score).toBeCloseTo(38, 6);
  });
});
