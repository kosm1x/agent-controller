/**
 * Orchestrator integration test — mock planner, executor, reflector.
 * Tests the plan→execute→reflect flow, replan triggers, event emission.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GoalStatus } from "./types.js";
import type { ExecutionResult, ReflectionResult } from "./types.js";
import { GoalGraph } from "./goal-graph.js";

// Mock all dependencies
vi.mock("./planner.js", () => ({
  plan: vi.fn(),
  replan: vi.fn(),
}));

vi.mock("./executor.js", () => ({
  executeGraph: vi.fn(),
}));

vi.mock("./reflector.js", () => ({
  reflect: vi.fn(),
}));

vi.mock("./snapshot.js", () => ({
  saveSnapshot: vi.fn(),
  clearSnapshot: vi.fn(),
}));

vi.mock("../lib/event-bus.js", () => {
  // The orchestrator must emit through the PersistentEventBus door
  // (`emitEvent`) — `subscribe()` handlers never see the EventEmitter
  // facade's `emit` (qa R2 #1, 2026-09-03).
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

// V9 W1: the real spec lifecycle, pinned to grader=shadow so the in-memory
// registry shows what the orchestrator registered / withdrew (no DB, no
// grader call; trace writes fail closed inside emitTraceEvent).
vi.mock("../lib/v8-4/grade-specs.js", async () => {
  const actual = await vi.importActual<
    typeof import("../lib/v8-4/grade-specs.js")
  >("../lib/v8-4/grade-specs.js");
  const env = { TASK_GATES_GRADER: "shadow" } as NodeJS.ProcessEnv;
  return {
    ...actual,
    syncGradeSpecs: vi.fn(
      (...a: Parameters<typeof actual.syncGradeSpecs>) =>
        actual.syncGradeSpecs(a[0], a[1], a[2], a[3], { ...a[4], env }),
    ),
    withdrawGradeSpecsForGoals: vi.fn(
      (...a: Parameters<typeof actual.withdrawGradeSpecsForGoals>) =>
        actual.withdrawGradeSpecsForGoals(a[0], a[1], a[2], a[3], {
          ...a[4],
          env,
        }),
    ),
  };
});

import { orchestrate } from "./orchestrator.js";
import {
  _peekShadowGradeSpecs,
  _resetShadowGradeSpecs,
  syncGradeSpecs,
  withdrawGradeSpecsForGoals,
} from "../lib/v8-4/grade-specs.js";
import { plan, replan } from "./planner.js";
import { executeGraph } from "./executor.js";
import { reflect } from "./reflector.js";
import { getEventBus, eventBus } from "../lib/event-bus.js";
import { abandonPlanGatesForGoals, syncPlanGates } from "../lib/v8-4/gates.js";
import type { IterationBudget } from "./budget.js";
import { SpendMeter } from "./spend.js";

const mockPlan = vi.mocked(plan);
const mockReplan = vi.mocked(replan);
const mockExecuteGraph = vi.mocked(executeGraph);
const mockReflect = vi.mocked(reflect);
const mockEmitEvent = vi.mocked(getEventBus().emitEvent);
const mockFacadeEmit = vi.mocked(eventBus.emit);
const mockAbandonPlanGates = vi.mocked(abandonPlanGatesForGoals);
const mockSyncGradeSpecs = vi.mocked(syncGradeSpecs);
const mockWithdrawGradeSpecs = vi.mocked(withdrawGradeSpecsForGoals);

beforeEach(() => {
  vi.clearAllMocks();
  _resetShadowGradeSpecs();
});

function makeGraph(): GoalGraph {
  const graph = new GoalGraph();
  graph.addGoal({
    id: "g-1",
    description: "Goal 1",
    status: GoalStatus.COMPLETED,
  });
  graph.addGoal({
    id: "g-2",
    description: "Goal 2",
    status: GoalStatus.COMPLETED,
  });
  return graph;
}

function makeExecResult(): ExecutionResult {
  return {
    goalResults: {
      "g-1": {
        goalId: "g-1",
        ok: true,
        result: "done",
        durationMs: 100,
        toolCalls: 2,
        toolNames: ["web_search", "gmail_send"],
        toolFailures: 0,
        tokenUsage: { promptTokens: 0, completionTokens: 0 },
      },
      "g-2": {
        goalId: "g-2",
        ok: true,
        result: "done",
        durationMs: 100,
        toolCalls: 1,
        toolNames: ["file_read"],
        toolFailures: 0,
        tokenUsage: { promptTokens: 0, completionTokens: 0 },
      },
    },
    summary: {
      completed: 2,
      failed: 0,
      pending: 0,
      blocked: 0,
      in_progress: 0,
      total: 2,
    },
    totalToolCalls: 3,
    totalToolNames: ["web_search", "gmail_send", "file_read"],
    totalToolFailures: 0,
    tokenUsage: { promptTokens: 0, completionTokens: 0 },
    toolRepairs: [],
  };
}

/**
 * One executeGraph pass that paid `exec.tokenUsage`: like the real executor it
 * feeds that spend to the run's meter (8th argument) as its replies arrive,
 * and returns the pass's own roll-up.
 */
function resolvesPaying(exec: ExecutionResult): void {
  mockExecuteGraph.mockImplementationOnce(async (...args) => {
    args[7]?.add(exec.tokenUsage);
    return exec;
  });
}

function makeReflection(): ReflectionResult {
  return {
    success: true,
    score: 1.0,
    learnings: ["All goals completed"],
    summary: "Perfect execution",
  };
}

describe("orchestrate", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("should run plan→execute→reflect successfully", async () => {
    const graph = makeGraph();
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 200, completionTokens: 100 },
    });

    const result = await orchestrate("task-1", "Test task");

    expect(result.success).toBe(true);
    expect(result.completedWithConcerns).toBe(false);
    expect(result.reflection.score).toBe(1.0);
    expect(result.reflection.summary).toBe("Perfect execution");
    expect(result.goalGraph.goals).toHaveProperty("g-1");
    expect(result.goalGraph.goals).toHaveProperty("g-2");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(result.traceId).toBeDefined();
    expect(result.tokenUsage.promptTokens).toBe(300); // 100 plan + 200 reflect
    expect(result.tokenUsage.completionTokens).toBe(150); // 50 plan + 100 reflect

    // Verify phase ordering
    expect(mockPlan).toHaveBeenCalledTimes(1);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(mockReflect).toHaveBeenCalledTimes(1);
  });

  // Queue 3p readout 2026-10-23: the goal legs' SDK trace (tool.called rows)
  // carries the task id and the dispatcher's run id.
  it.each([
    [{ runId: "r-1" }, { taskId: "t-1", runId: "r-1" }],
    [undefined, { taskId: "t-1", runId: undefined }],
  ])(
    "executeGraph receives trace from the task id and config.runId (config %j)",
    async (config, expected) => {
      mockPlan.mockResolvedValueOnce({
        graph: makeGraph(),
        usage: { promptTokens: 0, completionTokens: 0 },
      });
      mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
      mockReflect.mockResolvedValueOnce({
        result: makeReflection(),
        usage: { promptTokens: 0, completionTokens: 0 },
      });

      await orchestrate("t-1", "Test task", config);

      expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
      expect(mockExecuteGraph.mock.calls[0]).toHaveLength(10);
      expect(mockExecuteGraph.mock.calls[0][9]).toBeInstanceOf(Function);
      expect(mockExecuteGraph.mock.calls[0][8]).toBeUndefined();
      expect(mockExecuteGraph.mock.calls[0][6]).toStrictEqual(expected);
      // The run's meter, fed by the goals as their replies arrive.
      expect(mockExecuteGraph.mock.calls[0][7]).toBeInstanceOf(SpendMeter);
    },
  );

  it("V9 W1: registers each goal's PROSE criteria (runnable plan-gate criteria excluded) as grade specs, once, with the task text", async () => {
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
      completionCriteria: ["prose a", "runnable b"],
      metadata: { gates: [{ criterion: "runnable b", check: "npm test" }] },
    });
    graph.addGoal({
      id: "g-2",
      description: "Goal 2",
      status: GoalStatus.COMPLETED,
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 1, completionTokens: 1 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 1, completionTokens: 1 },
    });

    await orchestrate("task-grade", "Compare the providers end to end");

    expect(mockSyncGradeSpecs).toHaveBeenCalledTimes(1);
    expect(mockSyncGradeSpecs.mock.calls[0]![0]).toBe("task-grade");
    expect(mockSyncGradeSpecs.mock.calls[0]![3]).toBe(
      "Compare the providers end to end",
    );
    expect(_peekShadowGradeSpecs("task-grade")).toEqual([
      { id: "GR-g-1.1", criterion: "prose a", origin: "prose" },
    ]);
    expect(mockWithdrawGradeSpecs).not.toHaveBeenCalled();
  });

  it("V9 W1 (R1 W5): a replan withdraws the specs of removed / rewritten goals and registers new goals' criteria under fresh ids", async () => {
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
      completionCriteria: ["keep me", "drop me"],
    });
    graph.addGoal({
      id: "g-2",
      description: "Analyze all 14 slides",
      status: GoalStatus.FAILED,
      completionCriteria: ["old goal criterion"],
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    const exec = makeExecResult();
    exec.goalResults["g-2"] = {
      ...exec.goalResults["g-2"]!,
      ok: false,
      error: "Goal g-2 timed out after 120000ms",
    };
    exec.summary = { ...exec.summary, completed: 1, failed: 1 };
    mockExecuteGraph.mockResolvedValueOnce(exec);

    const replanGraph = new GoalGraph();
    replanGraph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
      completionCriteria: ["keep me", "new criterion"],
    });
    replanGraph.addGoal({
      id: "g-3",
      description: "Split batch",
      status: GoalStatus.COMPLETED,
      completionCriteria: ["fresh goal criterion"],
    });
    mockReplan.mockResolvedValueOnce({
      graph: replanGraph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-grade-replan", "Analyze each slide in the deck");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockSyncGradeSpecs).toHaveBeenCalledTimes(2);
    // Same plan state across the initial sync and the replan sync.
    expect(mockSyncGradeSpecs.mock.calls[1]![1]).toBe(
      mockSyncGradeSpecs.mock.calls[0]![1],
    );
    expect(mockSyncGradeSpecs.mock.calls[1]![4]?.reason).toMatch(
      /removed or rewritten by replan 1/,
    );
    // kept: GR-g-1.1; withdrawn: GR-g-1.2 (drop me), GR-g-2.1 (goal gone);
    // new: GR-g-1.3 (ids are never reused), GR-g-3.1.
    expect(_peekShadowGradeSpecs("task-grade-replan")).toEqual([
      { id: "GR-g-1.1", criterion: "keep me", origin: "prose" },
      { id: "GR-g-1.3", criterion: "new criterion", origin: "prose" },
      { id: "GR-g-3.1", criterion: "fresh goal criterion", origin: "prose" },
    ]);
  });

  it("a replan syncs the plan gates once, with the goals of the old and of the new graph", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "One", status: GoalStatus.COMPLETED });
    graph.addGoal({ id: "g-2", description: "Two", status: GoalStatus.FAILED });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    const exec = makeExecResult();
    exec.goalResults["g-2"] = {
      ...exec.goalResults["g-2"]!,
      ok: false,
      error: "Goal g-2 timed out after 120000ms",
    };
    exec.summary = { ...exec.summary, completed: 1, failed: 1 };
    mockExecuteGraph.mockResolvedValueOnce(exec);
    const replanGraph = new GoalGraph();
    replanGraph.addGoal({ id: "g-3", description: "Three", status: GoalStatus.COMPLETED });
    mockReplan.mockResolvedValueOnce({
      graph: replanGraph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-plan-gates-replan", "Analyze each slide in the deck");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    const calls = vi
      .mocked(syncPlanGates)
      .mock.calls.filter((c) => c[0] === "task-plan-gates-replan");
    expect(calls).toHaveLength(1);
    const [, oldGoals, newGoals] = calls[0]!;
    // The literal status is what the sync compares with.
    expect(oldGoals.map((g) => [g.id, g.status])).toEqual([
      ["g-1", "completed"],
      ["g-2", "failed"],
    ]);
    expect(newGoals.map((g) => g.id)).toEqual(["g-3"]);
  });

  /** Queues a plan and its replans, one graph per pass; every pass but the last times out on g-2. */
  const queuePasses = (graphs: GoalGraph[]) => {
    const usage = { promptTokens: 0, completionTokens: 0 };
    graphs.forEach((graph, i) => {
      (i === 0 ? mockPlan : mockReplan).mockResolvedValueOnce({ graph, usage });
      const exec = makeExecResult();
      if (i < graphs.length - 1) {
        exec.goalResults["g-2"] = {
          ...exec.goalResults["g-2"]!,
          ok: false,
          error: "Goal g-2 timed out after 120000ms",
        };
        exec.summary = { ...exec.summary, completed: 1, failed: 1 };
      }
      mockExecuteGraph.mockResolvedValueOnce(exec);
    });
    mockReflect.mockResolvedValueOnce({ result: makeReflection(), usage });
  };
  const graphOf = (...goals: [string, GoalStatus][]) => {
    const graph = new GoalGraph();
    for (const [id, status] of goals) graph.addGoal({ id, description: id, status });
    return graph;
  };

  it("a step completed in the first graph is handed to the second replan's sync as finished, whatever the middle graph says", async () => {
    queuePasses([
      graphOf(["g-1", GoalStatus.COMPLETED], ["g-2", GoalStatus.FAILED]),
      graphOf(["g-1", GoalStatus.PENDING], ["g-2", GoalStatus.FAILED]),
      graphOf(["g-3", GoalStatus.COMPLETED]),
    ]);

    await orchestrate("task-plan-gates-twice", "Analyze each slide in the deck");

    expect(mockReplan).toHaveBeenCalledTimes(2);
    const calls = vi
      .mocked(syncPlanGates)
      .mock.calls.filter((c) => c[0] === "task-plan-gates-twice");
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].map((g) => [g.id, g.status])).toEqual([
      ["g-1", "pending"],
      ["g-2", "failed"],
      ["g-1", "completed"],
    ]);
  });

  it("a plan-gate sync that throws does not end the run: the grade specs are still synced and the run succeeds", async () => {
    vi.mocked(syncPlanGates).mockImplementationOnce(() => {
      throw new Error("ledger unavailable");
    });
    queuePasses([
      graphOf(["g-1", GoalStatus.COMPLETED], ["g-2", GoalStatus.FAILED]),
      graphOf(["g-3", GoalStatus.COMPLETED]),
    ]);

    const result = await orchestrate(
      "task-plan-gates-throw",
      "Analyze each slide in the deck",
    );

    expect(vi.mocked(syncPlanGates).mock.results.at(-1)?.type).toBe("throw");
    expect(mockSyncGradeSpecs).toHaveBeenCalledTimes(2);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(result.exitReason).toBeUndefined();
  });

  it("flags completedWithConcerns when all goals completed but reflection graded below the gate", async () => {
    // Task e6f3dfa0 shape (2026-07-27): execution 3/3 completed, best-effort
    // discount pushed the score under 0.8 → success=false. The runner uses
    // this flag to promote to DONE_WITH_CONCERNS instead of failing.
    const graph = makeGraph(); // both goals COMPLETED
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: {
        ...makeReflection(),
        success: false,
        score: 0.63,
        summary: "Best-effort on g-2",
      },
      usage: { promptTokens: 200, completionTokens: 100 },
    });

    const result = await orchestrate("task-graded-down", "Test task");

    expect(result.success).toBe(false);
    expect(result.completedWithConcerns).toBe(true);
    expect(result.exitReason).toBeUndefined();
  });

  it("flags completedWithConcerns on an early exit when every FINISHED goal completed — timeout/budget shape (task cbc9e3fa, 2026-09-03)", async () => {
    // 2 goals done, 1 still in progress when the orchestrator ran out of
    // budget; nothing failed. The deliverable exists (provenance + readback
    // MET on the real task) — it must be promoted, and the exit must be
    // named so the runner never reports an empty error.
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
      completionCriteria: ["finished prose"],
    });
    graph.addGoal({
      id: "g-2",
      description: "Goal 2",
      status: GoalStatus.COMPLETED,
    });
    graph.addGoal({
      id: "g-3",
      description: "Goal 3",
      status: GoalStatus.IN_PROGRESS,
      dependsOn: ["g-2"],
      completionCriteria: ["never-run prose"],
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    // The executor drains the iteration budget — that is what makes the
    // label "budget_exhausted" true (a mocked pass that consumed nothing
    // would be "aborted").
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      const budget = args[2] as IterationBudget;
      while (budget.consume()) {
        /* drain */
      }
      return makeExecResult();
    });
    mockReflect.mockResolvedValueOnce({
      result: {
        ...makeReflection(),
        success: false,
        score: 0.0,
        summary: "timed out",
      },
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate(
      "task-early-exit",
      "Compare the providers end to end",
    );

    expect(result.success).toBe(false);
    expect(result.completedWithConcerns).toBe(true);
    expect(result.exitReason).toBe("budget_exhausted");
    expect(result.unfinishedGoals).toEqual(["g-3"]);
    // The plan gates of the goal that never ran are surrendered, so neither
    // the child's own ledger nor the parent's re-verify can fail them.
    expect(mockAbandonPlanGates).toHaveBeenCalledWith(
      "task-early-exit",
      ["g-3"],
      expect.stringContaining("budget_exhausted"),
    );    // V9 W1 (R1 W4): the same goal's grade specs are withdrawn with the
    // exit reason; the finished goal's stay registered.
    expect(mockWithdrawGradeSpecs).toHaveBeenCalledWith(
      "task-early-exit",
      mockSyncGradeSpecs.mock.calls[0]![1],
      ["g-3"],
      expect.stringContaining("goal unfinished — orchestrator budget_exhausted"),
    );
    expect(_peekShadowGradeSpecs("task-early-exit")).toEqual([
      { id: "GR-g-1.1", criterion: "finished prose", origin: "prose" },
    ]);
  });

  it("does NOT flag completedWithConcerns on an early exit when a goal FAILED (guards the failed === 0 clause)", async () => {
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
    });
    graph.addGoal({
      id: "g-2",
      description: "Goal 2",
      status: GoalStatus.FAILED,
    });
    graph.addGoal({
      id: "g-3",
      description: "Goal 3",
      status: GoalStatus.PENDING,
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: {
        ...makeReflection(),
        success: false,
        score: 0.2,
        summary: "g-2 failed",
      },
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-early-exit-failed", "Test task");

    expect(result.completedWithConcerns).toBe(false);
    // Nothing consumed the budget and no timeout fired: the loop left for
    // another reason — labelled "aborted", never a fake budget event.
    expect(result.exitReason).toBe("aborted");
    expect(result.unfinishedGoals).toEqual(["g-3"]);
  });

  it("does NOT promote an early exit below the completion floor — 1 of 4 goals is not a deliverable (qa R2 #3)", async () => {
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
    });
    for (const id of ["g-2", "g-3", "g-4"]) {
      graph.addGoal({
        id,
        description: id,
        status: GoalStatus.PENDING,
        dependsOn: ["g-1"],
      });
    }
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: { ...makeReflection(), success: false, score: 0.1 },
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-early-exit-floor", "Test task");

    expect(result.completedWithConcerns).toBe(false);
    expect(result.exitReason).toBe("aborted");
    expect(result.unfinishedGoals).toEqual(["g-2", "g-3", "g-4"]);
  });

  it("does NOT flag completedWithConcerns when a goal actually failed (qa-audit W4 mutation hole)", async () => {
    // The `completed === total` clause is the ONLY guard preventing
    // promotion of a genuinely failed graph — this test kills the mutation
    // that drops it.
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
    });
    graph.addGoal({
      id: "g-2",
      description: "Goal 2",
      status: GoalStatus.FAILED,
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: {
        ...makeReflection(),
        success: false,
        score: 0.4,
        summary: "g-2 failed",
      },
      usage: { promptTokens: 200, completionTokens: 100 },
    });

    const result = await orchestrate("task-real-failure", "Test task");

    expect(result.success).toBe(false);
    expect(result.completedWithConcerns).toBe(false);
  });

  it("should emit progress events", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-2", "Test task");

    // Should have emitted multiple progress events — through emitEvent (the
    // door the stuck-watchdog liveness subscriber listens on), never the
    // EventEmitter facade.
    const progressCalls = mockEmitEvent.mock.calls.filter(
      (call) => call[0] === "task.progress",
    );
    expect(progressCalls.length).toBeGreaterThanOrEqual(4); // plan start/end, execute start/end, reflect
    expect(progressCalls[0]![1]).toMatchObject({
      task_id: "task-2",
      agent_id: "heavy",
    });
    expect(mockFacadeEmit).not.toHaveBeenCalled();
  });

  it("should throw when planning fails", async () => {
    mockPlan.mockRejectedValueOnce(new Error("LLM unreachable"));

    await expect(orchestrate("task-3", "Failing task")).rejects.toThrow(
      "Planning failed",
    );
  });

  // v7.6 Spine 1 G8 — the "Planning failed: ${err.message}" wrapper at
  // orchestrator.ts:129 inherits user-visibility from the underlying error
  // message. Regression guard: even when planner throws an
  // LLMJsonParseError carrying a raw LLM sentinel in `.rawSample`, the
  // wrapper's user-facing message MUST NOT contain that sentinel.
  // (router.ts:2321 sends `data.error` to the user verbatim for background
  // agents; rituals/dynamic.ts:574 broadcasts to all users.)
  it("Planning failed wrapper does NOT leak raw LLM content (Spine 1 G8)", async () => {
    const sentinel = "PLANNER-RAW-LEAK-SENTINEL-1234";
    // Import the typed error inside the test so test parity with planner
    // is explicit (no transitive dependence on planner's import).
    const { LLMJsonParseError } = await import("./types.js");
    const parseErr = new LLMJsonParseError({
      stage: "no-object",
      rawSample: `random LLM prose with ${sentinel} inline`,
    });
    // Phase 4.3: an unparseable-JSON rejection is retried once, so queue it
    // twice to reach the wrapper (the leak surface under test).
    mockPlan.mockRejectedValueOnce(parseErr);
    mockPlan.mockRejectedValueOnce(parseErr);

    let caught: unknown = null;
    try {
      await orchestrate("task-leak", "Failing task");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    const err = caught as Error;
    expect(err.message).toContain("Planning failed");
    expect(err.message).not.toContain(sentinel);
  });

  // Phase 4.3 (usability plan): a malformed planning response is stochastic —
  // retry exactly once before failing the task.
  it("retries planning ONCE on unparseable JSON and succeeds on the second attempt", async () => {
    const { LLMJsonParseError } = await import("./types.js");
    mockPlan.mockRejectedValueOnce(
      new LLMJsonParseError({ stage: "no-object", rawSample: "garbage" }),
    );
    mockPlan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 200, completionTokens: 100 },
    });

    const result = await orchestrate("task-retry-ok", "Test task");
    expect(result.success).toBe(true);
    expect(mockPlan).toHaveBeenCalledTimes(2);
  });

  it("a second unparseable response fails the task — exactly 2 attempts, never 3", async () => {
    const { LLMJsonParseError } = await import("./types.js");
    const parseErr = () =>
      new LLMJsonParseError({ stage: "no-object", rawSample: "garbage" });
    mockPlan.mockRejectedValueOnce(parseErr());
    mockPlan.mockRejectedValueOnce(parseErr());

    await expect(orchestrate("task-retry-fail", "Test task")).rejects.toThrow(
      "Planning failed",
    );
    expect(mockPlan).toHaveBeenCalledTimes(2);
  });

  it("a non-parse planning error does NOT retry", async () => {
    mockPlan.mockRejectedValueOnce(new Error("LLM unreachable"));
    await expect(orchestrate("task-no-retry", "Test task")).rejects.toThrow(
      "Planning failed",
    );
    expect(mockPlan).toHaveBeenCalledTimes(1);
  });

  it("should trigger replan when tool failure rate exceeds threshold for 2 consecutive passes (k=2)", async () => {
    const graph = makeGraph();
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    // High failure rate execution with work remaining (blocked=1) so the
    // k=2 stability rule defers rather than exiting immediately.
    const highFailExec: ExecutionResult = {
      goalResults: {
        "g-1": {
          goalId: "g-1",
          ok: true,
          result: "done",
          durationMs: 100,
          toolCalls: 5,
          toolNames: Array(5).fill("web_search"),
          toolFailures: 4,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        },
      },
      summary: {
        completed: 1,
        failed: 0,
        pending: 0,
        blocked: 1,
        in_progress: 0,
        total: 2,
      },
      totalToolCalls: 5,
      totalToolNames: Array(5).fill("web_search"),
      totalToolFailures: 4,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };
    // Pass 1 (soft vote, deferred), Pass 2 (soft vote, replan fires)
    mockExecuteGraph.mockResolvedValueOnce(highFailExec);
    mockExecuteGraph.mockResolvedValueOnce(highFailExec);

    const replanGraph = makeGraph();
    mockReplan.mockResolvedValueOnce({
      graph: replanGraph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    // Pass 3 (post-replan): clean
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-4", "Replanning task");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    // 3+ executions: the k=2 rule added at least one extra pass before the
    // replan fired. Exact count depends on cumulative trace behavior
    // across the replan boundary (trace failures persist, so the post-
    // replan pass may also vote soft).
    expect(mockExecuteGraph.mock.calls.length).toBeGreaterThanOrEqual(3);
    // Queue 3p readout 2026-10-23: every pass, the deferred second one and
    // the post-replan ones included, carries the goal legs' trace.
    for (const call of mockExecuteGraph.mock.calls) {
      expect(call[6]).toStrictEqual({ taskId: "task-4", runId: undefined });
    }
    expect(result.success).toBe(true);
    // Verify the k=2 defer fired at least once
    const deferEvents = result.trace.filter(
      (e) => e.type === "replan_deferred",
    );
    expect(deferEvents.length).toBeGreaterThanOrEqual(1);
  });

  it("fires a hard replan carrying the timeout when a goal timed out (qa-audit C1, 2026-07-27)", async () => {
    // The replanner's "goal TIMED OUT → split" rule only fires if the replan
    // reason carries the timeout — the generic blocked-goals reason hides it.
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
    });
    graph.addGoal({
      id: "g-2",
      description: "Analyze all 14 slides",
      status: GoalStatus.FAILED,
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const timeoutExec: ExecutionResult = {
      goalResults: {
        "g-1": {
          goalId: "g-1",
          ok: true,
          result: "done",
          durationMs: 100,
          toolCalls: 2,
          toolNames: ["pdf_read"],
          toolFailures: 0,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        },
        "g-2": {
          goalId: "g-2",
          ok: false,
          error: "Goal g-2 timed out after 120000ms",
          durationMs: 360000,
          toolCalls: 15,
          toolNames: ["web_read"],
          toolFailures: 0,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        },
      },
      summary: {
        completed: 1,
        failed: 1,
        pending: 0,
        blocked: 0,
        in_progress: 0,
        total: 2,
      },
      totalToolCalls: 17,
      totalToolNames: ["pdf_read", "web_read"],
      totalToolFailures: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };
    mockExecuteGraph.mockResolvedValueOnce(timeoutExec);

    // Replan returns an all-completed graph → next pass votes nothing → exit.
    const replanGraph = makeGraph();
    mockReplan.mockResolvedValueOnce({
      graph: replanGraph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-timeout-split", "Analyze each slide");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    const reason = mockReplan.mock.calls[0][2];
    expect(reason).toMatch(/timed out after 120000ms/);
    expect(reason).toMatch(/split it into smaller batch goals/);
  });

  it("should NOT replan on a single-pass soft vote when no work remains", async () => {
    // k=2 + no remaining work => the deferred vote is dropped and
    // execution exits cleanly. This is the key anti-thrash behavior:
    // transient metric blips on a finishing task don't trigger replans.
    const graph = makeGraph();
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const blipExec: ExecutionResult = {
      goalResults: {},
      summary: {
        completed: 2,
        failed: 0,
        pending: 0,
        blocked: 0,
        in_progress: 0,
        total: 2,
      },
      totalToolCalls: 4,
      totalToolNames: ["x", "x", "x", "x"],
      totalToolFailures: 3, // 75% failure rate — would trigger replan
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };
    mockExecuteGraph.mockResolvedValueOnce(blipExec);
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-k2-nowork", "Finished task");

    expect(mockReplan).not.toHaveBeenCalled();
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });

  it("should respect maxReplans config", async () => {
    const graph = makeGraph();
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const highFailExec: ExecutionResult = {
      goalResults: {},
      summary: {
        completed: 0,
        failed: 0,
        pending: 0,
        blocked: 1,
        in_progress: 0,
        total: 2,
      },
      totalToolCalls: 10,
      totalToolNames: [],
      totalToolFailures: 8,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };

    // All executions fail with high failure rate
    mockExecuteGraph.mockResolvedValue(highFailExec);
    mockReplan.mockResolvedValue({
      graph: makeGraph(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-5", "Many replans", { maxReplans: 2 });

    // Should replan at most 2 times
    expect(mockReplan.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("should trigger replan when tool-call-per-goal ratio exceeds threshold for 2 consecutive passes (k=2)", async () => {
    const graph = makeGraph();
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    // Execution with 21 calls for 2 goals per pass → ratio 10.5 > 10.0
    // threshold on pass 1 (soft vote, deferred), and 21.0 cumulative on
    // pass 2 (soft vote, triggers replan). Work remains (pending=1).
    const loopyExec: ExecutionResult = {
      goalResults: {
        "g-1": {
          goalId: "g-1",
          ok: true,
          result: "done",
          durationMs: 5000,
          toolCalls: 21,
          toolNames: Array(21).fill("web_search"),
          toolFailures: 0,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        },
      },
      summary: {
        completed: 1,
        failed: 0,
        pending: 1,
        blocked: 0,
        in_progress: 0,
        total: 2,
      },
      totalToolCalls: 21,
      totalToolNames: Array(21).fill("web_search"),
      totalToolFailures: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };
    mockExecuteGraph.mockResolvedValueOnce(loopyExec);
    mockExecuteGraph.mockResolvedValueOnce(loopyExec);

    mockReplan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-convergence", "Looping task", {
      maxReplans: 1,
    });

    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
  });

  it("should not trigger convergence replan when ratio is below threshold", async () => {
    const graph = makeGraph();
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    // 3 tool calls for 2 goals (ratio 1.5) — well below threshold
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    await orchestrate("task-no-convergence", "Normal task");

    expect(mockReplan).not.toHaveBeenCalled();
  });

  it("should replan immediately on hard-stop signal (blocked goals, no k=2 defer)", async () => {
    // Hard votes (all goals blocked with no ready alternatives) are NOT
    // gated by k=2 because another execution pass has nothing to run.
    // getBlocked() only flags goals with failed dependencies, so construct
    // a parent→child graph where parent failed.
    const graph = new GoalGraph();
    graph.addGoal({
      id: "parent",
      description: "Parent",
      status: GoalStatus.FAILED,
    });
    graph.addGoal({
      id: "child",
      description: "Child",
      status: GoalStatus.PENDING,
      dependsOn: ["parent"],
    });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const deadlockExec: ExecutionResult = {
      goalResults: {},
      summary: {
        completed: 0,
        failed: 0,
        pending: 0,
        blocked: 2,
        in_progress: 0,
        total: 2,
      },
      totalToolCalls: 0,
      totalToolNames: [],
      totalToolFailures: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
      toolRepairs: [],
    };
    mockExecuteGraph.mockResolvedValueOnce(deadlockExec);

    mockReplan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-hard-stop", "Deadlocked task");

    // Replan fires on the FIRST pass because the vote is hard severity.
    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(2); // no k=2 defer
    const replanEvents = result.trace.filter((e) => e.type === "replan");
    expect(replanEvents.length).toBe(1);
    expect(replanEvents[0]).toMatchObject({ severity: "hard" });
  });

  it("should collect trace events", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-6", "Traced task");

    expect(result.trace.length).toBeGreaterThan(0);
    const types = result.trace.map((e) => e.type);
    expect(types).toContain("phase_start");
    expect(types).toContain("phase_end");
  });

  it("resumes from snapshot — skips plan phase", async () => {
    const graph = makeGraph();
    // Only g-1 completed in snapshot, g-2 still pending
    graph.updateStatus("g-2", GoalStatus.PENDING);

    const snapshot = {
      taskId: "task-resume",
      goalGraph: graph.toJSON(),
      goalResults: {
        "g-1": {
          goalId: "g-1",
          ok: true,
          result: "done",
          durationMs: 100,
          toolCalls: 1,
          toolNames: ["shell"],
          toolFailures: 0,
          tokenUsage: { promptTokens: 50, completionTokens: 20 },
        },
      },
      executionState: {
        budgetConsumed: 3,
        replanCount: 0,
        tokenUsage: { promptTokens: 200, completionTokens: 100 },
        traceEvents: [],
      },
      taskDescription: "Resume test",
      toolNames: null,
      config: null,
      exitReason: "timeout" as const,
      createdAt: new Date().toISOString(),
    };

    // executeGraph should receive the graph with g-1 COMPLETED, g-2 PENDING
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate(
      "task-resume",
      "Resume test",
      undefined,
      undefined,
      snapshot,
    );

    // plan() should NOT be called (skipped for resume)
    expect(mockPlan).not.toHaveBeenCalled();
    // executeGraph and reflect should still be called
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    // Trace should include resumed_from_snapshot event
    const traceTypes = result.trace.map((e) => e.type);
    expect(traceTypes).toContain("resumed_from_snapshot");
    // The snapshot's totals are the baseline (this pass and reflect paid nothing).
    expect(result.tokenUsage).toEqual({ promptTokens: 200, completionTokens: 100 });
  });

  it("does not save snapshot on normal completion", async () => {
    const graph = makeGraph(); // all completed
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-normal", "Normal completion");

    expect(result.success).toBe(true);
    // No snapshot_saved event in trace
    const traceTypes = result.trace.map((e) => e.type);
    expect(traceTypes).not.toContain("snapshot_saved");
  });

  it("saves snapshot when goals remain pending after execution", async () => {
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal 1",
      status: GoalStatus.COMPLETED,
    });
    graph.addGoal({
      id: "g-2",
      description: "Goal 2",
      status: GoalStatus.PENDING,
      dependsOn: ["g-1"],
    });

    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 100, completionTokens: 50 },
    });

    // executeGraph returns without completing g-2 (budget exhausted)
    const partialResult = makeExecResult();
    partialResult.summary = {
      completed: 1,
      failed: 0,
      pending: 1,
      blocked: 0,
      in_progress: 0,
      total: 2,
    };
    delete (partialResult.goalResults as Record<string, unknown>)["g-2"];
    mockExecuteGraph.mockResolvedValueOnce(partialResult);
    mockReflect.mockResolvedValueOnce({
      result: { ...makeReflection(), success: false, score: 0.5 },
      usage: { promptTokens: 0, completionTokens: 0 },
    });

    const result = await orchestrate("task-partial", "Partial task");

    // snapshot_saved should appear in trace (g-2 still pending)
    const traceTypes = result.trace.map((e) => e.type);
    expect(traceTypes).toContain("snapshot_saved");
  });
});

describe("orchestrate books a paid planning reply that did not parse, once", () => {
  // As the planner throws it: the parse error with the reply's usage attached.
  async function paidParseError(planningUsage: Record<string, unknown>) {
    const { LLMJsonParseError } = await import("./types.js");
    return Object.assign(
      new LLMJsonParseError({ stage: "no-object", rawSample: "garbage zz" }),
      { planningUsage },
    );
  }
  const first = {
    promptTokens: 101,
    completionTokens: 11,
    cacheReadTokens: 3,
    actualModel: "model-zz-1",
    actualCostUsd: 0.01,
  };
  const second = {
    promptTokens: 2020,
    completionTokens: 220,
    cacheCreationTokens: 5,
    actualModel: "model-zz-2",
    actualCostUsd: 0.2,
  };
  const zero = { promptTokens: 0, completionTokens: 0 };

  it("bad parse, then a good plan: the totals hold both attempts' usage", async () => {
    mockPlan.mockRejectedValueOnce(await paidParseError(first));
    mockPlan.mockResolvedValueOnce({ graph: makeGraph(), usage: second });
    mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
    mockReflect.mockResolvedValueOnce({ result: makeReflection(), usage: zero });

    const result = await orchestrate("task-zz-1", "Test task");

    expect(mockPlan).toHaveBeenCalledTimes(2);
    expect(result.tokenUsage.promptTokens).toBe(2121);
    expect(result.tokenUsage.completionTokens).toBe(231);
    expect(result.tokenUsage.cacheReadTokens).toBe(3);
    expect(result.tokenUsage.cacheCreationTokens).toBe(5);
    expect(result.tokenUsage.actualCostUsd).toBeCloseTo(0.21, 10);
  });

  it("two bad parses: the task fails and the thrown error carries both attempts' usage", async () => {
    mockPlan.mockRejectedValueOnce(await paidParseError(first));
    mockPlan.mockRejectedValueOnce(await paidParseError(second));

    let caught: (Error & { planningUsage?: Record<string, unknown> }) | null =
      null;
    try {
      await orchestrate("task-zz-2", "Test task");
    } catch (err) {
      caught = err as Error & { planningUsage?: Record<string, unknown> };
    }
    expect(mockPlan).toHaveBeenCalledTimes(2);
    expect(caught?.message).toBe(
      "Planning failed: LLM returned unparseable JSON",
    );
    const { actualCostUsd, ...rest } = caught?.planningUsage ?? {};
    expect(rest).toEqual({
      promptTokens: 2121,
      completionTokens: 231,
      cacheReadTokens: 3,
      cacheCreationTokens: 5,
      actualModel: "model-zz-2",
    });
    expect(actualCostUsd).toBeCloseTo(0.21, 10);
  });

  it("two bad parses, each with all five usage fields: every field is the sum of both", async () => {
    mockPlan.mockRejectedValueOnce(
      await paidParseError({
        promptTokens: 1001,
        completionTokens: 101,
        cacheReadTokens: 11,
        cacheCreationTokens: 7,
        actualModel: "model-zz-a",
        actualCostUsd: 0.125,
      }),
    );
    mockPlan.mockRejectedValueOnce(
      await paidParseError({
        promptTokens: 30003,
        completionTokens: 3003,
        cacheReadTokens: 300,
        cacheCreationTokens: 90,
        actualModel: "model-zz-b",
        actualCostUsd: 0.5,
      }),
    );

    let caught: (Error & { planningUsage?: Record<string, unknown> }) | null =
      null;
    try {
      await orchestrate("task-zz-5", "Test task");
    } catch (err) {
      caught = err as Error & { planningUsage?: Record<string, unknown> };
    }
    expect(caught?.planningUsage).toEqual({
      promptTokens: 31004,
      completionTokens: 3104,
      cacheReadTokens: 311,
      cacheCreationTokens: 97,
      actualModel: "model-zz-b",
      actualCostUsd: 0.625,
    });
  });

  it("a first attempt that fails after a paid reply without a retry error: the failure carries that reply's spend", async () => {
    const spend = {
      promptTokens: 606,
      completionTokens: 66,
      cacheReadTokens: 6,
      cacheCreationTokens: 2,
      actualModel: "model-zz-c",
      actualCostUsd: 0.25,
    };
    mockPlan.mockRejectedValueOnce(
      Object.assign(new Error("LLM plan response missing 'goals' array"), {
        planningUsage: spend,
      }),
    );

    let caught: (Error & { planningUsage?: Record<string, unknown> }) | null =
      null;
    try {
      await orchestrate("task-zz-6", "Test task");
    } catch (err) {
      caught = err as Error & { planningUsage?: Record<string, unknown> };
    }
    expect(mockPlan).toHaveBeenCalledTimes(1);
    expect(caught?.message).toBe(
      "Planning failed: LLM plan response missing 'goals' array",
    );
    expect(caught?.planningUsage).toEqual(spend);
  });

  it("a planning error with no paid reply throws without a usage field", async () => {
    mockPlan.mockRejectedValueOnce(new Error("LLM unreachable"));
    let caught: unknown = null;
    try {
      await orchestrate("task-zz-3", "Test task");
    } catch (err) {
      caught = err;
    }
    expect((caught as Error).message).toBe("Planning failed: LLM unreachable");
    expect("planningUsage" in (caught as object)).toBe(false);
  });

  it("a replan whose reply did not parse: its usage reaches the totals once", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.COMPLETED });
    graph.addGoal({ id: "g-2", description: "Goal 2", status: GoalStatus.FAILED });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 7, completionTokens: 3 },
    });
    const exec = makeExecResult();
    exec.goalResults["g-2"] = {
      goalId: "g-2",
      ok: false,
      error: "Goal g-2 timed out after 120000ms",
      durationMs: 1,
      toolCalls: 0,
      toolNames: [],
      toolFailures: 0,
      tokenUsage: zero,
    };
    exec.summary = { ...exec.summary, completed: 1, failed: 1 };
    exec.tokenUsage = { promptTokens: 1000, completionTokens: 100 };
    resolvesPaying(exec);
    mockReplan.mockRejectedValueOnce(
      await paidParseError({
        promptTokens: 40000,
        completionTokens: 4400,
        actualCostUsd: 0.4,
      }),
    );
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 20, completionTokens: 2 },
    });

    const result = await orchestrate("task-zz-4", "Replan task");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(result.tokenUsage.promptTokens).toBe(41027);
    expect(result.tokenUsage.completionTokens).toBe(4505);
    expect(result.tokenUsage.actualCostUsd).toBeCloseTo(0.4, 10);
  });
});

describe("the run reports the goals' model, never the plan, replan or reflect model", () => {
  it("goals paid with model-zz-g, then a replan, a model-less pass and the reflect carry other models: the run reports model-zz-g", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.COMPLETED });
    graph.addGoal({ id: "g-2", description: "Goal 2", status: GoalStatus.FAILED });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 7, completionTokens: 3, actualModel: "model-zz-plan" },
    });
    const first = makeExecResult();
    first.goalResults["g-2"] = {
      ...first.goalResults["g-2"]!,
      ok: false,
      error: "Goal g-2 timed out after 120000ms",
    };
    first.summary = { ...first.summary, completed: 1, failed: 1 };
    first.tokenUsage = { promptTokens: 1000, completionTokens: 100, actualModel: "model-zz-g" };
    resolvesPaying(first);
    mockReplan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 40000, completionTokens: 4400, actualModel: "model-zz-replan" },
    });
    const second = makeExecResult();
    second.tokenUsage = { promptTokens: 500, completionTokens: 50 };
    resolvesPaying(second);
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 20, completionTokens: 2, actualModel: "model-zz-reflect" },
    });

    const result = await orchestrate("task-zz-model-1", "Model task");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(2);
    expect(result.tokenUsage).toEqual({
      promptTokens: 41527,
      completionTokens: 4555,
      actualModel: "model-zz-g",
    });
  });

  it("goals that report no model: the plan's and the reflect's models are not reported either", async () => {
    mockPlan.mockResolvedValueOnce({
      graph: makeGraph(),
      usage: { promptTokens: 7, completionTokens: 3, actualModel: "model-zz-plan" },
    });
    const exec = makeExecResult();
    exec.tokenUsage = { promptTokens: 500, completionTokens: 50 };
    resolvesPaying(exec);
    mockReflect.mockResolvedValueOnce({
      result: makeReflection(),
      usage: { promptTokens: 20, completionTokens: 2, actualModel: "model-zz-reflect" },
    });

    const result = await orchestrate("task-zz-model-2", "Model task");

    expect(result.tokenUsage).toEqual({ promptTokens: 527, completionTokens: 55 });
    expect("actualModel" in result.tokenUsage).toBe(false);
  });
});

describe("a throw out of orchestrate carries every paid reply counted so far, once", () => {
  type Carrier = Error & { planningUsage?: Record<string, unknown> };
  const planSpend = {
    promptTokens: 1000,
    completionTokens: 100,
    cacheReadTokens: 10,
    actualModel: "model-zz-p",
    actualCostUsd: 0.5,
  };
  const goalSpend = {
    promptTokens: 20000,
    completionTokens: 2000,
    cacheCreationTokens: 7,
    actualModel: "model-zz-g",
    actualCostUsd: 0.25,
  };

  async function thrownBy(run: Promise<unknown>): Promise<unknown> {
    try {
      await run;
    } catch (err) {
      return err;
    }
    throw new Error("expected orchestrate to throw");
  }

  /** g-1 completed, g-2 pending; the pass spent `goalSpend` and voted a soft replan, deferred (work remains). */
  function planThenOnePass(): void {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.COMPLETED });
    graph.addGoal({ id: "g-2", description: "Goal 2", status: GoalStatus.PENDING });
    mockPlan.mockResolvedValueOnce({ graph, usage: planSpend });
    const exec = makeExecResult();
    exec.summary = { ...exec.summary, completed: 1, pending: 1 };
    exec.totalToolCalls = 4;
    exec.totalToolFailures = 3;
    exec.tokenUsage = goalSpend;
    resolvesPaying(exec);
  }

  it("plan P, one executed pass G, then an undressed throw in the loop: the error carries exactly P+G and its own text", async () => {
    planThenOnePass();
    mockExecuteGraph.mockRejectedValueOnce(new Error("executor exploded zz"));

    const caught = (await thrownBy(orchestrate("task-zz-7", "Throw task"))) as Carrier;

    expect(mockExecuteGraph).toHaveBeenCalledTimes(2);
    expect(mockReflect).not.toHaveBeenCalled();
    expect(caught.message).toBe("executor exploded zz");
    expect(caught.planningUsage).toEqual({
      promptTokens: 21000,
      completionTokens: 2100,
      cacheReadTokens: 10,
      cacheCreationTokens: 7,
      actualModel: "model-zz-g",
      actualCostUsd: 0.75,
    });
  });

  it("a replan that throws with its own spend R, then an undressed throw: the error carries exactly P+G+R", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.COMPLETED });
    graph.addGoal({ id: "g-2", description: "Goal 2", status: GoalStatus.FAILED });
    mockPlan.mockResolvedValueOnce({ graph, usage: planSpend });
    const exec = makeExecResult();
    exec.goalResults["g-2"] = {
      goalId: "g-2",
      ok: false,
      error: "Goal g-2 timed out after 120000ms",
      durationMs: 1,
      toolCalls: 0,
      toolNames: [],
      toolFailures: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
    };
    exec.summary = { ...exec.summary, completed: 1, failed: 1 };
    exec.tokenUsage = goalSpend;
    resolvesPaying(exec);
    mockReplan.mockRejectedValueOnce(
      Object.assign(new Error("Replan: LLM returned unparseable JSON"), {
        planningUsage: {
          promptTokens: 300000,
          completionTokens: 30000,
          cacheReadTokens: 50,
          actualCostUsd: 0.125,
        },
      }),
    );
    mockReflect.mockRejectedValueOnce(new Error("reflector exploded zz"));

    const caught = (await thrownBy(orchestrate("task-zz-8", "Replan throw task"))) as Carrier;

    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(caught.message).toBe("reflector exploded zz");
    expect(caught.planningUsage).toEqual({
      promptTokens: 321000,
      completionTokens: 32100,
      cacheReadTokens: 60,
      cacheCreationTokens: 7,
      actualModel: "model-zz-g",
      actualCostUsd: 0.875,
    });
  });

  it("a pass that throws after its first goal paid G1: the error carries exactly P+G1", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.PENDING });
    graph.addGoal({ id: "g-2", description: "Goal 2", status: GoalStatus.PENDING });
    mockPlan.mockResolvedValueOnce({ graph, usage: planSpend });
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      args[7]?.add(goalSpend);
      throw new Error("pass exploded after g-1 zz");
    });

    const caught = (await thrownBy(orchestrate("task-zz-15", "Mid-pass throw"))) as Carrier;

    expect(caught.message).toBe("pass exploded after g-1 zz");
    expect(caught.planningUsage).toEqual({
      promptTokens: 21000,
      completionTokens: 2100,
      cacheReadTokens: 10,
      cacheCreationTokens: 7,
      actualModel: "model-zz-g",
      actualCostUsd: 0.75,
    });
  });

  it("the global timer is cleared on a throw and on a normal finish", async () => {
    vi.useFakeTimers();
    try {
      planThenOnePass();
      mockExecuteGraph.mockRejectedValueOnce(new Error("executor exploded zz"));
      await thrownBy(orchestrate("task-zz-16", "Timer on throw"));
      expect(vi.getTimerCount()).toBe(0);

      mockPlan.mockResolvedValueOnce({ graph: makeGraph(), usage: planSpend });
      mockExecuteGraph.mockResolvedValueOnce(makeExecResult());
      mockReflect.mockResolvedValueOnce({
        result: makeReflection(),
        usage: { promptTokens: 0, completionTokens: 0 },
      });
      await orchestrate("task-zz-17", "Timer on finish");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a non-object throw (a string, null) reaches the caller as it was thrown", async () => {
    planThenOnePass();
    mockExecuteGraph.mockRejectedValueOnce("zz plain string failure");
    expect(await thrownBy(orchestrate("task-zz-9", "String throw"))).toBe(
      "zz plain string failure",
    );

    planThenOnePass();
    mockExecuteGraph.mockRejectedValueOnce(null);
    expect(await thrownBy(orchestrate("task-zz-10", "Null throw"))).toBeNull();
  });

  // No current path throws a carried spend once the totals are non-zero (the
  // planning failure comes before any counting, a resumed run does not plan,
  // the replan catch does not rethrow): this pins the sum for an error from
  // the loop that relays one.
  it("an error carrying its own spend C after P+G were counted: the error carries exactly P+G+C on every field", async () => {
    planThenOnePass();
    mockExecuteGraph.mockRejectedValueOnce(
      Object.assign(new Error("relayed zz"), {
        planningUsage: {
          promptTokens: 400000,
          completionTokens: 40000,
          cacheReadTokens: 300,
          cacheCreationTokens: 9,
          actualModel: "model-zz-c",
          actualCostUsd: 0.0625,
        },
      }),
    );

    const caught = (await thrownBy(orchestrate("task-zz-11", "Carried throw"))) as Carrier;

    expect(caught.message).toBe("relayed zz");
    expect(caught.planningUsage).toEqual({
      promptTokens: 421000,
      completionTokens: 42100,
      cacheReadTokens: 310,
      cacheCreationTokens: 16,
      actualModel: "model-zz-c",
      actualCostUsd: 0.8125,
    });
  });

  it("a counted cost with zero tokens is still carried", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.PENDING });
    mockPlan.mockResolvedValueOnce({
      graph,
      usage: { promptTokens: 0, completionTokens: 0, actualCostUsd: 0.03125 },
    });
    mockExecuteGraph.mockRejectedValueOnce(new Error("executor exploded zz"));

    const caught = (await thrownBy(orchestrate("task-zz-12", "Cost only"))) as Carrier;

    expect(caught.message).toBe("executor exploded zz");
    expect(caught.planningUsage).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      actualCostUsd: 0.03125,
    });
  });

  it("a frozen error reaches the caller as the same object, unchanged", async () => {
    planThenOnePass();
    const frozen = Object.freeze(new Error("frozen zz"));
    mockExecuteGraph.mockRejectedValueOnce(frozen);

    const caught = await thrownBy(orchestrate("task-zz-13", "Frozen throw"));

    expect(caught).toBe(frozen);
    expect(Object.isFrozen(caught)).toBe(true);
    expect(frozen.message).toBe("frozen zz");
    expect("planningUsage" in frozen).toBe(false);
  });

  it("a throw before the reader is registered (reading the config) reaches the caller unchanged, with no spend field", async () => {
    const boom = new Error("config read zz");
    const config = {
      get maxIterations(): number {
        throw boom;
      },
    };

    const caught = await thrownBy(
      orchestrate("task-zz-14", "Early throw", config),
    );

    expect(caught).toBe(boom);
    expect(boom.message).toBe("config read zz");
    expect("planningUsage" in boom).toBe(false);
    expect(mockPlan).not.toHaveBeenCalled();
  });
});

describe("a stop ordered from outside ends the run at the next check", () => {
  type Carrier = Error & { planningUsage?: Record<string, unknown> };
  const planSpend = { promptTokens: 1000, completionTokens: 100 };
  const passSpend = { promptTokens: 20000, completionTokens: 2000 };
  const replanSpend = { promptTokens: 300000, completionTokens: 30000 };
  const reflectSpend = { promptTokens: 4000000, completionTokens: 400000 };
  const zero = { promptTokens: 0, completionTokens: 0 };

  let controller: AbortController;
  let saved: ReturnType<typeof vi.fn>;
  let cleared: ReturnType<typeof vi.fn>;
  let drift: ReturnType<typeof vi.fn>;

  // Every paid call has a default that lets a run go on to its end.
  beforeEach(async () => {
    controller = new AbortController();
    const snapshot = await import("./snapshot.js");
    saved = vi.mocked(snapshot.saveSnapshot) as never;
    cleared = vi.mocked(snapshot.clearSnapshot) as never;
    const driftModule = await import("./drift.js");
    drift = vi.spyOn(driftModule, "checkAndRecordDrift").mockReturnValue({
      taskType: "zz",
      currentScore: 1,
      rollingAvg: 1,
      stdDev: 0,
      drifting: false,
    }) as never;
    vi.spyOn(driftModule, "pruneBaselines").mockReturnValue(undefined as never);
    mockPlan.mockReset();
    mockPlan.mockImplementation(async () => ({
      graph: makeGraph(),
      usage: planSpend,
    }));
    mockExecuteGraph.mockReset();
    mockExecuteGraph.mockImplementation(async (...args) => {
      args[7]?.add(passSpend);
      return makeExecResult();
    });
    mockReplan.mockReset();
    mockReplan.mockImplementation(async () => ({
      graph: makeGraph(),
      usage: replanSpend,
    }));
    mockReflect.mockReset();
    mockReflect.mockImplementation(async () => ({
      result: makeReflection(),
      usage: reflectSpend,
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function run(stop?: AbortSignal, config?: { timeoutMs: number }) {
    return orchestrate("task-zz-stop", "Stop task", config, undefined, undefined, stop);
  }

  async function endOf(promise: Promise<unknown>): Promise<Carrier> {
    const caught = (await promise.then(
      () => new Error("the run went on to its end"),
      (err: unknown) => err,
    )) as Carrier;
    expect(caught.message).toContain("aborted");
    return caught;
  }

  function graphWith(...statuses: GoalStatus[]): GoalGraph {
    const graph = new GoalGraph();
    statuses.forEach((status, i) =>
      graph.addGoal({ id: `g-${i + 1}`, description: `Goal ${i + 1}`, status }),
    );
    return graph;
  }

  /** Two goals done or failed: g-2 ended with `error`. */
  function failedPass(error: string): ExecutionResult {
    const exec = makeExecResult();
    exec.goalResults["g-2"] = {
      ...exec.goalResults["g-2"]!,
      ok: false,
      result: undefined,
      error,
    };
    exec.summary = { ...exec.summary, completed: 1, failed: 1 };
    return exec;
  }

  /** The first pass leaves g-2 failed, which asks for a replan at once. */
  function firstPassAsksForReplan(): void {
    mockPlan.mockImplementationOnce(async () => ({
      graph: graphWith(GoalStatus.COMPLETED, GoalStatus.FAILED),
      usage: planSpend,
    }));
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      args[7]?.add(passSpend);
      return failedPass("Goal g-2 timed out after 120000ms");
    });
  }

  it("already fired: no plan, nothing saved, no reflection", async () => {
    controller.abort();
    await endOf(run(controller.signal));
    expect(mockPlan).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    expect(mockReflect).not.toHaveBeenCalled();
  });

  it("fired inside a plan that returns: no pass starts, the plan's spend is carried", async () => {
    mockPlan.mockImplementationOnce(async () => {
      controller.abort();
      return { graph: makeGraph(), usage: planSpend };
    });
    const caught = await endOf(run(controller.signal));
    expect(mockExecuteGraph).not.toHaveBeenCalled();
    expect(caught.planningUsage).toEqual(planSpend);
  });

  it("fired inside a plan that throws the bad-output error: no second try, the failed attempt's spend is carried", async () => {
    mockPlan.mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error("LLM returned unparseable JSON"), {
        planningUsage: planSpend,
      });
    });
    const caught = await endOf(run(controller.signal));
    expect(mockPlan).toHaveBeenCalledTimes(1);
    expect(caught.planningUsage).toEqual(planSpend);
  });

  it("fired inside the second try, which returns a plan: both attempts' spend is carried once", async () => {
    mockPlan.mockRejectedValueOnce(
      Object.assign(new Error("LLM returned unparseable JSON"), {
        planningUsage: { promptTokens: 7, completionTokens: 3 },
      }),
    );
    mockPlan.mockImplementationOnce(async () => {
      controller.abort();
      return { graph: makeGraph(), usage: planSpend };
    });
    const caught = await endOf(run(controller.signal));
    expect(mockPlan).toHaveBeenCalledTimes(2);
    expect(mockExecuteGraph).not.toHaveBeenCalled();
    expect(caught.planningUsage).toEqual({
      promptTokens: 1007,
      completionTokens: 103,
    });
  });

  it("fired inside a pass that returns its results: no replan, no snapshot, no surrender, no reflection, the pass's spend is carried", async () => {
    mockPlan.mockImplementationOnce(async () => ({
      graph: graphWith(
        GoalStatus.COMPLETED,
        GoalStatus.FAILED,
        GoalStatus.IN_PROGRESS,
        GoalStatus.PENDING,
      ),
      usage: planSpend,
    }));
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      controller.abort();
      args[7]?.add(passSpend);
      const exec = failedPass("Aborted");
      exec.summary = { ...exec.summary, in_progress: 1, pending: 1, total: 4 };
      return exec;
    });
    const caught = await endOf(run(controller.signal));
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(mockReplan).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    expect(mockAbandonPlanGates).not.toHaveBeenCalled();
    expect(mockWithdrawGradeSpecs).not.toHaveBeenCalled();
    expect(mockReflect).not.toHaveBeenCalled();
    expect(caught.planningUsage).toEqual({
      promptTokens: 21000,
      completionTokens: 2100,
    });
  });

  it("fired inside a replan that returns a plan: no second pass, the replan's spend is carried", async () => {
    firstPassAsksForReplan();
    mockReplan.mockImplementationOnce(async () => {
      controller.abort();
      return { graph: makeGraph(), usage: replanSpend };
    });
    const caught = await endOf(run(controller.signal));
    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(caught.planningUsage).toEqual({
      promptTokens: 321000,
      completionTokens: 32100,
    });
  });

  it("fired inside a replan that throws: no reflection, the replan's spend is carried", async () => {
    firstPassAsksForReplan();
    mockReplan.mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error("replan broke zz"), {
        planningUsage: replanSpend,
      });
    });
    const caught = await endOf(run(controller.signal));
    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockReflect).not.toHaveBeenCalled();
    expect(caught.planningUsage).toEqual({
      promptTokens: 321000,
      completionTokens: 32100,
    });
  });

  it("fired inside a reflection that returns: no drift row, the reflection's spend is carried", async () => {
    mockReflect.mockImplementationOnce(async () => {
      controller.abort();
      return { result: makeReflection(), usage: reflectSpend };
    });
    const caught = await endOf(run(controller.signal));
    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(drift).not.toHaveBeenCalled();
    expect(caught.planningUsage).toEqual({
      promptTokens: 4021000,
      completionTokens: 402100,
    });
  });

  it("fired inside a resumed run's pass: the resumed snapshot is not cleared", async () => {
    mockExecuteGraph.mockImplementationOnce(async () => {
      controller.abort();
      return makeExecResult();
    });
    await endOf(
      orchestrate(
        "task-zz-stop",
        "Stop task",
        undefined,
        undefined,
        {
          taskId: "task-zz-stop",
          goalGraph: makeGraph().toJSON(),
          goalResults: {},
          executionState: {
            budgetConsumed: 0,
            replanCount: 0,
            tokenUsage: zero,
            traceEvents: [],
          },
          taskDescription: "Stop task",
          toolNames: null,
          config: null,
          exitReason: "timeout",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
        controller.signal,
      ),
    );
    expect(mockExecuteGraph).toHaveBeenCalledTimes(1);
    expect(cleared).not.toHaveBeenCalled();
  });

  it("a quiet stop is handed to the plan, the pass, the replan and the reflection; the pass keeps the run's own signal as its fifth", async () => {
    firstPassAsksForReplan();
    await run(controller.signal);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(2);
    expect(mockPlan.mock.calls[0]).toHaveLength(3);
    expect(mockPlan.mock.calls[0]![2]).toBe(controller.signal);
    for (const call of mockExecuteGraph.mock.calls) {
      expect(call).toHaveLength(10);
      expect(call[9]).toBeInstanceOf(Function);
      expect(call[8]).toBe(controller.signal);
      expect(call[4]).toBeInstanceOf(AbortSignal);
      expect(call[4]).not.toBe(controller.signal);
    }
    expect(mockReplan.mock.calls[0]).toHaveLength(5);
    expect(mockReplan.mock.calls[0]![4]).toBe(controller.signal);
    expect(mockReflect.mock.calls[0]).toHaveLength(6);
    expect(mockReflect.mock.calls[0]![5]).toBe(controller.signal);
    expect(drift).toHaveBeenCalledTimes(1);
  });

  it("the global limit with a quiet stop: the snapshot is saved and the reflection runs, given the quiet stop", async () => {
    mockPlan.mockImplementationOnce(async () => ({
      graph: graphWith(GoalStatus.COMPLETED, GoalStatus.PENDING),
      usage: planSpend,
    }));
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) =>
        args[4]!.addEventListener("abort", () => resolve(), { once: true }),
      );
      const exec = makeExecResult();
      delete exec.goalResults["g-2"];
      exec.summary = { ...exec.summary, completed: 1, pending: 1 };
      return exec;
    });
    const result = await run(controller.signal, { timeoutMs: 20 });
    expect(result.exitReason).toBe("timeout");
    expect(saved).toHaveBeenCalledTimes(1);
    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(mockReflect.mock.calls[0]![5]).toBe(controller.signal);
    expect(controller.signal.aborted).toBe(false);
  });

  it("without a stop every call gets undefined, and a stop that never fires changes nothing in the result", async () => {
    const varying = ["traceId", "timestamp", "durationMs", "createdAt", "updatedAt"];
    const timeless = (r: Awaited<ReturnType<typeof run>>): unknown =>
      JSON.parse(
        JSON.stringify(r, (key, value: unknown) =>
          varying.includes(key) ? undefined : value,
        ),
      );
    firstPassAsksForReplan();
    const without = await run();
    expect(mockPlan.mock.calls[0]![2]).toBeUndefined();
    expect(mockExecuteGraph.mock.calls[0]![8]).toBeUndefined();
    expect(mockReplan.mock.calls[0]![4]).toBeUndefined();
    expect(mockReflect.mock.calls[0]![5]).toBeUndefined();

    firstPassAsksForReplan();
    const withQuiet = await run(controller.signal);
    expect(mockReplan).toHaveBeenCalledTimes(2);
    expect(timeless(withQuiet)).toEqual(timeless(without));
  });

  it("fired inside a plan that throws: the carried spend keeps the failed attempt's model name", async () => {
    const named = { ...planSpend, actualModel: "model-zz-p" };
    mockPlan.mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error("plan broke zz"), { planningUsage: named });
    });
    const caught = await endOf(run(controller.signal));
    expect(caught.planningUsage).toEqual(named);
  });

  it("fired inside a pass that returns its results: the pass's records are still written", async () => {
    const repairs = [{ original: "zz_serch", repaired: "zz_search" }];
    const recorded = vi
      .spyOn(
        await import("../intelligence/scope-telemetry.js"),
        "recordToolRepairs",
      )
      .mockImplementation(() => {});
    mockExecuteGraph.mockImplementationOnce(async () => {
      controller.abort();
      return { ...makeExecResult(), toolRepairs: repairs };
    });
    await endOf(run(controller.signal));
    expect(recorded).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveBeenCalledWith("task-zz-stop", repairs);
  });

  it("fired inside the second try, which throws: the stop error, not the planning failure", async () => {
    mockPlan.mockRejectedValueOnce(
      Object.assign(new Error("LLM returned unparseable JSON"), {
        planningUsage: { promptTokens: 7, completionTokens: 3 },
      }),
    );
    mockPlan.mockImplementationOnce(async () => {
      controller.abort();
      throw Object.assign(new Error("plan broke zz"), {
        planningUsage: planSpend,
      });
    });
    const caught = await endOf(run(controller.signal));
    expect(mockPlan).toHaveBeenCalledTimes(2);
    expect(caught.message).toBe("Orchestration aborted: a stop was ordered");
    expect(caught.planningUsage).toEqual({
      promptTokens: 1007,
      completionTokens: 103,
    });
  });
});

describe("a pass reports each goal that ends", () => {
  const usage = { promptTokens: 0, completionTokens: 0 };

  beforeEach(async () => {
    const driftModule = await import("./drift.js");
    vi.spyOn(driftModule, "checkAndRecordDrift").mockReturnValue({
      taskType: "zz",
      currentScore: 1,
      rollingAvg: 1,
      stdDev: 0,
      drifting: false,
    });
    vi.spyOn(driftModule, "pruneBaselines").mockReturnValue(undefined as never);
    mockEmitEvent.mockReset();
    mockPlan.mockReset();
    mockPlan.mockImplementation(async () => ({ graph: makeGraph(), usage }));
    mockExecuteGraph.mockReset();
    mockReplan.mockReset();
    mockReplan.mockImplementation(async () => ({ graph: makeGraph(), usage }));
    mockReflect.mockReset();
    mockReflect.mockImplementation(async () => ({
      result: makeReflection(),
      usage,
    }));
  });

  afterEach(() => {
    mockEmitEvent.mockReset();
    vi.restoreAllMocks();
  });

  /** One pass in which `goals` goals end. */
  function passReporting(goals: number, exec = makeExecResult()): void {
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      for (let i = 0; i < goals; i++) args[9]!();
      return exec;
    });
  }

  function progressEvents() {
    return mockEmitEvent.mock.calls
      .filter((call) => call[0] === "task.progress")
      .map((call) => call[1] as { phase: string; progress: number; message: string });
  }

  it("the tenth argument of the pass is a reporter; each call emits one execute event at 50 with its count", async () => {
    passReporting(2);

    await orchestrate("task-zz-report", "Report task");

    const events = progressEvents();
    expect(events.map((e) => [e.phase, e.progress])).toEqual([
      ["plan", 10],
      ["plan", 25],
      ["execute", 30],
      ["execute", 50],
      ["execute", 50],
      ["execute", 70],
      ["reflect", 85],
      ["reflect", 100],
    ]);
    expect(events[3]).toMatchObject({ task_id: "task-zz-report", agent_id: "heavy" });
    expect(events[3]!.message).toMatch(/^1 /);
    expect(events[4]!.message).toMatch(/^2 /);
  });

  it("the count starts again in the next pass", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal 1", status: GoalStatus.COMPLETED });
    graph.addGoal({ id: "g-2", description: "Goal 2", status: GoalStatus.FAILED });
    mockPlan.mockImplementationOnce(async () => ({ graph, usage }));
    const failed = makeExecResult();
    failed.goalResults["g-2"] = {
      ...failed.goalResults["g-2"]!,
      ok: false,
      result: undefined,
      error: "Goal g-2 timed out after 120000ms",
    };
    failed.summary = { ...failed.summary, completed: 1, failed: 1 };
    passReporting(2, failed);
    passReporting(1);

    await orchestrate("task-zz-report", "Report task");

    expect(mockReplan).toHaveBeenCalledTimes(1);
    expect(mockExecuteGraph).toHaveBeenCalledTimes(2);
    const counts = progressEvents()
      .filter((e) => e.phase === "execute" && e.progress === 50)
      .map((e) => e.message.slice(0, 2));
    expect(counts).toEqual(["1 ", "2 ", "1 "]);
    const [first, second] = mockExecuteGraph.mock.calls.map((call) => call[9]);
    expect(first).toBeInstanceOf(Function);
    expect(second).toBeInstanceOf(Function);
    expect(second).not.toBe(first);
  });

  it("a failing event bus does not reach the pass", async () => {
    mockEmitEvent.mockImplementation(() => {
      throw new Error("bus zz");
    });
    mockExecuteGraph.mockImplementationOnce(async (...args) => {
      expect(args[9]).toBeInstanceOf(Function);
      expect(() => args[9]!()).not.toThrow();
      return makeExecResult();
    });

    const result = await orchestrate("task-zz-report", "Report task");

    expect(progressEvents().filter((e) => e.progress === 50)).toHaveLength(1);
    expect(result.success).toBe(true);
    expect(result.exitReason).toBeUndefined();
    expect(mockReflect).toHaveBeenCalledTimes(1);
  });
});
