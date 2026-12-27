/**
 * Pins for the blocks of `orchestrate` that the main orchestrator test does
 * not assert: the resumed state, the saved early-exit snapshot, plan gate
 * declaration, per-pass telemetry and provenance records, drift detection,
 * the trace and progress sequence of a deferred-then-fired replan, and the
 * resumed totals a throw carries. Planner, executor and reflector are mocked;
 * no database is opened.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { GoalStatus } from "./types.js";
import type { ExecutionResult, ReflectionResult } from "./types.js";
import { GoalGraph } from "./goal-graph.js";
import type { PrometheusSnapshot } from "./snapshot.js";

vi.mock("./planner.js", () => ({ plan: vi.fn(), replan: vi.fn() }));
vi.mock("./executor.js", () => ({ executeGraph: vi.fn() }));
vi.mock("./reflector.js", () => ({ reflect: vi.fn() }));
vi.mock("./snapshot.js", () => ({
  saveSnapshot: vi.fn(),
  clearSnapshot: vi.fn(),
}));
vi.mock("./drift.js", () => ({
  checkAndRecordDrift: vi.fn(),
  pruneBaselines: vi.fn(),
}));
vi.mock("../intelligence/scope-telemetry.js", () => ({
  recordToolRepairs: vi.fn(),
}));
vi.mock("../db/provenance.js", () => ({ insertProvenance: vi.fn() }));
vi.mock("../lib/event-bus.js", () => {
  const bus = { emitEvent: vi.fn() };
  return {
    getEventBus: () => bus,
    eventBus: { emit: vi.fn(() => true), broadcast: vi.fn(), on: vi.fn() },
  };
});
vi.mock("../lib/v8-4/gates.js", () => ({
  declareGates: vi.fn(() => 0),
  gateSpecsFromGoal: vi.fn(() => []),
  abandonPlanGatesForGoals: vi.fn(() => 0),
  syncPlanGates: vi.fn(() => ({ kept: 0, added: 0, withdrawn: 0 })),
}));
vi.mock("../lib/v8-4/grade-specs.js", () => ({
  newGradeSpecPlan: vi.fn(() => ({ zz: "plan" })),
  syncGradeSpecs: vi.fn(() => ({ registered: 0, withdrawn: 0 })),
  withdrawGradeSpecsForGoals: vi.fn(() => 0),
}));

import { orchestrate } from "./orchestrator.js";
import { plan, replan } from "./planner.js";
import { executeGraph } from "./executor.js";
import { reflect } from "./reflector.js";
import { saveSnapshot, clearSnapshot } from "./snapshot.js";
import { checkAndRecordDrift, pruneBaselines } from "./drift.js";
import { recordToolRepairs } from "../intelligence/scope-telemetry.js";
import { insertProvenance } from "../db/provenance.js";
import { getEventBus } from "../lib/event-bus.js";
import {
  abandonPlanGatesForGoals,
  declareGates,
  gateSpecsFromGoal,
} from "../lib/v8-4/gates.js";
import { withdrawGradeSpecsForGoals } from "../lib/v8-4/grade-specs.js";

const mockPlan = vi.mocked(plan);
const mockReplan = vi.mocked(replan);
const mockExecuteGraph = vi.mocked(executeGraph);
const mockReflect = vi.mocked(reflect);
const mockSaveSnapshot = vi.mocked(saveSnapshot);
const mockClearSnapshot = vi.mocked(clearSnapshot);
const mockDrift = vi.mocked(checkAndRecordDrift);
const mockPrune = vi.mocked(pruneBaselines);
const mockRepairs = vi.mocked(recordToolRepairs);
const mockProvenance = vi.mocked(insertProvenance);
const mockEmitEvent = vi.mocked(getEventBus().emitEvent);
const mockAbandon = vi.mocked(abandonPlanGatesForGoals);
const mockDeclare = vi.mocked(declareGates);
const mockGateSpecs = vi.mocked(gateSpecsFromGoal);
const mockWithdraw = vi.mocked(withdrawGradeSpecsForGoals);

beforeEach(() => {
  vi.clearAllMocks();
  mockDrift.mockReturnValue({
    taskType: "zz",
    currentScore: 1,
    rollingAvg: 1,
    stdDev: 0,
    drifting: false,
  });
});

function twoGoals(second: GoalStatus): GoalGraph {
  const graph = new GoalGraph();
  graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.COMPLETED });
  graph.addGoal({ id: "g-2", description: "Goal 2", status: second });
  return graph;
}

function execResult(over: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    goalResults: {
      "g-2": {
        goalId: "g-2",
        ok: true,
        result: "done zz",
        durationMs: 1,
        toolCalls: 1,
        toolNames: ["tool_zz"],
        toolFailures: 0,
        tokenUsage: { promptTokens: 0, completionTokens: 0 },
      },
    },
    summary: { completed: 2, failed: 0, pending: 0, blocked: 0, in_progress: 0, total: 2 },
    totalToolCalls: 1,
    totalToolNames: ["tool_zz"],
    totalToolFailures: 0,
    tokenUsage: { promptTokens: 0, completionTokens: 0 },
    toolRepairs: [],
    ...over,
  };
}

/**
 * One executeGraph pass that paid `exec.tokenUsage`: like the real executor it
 * feeds that spend to the run's meter (8th argument) as its replies arrive,
 * and returns the pass's own roll-up. `during` acts on the graph first.
 */
function resolvesPaying(
  exec: ExecutionResult,
  during?: (graph: GoalGraph) => void,
): void {
  mockExecuteGraph.mockImplementationOnce(async (...args) => {
    during?.(args[0]);
    args[7]?.add(exec.tokenUsage);
    return exec;
  });
}

function reflection(over: Partial<ReflectionResult> = {}): ReflectionResult {
  return { success: true, score: 0.9, learnings: [], summary: "zz", ...over };
}

function snapshotOf(graph: GoalGraph): PrometheusSnapshot {
  return {
    taskId: "task-zz-snap",
    goalGraph: graph.toJSON(),
    goalResults: {
      "g-1": {
        goalId: "g-1",
        ok: true,
        result: "prior zz",
        durationMs: 1,
        toolCalls: 1,
        toolNames: ["tool_zz"],
        toolFailures: 0,
        tokenUsage: { promptTokens: 0, completionTokens: 0 },
      },
    },
    executionState: {
      budgetConsumed: 3,
      replanCount: 1,
      tokenUsage: {
        promptTokens: 200,
        completionTokens: 100,
        cacheReadTokens: 7,
        cacheCreationTokens: 3,
      },
      traceEvents: [{ type: "zz_prior", timestamp: 1 }],
    },
    taskDescription: "Resume zz",
    toolNames: null,
    config: null,
    exitReason: "timeout",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

function progressCalls(): Array<[unknown, unknown, unknown]> {
  return mockEmitEvent.mock.calls
    .filter((c) => c[0] === "task.progress")
    .map((c) => {
      const p = c[1] as { phase: unknown; progress: unknown; message: unknown };
      return [p.phase, p.progress, p.message];
    });
}

describe("resumed run", () => {
  it("restores graph, totals, budget and trace; interrupted goals run as pending; clears the snapshot", async () => {
    const graph = twoGoals(GoalStatus.IN_PROGRESS);
    const statusAtExecute: string[] = [];
    resolvesPaying(
      execResult({ tokenUsage: { promptTokens: 10, completionTokens: 5 } }),
      (g) => {
        statusAtExecute.push(g.getGoal("g-2").status);
        g.updateStatus("g-2", GoalStatus.COMPLETED);
      },
    );
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    const result = await orchestrate(
      "task-zz-r1",
      "Resume zz",
      undefined,
      undefined,
      snapshotOf(graph),
    );

    expect(mockPlan).not.toHaveBeenCalled();
    expect(statusAtExecute).toEqual([GoalStatus.PENDING]);
    expect(result.tokenUsage).toEqual({
      promptTokens: 211,
      completionTokens: 106,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
    });
    expect(result.iterationsUsed).toBe(3);
    expect(Object.keys(result.executionResults.goalResults).sort()).toEqual([
      "g-1",
      "g-2",
    ]);
    expect(result.trace[0]).toEqual({ type: "zz_prior", timestamp: 1 });
    expect(result.trace[1]).toMatchObject({
      type: "resumed_from_snapshot",
      taskId: "task-zz-snap",
      priorGoals: 1,
    });
    expect(progressCalls()[0]).toEqual([
      "execute",
      30,
      expect.any(String),
    ]);
    expect(mockClearSnapshot).toHaveBeenCalledTimes(1);
    expect(mockClearSnapshot).toHaveBeenCalledWith("task-zz-snap");
    expect(mockSaveSnapshot).not.toHaveBeenCalled();
  });

  it("a resumed run that exits early saves the restored replan count, budget and totals", async () => {
    const graph = twoGoals(GoalStatus.PENDING);
    resolvesPaying(
      execResult({
        goalResults: {},
        summary: { completed: 1, failed: 0, pending: 1, blocked: 0, in_progress: 0, total: 2 },
        tokenUsage: { promptTokens: 10, completionTokens: 5, cacheReadTokens: 1 },
      }),
    );
    mockReflect.mockResolvedValueOnce({
      result: reflection({ success: false, score: 0.4 }),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-zz-r2", "Resume zz", undefined, undefined, snapshotOf(graph));

    expect(mockSaveSnapshot).toHaveBeenCalledTimes(1);
    const saved = mockSaveSnapshot.mock.calls[0]![0];
    expect(saved.executionState.budgetConsumed).toBe(3);
    expect(saved.executionState.replanCount).toBe(1);
    expect(saved.executionState.tokenUsage).toEqual({
      promptTokens: 210,
      completionTokens: 105,
      cacheReadTokens: 8,
      cacheCreationTokens: 3,
    });
    expect(saved.goalResults).toHaveProperty("g-1");
    expect(mockClearSnapshot).toHaveBeenCalledWith("task-zz-snap");
  });

  it("a malformed snapshot that throws after the totals were restored carries those totals", async () => {
    const snap = snapshotOf(twoGoals(GoalStatus.PENDING));
    (snap as unknown as { goalResults: null }).goalResults = null;

    let caught: unknown;
    try {
      await orchestrate("task-zz-r3", "Resume zz", undefined, undefined, snap);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(TypeError);
    expect(mockExecuteGraph).not.toHaveBeenCalled();
    expect((caught as { planningUsage?: unknown }).planningUsage).toEqual({
      promptTokens: 200,
      completionTokens: 100,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
    });
  });
});

describe("fresh run with an early exit", () => {
  it("saves the snapshot with every field, surrenders the unfinished goals, and names the exit", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.PENDING),
      usage: { promptTokens: 100, completionTokens: 50, cacheReadTokens: 4 },
    });
    resolvesPaying(
      execResult({
        goalResults: {},
        summary: { completed: 1, failed: 0, pending: 1, blocked: 0, in_progress: 0, total: 2 },
        tokenUsage: { promptTokens: 10, completionTokens: 5, cacheCreationTokens: 2 },
      }),
    );
    mockReflect.mockResolvedValueOnce({
      result: reflection({ success: false, score: 0.4 }),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    const config = { maxReplans: 2 };

    const result = await orchestrate("task-zz-e1", "Early zz", config, ["tool_zz"]);

    expect(result.exitReason).toBe("aborted");
    expect(result.unfinishedGoals).toEqual(["g-2"]);
    expect(mockAbandon).toHaveBeenCalledWith(
      "task-zz-e1",
      ["g-2"],
      expect.stringContaining("aborted"),
    );
    expect(mockWithdraw).toHaveBeenCalledWith(
      "task-zz-e1",
      { zz: "plan" },
      ["g-2"],
      expect.stringContaining("aborted"),
    );
    expect(mockSaveSnapshot).toHaveBeenCalledTimes(1);
    const saved = mockSaveSnapshot.mock.calls[0]![0];
    expect(saved).toEqual({
      taskId: "task-zz-e1",
      goalGraph: result.goalGraph,
      goalResults: {},
      executionState: {
        budgetConsumed: 0,
        replanCount: 0,
        tokenUsage: {
          promptTokens: 110,
          completionTokens: 55,
          cacheReadTokens: 4,
          cacheCreationTokens: 2,
        },
        traceEvents: result.trace,
      },
      taskDescription: "Early zz",
      toolNames: ["tool_zz"],
      config,
      exitReason: "aborted",
      createdAt: expect.any(String),
    });
    expect(result.trace.find((e) => e.type === "snapshot_saved")).toMatchObject({
      exitReason: "aborted",
      pending: 1,
    });
    expect(mockClearSnapshot).not.toHaveBeenCalled();
  });

  it("on an early exit abandons the plan gates, then withdraws the grade specs, then saves the snapshot", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.PENDING),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult({ goalResults: {} }));
    mockReflect.mockResolvedValueOnce({
      result: reflection({ success: false, score: 0.4 }),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-zz-e3", "Early zz");

    expect(mockAbandon).toHaveBeenCalledTimes(1);
    expect(mockWithdraw).toHaveBeenCalledTimes(1);
    expect(mockSaveSnapshot).toHaveBeenCalledTimes(1);
    const abandonAt = mockAbandon.mock.invocationCallOrder[0]!;
    const withdrawAt = mockWithdraw.mock.invocationCallOrder[0]!;
    const saveAt = mockSaveSnapshot.mock.invocationCallOrder[0]!;
    expect(abandonAt).toBeLessThan(withdrawAt);
    expect(withdrawAt).toBeLessThan(saveAt);
  });

  it("a failing gate surrender and a failing snapshot save do not stop the run", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.PENDING),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult({ goalResults: {} }));
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockAbandon.mockImplementationOnce(() => {
      throw new Error("abandon zz");
    });
    mockSaveSnapshot.mockImplementationOnce(() => {
      throw new Error("save zz");
    });

    const result = await orchestrate("task-zz-e2", "Early zz");

    expect(result.exitReason).toBe("aborted");
    expect(mockWithdraw).toHaveBeenCalledTimes(1);
    expect(result.trace.some((e) => e.type === "snapshot_saved")).toBe(false);
  });
});

describe("plan gates", () => {
  it("declares every goal's runnable gates once, under source plan", async () => {
    mockGateSpecs.mockImplementation((id: string) => [{ zz: id }] as never);
    mockDeclare.mockReturnValueOnce(2);
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult());
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-zz-g1", "Gates zz");

    expect(mockDeclare).toHaveBeenCalledTimes(1);
    expect(mockDeclare).toHaveBeenCalledWith(
      "task-zz-g1",
      [{ zz: "g-1" }, { zz: "g-2" }],
      "plan",
    );
    mockGateSpecs.mockReset();
    mockGateSpecs.mockReturnValue([]);
  });

  it("a throwing declaration does not stop the run", async () => {
    mockGateSpecs.mockImplementation(() => [{ zz: 1 }] as never);
    mockDeclare.mockImplementationOnce(() => {
      throw new Error("declare zz");
    });
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult());
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-zz-g2", "Gates zz");

    expect(result.success).toBe(true);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    mockGateSpecs.mockReset();
    mockGateSpecs.mockReturnValue([]);
  });
});

describe("per-pass records", () => {
  const repairs = [{ original: "tool_zz_a", repaired: "tool_zz_b" }];
  const records = [
    {
      goalId: "g-2",
      tool_name: "tool_zz",
      url: "https://zz.invalid/a",
      query: "zz query",
      status: "verified" as const,
      snippet: "zz snippet",
    },
  ];

  it("records tool repairs and maps provenance rows for the task", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(
      execResult({ toolRepairs: repairs, provenanceRecords: records }),
    );
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-zz-p1", "Records zz");

    expect(mockRepairs).toHaveBeenCalledWith("task-zz-p1", repairs);
    expect(mockProvenance).toHaveBeenCalledWith([
      {
        task_id: "task-zz-p1",
        goal_id: "g-2",
        tool_name: "tool_zz",
        url: "https://zz.invalid/a",
        query: "zz query",
        status: "verified",
        content_hash: null,
        snippet: "zz snippet",
      },
    ]);
  });

  it("no repairs and no provenance: neither recorder is called; both throwing do not stop the run", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult({ provenanceRecords: [] }));
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    await orchestrate("task-zz-p2", "Records zz");
    expect(mockRepairs).not.toHaveBeenCalled();
    expect(mockProvenance).not.toHaveBeenCalled();

    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(
      execResult({ toolRepairs: repairs, provenanceRecords: records }),
    );
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockRepairs.mockImplementationOnce(() => {
      throw new Error("repairs zz");
    });
    mockProvenance.mockImplementationOnce(() => {
      throw new Error("provenance zz");
    });
    const result = await orchestrate("task-zz-p3", "Records zz");
    expect(result.success).toBe(true);
  });
});

describe("drift detection", () => {
  function oneRun(): void {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult());
    mockReflect.mockResolvedValueOnce({
      result: reflection({ score: 0.2 }),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
  }

  it("a bracketed task kind is the task type; a drifting score is traced; baselines are pruned", async () => {
    oneRun();
    mockDrift.mockReturnValueOnce({
      taskType: "zz-kind",
      currentScore: 0.2,
      rollingAvg: 0.8,
      stdDev: 0.1,
      drifting: true,
    });

    const result = await orchestrate("task-zz-d1", "[ZZ-Kind] Some zz work here");

    expect(mockDrift).toHaveBeenCalledWith("zz-kind", 0.2);
    expect(mockPrune).toHaveBeenCalledWith("zz-kind");
    const alert = result.trace.find((e) => e.type === "drift_alert");
    expect(alert).toMatchObject({
      taskType: "zz-kind",
      currentScore: 0.2,
      rollingAvg: 0.8,
    });
  });

  it("without a bracket the first three words, lowercased, are the task type; no alert when not drifting", async () => {
    oneRun();

    const result = await orchestrate("task-zz-d2", "Alpha  Beta Gamma delta zz");

    expect(mockDrift).toHaveBeenCalledWith("alpha beta gamma", 0.2);
    expect(mockPrune).toHaveBeenCalledWith("alpha beta gamma");
    expect(result.trace.some((e) => e.type === "drift_alert")).toBe(false);
  });

  it("a throwing drift check does not stop the run", async () => {
    oneRun();
    mockDrift.mockImplementationOnce(() => {
      throw new Error("drift zz");
    });

    const result = await orchestrate("task-zz-d3", "Drift zz");

    expect(result.reflection.score).toBe(0.2);
    expect(mockPrune).not.toHaveBeenCalled();
  });
});

describe("a deferred soft vote, then a fired replan", () => {
  it("records the exact trace and progress sequence", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    const failing = execResult({
      summary: { completed: 1, failed: 0, pending: 0, blocked: 1, in_progress: 0, total: 2 },
      totalToolCalls: 5,
      totalToolFailures: 4,
    });
    mockExecuteGraph.mockResolvedValueOnce(failing);
    mockExecuteGraph.mockResolvedValueOnce(failing);
    mockReplan.mockResolvedValueOnce({
      graph: twoGoals(GoalStatus.COMPLETED),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(execResult({ totalToolCalls: 3 }));
    mockReflect.mockResolvedValueOnce({
      result: reflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-zz-k1", "Replan zz");

    expect(result.trace.map((e) => e.type)).toEqual([
      "phase_start",
      "phase_end",
      "phase_start",
      "phase_end",
      "replan_deferred",
      "phase_start",
      "phase_end",
      "replan",
      "phase_start",
      "phase_end",
      "replan_deferred",
      "phase_start",
      "phase_end",
    ]);
    const deferred = result.trace.filter((e) => e.type === "replan_deferred");
    expect(deferred[0]).toMatchObject({ votes: 1, workRemains: true });
    expect(deferred[1]).toMatchObject({ votes: 1, workRemains: false });
    expect(typeof deferred[0]!.reason).toBe("string");
    expect(result.trace.find((e) => e.type === "replan")).toMatchObject({
      reason: deferred[0]!.reason,
      severity: "soft",
      attempt: 1,
    });
    expect(result.trace[1]).toMatchObject({ phase: "plan", goalCount: 2 });
    expect(result.trace[3]).toMatchObject({
      phase: "execute",
      summary: { completed: 2, total: 2 },
    });
    expect(result.trace[12]).toMatchObject({
      phase: "reflect",
      success: true,
      score: 0.9,
    });

    const progress = progressCalls();
    expect(progress.map((p) => [p[0], p[1]])).toEqual([
      ["plan", 10],
      ["plan", 25],
      ["execute", 30],
      ["execute", 70],
      ["execute", 30],
      ["execute", 70],
      ["plan", 30],
      ["execute", 30],
      ["execute", 70],
      ["reflect", 85],
      ["reflect", 100],
    ]);
    expect(progress[3]![2]).toBe("2/2 — Goal 2");
    expect(String(progress[6]![2])).toContain("(1/3)");
    expect(String(progress[6]![2])).toContain(String(deferred[0]!.reason));
    expect(result.success).toBe(true);
  });
});
