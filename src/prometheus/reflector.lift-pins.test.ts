/**
 * Pins for reflect() paths the main reflector tests do not assert: the trace
 * efficiency figures, and how learnings are kept in the memory service.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { GoalStatus } from "./types.js";
import type { ExecutionResult, GoalResult } from "./types.js";
import { GoalGraph } from "./goal-graph.js";

vi.mock("../inference/adapter.js", () => ({
  infer: vi.fn(),
}));

vi.mock("../config.js", () => ({
  getConfig: () => ({ inferencePrimaryProvider: "openai" }),
}));

vi.mock("../db/knowledge-maps.js", () => ({
  searchMaps: vi.fn(() => []),
  getNodes: vi.fn(() => []),
}));

vi.mock("../db/reflector-gap.js", () => ({
  logReflectorGap: vi.fn(),
}));

// The memory service stand-in records what reflect() keeps.
const memory = vi.hoisted(() => ({ retain: vi.fn() }));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({ retain: memory.retain }),
}));

import { reflect } from "./reflector.js";
import { infer } from "../inference/adapter.js";

const mockInfer = vi.mocked(infer);

beforeEach(() => {
  vi.clearAllMocks();
  memory.retain.mockResolvedValue(undefined);
});

function makeGraph(completed: number): GoalGraph {
  const graph = new GoalGraph();
  for (let i = 0; i < completed; i++) {
    graph.addGoal({
      id: `c-${i}`,
      description: `Completed zz ${i}`,
      status: GoalStatus.COMPLETED,
    });
  }
  return graph;
}

function makeExecResult(
  graph: GoalGraph,
  toolCallsPerGoal: number,
  tokens: { promptTokens: number; completionTokens: number },
): ExecutionResult {
  const goalResults: Record<string, GoalResult> = {};
  for (const id of Object.keys(graph.toJSON().goals)) {
    goalResults[id] = {
      goalId: id,
      ok: true,
      result: "done",
      durationMs: 1,
      toolCalls: toolCallsPerGoal,
      toolNames: Array.from({ length: toolCallsPerGoal }, () => "zz_tool"),
      toolFailures: 0,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
    };
  }
  return {
    goalResults,
    summary: graph.summary(),
    totalToolCalls: toolCallsPerGoal * Object.keys(goalResults).length,
    totalToolNames: [],
    totalToolFailures: 0,
    tokenUsage: tokens,
    toolRepairs: [],
  };
}

function reply(learnings: unknown[]) {
  return {
    content: JSON.stringify({
      success: true,
      score: 1.0,
      learnings,
      summary: "zz",
    }),
    usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
    provider: "test",
    latency_ms: 0,
  };
}

describe("reflect — trace efficiency", () => {
  it("is derived from tokens per tool call and the mean convergence of the goals", async () => {
    mockInfer.mockResolvedValueOnce(reply([]));
    const graph = makeGraph(2);
    // 120k tokens over 8 calls = 15k per call; 4 calls on one tool per goal.
    const exec = makeExecResult(graph, 4, {
      promptTokens: 100_000,
      completionTokens: 20_000,
    });

    const { result } = await reflect("zz task", graph, exec);

    expect(result.traceEfficiency?.tokenBurnRate).toBe(15_000);
    expect(result.traceEfficiency?.avgConvergence).toBe(4);
    // 1 - (15k - 10k) / 50k - (4 - 3) * 0.05
    expect(result.traceEfficiency?.efficiency).toBeCloseTo(0.85, 10);
  });

  it("is 1 with no tool calls", async () => {
    mockInfer.mockResolvedValueOnce(reply([]));
    const graph = makeGraph(1);
    const exec = makeExecResult(graph, 0, {
      promptTokens: 500,
      completionTokens: 50,
    });

    const { result } = await reflect("zz task", graph, exec);

    expect(result.traceEfficiency).toEqual({
      efficiency: 1,
      tokenBurnRate: 0,
      avgConvergence: 0,
    });
  });
});

describe("reflect — learnings kept in memory", () => {
  it("keeps each string learning once, on the task, and returns them", async () => {
    mockInfer.mockResolvedValueOnce(reply(["zz-lesson-1", 7, "zz-lesson-2"]));
    const graph = makeGraph(1);

    const { result } = await reflect(
      "zz task",
      graph,
      makeExecResult(graph, 1, { promptTokens: 1, completionTokens: 1 }),
      "task-zz-1",
    );

    expect(result.learnings).toEqual(["zz-lesson-1", "zz-lesson-2"]);
    expect(memory.retain).toHaveBeenCalledTimes(2);
    const options = {
      bank: "mc-operational",
      tags: ["reflection"],
      taskId: "task-zz-1",
      async: true,
      trustTier: 2,
      source: "reflector",
    };
    expect(memory.retain).toHaveBeenNthCalledWith(1, "zz-lesson-1", options);
    expect(memory.retain).toHaveBeenNthCalledWith(2, "zz-lesson-2", options);
  });

  it("a keep that fails does not fail the reflection", async () => {
    memory.retain.mockRejectedValue(new Error("zz store down"));
    mockInfer.mockResolvedValueOnce(reply(["zz-lesson-1"]));
    const graph = makeGraph(1);

    const { result } = await reflect(
      "zz task",
      graph,
      makeExecResult(graph, 1, { promptTokens: 1, completionTokens: 1 }),
      "task-zz-1",
    );

    expect(result.learnings).toEqual(["zz-lesson-1"]);
    expect(memory.retain).toHaveBeenCalledTimes(1);
  });

  it("keeps nothing without a task id", async () => {
    mockInfer.mockResolvedValueOnce(reply(["zz-lesson-1"]));
    const graph = makeGraph(1);

    await reflect(
      "zz task",
      graph,
      makeExecResult(graph, 1, { promptTokens: 1, completionTokens: 1 }),
    );

    expect(memory.retain).not.toHaveBeenCalled();
  });
});
