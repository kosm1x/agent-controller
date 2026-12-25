/**
 * Overnight loop engine — the autoresearch-inspired experiment loop.
 *
 * Runs baseline eval → meta-agent proposes mutation → targeted re-eval →
 * keep/discard → repeat until budget/time/stall limits hit.
 */

import type {
  TuningSurface,
  SandboxConfig,
  Mutation,
  EvalResult,
  TuneRun,
  CaseScore,
} from "./types.js";
import {
  insertRun,
  updateRun,
  insertExperiment,
  insertVariant,
  getExperimentsByRun,
  getRecentExperiments,
} from "./schema.js";
import {
  runEvaluation,
  summarizeReachability,
  type InferFunction,
} from "./eval-runner.js";
import {
  proposeMutation,
  type MetaInferFunction,
  type MetaAgentContext,
} from "./meta-agent.js";
import { CostTracker } from "./cost-tracker.js";
import { generateReport } from "./report.js";
import { computeCompositeScore } from "./scorer.js";
import { CODE_SCOPE_PATTERNS } from "../messaging/scope.js";
import { overriddenGroups, scopeFingerprint } from "./fingerprint.js";
import { toolRegistry } from "../tools/registry.js";
import { serializeSandbox } from "./variant-store.js";
import { getDatabase } from "../db/index.js";
import { EXPERIMENT_TIMEOUT_MS } from "../config/constants.js";
import { runGates, loadGateConfigFromEnv, type GateResult } from "./gates.js";
import { classifyFailureSource } from "./failure-classifier.js";
import { computeConfidenceProxy } from "./confidence.js";
import { errMsg } from "../lib/err-msg.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface TuningConfig {
  maxExperiments: number;
  maxCostUsd: number;
  maxDurationMs: number;
  minDeltaToKeep: number;
  stalledAfterN: number;
  surfaces: TuningSurface[];
  /** Enable cheap scope+classification gate before expensive tool_selection eval. */
  stagedGate: boolean;
  /** Injectable inference for tool_selection evals (testing). */
  evalInferFn?: InferFunction;
  /** Injectable inference for meta-agent (testing). */
  metaInferFn?: MetaInferFunction;
}

const DEFAULT_CONFIG: TuningConfig = {
  maxExperiments: 25,
  maxCostUsd: 25.0,
  maxDurationMs: 8 * 60 * 60 * 1000, // 8 hours
  minDeltaToKeep: 0.5,
  stalledAfterN: 5,
  surfaces: ["tool_description", "scope_rule"],
  stagedGate: true,
};

// ---------------------------------------------------------------------------
// Mutation application
// ---------------------------------------------------------------------------

/** Get the current value for a mutation target. */
function getCurrentValue(mutation: Mutation): string {
  switch (mutation.surface) {
    case "tool_description": {
      const tool = toolRegistry.get(mutation.target);
      return tool?.definition.function.description ?? "(not found)";
    }
    case "scope_rule": {
      // Pristine code defaults, NOT the live array (which activation mutates
      // in place at boot): the experiment's original_value must be the code.
      const pattern = CODE_SCOPE_PATTERNS.find(
        (p) => p.group === mutation.target,
      );
      return pattern?.pattern.source ?? "(not found)";
    }
    default:
      return "(unsupported surface)";
  }
}

/** Apply a mutation to create a sandbox config. */
function applySandbox(
  currentSandbox: SandboxConfig,
  mutation: Mutation,
): SandboxConfig {
  const sandbox: SandboxConfig = {
    toolDescriptionOverrides: new Map(
      currentSandbox.toolDescriptionOverrides ?? [],
    ),
    scopePatternOverrides: currentSandbox.scopePatternOverrides
      ? [...currentSandbox.scopePatternOverrides]
      : undefined,
  };

  switch (mutation.surface) {
    case "tool_description": {
      sandbox.toolDescriptionOverrides!.set(
        mutation.target,
        mutation.mutated_value,
      );
      break;
    }
    case "scope_rule": {
      // Build new patterns array with the mutated regex
      // qa-audit 2026-09-12 C-1: seed from the PRISTINE code patterns, never
      // from DEFAULT_SCOPE_PATTERNS — that array already carries the active
      // variant's overrides, so a new variant would snapshot stale regexes
      // and its fingerprint would certify them as fresh.
      const basePatterns = sandbox.scopePatternOverrides ?? [
        ...CODE_SCOPE_PATTERNS,
      ];
      try {
        const newRegex = new RegExp(mutation.mutated_value, "i");
        const idx = basePatterns.findIndex((p) => p.group === mutation.target);
        if (idx >= 0) {
          basePatterns[idx] = { pattern: newRegex, group: mutation.target };
        } else {
          basePatterns.push({ pattern: newRegex, group: mutation.target });
        }
        sandbox.scopePatternOverrides = basePatterns;
      } catch {
        console.warn(
          `[tuning] Invalid regex in mutation: ${mutation.mutated_value}`,
        );
      }
      break;
    }
  }

  return sandbox;
}

/** Identify test cases affected by a mutation (for targeted re-eval). */
function identifyAffectedCases(
  mutation: Mutation,
  allCases: CaseScore[],
): string[] {
  switch (mutation.surface) {
    case "tool_description": {
      // Re-eval tool_selection cases that involve this tool
      const toolName = mutation.target;
      return allCases
        .filter((c) => {
          if (c.category !== "tool_selection") return false;
          const details = c.details as Record<string, unknown>;
          const expected = (details.expected as string[]) ?? [];
          const forbidden = (details.forbidden as string[]) ?? [];
          return expected.includes(toolName) || forbidden.includes(toolName);
        })
        .map((c) => c.caseId);
    }
    case "scope_rule": {
      // Re-eval all scope_accuracy cases (patterns affect all)
      return allCases
        .filter((c) => c.category === "scope_accuracy")
        .map((c) => c.caseId);
    }
    default:
      // Unknown surface — re-eval everything
      return allCases.map((c) => c.caseId);
  }
}

/**
 * Recompute composite score by merging new targeted results into cached baseline.
 * @internal exported for tests
 */
export function mergeResults(baseline: EvalResult, targeted: EvalResult): EvalResult {
  // Build map of baseline per-case scores
  // Excluded (unreachable) tool_selection cases ride along: a scope mutation
  // can move a case in or out of the scored population.
  const caseMap = new Map<string, CaseScore>();
  for (const c of [
    ...baseline.perCase,
    ...baseline.reachability.excludedCases,
  ]) {
    caseMap.set(c.caseId, c);
  }
  // Override with targeted results
  for (const c of [
    ...targeted.perCase,
    ...targeted.reachability.excludedCases,
  ]) {
    caseMap.set(c.caseId, c);
  }

  const all = [...caseMap.values()];
  const mergedCases = all.filter((c) => !c.excluded);
  const mergedExcluded = all.filter((c) => c.excluded);

  const { compositeScore, subscores } = computeCompositeScore(mergedCases);

  return {
    compositeScore,
    subscores,
    perCase: mergedCases,
    reachability: summarizeReachability(mergedCases, mergedExcluded),
    totalTokens: baseline.totalTokens + targeted.totalTokens,
    estimatedCostUsd: baseline.estimatedCostUsd + targeted.estimatedCostUsd,
    durationMs: baseline.durationMs + targeted.durationMs,
  };
}

// ---------------------------------------------------------------------------
// Regression detection (Dash pattern)
// ---------------------------------------------------------------------------

interface CaseRegression {
  caseId: string;
  category: string;
  before: number;
  after: number;
}

/**
 * Detect per-case regressions: cases that were passing in baseline but
 * degraded after mutation. A mutation that improves the composite but
 * breaks individual cases is rejected — prevents whack-a-mole tuning.
 *
 * Threshold: a case "regresses" if it drops by more than 0.15 (15%)
 * AND was previously above 0.5 (passing). This avoids flagging noise
 * on already-failing cases while catching real breakage.
 */
export function detectPerCaseRegressions(
  baseline: EvalResult,
  merged: EvalResult,
): CaseRegression[] {
  const REGRESSION_THRESHOLD = 0.15;
  const PASSING_THRESHOLD = 0.5;

  const baselineMap = new Map<string, CaseScore>();
  for (const c of baseline.perCase) baselineMap.set(c.caseId, c);

  const regressions: CaseRegression[] = [];
  for (const mergedCase of merged.perCase) {
    const baseCase = baselineMap.get(mergedCase.caseId);
    if (!baseCase) continue; // New case, no baseline to compare

    // Only flag if baseline was passing AND score dropped significantly
    if (
      baseCase.score >= PASSING_THRESHOLD &&
      baseCase.score - mergedCase.score > REGRESSION_THRESHOLD
    ) {
      regressions.push({
        caseId: mergedCase.caseId,
        category: mergedCase.category,
        before: baseCase.score,
        after: mergedCase.score,
      });
    }
  }
  return regressions;
}

// ---------------------------------------------------------------------------
// Anti-overfitting + simplicity gate (v6.4 A1)
// ---------------------------------------------------------------------------

/**
 * Validate a proposed mutation against anti-overfitting and simplicity criteria.
 * Returns null if the mutation passes, or a rejection reason string.
 *
 * Criteria:
 * 1. Anti-overfitting: reject if the mutation's hypothesis references a single
 *    specific test case by ID — the fix should generalize, not overfit to one case.
 * 2. Simplicity: reject if the mutated value is >2x longer than the original —
 *    complexity must justify its improvement. Shorter = better when scores are equal.
 * 3. Worthiness: "Would this still be worthwhile if the task disappeared?"
 *    Reject if the mutation only affects 1 case AND adds >20% length.
 */
export function validateMutation(
  mutation: Mutation,
  affectedCaseCount: number,
  originalValue: string,
): string | null {
  const mutatedLen = mutation.mutated_value.length;
  const originalLen = originalValue.length;
  const lengthRatio = originalLen > 0 ? mutatedLen / originalLen : 1;

  // 1. Anti-overfitting: hypothesis mentions a specific case ID pattern
  if (/\bcase[-_]?\d+\b/i.test(mutation.hypothesis)) {
    return `overfitting: hypothesis references specific case ID "${mutation.hypothesis.match(/\bcase[-_]?\d+\b/i)?.[0]}"`;
  }

  // 2. Simplicity: mutation more than doubles the content length
  if (lengthRatio > 2.0) {
    return `complexity: mutated value is ${lengthRatio.toFixed(1)}x longer than original (${mutatedLen} vs ${originalLen} chars)`;
  }

  // 3. Worthiness: single-case fix that adds complexity
  if (affectedCaseCount <= 1 && lengthRatio > 1.2) {
    return `low-worth: only affects ${affectedCaseCount} case(s) but adds ${((lengthRatio - 1) * 100).toFixed(0)}% length`;
  }

  return null; // passes validation
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

/** Log the run's start and insert its run record in the running state. */
function startRunRecord(runId: string, cfg: TuningConfig): TuneRun {
  console.log(`\n[tuning] Starting overnight run ${runId}`);
  console.log(
    `[tuning] Config: ${cfg.maxExperiments} max experiments, $${cfg.maxCostUsd} budget, ${cfg.surfaces.join("+")}`,
  );

  // Create run record
  const run: TuneRun = {
    run_id: runId,
    status: "running",
    baseline_score: null,
    best_score: null,
    experiments_run: 0,
    experiments_won: 0,
    total_cost_usd: 0,
    report: null,
    started_at: new Date().toISOString(),
    completed_at: null,
  };
  insertRun(run);
  return run;
}

/** Run the baseline evaluation and store it as the run's baseline and best score. */
async function runBaseline(
  runId: string,
  run: TuneRun,
  cfg: TuningConfig,
  cost: CostTracker,
  runAt: number,
): Promise<EvalResult> {
  console.log("[tuning] Running baseline evaluation...");
  const baseline = await runEvaluation({}, undefined, cfg.evalInferFn, runAt);
  cost.recordEvaluation(baseline.totalTokens, baseline.estimatedCostUsd);

  run.baseline_score = baseline.compositeScore;
  run.best_score = baseline.compositeScore;
  updateRun(runId, {
    baseline_score: baseline.compositeScore,
    best_score: baseline.compositeScore,
    total_cost_usd: cost.getTotalCost(),
  });

  console.log(`[tuning] Baseline: ${baseline.compositeScore.toFixed(1)} / 100`);
  return baseline;
}

/** Ask the meta-agent for the next mutation, with recent history as context. */
async function proposeNextMutation(
  bestScore: number,
  baseline: EvalResult,
  cfg: TuningConfig,
  cost: CostTracker,
): Promise<{ mutation: Mutation | null }> {
  // Get recent experiment history for context
  const history = getRecentExperiments(20);

  // Ask meta-agent for a mutation
  const ctx: MetaAgentContext = {
    compositeScore: bestScore,
    worstCases: baseline.perCase.filter((c) => c.score < 1.0),
    experimentHistory: history,
    surfaces: cfg.surfaces,
  };

  const { mutation, tokensUsed: metaTokens } = await proposeMutation(
    ctx,
    cfg.metaInferFn,
  );
  cost.recordMetaAgent(metaTokens);
  return { mutation };
}

/** The values every experiment record of one loop iteration shares. */
interface ExperimentRef {
  runId: string;
  i: number;
  mutation: Mutation;
  originalValue: string;
}

/** Log and record an experiment the mutation gates rejected. */
function recordGateRejection(
  exp: ExperimentRef,
  bestScore: number,
  gateResult: GateResult,
): void {
  const { runId, i, mutation, originalValue } = exp;
  console.log(
    `[tuning] ✗ GATE-${gateResult.failedGate?.toUpperCase()}: ${gateResult.reason}`,
  );
  const expId = `${runId}-exp-${i}`;
  insertExperiment({
    experiment_id: expId,
    run_id: runId,
    surface: mutation.surface,
    target: mutation.target,
    mutation_type: "rejected",
    hypothesis: mutation.hypothesis,
    original_value: originalValue,
    mutated_value: mutation.mutated_value,
    baseline_score: bestScore,
    mutated_score: bestScore,
    status: "rejected",
    failure_source: classifyFailureSource({
      status: "rejected",
      mutation,
    }),
  });
}

/** Run the free scope and classification checks and merge them into the baseline. */
async function runStagedEval(
  sandbox: SandboxConfig,
  baseline: EvalResult,
  cfg: TuningConfig,
  runAt: number,
): Promise<{ cheapCases: CaseScore[]; cheapMerged: EvalResult }> {
  const cheapScope = await runEvaluation(
    sandbox,
    { category: "scope_accuracy" },
    cfg.evalInferFn,
    runAt,
  );
  const cheapClass = await runEvaluation(
    sandbox,
    { category: "classification" },
    cfg.evalInferFn,
    runAt,
  );
  const cheapCases = [...cheapScope.perCase, ...cheapClass.perCase];
  const cheapMerged = mergeResults(baseline, {
    ...cheapScope,
    perCase: cheapCases,
  });
  return { cheapCases, cheapMerged };
}

/** Log and record an experiment the staged gate stopped before the full evaluation. */
function recordStagedRejection(
  exp: ExperimentRef,
  bestScore: number,
  cheapMerged: EvalResult,
  cheapCases: CaseScore[],
): void {
  const { runId, i, mutation, originalValue } = exp;
  console.log(
    `[tuning] ✗ STAGED GATE: cheap eval ${cheapMerged.compositeScore.toFixed(1)} < ${(bestScore - 1.0).toFixed(1)} — skipping expensive eval`,
  );
  const expId = `${runId}-exp-${i}`;
  const stagedConfidence = computeConfidenceProxy(cheapCases);
  insertExperiment({
    experiment_id: expId,
    run_id: runId,
    surface: mutation.surface,
    target: mutation.target,
    mutation_type: mutation.mutation_type,
    original_value: originalValue,
    mutated_value: mutation.mutated_value,
    hypothesis: mutation.hypothesis,
    baseline_score: bestScore,
    mutated_score: cheapMerged.compositeScore,
    status: "regressed",
    failure_source: classifyFailureSource({
      status: "regressed",
      mutation,
      perCase: cheapCases,
    }),
    confidence_avg: stagedConfidence,
  });
}

/** Re-evaluate the affected cases under the sandbox, failing after the per-experiment timeout. */
async function runTargetedEval(
  sandbox: SandboxConfig,
  affectedCaseIds: string[],
  cfg: TuningConfig,
  runAt: number,
): Promise<EvalResult> {
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const targeted = await Promise.race([
    runEvaluation(
      sandbox,
      { caseIds: affectedCaseIds },
      cfg.evalInferFn,
      runAt,
    ),
    new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () =>
          reject(
            new Error(
              `Experiment timeout (${EXPERIMENT_TIMEOUT_MS / 60_000}min)`,
            ),
          ),
        EXPERIMENT_TIMEOUT_MS,
      );
    }),
  ]);
  // Clear timer on success (prevent dangling timers)
  if (timeoutHandle) clearTimeout(timeoutHandle);
  return targeted;
}

/** Log and record an experiment whose targeted evaluation failed or timed out. */
function recordEvaluationError(
  exp: ExperimentRef,
  bestScore: number,
  err: unknown,
): void {
  const { runId, i, mutation, originalValue } = exp;
  console.error(`[tuning] Evaluation error: ${err}`);
  const expId = `${runId}-exp-${i}`;
  insertExperiment({
    experiment_id: expId,
    run_id: runId,
    surface: mutation.surface,
    target: mutation.target,
    mutation_type: mutation.mutation_type,
    original_value: originalValue,
    mutated_value: mutation.mutated_value,
    hypothesis: mutation.hypothesis,
    baseline_score: bestScore,
    mutated_score: null,
    status: "error",
    failure_source: classifyFailureSource({
      status: "error",
      mutation,
      errorMessage: errMsg(err),
    }),
  });
}

/** Score the targeted result against the best so far, decide keep/discard and record the experiment. */
function judgeAndRecordExperiment(
  exp: ExperimentRef,
  cfg: TuningConfig,
  baseline: EvalResult,
  bestResult: EvalResult,
  bestScore: number,
  targeted: EvalResult,
) {
  const { runId, i, mutation, originalValue } = exp;
  // Merge targeted results into baseline to get full composite
  const merged = mergeResults(baseline, targeted);
  const newScore = merged.compositeScore;
  const delta = newScore - bestScore;

  // Regression detection (Dash pattern): block mutation if any previously-passing
  // case now fails, even if composite improved. A mutation that improves 3 cases
  // but breaks 1 is still unacceptable — the broken case will cause user-visible issues.
  const regressions = detectPerCaseRegressions(bestResult, merged);

  // Record experiment
  const expId = `${runId}-exp-${i}`;
  const hasRegressions = regressions.length > 0;
  const passed = delta >= cfg.minDeltaToKeep && !hasRegressions;
  const status = hasRegressions
    ? "regressed"
    : passed
      ? "passed"
      : "regressed";

  const confidence = computeConfidenceProxy(targeted.perCase);
  insertExperiment({
    experiment_id: expId,
    run_id: runId,
    surface: mutation.surface,
    target: mutation.target,
    mutation_type: mutation.mutation_type,
    original_value: originalValue,
    mutated_value: mutation.mutated_value,
    hypothesis: mutation.hypothesis,
    baseline_score: bestScore,
    mutated_score: newScore,
    status,
    failure_source:
      status === "passed"
        ? null
        : classifyFailureSource({
            status,
            mutation,
            perCase: targeted.perCase,
          }),
    confidence_avg: confidence,
  });
  return { merged, newScore, delta, regressions, hasRegressions, passed };
}

/** The run's final totals, shared by the steps after the experiment loop. */
interface RunTotals {
  runId: string;
  bestScore: number;
  experimentsRun: number;
  experimentsWon: number;
  cost: CostTracker;
}

/** Archive the best sandbox as a variant and update the run record in one transaction. */
function persistWinningVariant(
  totals: RunTotals,
  bestSandbox: SandboxConfig,
): void {
  const { runId, bestScore, experimentsRun, experimentsWon, cost } = totals;
  const variantId = `var-${runId}`;
  const db = getDatabase();
  db.transaction(() => {
    insertVariant({
      variant_id: variantId,
      parent_id: null,
      run_id: runId,
      generation: 0,
      config_json: serializeSandbox(bestSandbox),
      composite_score: bestScore,
      subscores_json: null,
      valid: true,
      activated_at: null,
      created_at: new Date().toISOString(),
      code_fingerprint: scopeFingerprint(
        overriddenGroups(bestSandbox.scopePatternOverrides),
      ),
    });
    updateRun(runId, {
      best_score: bestScore,
      experiments_run: experimentsRun,
      experiments_won: experimentsWon,
      total_cost_usd: cost.getTotalCost(),
    });
  })();
  console.log(
    `[tuning] Persisted variant ${variantId} (score ${bestScore.toFixed(1)})`,
  );
}

/** Generate the run's report and store it with the final totals on the run record. */
function storeRunReport(run: TuneRun, totals: RunTotals): string {
  const { runId, bestScore, experimentsRun, experimentsWon, cost } = totals;
  const experiments = getExperimentsByRun(runId);
  const report = generateReport(
    {
      ...run,
      best_score: bestScore,
      experiments_run: experimentsRun,
      experiments_won: experimentsWon,
      total_cost_usd: cost.getTotalCost(),
    },
    experiments,
  );

  updateRun(runId, {
    status: run.status,
    best_score: bestScore,
    experiments_run: experimentsRun,
    experiments_won: experimentsWon,
    total_cost_usd: cost.getTotalCost(),
    report,
    completed_at: new Date().toISOString(),
  });
  return report;
}

/** Log the run summary and build the finished run returned to the caller. */
function summarizeRun(
  run: TuneRun,
  baseline: EvalResult,
  report: string,
  totals: RunTotals,
): TuneRun {
  const { runId, bestScore, experimentsRun, experimentsWon, cost } = totals;
  console.log(
    `\n[tuning] Run complete: ${baseline.compositeScore.toFixed(1)} → ${bestScore.toFixed(1)}`,
  );
  console.log(
    `[tuning] ${experimentsRun} experiments, ${experimentsWon} wins, $${cost.getTotalCost().toFixed(2)} spent`,
  );
  console.log(
    `[tuning] Report stored in tune_runs.report for run_id: ${runId}`,
  );

  return {
    run_id: runId,
    status: run.status,
    baseline_score: baseline.compositeScore,
    best_score: bestScore,
    experiments_run: experimentsRun,
    experiments_won: experimentsWon,
    total_cost_usd: cost.getTotalCost(),
    report,
    started_at: run.started_at,
    completed_at: new Date().toISOString(),
  };
}

export async function runOvernightTuning(
  config: Partial<TuningConfig> = {},
): Promise<TuneRun> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const startMs = Date.now();
  const runId = `tune-${Date.now()}`;
  const cost = new CostTracker(cfg.maxCostUsd);

  const run = startRunRecord(runId, cfg);

  // --- Step 1: Baseline evaluation ---
  const baseline = await runBaseline(runId, run, cfg, cost, startMs);

  // --- Step 2: Experiment loop ---
  let bestScore = baseline.compositeScore;
  let bestResult: EvalResult = baseline; // Tracks evolving best for regression detection
  let bestSandbox: SandboxConfig = {};
  let consecutiveRegressions = 0;
  let experimentsRun = 0;
  let experimentsWon = 0;

  for (let i = 0; i < cfg.maxExperiments; i++) {
    // Check stopping conditions
    if (!cost.hasBudget()) {
      console.log("[tuning] Budget exceeded — stopping");
      run.status = "budget_exceeded";
      break;
    }
    if (Date.now() - startMs > cfg.maxDurationMs) {
      console.log("[tuning] Time limit reached — stopping");
      run.status = "completed";
      break;
    }
    if (consecutiveRegressions >= cfg.stalledAfterN) {
      console.log(
        `[tuning] Stalled after ${cfg.stalledAfterN} consecutive regressions — stopping`,
      );
      run.status = "completed";
      break;
    }

    console.log(`\n[tuning] === Experiment ${i + 1}/${cfg.maxExperiments} ===`);

    const { mutation } = await proposeNextMutation(
      bestScore,
      baseline,
      cfg,
      cost,
    );

    if (!mutation) {
      console.warn(
        "[tuning] Meta-agent failed to propose a mutation — skipping",
      );
      consecutiveRegressions++;
      continue;
    }

    console.log(
      `[tuning] Proposed: ${mutation.surface}/${mutation.target} — ${mutation.hypothesis}`,
    );

    // Get current value for recording
    const originalValue = getCurrentValue(mutation);
    const exp: ExperimentRef = { runId, i, mutation, originalValue };

    // Identify affected cases for targeted re-eval
    const affectedCaseIds = identifyAffectedCases(mutation, baseline.perCase);

    // v7.5 D: 5-gate monotonic validator (constitution/size/worthiness/safety/cooldown)
    const gateResult = runGates(
      mutation,
      affectedCaseIds.length,
      originalValue,
      loadGateConfigFromEnv(),
    );
    if (!gateResult.passed) {
      recordGateRejection(exp, bestScore, gateResult);
      experimentsRun++;
      consecutiveRegressions++;
      continue;
    }

    // Apply mutation to sandbox
    const sandbox = applySandbox(bestSandbox, mutation);
    console.log(
      `[tuning] Re-evaluating ${affectedCaseIds.length} affected cases`,
    );

    // Staged eval gate: run free scope+classification checks first
    if (cfg.stagedGate) {
      try {
        const { cheapCases, cheapMerged } = await runStagedEval(
          sandbox,
          baseline,
          cfg,
          startMs,
        );
        if (cheapMerged.compositeScore < bestScore - 1.0) {
          recordStagedRejection(exp, bestScore, cheapMerged, cheapCases);
          experimentsRun++;
          consecutiveRegressions++;
          continue;
        }
      } catch {
        // Staged gate failure is non-fatal — proceed to full eval
      }
    }

    // Run targeted evaluation with per-experiment timeout
    let targeted: EvalResult;
    try {
      targeted = await runTargetedEval(sandbox, affectedCaseIds, cfg, startMs);
    } catch (err) {
      recordEvaluationError(exp, bestScore, err);
      experimentsRun++;
      consecutiveRegressions++;
      continue;
    }

    cost.recordEvaluation(targeted.totalTokens, targeted.estimatedCostUsd);

    const { merged, newScore, delta, regressions, hasRegressions, passed } =
      judgeAndRecordExperiment(
        exp,
        cfg,
        baseline,
        bestResult,
        bestScore,
        targeted,
      );

    experimentsRun++;

    if (passed) {
      console.log(
        `[tuning] ✓ KEEP: ${bestScore.toFixed(1)} → ${newScore.toFixed(1)} (+${delta.toFixed(1)})`,
      );
      bestScore = newScore;
      bestResult = merged;
      bestSandbox = sandbox;
      experimentsWon++;
      consecutiveRegressions = 0;
    } else if (hasRegressions) {
      console.log(
        `[tuning] ✗ REGRESSION: ${regressions.length} case(s) degraded — ${regressions.map((r) => `${r.caseId}: ${r.before.toFixed(2)}→${r.after.toFixed(2)}`).join(", ")}`,
      );
      consecutiveRegressions++;
    } else {
      console.log(
        `[tuning] ✗ DISCARD: ${newScore.toFixed(1)} (delta ${delta.toFixed(1)} < ${cfg.minDeltaToKeep})`,
      );
      consecutiveRegressions++;
    }

    // Update run record incrementally
    updateRun(runId, {
      best_score: bestScore,
      experiments_run: experimentsRun,
      experiments_won: experimentsWon,
      total_cost_usd: cost.getTotalCost(),
    });
  }

  const totals: RunTotals = {
    runId,
    bestScore,
    experimentsRun,
    experimentsWon,
    cost,
  };

  // --- Step 2b: Persist winning variant to archive (transaction-safe) ---
  if (experimentsWon > 0) {
    persistWinningVariant(totals, bestSandbox);
  }

  // --- Step 3: Generate report ---
  if (run.status === "running") run.status = "completed";

  const report = storeRunReport(run, totals);

  return summarizeRun(run, baseline, report, totals);
}
