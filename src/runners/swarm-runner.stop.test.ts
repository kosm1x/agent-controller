/**
 * A swarm run honours the stop signal on its input: each case fires the signal
 * at a known point (from inside a stand-in) and checks that the run ends as
 * cancelled and starts nothing further. Inference, dispatch and the event bus
 * are mocked.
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
import { GoalStatus } from "../prometheus/types.js";

const mockPlan = vi.mocked(plan);
const mockReflect = vi.mocked(reflect);
const mockGetTask = vi.mocked(getTask);
const mockSubmitTask = vi.mocked(submitTask);

const PLAN_USAGE = { promptTokens: 30, completionTokens: 3 };
const REFLECT_USAGE = { promptTokens: 12, completionTokens: 5 };
const POLL_MS = 3_000;

type Result = Awaited<ReturnType<typeof swarmRunner.execute>>;

/** Runs execute under a fake clock with a fixed start, to its end. */
async function runToEnd(
  input: Parameters<typeof swarmRunner.execute>[0],
): Promise<Result> {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  try {
    const pending = swarmRunner.execute(input);
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

function input(taskId: string, signal?: AbortSignal) {
  return {
    taskId,
    runId: `run-${taskId}`,
    title: "zz title",
    description: "zz description",
    ...(signal && { signal }),
  };
}

/** A graph of goals g-1, g-2, ...; each entry lists what that goal depends on. */
function graphOf(...dependsOn: string[][]): GoalGraph {
  const g = new GoalGraph();
  dependsOn.forEach((deps, i) =>
    g.addGoal({
      id: `g-${i + 1}`,
      description: `zz item ${i + 1}`,
      dependsOn: deps,
    }),
  );
  return g;
}

const parallelGraph = () => graphOf([], []);
const chainGraph = () => graphOf([], ["g-1"]);

/** The plan stand-in returns this graph, after `before` ran. */
function plansAs(makeGraph: () => GoalGraph, before?: () => void): void {
  mockPlan.mockImplementation(async () => {
    before?.();
    return { graph: makeGraph(), usage: PLAN_USAGE } as never;
  });
}

/** The reflect stand-in returns a success verdict, after `before` ran. */
function reflects(before?: () => void): void {
  mockReflect.mockImplementation(async () => {
    before?.();
    return {
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: REFLECT_USAGE,
    } as never;
  });
}

/** Children are named child-1, child-2, ...; `onSubmit` receives the call number. */
function submitsChildren(onSubmit?: (n: number) => void): void {
  let n = 0;
  mockSubmitTask.mockImplementation(async () => {
    n++;
    onSubmit?.(n);
    return { taskId: `child-${n}`, agentType: "fast" } as never;
  });
}

const running = (id: string) => ({ task_id: id, status: "running" }) as never;
const completed = (id: string) =>
  ({
    task_id: id,
    status: "completed",
    output: JSON.stringify({ text: `zz done ${id}` }),
  }) as never;

function expectStopped(result: Result): void {
  expect(result.success).toBe(false);
  expect(result.error).toBe("cancelled");
  expect(result.terminationReason).toBe("aborted");
}

function expectNoCompleteEvent(): void {
  const events = bus.emitEvent.mock.calls.map(
    (c) => c[1] as { progress: number },
  );
  expect(events.map((e) => e.progress)).not.toContain(100);
}

function goalStatus(result: Result, goalId: string): string {
  const { goals } = result.goalGraph as {
    goals: Record<string, { status: string }>;
  };
  return goals[goalId]!.status;
}

afterEach(() => {
  vi.clearAllMocks();
  mockPlan.mockReset();
  mockReflect.mockReset();
  mockSubmitTask.mockReset();
  mockGetTask.mockReset();
  v84.reverify.mockReset();
  delete process.env.SWARM_SUBTASK_RETRY_ENABLED;
  vi.restoreAllMocks();
});

describe("stop during planning", () => {
  it("a parallel plan returned after the stop → no child, no progress event, planner usage kept", async () => {
    const stop = new AbortController();
    plansAs(parallelGraph, () => stop.abort());
    submitsChildren();
    mockGetTask.mockImplementation(completed);
    reflects();

    const result = await runToEnd(input("task-zz-1", stop.signal));

    expectStopped(result);
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(mockReflect).not.toHaveBeenCalled();
    expect(bus.emitEvent).not.toHaveBeenCalled();
    expect(result.tokenUsage).toEqual(PLAN_USAGE);
    expect(result.goalGraph).toBeDefined();
  });

  it("a chain plan returned after the stop → no heavy child", async () => {
    const stop = new AbortController();
    plansAs(chainGraph, () => stop.abort());
    submitsChildren();
    mockGetTask.mockImplementation(completed);

    const result = await runToEnd(input("task-zz-2", stop.signal));

    expectStopped(result);
    expect(mockSubmitTask).not.toHaveBeenCalled();
  });

  it("a plan that throws after the stop → stopped, with the usage the error carries", async () => {
    const stop = new AbortController();
    mockPlan.mockImplementation(async () => {
      stop.abort();
      throw Object.assign(new Error("zz plan cut"), {
        planningUsage: PLAN_USAGE,
      });
    });

    const result = await runToEnd(input("task-zz-3", stop.signal));

    expectStopped(result);
    expect(result.tokenUsage).toEqual(PLAN_USAGE);
    expect(result).not.toHaveProperty("goalGraph");
  });

  it("a plan that throws with the signal quiet → the planning failure", async () => {
    mockPlan.mockRejectedValue(
      Object.assign(new Error("zz plan down"), { planningUsage: PLAN_USAGE }),
    );

    const result = await runToEnd(
      input("task-zz-4", new AbortController().signal),
    );

    expect(result).toEqual({
      success: false,
      error: "Swarm planning failed: zz plan down",
      durationMs: 0,
      tokenUsage: PLAN_USAGE,
    });
  });
});

describe("stop during the fan-out", () => {
  it("between two goals of one batch → the second goal is never started", async () => {
    const stop = new AbortController();
    plansAs(parallelGraph);
    submitsChildren((n) => {
      if (n === 1) stop.abort();
    });
    mockGetTask.mockImplementation(completed);
    reflects();

    const result = await runToEnd(input("task-zz-5", stop.signal));

    expectStopped(result);
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    expect(goalStatus(result, "g-2")).not.toBe(GoalStatus.IN_PROGRESS);
    expect(result.durationMs).toBe(POLL_MS);
    expect(mockReflect).not.toHaveBeenCalled();
  });

  it("while children run → a goal that becomes ready is not submitted, nothing is re-verified", async () => {
    const stop = new AbortController();
    // g-3 becomes ready in the same poll in which the stop arrives.
    plansAs(() => graphOf([], [], ["g-1"]));
    submitsChildren();
    mockGetTask.mockImplementation((id: string) => {
      if (id === "child-2") {
        stop.abort();
        return running(id);
      }
      return completed(id);
    });
    reflects();

    const result = await runToEnd(input("task-zz-6", stop.signal));

    expectStopped(result);
    expect(goalStatus(result, "g-1")).toBe(GoalStatus.COMPLETED);
    expect(mockSubmitTask).toHaveBeenCalledTimes(2);
    expect(v84.reverify).not.toHaveBeenCalled();
    expect(mockReflect).not.toHaveBeenCalled();
    expect(result.tokenUsage).toEqual(PLAN_USAGE);
    expect(result.durationMs).toBe(2 * POLL_MS);
    expectNoCompleteEvent();
  });

  it("with failed retryable children and the retry switch on → no retry child", async () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    const stop = new AbortController();
    plansAs(parallelGraph);
    submitsChildren((n) => {
      if (n === 2) stop.abort();
    });
    mockGetTask.mockImplementation(
      (id: string) =>
        ({
          task_id: id,
          status: "failed",
          error: "Provider 503",
          retry_count: id === "child-1" || id === "child-2" ? 0 : 1,
        }) as never,
    );
    reflects();

    const result = await runToEnd(input("task-zz-7", stop.signal));

    expectStopped(result);
    expect(mockSubmitTask).toHaveBeenCalledTimes(2);
    expect(result.durationMs).toBe(POLL_MS);
  });

  it("while the demoted heavy child is polled → the poll ends at once", async () => {
    const stop = new AbortController();
    plansAs(chainGraph);
    submitsChildren();
    let polls = 0;
    mockGetTask.mockImplementation((id: string) => {
      if (++polls === 2) stop.abort();
      return running(id);
    });
    reflects();

    const result = await runToEnd(input("task-zz-8", stop.signal));

    expectStopped(result);
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    expect(mockGetTask).toHaveBeenCalledTimes(2);
    expect(result.durationMs).toBe(POLL_MS);
    expect(mockReflect).not.toHaveBeenCalled();
  });
});

describe("stop after the fan-out", () => {
  it("during the re-verification → no reflection", async () => {
    const stop = new AbortController();
    plansAs(parallelGraph);
    submitsChildren();
    mockGetTask.mockImplementation(completed);
    v84.reverify.mockImplementation(async () => {
      stop.abort();
      return null;
    });
    reflects();

    const result = await runToEnd(input("task-zz-9", stop.signal));

    expect(v84.reverify).toHaveBeenCalled();
    expectStopped(result);
    expect(mockReflect).not.toHaveBeenCalled();
    expectNoCompleteEvent();
  });

  it("a stop during the re-verification starts none for the remaining children", async () => {
    const stop = new AbortController();
    plansAs(parallelGraph);
    submitsChildren();
    mockGetTask.mockImplementation(completed);
    v84.reverify.mockImplementation(async () => {
      stop.abort();
      return null;
    });
    reflects();

    const result = await runToEnd(input("task-zz-9b", stop.signal));

    expectStopped(result);
    expect(goalStatus(result, "g-1")).toBe(GoalStatus.COMPLETED);
    expect(goalStatus(result, "g-2")).toBe(GoalStatus.COMPLETED);
    expect(v84.reverify).toHaveBeenCalledTimes(1);
  });

  it("during the reflection → stopped, with the plan and reflection spend", async () => {
    const stop = new AbortController();
    plansAs(parallelGraph);
    submitsChildren();
    mockGetTask.mockImplementation(completed);
    v84.reverify.mockResolvedValue(null);
    reflects(() => stop.abort());

    const result = await runToEnd(input("task-zz-10", stop.signal));

    expect(mockReflect).toHaveBeenCalledTimes(1);
    expectStopped(result);
    expect(result.tokenUsage).toMatchObject({
      promptTokens: 42,
      completionTokens: 8,
    });
    expectNoCompleteEvent();
  });
});

describe("a signal that stays quiet", () => {
  function finishingRun(): void {
    plansAs(parallelGraph);
    submitsChildren();
    mockGetTask.mockImplementation(completed);
    v84.reverify.mockResolvedValue(null);
    reflects();
  }

  it("the input's signal is handed to plan and reflect", async () => {
    const { signal } = new AbortController();
    finishingRun();

    await runToEnd(input("task-zz-11", signal));

    expect(mockPlan.mock.calls[0]![2]).toBe(signal);
    expect(mockReflect.mock.calls[0]![5]).toBe(signal);
  });

  it("without a signal, plan and reflect receive undefined there", async () => {
    finishingRun();

    await runToEnd(input("task-zz-11b"));

    expect(mockPlan).toHaveBeenCalledTimes(1);
    expect(mockPlan.mock.calls[0]![2]).toBeUndefined();
    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(mockReflect.mock.calls[0]![5]).toBeUndefined();
  });

  it("one cancelled child does not stop its siblings", async () => {
    plansAs(() => graphOf([], [], ["g-2"]));
    submitsChildren();
    let siblingPolls = 0;
    mockGetTask.mockImplementation((id: string) => {
      if (id === "child-1") {
        return { task_id: id, status: "cancelled" } as never;
      }
      if (id === "child-2" && ++siblingPolls === 1) return running(id);
      return completed(id);
    });
    v84.reverify.mockResolvedValue(null);
    reflects();

    const result = await runToEnd(
      input("task-zz-12", new AbortController().signal),
    );

    expect(mockSubmitTask).toHaveBeenCalledTimes(3);
    expect(goalStatus(result, "g-1")).toBe(GoalStatus.FAILED);
    expect(goalStatus(result, "g-2")).toBe(GoalStatus.COMPLETED);
    expect(goalStatus(result, "g-3")).toBe(GoalStatus.COMPLETED);
    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("error");
    expect(result).not.toHaveProperty("terminationReason");
  });

  it("the result equals that of the same run without a signal", async () => {
    finishingRun();
    const { durationMs: _with, ...withSignal } = await runToEnd(
      input("task-zz-13", new AbortController().signal),
    );
    finishingRun();
    const { durationMs: _without, ...withoutSignal } = await runToEnd(
      input("task-zz-13"),
    );

    expect(withSignal.success).toBe(true);
    expect(withSignal).toEqual(withoutSignal);
  });
});
