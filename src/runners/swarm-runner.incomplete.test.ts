/**
 * A swarm run judged a success names the goals that failed or never ran: a
 * qualified status, one concern, and one harness line at the end of the
 * delivered text. Inference, dispatch and the event bus are mocked.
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

vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({ emitEvent: vi.fn() }),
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
import { extractDeliverableText } from "../lib/deliverable.js";
import * as ledgerLines from "../lib/v8-4/ledger-lines.js";

const mockPlan = vi.mocked(plan);
const mockReflect = vi.mocked(reflect);
const mockGetTask = vi.mocked(getTask);
const mockSubmitTask = vi.mocked(submitTask);

const PREFIX = "[swarm] incompleto: ";
const GATE = { criterion: "zz typecheck", check: "npx tsc --noEmit" };

type Result = Awaited<ReturnType<typeof swarmRunner.execute>>;

interface Scenario {
  /** One entry per goal g-1, g-2, ...: what that goal depends on. */
  goals: string[][];
  /** Status of a goal's first child; a goal not listed completes. */
  children?: Record<string, "failed" | "cancelled" | "running">;
  /** A goal's first child reads as running for this many status reads, then completes, or takes its status in `children` when listed there. */
  runsFor?: Record<string, number>;
  /** Goals whose submit throws. */
  refused?: string[];
  /** Whether goals carry a runnable gate (no ungated footer then). */
  gated?: boolean;
  /** The reflection's verdict, or a reflection that throws. */
  reflection?: "success" | "failure" | "throws";
  signal?: AbortSignal;
}

/**
 * Runs the scenario under a fake clock with a fixed start. The child of g-N is
 * `child-N`; a retry child is `child-N-retry` and completes.
 */
async function runSwarm(s: Scenario): Promise<Result> {
  const graph = new GoalGraph();
  mockPlan.mockImplementation(async () => {
    s.goals.forEach((dependsOn, i) =>
      graph.addGoal({
        id: `g-${i + 1}`,
        description: `zz item ${i + 1}`,
        dependsOn,
        ...(s.gated !== false && { metadata: { gates: [GATE] } }),
      }),
    );
    return {
      graph,
      usage: { promptTokens: 30, completionTokens: 3 },
    } as never;
  });
  mockSubmitTask.mockImplementation(async (task: { title: string }) => {
    const n = task.title.split(" ").pop()!;
    if (s.refused?.includes(`g-${n}`)) throw new Error("zz submit refused");
    const suffix = task.title.startsWith("[Swarm-retry]") ? "-retry" : "";
    return { taskId: `child-${n}${suffix}`, agentType: "fast" } as never;
  });
  const reads = new Map<string, number>();
  mockGetTask.mockImplementation((id: string) => {
    const goalId = id.replace("child-", "g-");
    const read = (reads.get(id) ?? 0) + 1;
    reads.set(id, read);
    const status =
      read <= (s.runsFor?.[goalId] ?? 0)
        ? "running"
        : (s.children?.[goalId] ?? "completed");
    return {
      task_id: id,
      status,
      retry_count: 0,
      ...(status === "failed" && { error: "Provider 503" }),
      ...(status === "completed" && {
        output: JSON.stringify({ text: `zz done ${id}` }),
      }),
    } as never;
  });
  v84.reverify.mockResolvedValue(null);
  if (s.reflection === "throws") {
    mockReflect.mockRejectedValue(new Error("zz reflect down"));
  } else {
    const success = s.reflection !== "failure";
    mockReflect.mockResolvedValue({
      result: { success, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 12, completionTokens: 5 },
    } as never);
  }

  vi.useFakeTimers({ now: 1_700_000_000_000 });
  try {
    const pending = swarmRunner.execute({
      taskId: "task-zz",
      runId: "run-zz",
      title: "zz title",
      description: "zz description",
      ...(s.signal && { signal: s.signal }),
    });
    await vi.runAllTimersAsync();
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

function delivered(result: Result): string {
  return extractDeliverableText(result.output) ?? "";
}

function goalStatuses(result: Result): Record<string, string> {
  const { goals } = result.goalGraph as {
    goals: Record<string, { status: string }>;
  };
  return Object.fromEntries(
    Object.entries(goals).map(([id, g]) => [id, g.status]),
  );
}

/** A qualified success with exactly this concern and this closing line. */
function expectIncomplete(result: Result, line: string, concern: string): void {
  expect(result.success).toBe(true);
  expect(result).not.toHaveProperty("error");
  expect(result.status).toBe("DONE_WITH_CONCERNS");
  expect(result.concerns).toEqual([concern]);
  expect(delivered(result).endsWith(`\n\n${line}`)).toBe(true);
  expect(delivered(result).split(PREFIX)).toHaveLength(2);
}

function expectNoNote(result: Result): void {
  expect(result).not.toHaveProperty("status");
  expect(result).not.toHaveProperty("concerns");
  expect(delivered(result)).not.toBe("");
  expect(JSON.stringify(result.output)).not.toContain(PREFIX);
}

const parallel = (n: number): string[][] => Array.from({ length: n }, () => []);

/** Goals g-1 to g-n, each with a failed child. */
const failing = (n: number): Record<string, "failed"> =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`g-${i + 1}`, "failed" as const]),
  );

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

describe("a success verdict with one failed goal of five", () => {
  const LINE = "[swarm] incompleto: 1 de 5 objetivos fallaron (g-3)";
  const CONCERN = "Swarm incomplete: 1 of 5 goal(s) failed (g-3)";
  const STATUSES = {
    "g-1": "completed",
    "g-2": "completed",
    "g-3": "failed",
    "g-4": "completed",
    "g-5": "completed",
  };

  function expectHarnessLine(): void {
    expect(ledgerLines.SWARM_INCOMPLETE_PREFIX).toBe(PREFIX);
    expect(LINE.startsWith(ledgerLines.SWARM_INCOMPLETE_PREFIX)).toBe(true);
    expect(ledgerLines.isLedgerLine(LINE)).toBe(true);
  }

  it("from the reflection → the goal is named, score and graph as run", async () => {
    const result = await runSwarm({
      goals: parallel(5),
      children: { "g-3": "failed" },
    });

    expectIncomplete(result, LINE, CONCERN);
    expectHarnessLine();
    expect(result.output).toMatchObject({ score: 0.9, content: "ok" });
    expect(goalStatuses(result)).toEqual(STATUSES);
  });

  it("from the completed-goal share when the reflection throws → the same", async () => {
    const result = await runSwarm({
      goals: parallel(5),
      children: { "g-3": "failed" },
      reflection: "throws",
    });

    expectIncomplete(result, LINE, CONCERN);
    expectHarnessLine();
    expect(result.output).toMatchObject({
      score: 0.8,
      content: "Completed 4/5 goals",
    });
    expect(goalStatuses(result)).toEqual(STATUSES);
  });
});

describe("which goals a success verdict names", () => {
  it("a cancelled child under a quiet signal → its goal failed", async () => {
    const result = await runSwarm({
      goals: parallel(3),
      children: { "g-2": "cancelled" },
      signal: new AbortController().signal,
    });

    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 3 objetivos fallaron (g-2)",
      "Swarm incomplete: 1 of 3 goal(s) failed (g-2)",
    );
  });

  it("a refused submit → its goal failed", async () => {
    const result = await runSwarm({ goals: parallel(3), refused: ["g-1"] });

    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 3 objetivos fallaron (g-1)",
      "Swarm incomplete: 1 of 3 goal(s) failed (g-1)",
    );
  });

  it("a goal behind a failed goal → named as never run, after the failed part", async () => {
    const result = await runSwarm({
      goals: [[], ["g-1"], []],
      children: { "g-1": "failed" },
    });

    expect(goalStatuses(result)).toEqual({
      "g-1": "failed",
      "g-2": "blocked",
      "g-3": "completed",
    });
    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 3 objetivos fallaron (g-1); 1 de 3 sin ejecutar (g-2)",
      "Swarm incomplete: 1 of 3 goal(s) failed (g-1); 1 of 3 goal(s) never ran (g-2)",
    );
  });

  it("a goal two steps behind a failed goal stays pending → named too, pending first", async () => {
    const result = await runSwarm({
      goals: [[], [], ["g-1"], ["g-3"]],
      children: { "g-1": "failed" },
    });

    expect(goalStatuses(result)).toEqual({
      "g-1": "failed",
      "g-2": "completed",
      "g-3": "blocked",
      "g-4": "pending",
    });
    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 4 objetivos fallaron (g-1); 2 de 4 sin ejecutar (g-4, g-3)",
      "Swarm incomplete: 1 of 4 goal(s) failed (g-1); 2 of 4 goal(s) never ran (g-4, g-3)",
    );
  });

  it("a failed goal and a child still running at the ceiling → the abandoned note first, the running goal not named", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runSwarm({
      goals: parallel(3),
      children: { "g-1": "failed", "g-2": "running" },
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(goalStatuses(result)["g-2"]).toBe("in_progress");
    expect(result.concerns).toHaveLength(2);
    expect(result.concerns![0]).toMatch(/^Swarm hard ceiling \(30 min\) /);
    expect(result.concerns![0]).toContain("child-2");
    expect(result.concerns![1]).toBe(
      "Swarm incomplete: 1 of 3 goal(s) failed (g-1)",
    );
    expect(
      delivered(result).endsWith(
        "\n\n[swarm] incompleto: 1 de 3 objetivos fallaron (g-1)",
      ),
    ).toBe(true);
  });

  it("a goal behind a child still running at the ceiling, none failed → named as never run, no failed part", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runSwarm({
      goals: [[], ["g-1"], []],
      children: { "g-1": "running" },
    });

    expect(goalStatuses(result)).toEqual({
      "g-1": "in_progress",
      "g-2": "pending",
      "g-3": "completed",
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.concerns).toHaveLength(2);
    expect(result.concerns![0]).toMatch(/^Swarm hard ceiling \(30 min\) /);
    expect(result.concerns![1]).toBe(
      "Swarm incomplete: 1 of 3 goal(s) never ran (g-2)",
    );
    expect(
      delivered(result).endsWith(
        `\n\n${ledgerLines.SWARM_INCOMPLETE_PREFIX}1 de 3 sin ejecutar (g-2)`,
      ),
    ).toBe(true);
    expect(delivered(result)).not.toContain("fallaron");
  });

  it("children without a gate → the ungated footer, then the incomplete line", async () => {
    const result = await runSwarm({
      goals: parallel(3),
      children: { "g-3": "failed" },
      gated: false,
    });

    const text = delivered(result);
    const footerAt = text.indexOf(ledgerLines.SWARM_FOOTER_PREFIX);
    expect(footerAt).toBeGreaterThan(-1);
    expect(text.indexOf(PREFIX)).toBeGreaterThan(footerAt);
    expect(
      text.endsWith(
        "\n\n[swarm] sin verificar: 3 de 3 hijos sin compuerta (g-1, g-2, g-3); autoevaluación no verificada" +
          "\n\n[swarm] incompleto: 1 de 3 objetivos fallaron (g-3)",
      ),
    ).toBe(true);
  });

  it("ten failed goals of twelve → the first eight ids and the number of the rest", async () => {
    const result = await runSwarm({
      goals: parallel(12),
      children: failing(10),
    });

    expectIncomplete(
      result,
      "[swarm] incompleto: 10 de 12 objetivos fallaron (g-1, g-2, g-3, g-4, g-5, g-6, g-7, g-8 +2)",
      "Swarm incomplete: 10 of 12 goal(s) failed (g-1, g-2, g-3, g-4, g-5, g-6, g-7, g-8 +2)",
    );
  });

  it("exactly eight failed goals → all named, no rest", async () => {
    const result = await runSwarm({ goals: parallel(9), children: failing(8) });

    expectIncomplete(
      result,
      "[swarm] incompleto: 8 de 9 objetivos fallaron (g-1, g-2, g-3, g-4, g-5, g-6, g-7, g-8)",
      "Swarm incomplete: 8 of 9 goal(s) failed (g-1, g-2, g-3, g-4, g-5, g-6, g-7, g-8)",
    );
  });

  it("exactly nine failed goals → the first eight ids and a rest of one", async () => {
    const result = await runSwarm({
      goals: parallel(10),
      children: failing(9),
    });

    expectIncomplete(
      result,
      "[swarm] incompleto: 9 de 10 objetivos fallaron (g-1, g-2, g-3, g-4, g-5, g-6, g-7, g-8 +1)",
      "Swarm incomplete: 9 of 10 goal(s) failed (g-1, g-2, g-3, g-4, g-5, g-6, g-7, g-8 +1)",
    );
  });
});

describe("runs that carry no note", () => {
  it("every goal completed → the plain result", async () => {
    const result = await runSwarm({ goals: parallel(2), gated: false });

    expectNoNote(result);
    const { durationMs: _elapsed, ...rest } = result;
    const goal = (n: number) => ({
      id: `g-${n}`,
      description: `zz item ${n}`,
      status: "completed",
      completionCriteria: [],
      parentId: null,
      dependsOn: [],
      children: [],
      metadata: {},
      createdAt: "2023-11-14T22:13:20.000Z",
      updatedAt: "2023-11-14T22:13:23.000Z",
    });
    const child = (n: number) => ({
      type: "subtask",
      goalId: `g-${n}`,
      taskId: `child-${n}`,
      status: "completed",
      ungated: true,
    });
    expect(rest).toStrictEqual({
      success: true,
      output: {
        content: "ok",
        score: 0.9,
        ungatedChildren: ["g-1", "g-2"],
        selfScoreVerified: false,
        learnings: [],
        goalSummary: {
          pending: 0,
          in_progress: 0,
          completed: 2,
          blocked: 0,
          failed: 0,
          total: 2,
        },
        finalAnswer:
          "zz done child-1\n\nzz done child-2" +
          "\n\n[swarm] sin verificar: 2 de 2 hijos sin compuerta (g-1, g-2); autoevaluación no verificada",
      },
      goalGraph: { goals: { "g-1": goal(1), "g-2": goal(2) } },
      tokenUsage: { promptTokens: 42, completionTokens: 8 },
      trace: [child(1), child(2)],
    });
  });

  it("a failed child whose retry succeeds → its goal is completed", async () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    const result = await runSwarm({
      goals: parallel(2),
      children: { "g-1": "failed" },
    });

    expect(mockSubmitTask).toHaveBeenCalledTimes(3);
    expect(goalStatuses(result)).toEqual({
      "g-1": "completed",
      "g-2": "completed",
    });
    expect(result.success).toBe(true);
    expectNoNote(result);
  });

  it("a failure verdict → the fixed error, no note", async () => {
    const result = await runSwarm({
      goals: parallel(5),
      children: { "g-3": "failed" },
      reflection: "failure",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Swarm run judged unsuccessful");
    expect(goalStatuses(result)["g-3"]).toBe("failed");
    expectNoNote(result);
  });
});

describe("when the fan-out ends", () => {
  /** The fan-out's thirty-minute ceiling. */
  const CEILING = 1_800_000;

  function expectPrompt(result: Result): void {
    expect(result.durationMs).toBeLessThan(60_000);
  }

  it("a goal two steps behind a failed goal → the run ends promptly", async () => {
    const result = await runSwarm({
      goals: [[], [], ["g-1"], ["g-3"]],
      children: { "g-1": "failed" },
    });

    expectPrompt(result);
    expect(goalStatuses(result)).toEqual({
      "g-1": "failed",
      "g-2": "completed",
      "g-3": "blocked",
      "g-4": "pending",
    });
    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 4 objetivos fallaron (g-1); 2 de 4 sin ejecutar (g-4, g-3)",
      "Swarm incomplete: 1 of 4 goal(s) failed (g-1); 2 of 4 goal(s) never ran (g-4, g-3)",
    );
  });

  it("a chain of four behind a failed goal, beside an unrelated goal → the run ends promptly, one blocked, two pending", async () => {
    const result = await runSwarm({
      goals: [[], ["g-1"], ["g-2"], ["g-3"], []],
      children: { "g-1": "failed" },
    });

    expectPrompt(result);
    expect(goalStatuses(result)).toEqual({
      "g-1": "failed",
      "g-2": "blocked",
      "g-3": "pending",
      "g-4": "pending",
      "g-5": "completed",
    });
    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 5 objetivos fallaron (g-1); 3 de 5 sin ejecutar (g-3, g-4, g-2)",
      "Swarm incomplete: 1 of 5 goal(s) failed (g-1); 3 of 5 goal(s) never ran (g-3, g-4, g-2)",
    );
  });

  it("a child that runs on while nothing is ready → the run waits for it", async () => {
    const result = await runSwarm({
      goals: [[], ["g-1"], []],
      runsFor: { "g-1": 5 },
    });

    expect(goalStatuses(result)).toEqual({
      "g-1": "completed",
      "g-2": "completed",
      "g-3": "completed",
    });
    expectNoNote(result);
    expect(mockSubmitTask).toHaveBeenCalledTimes(3);
    expect(result.durationMs).toBeGreaterThanOrEqual(12_000);
    expectPrompt(result);
  });

  it("a failed goal with a dependent, and an unrelated child that runs on → the run waits for that child, then ends", async () => {
    const result = await runSwarm({
      goals: [[], ["g-1"], []],
      children: { "g-1": "failed" },
      runsFor: { "g-3": 5 },
    });

    expect(goalStatuses(result)).toEqual({
      "g-1": "failed",
      "g-2": "blocked",
      "g-3": "completed",
    });
    expectIncomplete(
      result,
      "[swarm] incompleto: 1 de 3 objetivos fallaron (g-1); 1 de 3 sin ejecutar (g-2)",
      "Swarm incomplete: 1 of 3 goal(s) failed (g-1); 1 of 3 goal(s) never ran (g-2)",
    );
    expect(result.durationMs).toBeGreaterThanOrEqual(12_000);
    expectPrompt(result);
  });

  it("a child still running at the ceiling → the run does not end early", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await runSwarm({
      goals: [[], []],
      children: { "g-2": "running" },
    });

    expect(result.durationMs).toBeGreaterThanOrEqual(CEILING);
    expect(result.concerns![0]).toMatch(/^Swarm hard ceiling \(30 min\) /);
  });
});
