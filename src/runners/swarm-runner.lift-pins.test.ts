/**
 * Pins for swarmRunner.execute paths the main test file does not reach: the
 * depth guard's parent walk, the chain-demotion fallback and ceiling, the
 * fan-out hard ceiling, a re-verification that throws, the progress
 * events of a fan-out run, and a child submit that rejects. Inference, dispatch and the event bus are mocked.
 */

import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../dispatch/dispatcher.js", () => ({
  registerRunner: vi.fn(),
  submitTask: vi.fn(),
  getTask: vi.fn(),
  getRunToolCalls: vi.fn(() => []),
}));

vi.mock("../tools/registry.js", () => ({
  toolRegistry: { get: () => undefined },
}));

vi.mock("../observability/prometheus.js", () => ({
  recordSwarmSubtaskRetry: vi.fn(),
}));

const bus = vi.hoisted(() => ({ emitEvent: vi.fn() }));
vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({ emitEvent: bus.emitEvent }),
}));

vi.mock("../prometheus/planner.js", () => ({ plan: vi.fn() }));
vi.mock("../prometheus/reflector.js", () => ({ reflect: vi.fn() }));

const v84 = vi.hoisted(() => ({ reverify: vi.fn() }));
vi.mock("../lib/v8-4/consumer.js", async () => {
  const actual = await vi.importActual<
    typeof import("../lib/v8-4/consumer.js")
  >("../lib/v8-4/consumer.js");
  return { ...actual, reverifyChildLedger: v84.reverify };
});

vi.mock("../lib/v8-4/grade-specs.js", async () => {
  const actual = await vi.importActual<
    typeof import("../lib/v8-4/grade-specs.js")
  >("../lib/v8-4/grade-specs.js");
  return {
    ...actual,
    registerGradeSpecs: vi.fn(() => ({ mode: "off", registered: 0 })),
  };
});

import { swarmRunner } from "./swarm-runner.js";
import { plan } from "../prometheus/planner.js";
import { reflect } from "../prometheus/reflector.js";
import { getTask, submitTask } from "../dispatch/dispatcher.js";
import { GoalGraph } from "../prometheus/goal-graph.js";

const mockPlan = vi.mocked(plan);
const mockReflect = vi.mocked(reflect);
const mockGetTask = vi.mocked(getTask);
const mockSubmitTask = vi.mocked(submitTask);

const ZERO = { promptTokens: 0, completionTokens: 0 };

/** Runs execute under fake time to its end, however many polls it takes. */
async function runToEnd(
  input: Parameters<typeof swarmRunner.execute>[0],
): ReturnType<typeof swarmRunner.execute> {
  vi.useFakeTimers();
  try {
    const pending = swarmRunner.execute(input);
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

function input(taskId: string, parentTaskId?: string) {
  return {
    taskId,
    runId: `run-${taskId}`,
    title: "zz title",
    description: "zz description",
    ...(parentTaskId && { parentTaskId }),
  };
}

function parallelGraph(): GoalGraph {
  const g = new GoalGraph();
  g.addGoal({ id: "g-1", description: "zz item 1" });
  g.addGoal({ id: "g-2", description: "zz item 2" });
  return g;
}

function chainGraph(): GoalGraph {
  const g = new GoalGraph();
  g.addGoal({ id: "g-1", description: "zz step 1" });
  g.addGoal({ id: "g-2", description: "zz step 2", dependsOn: ["g-1"] });
  return g;
}

function reflectsAs(success: boolean): void {
  mockReflect.mockResolvedValue({
    result: { success, score: success ? 0.9 : 0, learnings: [], summary: "ok" },
    usage: ZERO,
  } as never);
}

afterEach(() => {
  vi.clearAllMocks();
  mockPlan.mockReset();
  mockReflect.mockReset();
  mockSubmitTask.mockReset();
  mockGetTask.mockReset();
  v84.reverify.mockReset();
  delete process.env.TASK_GATES_MODE;
  vi.restoreAllMocks();
});

describe("depth guard walks the parent chain", () => {
  const rows = (topType: string) =>
    new Map<string, Record<string, unknown>>([
      ["task-zz-p1", { agent_type: "swarm", parent_task_id: "task-zz-p2" }],
      ["task-zz-p2", { agent_type: "swarm", parent_task_id: "task-zz-p3" }],
      ["task-zz-p3", { agent_type: topType, parent_task_id: null }],
    ]);

  it("three swarm ancestors → refused before planning, no usage", async () => {
    const chain = rows("swarm");
    mockGetTask.mockImplementation(
      (id: string) => (chain.get(id) ?? null) as never,
    );
    const result = await swarmRunner.execute(input("task-zz-d1", "task-zz-p1"));
    expect(result.success).toBe(false);
    expect(result.error).toContain("(3)");
    expect(result).not.toHaveProperty("tokenUsage");
    expect(mockPlan).not.toHaveBeenCalled();
    expect(mockGetTask.mock.calls.map((c) => c[0])).toEqual([
      "task-zz-p1",
      "task-zz-p2",
      "task-zz-p3",
    ]);
  });

  it("two swarm ancestors under a non-swarm root → planning runs", async () => {
    const chain = rows("heavy");
    mockGetTask.mockImplementation(
      (id: string) => (chain.get(id) ?? null) as never,
    );
    mockPlan.mockRejectedValueOnce(new Error("zz plan down"));
    const result = await swarmRunner.execute(input("task-zz-d2", "task-zz-p1"));
    expect(mockPlan).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toContain("zz plan down");
  });
});

describe("chain demotion", () => {
  it("a demotion submit that throws falls back to the fan-out path", async () => {
    mockPlan.mockResolvedValue({ graph: chainGraph(), usage: ZERO } as never);
    mockSubmitTask.mockRejectedValue(new Error("zz no capacity"));
    reflectsAs(false);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runToEnd(input("task-zz-c1"));

    const calls = mockSubmitTask.mock.calls.map((c) => c[0]);
    expect(calls[0].agentType).toBe("heavy");
    expect(calls[0].parentTaskId).toBe("task-zz-c1");
    expect(calls[1].title).toBe("[Swarm] zz step 1");
    expect(calls[1].agentType).toBeUndefined();
    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
  });

  it("a demoted child still running at the ceiling → failure naming it, planner usage kept", async () => {
    const usage = { promptTokens: 30, completionTokens: 3, actualCostUsd: 0.003 };
    mockPlan.mockResolvedValue({ graph: chainGraph(), usage } as never);
    mockSubmitTask.mockResolvedValue({
      taskId: "task-zz-heavy",
      agentType: "heavy",
    } as never);
    mockGetTask.mockReturnValue({
      task_id: "task-zz-heavy",
      status: "running",
    } as never);

    const result = await runToEnd(input("task-zz-c2"));

    expect(result.success).toBe(false);
    expect(result.error).toContain("task-zz-heavy");
    expect(result.error).toContain("30-min");
    expect(result.tokenUsage).toEqual(usage);
    expect(result.trace).toEqual([
      { type: "demoted-chain", taskId: "task-zz-heavy", status: "running" },
    ]);
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
  });
});

describe("fan-out children still running at the hard ceiling", () => {
  function childrenNeverFinish(parentId: string): void {
    mockPlan.mockResolvedValue({ graph: parallelGraph(), usage: ZERO } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(
      async () => ({ taskId: `${parentId}-child-${++n}`, agentType: "fast" }) as never,
    );
    mockGetTask.mockImplementation(
      (id: string) => ({ task_id: id, status: "running" }) as never,
    );
  }

  it("a success verdict becomes a qualified success carrying the note", async () => {
    childrenNeverFinish("task-zz-a1");
    reflectsAs(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runToEnd(input("task-zz-a1"));

    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("error");
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.concernOrigin).toEqual({ forced: true });
    expect(result.concerns).toHaveLength(1);
    const note = result.concerns![0];
    expect(note).toContain("task-zz-a1-child-1, task-zz-a1-child-2");
    // The ungated-children footer follows the note (no child answer to carry it).
    expect(
      (result.output as { content: string }).content.startsWith(
        `ok\n\n[${note}]\n\n`,
      ),
    ).toBe(true);
    expect(
      warn.mock.calls.some((c) => String(c[0]).endsWith(note)),
    ).toBe(true);
    const trace = result.trace as Array<{ status: string }>;
    expect(trace.map((t) => t.status)).toEqual(["running", "running"]);
  });

  it("a failure verdict carries the note as its error", async () => {
    childrenNeverFinish("task-zz-a2");
    reflectsAs(false);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runToEnd(input("task-zz-a2"));

    expect(result.success).toBe(false);
    expect(result.error).toContain("task-zz-a2-child-1, task-zz-a2-child-2");
    expect(result).not.toHaveProperty("status");
    expect(
      (result.output as { content: string }).content.startsWith(
        `ok\n\n[${result.error}]\n\n`,
      ),
    ).toBe(true);
  });
});

describe("fan-out with finishing children", () => {
  function childrenComplete(parentId: string): void {
    mockPlan.mockResolvedValue({ graph: parallelGraph(), usage: ZERO } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(
      async () => ({ taskId: `${parentId}-child-${++n}`, agentType: "fast" }) as never,
    );
    mockGetTask.mockImplementation(
      (id: string) =>
        ({
          task_id: id,
          status: "completed",
          output: JSON.stringify({ text: `zz done ${id}` }),
        }) as never,
    );
  }

  it("a re-verification that throws is ignored: the child stays completed", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    childrenComplete("task-zz-r1");
    v84.reverify.mockImplementation(async (_p: string, child: string) => {
      if (child.endsWith("child-1")) throw new Error("zz verify down");
      return null;
    });
    reflectsAs(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await runToEnd(input("task-zz-r1"));

    expect(v84.reverify).toHaveBeenCalledTimes(2);
    const goals = (
      result.goalGraph as { goals: Record<string, { status: string }> }
    ).goals;
    expect(goals["g-1"]!.status).toBe("completed");
    expect(goals["g-2"]!.status).toBe("completed");
    expect(
      warn.mock.calls.some(
        (c) =>
          String(c[0]).includes("task-zz-r1-child-1") &&
          String(c[0]).includes("zz verify down"),
      ),
    ).toBe(true);
    expect(result.success).toBe(true);
  });

  it("progress events: planned, one per poll, then complete", async () => {
    childrenComplete("task-zz-e1");
    v84.reverify.mockResolvedValue(null);
    reflectsAs(true);

    await runToEnd(input("task-zz-e1"));

    const events = bus.emitEvent.mock.calls.map(
      (c) => c[1] as { task_id: string; progress: number; message: string },
    );
    expect(events.every((e) => e.task_id === "task-zz-e1")).toBe(true);
    expect(events.map((e) => e.progress)).toEqual([15, 15, 100]);
    expect(events[1].message).toBe("0/2 goals completed, 2 active");
  });

  it("one child's submit rejects → that goal fails with the submit error, the other is still submitted", async () => {
    childrenComplete("task-zz-s1");
    mockSubmitTask.mockImplementation(async (task: { title: string }) => {
      if (task.title.endsWith("zz item 1")) throw new Error("zz submit refused");
      return { taskId: "task-zz-s1-child-2", agentType: "fast" } as never;
    });
    v84.reverify.mockResolvedValue(null);
    reflectsAs(true);

    const result = await runToEnd(input("task-zz-s1"));

    expect(mockSubmitTask.mock.calls.map((c) => c[0].title)).toEqual([
      "[Swarm] zz item 1",
      "[Swarm] zz item 2",
    ]);
    const goals = (
      result.goalGraph as { goals: Record<string, { status: string }> }
    ).goals;
    expect(goals["g-1"]!.status).toBe("failed");
    expect(goals["g-2"]!.status).toBe("completed");
    expect(mockReflect.mock.calls[0]![2].goalResults["g-1"]).toMatchObject({
      ok: false,
      error: "Failed to submit sub-task: zz submit refused",
    });
    expect(result.trace).toEqual([
      { type: "subtask", goalId: "g-1", taskId: "", status: "failed", ungated: false },
      {
        type: "subtask",
        goalId: "g-2",
        taskId: "task-zz-s1-child-2",
        status: "completed",
        ungated: true,
      },
    ]);
    expect(result.success).toBe(true);
  });
});
