import { describe, it, expect, vi, afterEach } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
});

import { GoalGraph } from "./goal-graph.js";
import { GoalStatus } from "./types.js";
import { resumeFromGoal } from "./resume.js";
import { executeGraph } from "./executor.js";
import { reflect } from "./reflector.js";

vi.mock("./executor.js", () => ({ executeGraph: vi.fn() }));
vi.mock("./reflector.js", () => ({ reflect: vi.fn() }));

function goalResult(goalId: string, ok: boolean, toolCalls: number) {
  return {
    goalId,
    ok,
    durationMs: toolCalls * 10,
    toolCalls,
    toolNames: [`tool-zz-${toolCalls}`],
    toolFailures: ok ? 0 : 1,
    tokenUsage: { promptTokens: toolCalls, completionTokens: toolCalls },
  };
}

function priorRun() {
  const g = new GoalGraph();
  g.addGoal({ id: "g-1", description: "A" });
  g.addGoal({ id: "g-2", description: "B", dependsOn: ["g-1"] });
  g.addGoal({ id: "g-3", description: "C", dependsOn: ["g-2"] });
  for (const goal of g.getAll()) g.updateStatus(goal.id, GoalStatus.COMPLETED);
  return {
    goalGraph: g.toJSON(),
    executionResults: {
      goalResults: {
        "g-1": goalResult("g-1", true, 1),
        "g-2": goalResult("g-2", true, 2),
        "g-3": goalResult("g-3", true, 3),
      },
      summary: { completed: 3, total: 3 },
      totalToolCalls: 99,
      totalToolNames: ["tool-zz-prior"],
      totalToolFailures: 9,
      tokenUsage: {
        promptTokens: 1000,
        completionTokens: 2000,
        cacheReadTokens: 500,
        cacheCreationTokens: 600,
      },
      toolRepairs: [{ original: "prior-zz", repaired: "prior-zz-2" }],
      provenanceRecords: [],
    },
  };
}

const NEW_G2 = goalResult("g-2", true, 20);
const NEW_G3 = goalResult("g-3", false, 30);

function mockExecution(
  execUsage: Record<string, number>,
  reflectUsage: Record<string, number>,
) {
  vi.mocked(executeGraph).mockImplementationOnce((async (graph: GoalGraph) => {
    graph.updateStatus("g-2", GoalStatus.COMPLETED);
    graph.updateStatus("g-3", GoalStatus.FAILED);
    return {
      goalResults: { "g-2": NEW_G2, "g-3": NEW_G3 },
      summary: { stale: 1 },
      totalToolCalls: 5,
      totalToolNames: ["tool-zz-a", "tool-zz-b"],
      totalToolFailures: 1,
      tokenUsage: execUsage,
      toolRepairs: [{ original: "new-zz", repaired: "new-zz-2" }],
      provenanceRecords: [
        {
          goalId: "g-2",
          tool_name: "tool-zz-a",
          url: null,
          query: "q-zz",
          status: "verified",
          snippet: null,
        },
      ],
    };
  }) as never);
  vi.mocked(reflect).mockResolvedValueOnce({
    result: { success: false, score: 0.2, learnings: [], summary: "zz" },
    usage: reflectUsage,
  } as never);
}

describe("resumeFromGoal — merged execution record and merged usage (lift pins)", () => {
  it("merges kept prior goal results with the new run's totals and the post-run summary", async () => {
    mockExecution(
      { promptTokens: 10, completionTokens: 20, cacheReadTokens: 3 },
      { promptTokens: 100, completionTokens: 200, cacheCreationTokens: 4 },
    );
    const prior = priorRun();
    const r = await resumeFromGoal("task-zz-1", "Tarea zz", "g-2", prior as never);

    const expected = {
      goalResults: {
        "g-1": prior.executionResults.goalResults["g-1"],
        "g-2": NEW_G2,
        "g-3": NEW_G3,
      },
      summary: {
        pending: 0,
        in_progress: 0,
        completed: 2,
        blocked: 0,
        failed: 1,
        total: 3,
      },
      totalToolCalls: 5,
      totalToolNames: ["tool-zz-a", "tool-zz-b"],
      totalToolFailures: 1,
      tokenUsage: { promptTokens: 10, completionTokens: 20, cacheReadTokens: 3 },
      toolRepairs: [{ original: "new-zz", repaired: "new-zz-2" }],
      provenanceRecords: [
        {
          goalId: "g-2",
          tool_name: "tool-zz-a",
          url: null,
          query: "q-zz",
          status: "verified",
          snippet: null,
        },
      ],
    };
    expect(r.executionResults).toStrictEqual(expected);
    // The reflector grades the same merged record.
    expect(vi.mocked(reflect).mock.calls[0][2]).toStrictEqual(expected);
    expect(r.completedWithConcerns).toBe(false);
  });

  it("sums executor and reflector usage, each cache field from whichever side reported it", async () => {
    mockExecution(
      { promptTokens: 10, completionTokens: 20, cacheReadTokens: 3 },
      { promptTokens: 100, completionTokens: 200, cacheCreationTokens: 4 },
    );
    const r = await resumeFromGoal("task-zz-2", "Tarea zz", "g-2", priorRun() as never);
    expect(r.tokenUsage).toStrictEqual({
      promptTokens: 110,
      completionTokens: 220,
      cacheReadTokens: 3,
      cacheCreationTokens: 4,
    });
  });

  it("leaves the cache fields out when neither side reported cache use", async () => {
    mockExecution(
      { promptTokens: 7, completionTokens: 8, cacheReadTokens: 0 },
      { promptTokens: 70, completionTokens: 80 },
    );
    const r = await resumeFromGoal("task-zz-3", "Tarea zz", "g-2", priorRun() as never);
    expect(r.tokenUsage).toStrictEqual({ promptTokens: 77, completionTokens: 88 });
  });
});
