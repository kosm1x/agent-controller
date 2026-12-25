import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  runOvernightTuning,
  validateMutation,
  detectPerCaseRegressions,
  mergeResults,
} from "./overnight-loop.js";
import { initDatabase, closeDatabase } from "../db/index.js";
import {
  ensureTuningTables,
  insertTestCase,
  getLatestRun,
  getExperimentsByRun,
  getValidVariants,
} from "./schema.js";
import type {
  CaseScore,
  EvalResult,
  TestCase,
  TuningSurface,
} from "./types.js";
import * as evalRunner from "./eval-runner.js";
import type { InferFunction } from "./eval-runner.js";
import type { MetaInferFunction } from "./meta-agent.js";

beforeEach(() => {
  initDatabase(":memory:");
  ensureTuningTables();

  // Seed minimal test cases
  const scopeCase: TestCase = {
    case_id: "sc-docker",
    category: "scope_accuracy",
    input: { message: "Revisa los containers de Docker" },
    expected: { scope_groups: ["coding"] },
    weight: 1.0,
    source: "manual",
    active: true,
  };
  const classCase: TestCase = {
    case_id: "cl-simple",
    category: "classification",
    input: { message: "Busca el clima" },
    expected: { agent_type: "fast" },
    weight: 1.0,
    source: "manual",
    active: true,
  };
  insertTestCase(scopeCase);
  insertTestCase(classCase);
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

function makeMockEvalInfer(): InferFunction {
  return async () => ({ toolsCalled: [], tokensUsed: 0 });
}

function makeMockMetaInfer(
  mutations: Array<Record<string, string>>,
): MetaInferFunction {
  let callIdx = 0;
  return async () => {
    const m = mutations[callIdx % mutations.length];
    callIdx++;
    return { content: JSON.stringify(m), tokensUsed: 100 };
  };
}

describe("runOvernightTuning", () => {
  it("runs baseline and experiments, produces report", async () => {
    const result = await runOvernightTuning({
      maxExperiments: 2,
      maxCostUsd: 10,
      surfaces: ["scope_rule"] as TuningSurface[],
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: makeMockMetaInfer([
        {
          surface: "scope_rule",
          target: "coding",
          mutation_type: "adjust",
          mutated_value: "\\b(docker|code|archivos?)",
          hypothesis: "Add docker to coding scope",
        },
      ]),
    });

    expect(result.baseline_score).toBeGreaterThanOrEqual(0);
    expect(result.experiments_run).toBe(2);
    expect(result.report).toContain("TUNING REPORT");
    expect(result.status).toBe("completed");
  });

  it("stops when budget is exceeded", async () => {
    const result = await runOvernightTuning({
      maxExperiments: 100,
      maxCostUsd: 0.001, // Tiny budget — should stop almost immediately
      surfaces: ["scope_rule"] as TuningSurface[],
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: makeMockMetaInfer([
        {
          surface: "scope_rule",
          target: "coding",
          mutation_type: "adjust",
          mutated_value: "\\b(docker|code)",
          hypothesis: "test",
        },
      ]),
    });

    expect(result.status).toBe("budget_exceeded");
    expect(result.experiments_run).toBeLessThan(100);
  });

  it("detects stall and stops", async () => {
    // Meta-agent always proposes same mutation → after first keep,
    // subsequent attempts produce 0 delta → regressions
    const result = await runOvernightTuning({
      maxExperiments: 20,
      maxCostUsd: 100,
      stalledAfterN: 3,
      surfaces: ["scope_rule"] as TuningSurface[],
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: makeMockMetaInfer([
        {
          surface: "scope_rule",
          target: "coding",
          mutation_type: "adjust",
          mutated_value: "\\b(docker|code)",
          hypothesis: "same mutation every time",
        },
      ]),
    });

    // Should stop due to stall (3+ consecutive regressions after the first keep)
    expect(result.experiments_run).toBeLessThanOrEqual(10);
  });

  it("persists run and experiments to database", async () => {
    const result = await runOvernightTuning({
      maxExperiments: 1,
      maxCostUsd: 10,
      surfaces: ["scope_rule"] as TuningSurface[],
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: makeMockMetaInfer([
        {
          surface: "scope_rule",
          target: "coding",
          mutation_type: "adjust",
          mutated_value: "\\b(docker)",
          hypothesis: "persist test",
        },
      ]),
    });

    const latestRun = getLatestRun();
    expect(latestRun).not.toBeNull();
    expect(latestRun!.run_id).toBe(result.run_id);

    const experiments = getExperimentsByRun(result.run_id);
    expect(experiments).toHaveLength(1);
    expect(experiments[0].hypothesis).toBe("persist test");
  });

  it("handles meta-agent parse failure gracefully", async () => {
    const result = await runOvernightTuning({
      maxExperiments: 2,
      maxCostUsd: 10,
      stalledAfterN: 5,
      surfaces: ["scope_rule"] as TuningSurface[],
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: async () => ({
        content: "I can't propose anything useful right now.",
        tokensUsed: 50,
      }),
    });

    // Should complete with 0 wins (all parse failures count as regressions)
    expect(result.experiments_won).toBe(0);
    expect(result.experiments_run).toBe(0); // parse failures don't count as experiments
  });

  it("persists winning variant to archive", async () => {
    // Start with no variants
    expect(getValidVariants()).toHaveLength(0);

    // Use a meta-agent that produces a genuinely different scope pattern
    // that will score differently from baseline
    await runOvernightTuning({
      maxExperiments: 3,
      maxCostUsd: 10,
      stalledAfterN: 10,
      minDeltaToKeep: -100, // Accept any mutation (for testing)
      surfaces: ["scope_rule"] as TuningSurface[],
      stagedGate: false,
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: makeMockMetaInfer([
        {
          surface: "scope_rule",
          target: "coding",
          mutation_type: "adjust",
          mutated_value: "\\b(docker|code|git)",
          hypothesis: "should persist",
        },
      ]),
    });

    // Since minDeltaToKeep is -100, all mutations are "wins"
    const variants = getValidVariants();
    expect(variants.length).toBeGreaterThanOrEqual(1);
    expect(variants[0].variant_id).toMatch(/^var-tune-/);
    expect(variants[0].generation).toBe(0); // First generation (no parent)
  });

  it("gives every evaluation of one run the same time", async () => {
    const evaluation = vi.spyOn(evalRunner, "runEvaluation");

    await runOvernightTuning({
      maxExperiments: 1,
      maxCostUsd: 10,
      surfaces: ["scope_rule"] as TuningSurface[],
      stagedGate: true,
      evalInferFn: makeMockEvalInfer(),
      metaInferFn: makeMockMetaInfer([
        {
          surface: "scope_rule",
          target: "coding",
          mutation_type: "adjust",
          mutated_value: "\\b(docker|code|archivos?)",
          hypothesis: "Add docker to coding scope",
        },
      ]),
    });

    // The baseline, the two staged checks and the targeted re-run
    expect(evaluation.mock.calls.map((call) => call[1])).toEqual([
      undefined,
      { category: "scope_accuracy" },
      { category: "classification" },
      { caseIds: ["sc-docker"] },
    ]);
    const times = evaluation.mock.calls.map((call) => call[3]);
    expect(times[0]).toEqual(expect.any(Number));
    expect(new Set(times).size).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// validateMutation (v6.4 A1 — anti-overfitting + simplicity gate)
// ---------------------------------------------------------------------------

describe("validateMutation", () => {
  // Use realistic description lengths (100+ chars) so ratio tests are meaningful
  const original =
    "Search the web for current information using major search engines. Returns top results with snippets.";
  const baseMutation = {
    surface: "tool_description" as const,
    target: "web_search",
    mutation_type: "rewrite" as const,
    hypothesis: "Add clearer usage guidance for news queries",
    mutated_value:
      "Search the web for current information using major search engines. Returns top results with snippets and dates.",
    original_value: original,
  };

  it("passes a clean mutation", () => {
    expect(validateMutation(baseMutation, 5, original)).toBeNull();
  });

  it("rejects overfitting: hypothesis mentions specific case ID", () => {
    const m = {
      ...baseMutation,
      hypothesis: "Fix case-42 by adding keyword",
    };
    expect(validateMutation(m, 5, original)).toContain("overfitting");
  });

  it("rejects complexity: mutation >2x longer than original", () => {
    const m = {
      ...baseMutation,
      mutated_value: "A".repeat(210), // >2x of 100-char original
    };
    expect(validateMutation(m, 5, original)).toContain("complexity");
  });

  it("rejects low-worth: single case + length increase >20%", () => {
    const m = {
      ...baseMutation,
      // ~30% longer than original (130 vs 100 chars)
      mutated_value:
        original +
        " Also check academic sources and verify publication dates for accuracy.",
    };
    expect(validateMutation(m, 1, original)).toContain("low-worth");
  });

  it("allows single-case fix if no length increase", () => {
    const m = {
      ...baseMutation,
      // Same length, different wording
      mutated_value:
        "Query the internet for latest information using major search engines. Returns top results with snippets.",
    };
    expect(validateMutation(m, 1, original)).toBeNull();
  });

  it("allows longer mutation if many cases affected", () => {
    const m = {
      ...baseMutation,
      mutated_value:
        original +
        " Also check academic sources and verify publication dates for accuracy.",
    };
    expect(validateMutation(m, 10, original)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// detectPerCaseRegressions
// ---------------------------------------------------------------------------

describe("detectPerCaseRegressions", () => {
  const makeResult = (
    cases: Array<{ id: string; score: number }>,
  ): import("./types.js").EvalResult => ({
    compositeScore: 80,
    subscores: { toolSelection: 80, scopeAccuracy: 80, classification: 80 },
    perCase: cases.map((c) => ({
      caseId: c.id,
      category: "scope_accuracy" as const,
      score: c.score,
      weight: 1.0,
      details: {},
    })),
    reachability: {
      casesExcluded: 0,
      excludedCases: [],
      slotsOffered: 0,
      slotsNotRegistered: 0,
      slotsScopedOut: 0,
    },
    totalTokens: 0,
    estimatedCostUsd: 0,
    durationMs: 0,
  });

  it("detects regression when passing case drops significantly", () => {
    const baseline = makeResult([
      { id: "case-1", score: 1.0 },
      { id: "case-2", score: 0.8 },
    ]);
    const merged = makeResult([
      { id: "case-1", score: 0.5 }, // dropped 0.5 — regression
      { id: "case-2", score: 0.9 }, // improved — fine
    ]);
    const regressions = detectPerCaseRegressions(baseline, merged);
    expect(regressions).toHaveLength(1);
    expect(regressions[0].caseId).toBe("case-1");
    expect(regressions[0].before).toBe(1.0);
    expect(regressions[0].after).toBe(0.5);
  });

  it("ignores already-failing cases that drop further", () => {
    const baseline = makeResult([
      { id: "case-1", score: 0.3 }, // already failing (<0.5)
    ]);
    const merged = makeResult([
      { id: "case-1", score: 0.1 }, // dropped, but was already failing
    ]);
    expect(detectPerCaseRegressions(baseline, merged)).toHaveLength(0);
  });

  it("ignores minor fluctuations below threshold", () => {
    const baseline = makeResult([{ id: "case-1", score: 0.9 }]);
    const merged = makeResult([{ id: "case-1", score: 0.8 }]); // -0.1, below 0.15 threshold
    expect(detectPerCaseRegressions(baseline, merged)).toHaveLength(0);
  });

  it("returns empty for identical results", () => {
    const baseline = makeResult([
      { id: "case-1", score: 1.0 },
      { id: "case-2", score: 0.7 },
    ]);
    expect(detectPerCaseRegressions(baseline, baseline)).toHaveLength(0);
  });

  it("handles new cases in merged (no baseline comparison)", () => {
    const baseline = makeResult([{ id: "case-1", score: 1.0 }]);
    const merged = makeResult([
      { id: "case-1", score: 1.0 },
      { id: "case-new", score: 0.0 }, // new case, no baseline
    ]);
    expect(detectPerCaseRegressions(baseline, merged)).toHaveLength(0);
  });
});

describe("mergeResults (excluded tool_selection cases)", () => {
  const ts = (
    caseId: string,
    score: number,
    excluded = false,
  ): CaseScore => ({
    caseId,
    category: "tool_selection",
    score,
    weight: 1,
    ...(excluded ? { excluded: true } : {}),
    details: excluded
      ? { offered: [], notRegistered: ["zz_gone"], scopedOut: [] }
      : { offered: ["web_search"], notRegistered: [], scopedOut: [] },
  });
  const result = (scored: CaseScore[], excluded: CaseScore[]): EvalResult => ({
    compositeScore: 0,
    subscores: { toolSelection: 0, scopeAccuracy: 0, classification: 0 },
    perCase: scored,
    reachability: {
      casesExcluded: excluded.length,
      excludedCases: excluded,
      slotsOffered: 0,
      slotsNotRegistered: 0,
      slotsScopedOut: 0,
    },
    totalTokens: 10,
    estimatedCostUsd: 0.01,
    durationMs: 5,
  });

  it("moves cases between scored and excluded without double counting and recomputes reachability", () => {
    // Baseline: a scored 1.0, b scored 1.0, x excluded.
    const baseline = result(
      [ts("a", 1), ts("b", 1)],
      [ts("x", 0, true)],
    );
    // Targeted: b now excluded (scored -> excluded), x now scored 0 (excluded -> scored).
    const targeted = result([ts("x", 0)], [ts("b", 0, true)]);
    const merged = mergeResults(baseline, targeted);

    expect(merged.perCase.map((c) => c.caseId).sort()).toEqual(["a", "x"]);
    expect(merged.reachability.excludedCases.map((c) => c.caseId)).toEqual([
      "b",
    ]);
    // Excluded never averaged: (a 1 + x 0) / 2 = 50, not (1+1+0)/3 or (1+0+0)/3.
    expect(merged.subscores.toolSelection).toBe(50);
    expect(merged.reachability).toEqual({
      casesExcluded: 1,
      excludedCases: [expect.objectContaining({ caseId: "b", excluded: true })],
      slotsOffered: 2,
      slotsNotRegistered: 1,
      slotsScopedOut: 0,
    });
    expect(merged.totalTokens).toBe(20);
  });
});
