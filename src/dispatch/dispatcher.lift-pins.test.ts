/**
 * Pins for the fast fallback of a no-op nanoclaw chat in dispatcher.ts: the
 * failed sandbox attempt's spend, the restarted task clock, and which result
 * and agent type the run ends with.
 *
 * Mocks: database, event bus, classifier, budget service (as dispatcher.test.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockRun = vi.fn();
const mockGet = vi.fn();
const mockAll = vi.fn(() => [] as unknown[]);
// The clock restart and the agent-type re-stamp each get their own spy.
const clockRun = vi.fn();
const restampRun = vi.fn();
const mockPrepare = vi.fn((sql: string) => ({
  run: sql.includes("SET started_at = datetime('now'), updated_at")
    ? clockRun
    : sql.includes("SET agent_type = 'fast'")
      ? restampRun
      : mockRun,
  get: mockGet,
  all: mockAll,
}));

vi.mock("../db/index.js", () => ({
  getDatabase: () => ({
    prepare: (...args: unknown[]) => mockPrepare(...(args as [string])),
    transaction: (fn: Function) => fn,
  }),
}));

const emitEventMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    emitEvent: emitEventMock,
  }),
}));

vi.mock("./classifier.js", () => ({
  classify: vi.fn(() => ({
    agentType: "fast",
    score: 1,
    reason: "simple task",
    explicit: false,
    modelTier: "standard",
  })),
}));

vi.mock("../config.js", () => ({
  getConfig: () => ({
    inferencePrimaryProvider: "openai",
    inferencePrimaryUrl: "http://localhost:9999/v1",
    inferencePrimaryKey: "test",
    inferencePrimaryModel: "test-model",
    inferenceTimeoutMs: 5000,
    budgetEnabled: false,
    maxConcurrentContainers: 5,
  }),
}));

vi.mock("../budget/service.js", () => ({
  isBudgetExceeded: vi.fn(() => false),
  recordCost: vi.fn(),
}));

vi.mock("./checkout.js", () => ({
  checkoutTask: vi.fn(() => ({ success: true, taskId: "mock-id" })),
}));

vi.mock("../lib/build-info.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/build-info.js")>()),
  runningBuild: () => "syn0b1d",
}));

const emitTraceMock = vi.hoisted(() => vi.fn());
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: emitTraceMock,
}));

vi.mock("../rituals/scheduler.js", () => ({ recordRitualFailure: vi.fn() }));

const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../lib/logger.js", () => ({
  createLogger: () => logMock,
}));

import { submitTask, registerRunner } from "./dispatcher.js";
import { classify } from "./classifier.js";
import { recordCost } from "../budget/service.js";
import type { RunnerOutput } from "../runners/types.js";

beforeEach(() => {
  vi.clearAllMocks();
  mockAll.mockReturnValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const NANOCLAW = {
  agentType: "nanoclaw",
  score: 5,
  reason: "coding",
  explicit: false,
  modelTier: "standard",
} as unknown as ReturnType<typeof classify>;

const terminal = (taskId: string) =>
  emitTraceMock.mock.calls
    .map((c) => c[0])
    .filter(
      (t) => t.taskId === taskId && (t.name === "task.completed" || t.name === "task.failed"),
    );

async function runMisroutedChat(fast: () => Promise<RunnerOutput>): Promise<{
  taskId: string;
  clockRunBeforeFast: boolean;
}> {
  vi.mocked(classify).mockReturnValueOnce(NANOCLAW);
  registerRunner({
    type: "nanoclaw",
    execute: async () =>
      ({
        success: false,
        durationMs: 0,
        tokenUsage: {
          promptTokens: 11,
          completionTokens: 2,
          actualModel: "zz-sandbox-model",
          actualCostUsd: 0.25,
        },
      }) as RunnerOutput,
  });
  let clockRunBeforeFast = false;
  registerRunner({
    type: "fast",
    execute: async () => {
      clockRunBeforeFast = clockRun.mock.calls.length === 1;
      return fast();
    },
  });
  const { taskId } = await submitTask({
    title: "zz misrouted chat",
    description: "d",
    tags: ["messaging"],
  });
  await vi.waitFor(() => {
    if (!terminal(taskId).length) throw new Error("run not closed yet");
  });
  return { taskId, clockRunBeforeFast };
}

describe("dispatchTask fast fallback of a no-op nanoclaw chat (lift pins)", () => {
  it("books the sandbox attempt's spend as nanoclaw and restarts the task clock before the fast re-run", async () => {
    const { taskId, clockRunBeforeFast } = await runMisroutedChat(
      async () =>
        ({
          success: true,
          status: "DONE",
          output: "x",
          durationMs: 0,
          tokenUsage: { promptTokens: 5, completionTokens: 1, actualCostUsd: 0.1 },
        }) as RunnerOutput,
    );

    expect(clockRunBeforeFast).toBe(true);
    expect(clockRun.mock.calls).toEqual([[taskId]]);
    const clockSql = mockPrepare.mock.calls
      .map((c) => String(c[0]))
      .filter((q) => q.includes("SET started_at = datetime('now'), updated_at"));
    expect(clockSql).toHaveLength(1);
    expect(clockSql[0]).toContain("AND status = 'running'");

    const costs = vi.mocked(recordCost).mock.calls.map((c) => c[0]);
    expect(costs).toHaveLength(2);
    expect(costs[0]).toEqual({
      runId: expect.any(String),
      taskId,
      agentType: "nanoclaw",
      model: "zz-sandbox-model",
      promptTokens: 11,
      completionTokens: 2,
      costUsdOverride: 0.25,
    });
    expect(costs[1]).toMatchObject({
      taskId,
      agentType: "fast",
      promptTokens: 5,
      completionTokens: 1,
      costUsdOverride: 0.1,
    });
    expect(costs[1].runId).toBe(costs[0].runId);

    // The rescue re-stamps the task to the runner that answered.
    expect(restampRun.mock.calls).toEqual([[taskId]]);
    expect(terminal(taskId)).toHaveLength(1);
    expect(terminal(taskId)[0]).toMatchObject({
      name: "task.completed",
      attrs: expect.objectContaining({ agent_type: "fast" }),
    });
    expect(emitEventMock).toHaveBeenCalledWith(
      "task.completed",
      expect.objectContaining({ task_id: taskId, agent_id: "fast", result: "x" }),
    );
  });

  it("a fast re-run that also fails leaves the sandbox result and agent type in place", async () => {
    const { taskId } = await runMisroutedChat(
      async () =>
        ({
          success: false,
          error: "zz fast failure",
          durationMs: 0,
          tokenUsage: { promptTokens: 7, completionTokens: 1, actualCostUsd: 0.2 },
        }) as RunnerOutput,
    );

    expect(clockRun.mock.calls).toEqual([[taskId]]);
    expect(restampRun).not.toHaveBeenCalled();
    expect(terminal(taskId)).toHaveLength(1);
    expect(terminal(taskId)[0]).toMatchObject({
      name: "task.failed",
      tokensIn: 11,
      tokensOut: 2,
      attrs: expect.objectContaining({ agent_type: "nanoclaw" }),
    });
    // Each attempt is booked once: the sandbox attempt before the re-run, then
    // the failed re-run under the fast agent type with its own usage. The
    // run's result stays the sandbox attempt and is not booked again.
    const costs = vi.mocked(recordCost).mock.calls.map((c) => c[0]);
    expect(costs.map((c) => [c.agentType, c.promptTokens])).toEqual([
      ["nanoclaw", 11],
      ["fast", 7],
    ]);
    expect(costs[1]).toMatchObject({
      runId: costs[0].runId,
      taskId,
      agentType: "fast",
      promptTokens: 7,
      completionTokens: 1,
      costUsdOverride: 0.2,
    });
  });

  it("a fast re-run that throws leaves the sandbox result in place and logs the throw", async () => {
    const { taskId } = await runMisroutedChat(async () => {
      throw new Error("zz synthetic fast throw");
    });

    expect(clockRun.mock.calls).toEqual([[taskId]]);
    expect(restampRun).not.toHaveBeenCalled();
    expect(
      logMock.error.mock.calls.some(
        (c) => (c[0] as { taskId?: string } | undefined)?.taskId === taskId,
      ),
    ).toBe(true);
    expect(terminal(taskId)).toHaveLength(1);
    expect(terminal(taskId)[0]).toMatchObject({
      name: "task.failed",
      tokensIn: 11,
      attrs: expect.objectContaining({ agent_type: "nanoclaw" }),
    });
    // The sandbox attempt is booked once; the thrown re-run has no usage.
    const costs = vi.mocked(recordCost).mock.calls.map((c) => c[0]);
    expect(costs.map((c) => [c.agentType, c.promptTokens])).toEqual([
      ["nanoclaw", 11],
    ]);
  });

  it("a sandbox attempt with zero usage and no reported cost books no attempt row", async () => {
    vi.mocked(classify).mockReturnValueOnce(NANOCLAW);
    registerRunner({
      type: "nanoclaw",
      execute: async () =>
        ({
          success: false,
          durationMs: 0,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        }) as RunnerOutput,
    });
    registerRunner({
      type: "fast",
      execute: async () => ({ success: true, status: "DONE", output: "x", durationMs: 0 }) as RunnerOutput,
    });
    const { taskId } = await submitTask({ title: "zz zero chat", description: "d", tags: ["messaging"] });
    await vi.waitFor(() => {
      if (!terminal(taskId).length) throw new Error("run not closed yet");
    });
    expect(vi.mocked(recordCost).mock.calls.filter((c) => c[0].agentType === "nanoclaw")).toEqual([]);
    expect(clockRun.mock.calls).toEqual([[taskId]]);
  });
});
