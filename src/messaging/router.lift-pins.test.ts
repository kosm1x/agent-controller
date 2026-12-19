/**
 * Pins for four steps of the router: the ritual and the scheduled delivery of
 * a completed task, the episodic memory write of an owner reply, and the
 * implicit-feedback step of an inbound turn. Every module that reaches outside
 * the process (database, memory back ends, channels, dispatch, scheduling,
 * telemetry) is mocked; the router's private methods are reached by bracket
 * access on an instance.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import type { ChannelAdapter, IncomingMessage } from "./types.js";
import type { TaskCompletedPayload } from "../lib/events/types.js";

const h = vi.hoisted(() => ({
  dbGet: vi.fn((..._a: unknown[]): unknown => undefined),
  dbRun: vi.fn((..._a: unknown[]): unknown => undefined),
  dbAll: vi.fn((..._a: unknown[]): unknown[] => []),
  retain: vi.fn(async (..._a: unknown[]) => undefined),
  recall: vi.fn(async (..._a: unknown[]) => ({ memories: [] })),
  writeEpisodic: vi.fn((..._a: unknown[]): unknown => undefined),
  trace: vi.fn((..._a: unknown[]): unknown => undefined),
  policy: vi.fn((..._a: unknown[]): unknown => undefined),
  recordTokens: vi.fn((..._a: unknown[]): unknown => undefined),
  isScheduled: vi.fn((_id: string): boolean => false),
  scheduledResult: vi.fn((..._a: unknown[]): unknown => undefined),
  implicit: vi.fn((..._a: unknown[]): unknown => "neutral"),
  linkFeedback: vi.fn((..._a: unknown[]): unknown => undefined),
  recordFeedback: vi.fn((..._a: unknown[]): unknown => undefined),
  scopeTools: vi.fn((..._a: unknown[]): unknown => undefined),
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
}));

vi.mock("./index.js", () => ({ getRouter: () => null }));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: (...a: unknown[]) => h.submitTask(...a),
  cancelTask: vi.fn(() => true),
}));
vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    subscribe: vi.fn(() => ({ id: "sub-zz", unsubscribe: vi.fn() })),
    emit: vi.fn(),
    emitEvent: vi.fn(),
  }),
}));
vi.mock("../db/index.js", () => ({
  getDatabase: () => ({
    prepare: (sql: string) => ({
      get: (...a: unknown[]) => h.dbGet(...a),
      run: (...a: unknown[]) => {
        h.dbRun(sql, ...a);
        return { changes: 1 };
      },
      all: (...a: unknown[]) => h.dbAll(...a),
    }),
    exec: () => undefined,
    transaction:
      (fn: (...a: unknown[]) => unknown) =>
      (...a: unknown[]) =>
        fn(...a),
  }),
}));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({
    backend: "sqlite",
    retain: h.retain,
    recall: h.recall,
  }),
  initMemoryService: vi.fn().mockResolvedValue(undefined),
  resetMemoryService: vi.fn(),
}));
vi.mock("../memory/outcome-tag.js", () => ({
  getOutcomeTag: vi.fn(() => "outcome:zz"),
  statusToOutcomeTag: vi.fn(() => "outcome:zz"),
}));
vi.mock("../memory/jme.js", () => ({
  writeEpisodic: (...a: unknown[]) => h.writeEpisodic(...a),
  queryMemory: vi.fn().mockResolvedValue([]),
}));
vi.mock("../observability/prometheus.js", () => ({
  recordCommunityGateVerdict: vi.fn(),
  recordMemoryInjection: vi.fn(),
  recordPromptSectionDropped: vi.fn(),
}));
vi.mock("../observability/task-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/task-trace.js")>()),
  emitTraceEvent: (...a: unknown[]) => h.trace(...a),
}));
vi.mock("../rituals/delivery-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rituals/delivery-policy.js")>()),
  applyRitualDeliveryPolicy: (...a: unknown[]) => h.policy(...a),
}));
vi.mock("../rituals/alert-budget.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rituals/alert-budget.js")>()),
  recordRitualTokensForTask: (...a: unknown[]) => h.recordTokens(...a),
}));
vi.mock("../rituals/dynamic.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rituals/dynamic.js")>()),
  isScheduledTask: (id: string) => h.isScheduled(id),
  handleScheduledTaskResult: (...a: unknown[]) => h.scheduledResult(...a),
  handleScheduledTaskFailure: vi.fn(),
}));
vi.mock("../rituals/scheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rituals/scheduler.js")>()),
  recordRitualFailure: vi.fn(),
}));
vi.mock("../intelligence/proactive.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/proactive.js")>()),
  isProactiveTask: vi.fn(() => false),
  handleProactiveResult: vi.fn(),
  handleProactiveFailure: vi.fn(),
}));
vi.mock("../intelligence/feedback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/feedback.js")>()),
  detectImplicitFeedback: (...a: unknown[]) => h.implicit(...a),
}));
vi.mock("../intelligence/scope-telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/scope-telemetry.js")>()),
  recordScopeDecision: vi.fn(() => 0),
  linkScopeToTask: vi.fn(),
  linkFeedbackToScope: (...a: unknown[]) => h.linkFeedback(...a),
}));
vi.mock("../intelligence/outcome-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/outcome-tracker.js")>()),
  checkFeedbackWindow: vi.fn(() => null),
  trackTaskOutcome: vi.fn(),
  recordTaskFeedback: (...a: unknown[]) => h.recordFeedback(...a),
}));
vi.mock("../intelligence/enrichment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/enrichment.js")>()),
  enrichContext: vi.fn(async () => ({
    contextBlock: "",
    toolHints: [],
    matchedSkillIds: [],
    confidence: "low",
  })),
}));
vi.mock("../intelligence/execution-patterns.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/execution-patterns.js")>()),
  findRelevantPatterns: vi.fn(() => ""),
  extractPattern: vi.fn(async () => {}),
}));
vi.mock("./scope-classifier.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scope-classifier.js")>()),
  classifyScopeGroups: vi.fn(async () => null),
}));
vi.mock("./message-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-scope.js")>()),
  scopeToolsForMessage: (...a: unknown[]) => h.scopeTools(...a),
}));
vi.mock("./system-prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./system-prompt.js")>()),
  buildJarvisSystemPrompt: vi.fn(() => ({
    stable: "zz-stable",
    variable: "zz-variable",
  })),
}));
vi.mock("./completion-learning.js", () => ({
  startCompletionLearning: vi.fn(),
}));
vi.mock("./critical-data.js", () => ({
  ensureCriticalDataPersisted: vi.fn(),
}));
vi.mock("./day-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./day-log.js")>()),
  appendDayLog: vi.fn(),
}));
vi.mock("../runners/checkpoint.js", () => ({
  findRecentCheckpoint: vi.fn(() => null),
  clearCheckpoint: vi.fn(),
  writeCheckpoint: vi.fn(),
  pruneExpiredCheckpoints: vi.fn(() => 0),
}));
vi.mock("./community-reply-gate.js", () => ({
  gateCommunityReply: vi.fn(),
  COMMUNITY_REPLY_FALLBACK: "zz-fallback",
}));
vi.mock("../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => t,
}));

import { MessageRouter } from "./router.js";

const OWNER_ENV = "TELEGRAM_OWNER_CHAT_ID";
const OWNER = "zz-owner-1";

function mockAdapter(name: "whatsapp" | "telegram"): ChannelAdapter {
  return {
    name,
    start: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue("msg-zz"),
    onMessage: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn(() => true),
  };
}

function newRouter(Ctor: typeof MessageRouter = MessageRouter): MessageRouter {
  const r = new Ctor();
  r.registerChannel(mockAdapter("whatsapp"));
  r.registerChannel(mockAdapter("telegram"));
  return r;
}

function completed(taskId: string, result: unknown): TaskCompletedPayload {
  return { task_id: taskId, agent_id: "agent-zz", result, duration_ms: 7 };
}

function pendingFor(
  channel: "whatsapp" | "telegram",
  to: string,
  extra: Record<string, unknown> = {},
) {
  return {
    channel,
    to,
    originalText: "pregunta sintetica zz",
    scopeGroups: [],
    tk: "tk-zz-chat",
    interimTimer: undefined,
    finalTimer: undefined,
    abandonTimer: undefined,
    ...extra,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 200));

/** A spy on one private method of a router instance. */
const spyPrivate = (r: MessageRouter, name: string) =>
  vi.spyOn(r as unknown as Record<string, (...a: unknown[]) => unknown>, name);

type Traced = { taskId?: string; name?: string; attrs?: Record<string, unknown> };
const tracesFor = (taskId: string): Traced[] =>
  h.trace.mock.calls
    .map(([ev]) => ev as Traced)
    .filter((ev) => ev.taskId === taskId);

let logSpy: ReturnType<typeof vi.spyOn>;
let warnSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  // Warm the two modules the router imports lazily, so a later lazy import
  // settles well inside the test's wait.
  await import("../memory/jme.js");
  await import("../rituals/alert-budget.js");
});

beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  h.dbGet.mockImplementation(() => undefined);
  h.dbAll.mockImplementation(() => []);
  h.retain.mockImplementation(async () => undefined);
  h.recall.mockImplementation(async () => ({ memories: [] }));
  h.isScheduled.mockImplementation(() => false);
  h.implicit.mockImplementation(() => "neutral");
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  process.env[OWNER_ENV] = OWNER;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env[OWNER_ENV];
});

const logLines = (spy: ReturnType<typeof vi.spyOn>): string[] =>
  spy.mock.calls.map((c: unknown[]) => c.map((x) => String(x)).join(" "));

describe("ritual delivery of a completed task", () => {
  function ritualRouter(taskId: string, ritualId: string) {
    const router = newRouter();
    router["ritualWatches"].set(taskId, ritualId);
    // A pending reply under the same id must stay untouched.
    router["pendingReplies"].set(taskId, pendingFor("telegram", OWNER) as never);
    const broadcast = vi.fn(async (_t: string) => undefined);
    const seenTask: Array<string | null> = [];
    spyPrivate(router, "broadcastToAll").mockImplementation((t) => {
      seenTask.push(router["broadcastingTaskId"]);
      return broadcast(t as string);
    });
    const sendSpy = spyPrivate(router, "sendLLMReplyToChannel").mockImplementation(() => {});
    return { router, broadcast, seenTask, sendSpy };
  }

  it("removes the watch, then asks the policy with ritual id, task id and text, and traces a withheld report with its reason", async () => {
    const { router, broadcast, sendSpy } = ritualRouter("task-zz-r1", "ritual-zz-a");
    const watchAtPolicy: boolean[] = [];
    h.policy.mockImplementation(() => {
      watchAtPolicy.push(router["ritualWatches"].has("task-zz-r1"));
      return { deliver: false, reason: "unchanged", text: "", fingerprint: null, words: 0, droppedItems: 0 };
    });

    router["handleTaskCompleted"](completed("task-zz-r1", "informe sintetico zz"));

    expect(h.policy).toHaveBeenCalledTimes(1);
    expect(h.policy).toHaveBeenCalledWith("ritual-zz-a", "task-zz-r1", "informe sintetico zz");
    expect(watchAtPolicy).toEqual([false]);
    const traces = tracesFor("task-zz-r1");
    expect(traces).toHaveLength(1);
    expect(traces[0]).toMatchObject({ attrs: { reason: "unchanged" } });
    expect(typeof traces[0].name).toBe("string");
    expect(
      logLines(logSpy).some((l) => l.includes("ritual-zz-a") && l.includes("unchanged")),
    ).toBe(true);
    expect(broadcast).not.toHaveBeenCalled();
    await settle();
    expect(h.recordTokens).not.toHaveBeenCalled();
    expect(router["pendingReplies"].has("task-zz-r1")).toBe(true);
    expect(sendSpy).not.toHaveBeenCalled();
    expect(h.writeEpisodic).not.toHaveBeenCalled();
  });

  it("broadcasts the policy's text (not the raw report) under the task id, with no trace", async () => {
    const { router, broadcast, seenTask } = ritualRouter("task-zz-r2", "ritual-zz-b");
    h.policy.mockReturnValue({ deliver: true, reason: "default", text: "texto filtrado zz", fingerprint: null, words: 3, droppedItems: 0 });

    router["handleTaskCompleted"](completed("task-zz-r2", "informe crudo zz"));

    expect(h.policy).toHaveBeenCalledWith("ritual-zz-b", "task-zz-r2", "informe crudo zz");
    expect(broadcast).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith("texto filtrado zz");
    expect(seenTask).toEqual(["task-zz-r2"]);
    expect(router["broadcastingTaskId"]).toBeNull();
    expect(tracesFor("task-zz-r2")).toHaveLength(0);
    expect(router["ritualWatches"].has("task-zz-r2")).toBe(false);
    await settle();
    expect(router["pendingReplies"].has("task-zz-r2")).toBe(true);
  });

  it("logs a failed broadcast instead of throwing", async () => {
    const { router, broadcast } = ritualRouter("task-zz-r3", "ritual-zz-c");
    h.policy.mockReturnValue({ deliver: true, reason: "default", text: "texto zz", fingerprint: null, words: 2, droppedItems: 0 });
    const boom = new Error("zz-broadcast-down");
    broadcast.mockRejectedValueOnce(boom);

    expect(() =>
      router["handleTaskCompleted"](completed("task-zz-r3", "informe zz")),
    ).not.toThrow();
    await vi.waitFor(() =>
      expect(errorSpy.mock.calls.some((c: unknown[]) => c.includes(boom))).toBe(true),
    );
  });

  it("an empty report skips the policy and traces the same event with the router's own reason", () => {
    const { router, broadcast } = ritualRouter("task-zz-r4", "ritual-zz-d");
    router["ritualWatches"].set("task-zz-r5", "ritual-zz-d");
    h.policy.mockReturnValue({ deliver: false, reason: "unchanged", text: "", fingerprint: null, words: 0, droppedItems: 0 });

    router["handleTaskCompleted"](completed("task-zz-r4", "informe zz"));
    router["handleTaskCompleted"](completed("task-zz-r5", ""));

    expect(h.policy).toHaveBeenCalledTimes(1);
    const withheld = tracesFor("task-zz-r4");
    const empty = tracesFor("task-zz-r5");
    expect(empty).toHaveLength(1);
    expect(empty[0].name).toBe(withheld[0].name);
    expect(typeof empty[0].attrs?.reason).toBe("string");
    expect(empty[0].attrs?.reason).not.toBe("unchanged");
    expect(broadcast).not.toHaveBeenCalled();
    expect(router["ritualWatches"].has("task-zz-r5")).toBe(false);
  });

  it("records the tokens of a budget-aware ritual with ritual id and task id", async () => {
    const { router } = ritualRouter("task-zz-r6", "market-morning-scan");
    h.policy.mockReturnValue({ deliver: false, reason: "unchanged", text: "", fingerprint: null, words: 0, droppedItems: 0 });

    router["handleTaskCompleted"](completed("task-zz-r6", "informe zz"));

    await settle();
    expect(h.recordTokens.mock.calls).toEqual([["market-morning-scan", "task-zz-r6"]]);
  });

  it("records the tokens of the other budget-aware ritual also on an empty report", async () => {
    const { router } = ritualRouter("task-zz-r7", "market-eod-scan");

    router["handleTaskCompleted"](completed("task-zz-r7", ""));

    await settle();
    expect(tracesFor("task-zz-r7")).toHaveLength(1);
    expect(h.recordTokens.mock.calls).toEqual([["market-eod-scan", "task-zz-r7"]]);
  });

  it("logs a failed token record instead of throwing", async () => {
    const { router } = ritualRouter("task-zz-r8", "market-eod-scan");
    h.policy.mockReturnValue({ deliver: false, reason: "unchanged", text: "", fingerprint: null, words: 0, droppedItems: 0 });
    const boom = new Error("zz-budget-down");
    h.recordTokens.mockImplementation(() => {
      throw boom;
    });

    router["handleTaskCompleted"](completed("task-zz-r8", "informe zz"));

    await vi.waitFor(() =>
      expect(errorSpy.mock.calls.some((c: unknown[]) => c.includes(boom))).toBe(true),
    );
  });
});

describe("scheduled delivery of a completed task", () => {
  function scheduledRouter(taskId: string) {
    const router = newRouter();
    router["pendingReplies"].set(taskId, pendingFor("telegram", OWNER) as never);
    h.isScheduled.mockImplementation((id) => id === taskId);
    const seenTask: Array<string | null> = [];
    h.scheduledResult.mockImplementation(() => {
      seenTask.push(router["broadcastingTaskId"]);
    });
    const sendSpy = spyPrivate(router, "sendLLMReplyToChannel").mockImplementation(() => {});
    return { router, seenTask, sendSpy };
  }

  it("reads the store by task id and hands task, text, status and tool calls to the result handler under the task id", () => {
    const { router, seenTask, sendSpy } = scheduledRouter("task-zz-s1");
    h.dbGet
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({
        status: "completed_with_concerns",
        output: JSON.stringify({ toolCalls: ["zz_tool_a", "zz_tool_b"] }),
      });

    router["handleTaskCompleted"](completed("task-zz-s1", "resultado programado zz"));

    expect(h.dbGet).toHaveBeenCalledTimes(2);
    expect(h.dbGet.mock.calls[1]).toEqual(["task-zz-s1"]);
    expect(h.scheduledResult).toHaveBeenCalledTimes(1);
    expect(h.scheduledResult).toHaveBeenCalledWith(
      "task-zz-s1",
      "resultado programado zz",
      "completed_with_concerns",
      ["zz_tool_a", "zz_tool_b"],
    );
    expect(seenTask).toEqual(["task-zz-s1"]);
    expect(router["broadcastingTaskId"]).toBeNull();
    expect(router["pendingReplies"].has("task-zz-s1")).toBe(true);
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("passes no tool calls when the stored output is malformed, and keeps the status", () => {
    const { router } = scheduledRouter("task-zz-s2");
    h.dbGet
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ status: "failed", output: "{not json zz" });

    router["handleTaskCompleted"](completed("task-zz-s2", "resultado zz"));

    expect(h.scheduledResult).toHaveBeenCalledWith("task-zz-s2", "resultado zz", "failed", undefined);
  });

  it("passes an empty text, no status and no tool calls when there is no text and no row", () => {
    const { router } = scheduledRouter("task-zz-s3");

    router["handleTaskCompleted"](completed("task-zz-s3", ""));

    expect(h.scheduledResult).toHaveBeenCalledWith("task-zz-s3", "", undefined, undefined);
  });

  it("passes no tool calls when the row has no output", () => {
    const { router } = scheduledRouter("task-zz-s4");
    h.dbGet
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce({ status: "completed", output: null });

    router["handleTaskCompleted"](completed("task-zz-s4", "resultado zz"));

    expect(h.scheduledResult).toHaveBeenCalledWith("task-zz-s4", "resultado zz", "completed", undefined);
  });
});

describe("episodic memory write of a chat reply", () => {
  function chatRouter(Ctor: typeof MessageRouter = MessageRouter) {
    const router = newRouter(Ctor);
    const sendSpy = spyPrivate(router, "sendLLMReplyToChannel").mockImplementation(() => {});
    return { router, sendSpy };
  }

  it("writes the user turn, then the reply, for the owner's chat on that channel", async () => {
    const { router, sendSpy } = chatRouter();
    router["pendingReplies"].set("task-zz-e1", pendingFor("telegram", OWNER) as never);

    router["handleTaskCompleted"](completed("task-zz-e1", "respuesta sintetica zz"));

    await vi.waitFor(() => expect(h.writeEpisodic).toHaveBeenCalledTimes(2));
    const sent = sendSpy.mock.calls[0][2] as string;
    expect(sent).toContain("respuesta sintetica zz");
    const first = h.writeEpisodic.mock.calls[0][0] as Record<string, unknown>;
    const second = h.writeEpisodic.mock.calls[1][0] as Record<string, unknown>;
    expect(first).toEqual({
      taskId: "task-zz-e1",
      role: expect.any(String),
      content: "pregunta sintetica zz",
      channel: "telegram",
    });
    expect(second).toEqual({
      taskId: "task-zz-e1",
      role: expect.any(String),
      content: sent,
      channel: "telegram",
    });
    expect(first.role).not.toBe(second.role);
    expect(
      logLines(warnSpy).some((l) => l.includes(OWNER_ENV)),
    ).toBe(false);
  });

  it("writes the reply as delivered (with the graded-down caveat), not the raw model text", async () => {
    const { router, sendSpy } = chatRouter();
    h.dbGet.mockImplementation(() => ({
      status: "completed_with_concerns",
      agent_type: "heavy",
      spawn_type: "chat",
      title: "zz-title",
    }));
    router["pendingReplies"].set("task-zz-e9", pendingFor("telegram", OWNER) as never);

    router["handleTaskCompleted"](completed("task-zz-e9", "respuesta cruda zz"));

    await vi.waitFor(() => expect(h.writeEpisodic).toHaveBeenCalledTimes(2));
    const sent = sendSpy.mock.calls[0][2] as string;
    expect(sent).toContain("respuesta cruda zz");
    expect(sent).not.toBe("respuesta cruda zz");
    expect((h.writeEpisodic.mock.calls[1][0] as Record<string, unknown>).content).toBe(sent);
  });

  it("writes nothing for another chat on the owner's channel, or for the owner's id on another channel", async () => {
    const { router } = chatRouter();
    router["pendingReplies"].set("task-zz-e2", pendingFor("telegram", "zz-other-2") as never);
    router["pendingReplies"].set("task-zz-e3", pendingFor("whatsapp", OWNER) as never);

    router["handleTaskCompleted"](completed("task-zz-e2", "respuesta zz"));
    router["handleTaskCompleted"](completed("task-zz-e3", "respuesta zz"));
    await settle();

    expect(h.writeEpisodic).not.toHaveBeenCalled();
  });

  it("writes before the stop of a non-owner turn", async () => {
    const { router } = chatRouter();
    router["pendingReplies"].set(
      "task-zz-e4",
      pendingFor("telegram", OWNER, { rerunSpec: { restricted: true } }) as never,
    );

    router["handleTaskCompleted"](completed("task-zz-e4", "respuesta zz"));

    await vi.waitFor(() => expect(h.writeEpisodic).toHaveBeenCalledTimes(2));
    expect(h.retain).not.toHaveBeenCalled();
  });

  it("logs a warning with the error text when a write fails", async () => {
    const { router } = chatRouter();
    router["pendingReplies"].set("task-zz-e5", pendingFor("telegram", OWNER) as never);
    h.writeEpisodic.mockImplementationOnce(() => {
      throw new Error("zz-jme-down");
    });

    router["handleTaskCompleted"](completed("task-zz-e5", "respuesta zz"));

    await vi.waitFor(() =>
      expect(
        warnSpy.mock.calls.some(
          (c: unknown[]) => typeof c[0] === "string" && c[1] === "zz-jme-down",
        ),
      ).toBe(true),
    );
    expect(h.writeEpisodic).toHaveBeenCalledTimes(1);
  });

  it("warns once per process when the owner id is unset (fresh module)", async () => {
    delete process.env[OWNER_ENV];
    vi.resetModules();
    const fresh = await import("./router.js");
    const { router } = chatRouter(fresh.MessageRouter);
    router["pendingReplies"].set("task-zz-e6", pendingFor("telegram", "zz-other-2") as never);
    router["pendingReplies"].set("task-zz-e7", pendingFor("telegram", "zz-other-2") as never);

    router["handleTaskCompleted"](completed("task-zz-e6", "respuesta zz"));
    router["handleTaskCompleted"](completed("task-zz-e7", "respuesta zz"));
    await settle();

    expect(logLines(warnSpy).filter((l) => l.includes(OWNER_ENV))).toHaveLength(1);
    expect(h.writeEpisodic).not.toHaveBeenCalled();
  });

  it("does not warn when the owner id is set (fresh module)", async () => {
    vi.resetModules();
    const fresh = await import("./router.js");
    const { router } = chatRouter(fresh.MessageRouter);
    router["pendingReplies"].set("task-zz-e8", pendingFor("telegram", "zz-other-2") as never);

    router["handleTaskCompleted"](completed("task-zz-e8", "respuesta zz"));
    await settle();

    expect(logLines(warnSpy).filter((l) => l.includes(OWNER_ENV))).toHaveLength(0);
  });
});

describe("implicit feedback of an inbound turn", () => {
  let router: MessageRouter;
  let taskSeq = 0;

  const msg = (text: string): IncomingMessage => ({
    channel: "whatsapp",
    from: "5210000000001@s.whatsapp.net",
    text,
    timestamp: new Date(),
  });

  beforeEach(() => {
    router = newRouter();
    h.submitTask.mockImplementation(async () => ({
      taskId: `task-zz-in-${++taskSeq}`,
      agentType: "fast",
    }));
    h.scopeTools
      .mockReturnValueOnce({
        tools: ["zz_tool"],
        activeGroups: ["grp-a", "grp-x"],
        baseGroups: ["grp-a"],
        requestGroups: ["grp-a"],
      })
      .mockReturnValueOnce({
        tools: ["zz_tool"],
        activeGroups: ["grp-b", "grp-y"],
        baseGroups: ["grp-b"],
        requestGroups: ["grp-b"],
      });
  });

  afterEach(() => {
    for (const p of router["pendingReplies"].values()) {
      clearTimeout(p.interimTimer);
      clearTimeout(p.finalTimer);
      clearTimeout(p.abandonTimer);
    }
  });

  async function twoTurns(tk: string, feedbackTaskId: string | null) {
    await router["submitInboundTask"](msg("primer mensaje zz"), tk, null);
    await router["submitInboundTask"](msg("segundo mensaje zz"), tk, feedbackTaskId);
  }

  it("compares this turn's base groups with the prior turn's (stored before), and records the signal twice and a journal line", async () => {
    h.implicit.mockReturnValue("rephrase");

    await twoTurns("tk-zz-imp-1", "task-zz-fb1");

    expect(h.implicit).toHaveBeenCalledTimes(1);
    expect(h.implicit).toHaveBeenCalledWith(
      new Set(["grp-b"]),
      new Set(["grp-a"]),
      "segundo mensaje zz",
      "primer mensaje zz",
    );
    expect(h.linkFeedback).toHaveBeenCalledTimes(1);
    expect(h.recordFeedback).toHaveBeenCalledTimes(1);
    const [linkId, linkSignal] = h.linkFeedback.mock.calls[0] as [string, string];
    const [recId, recSignal] = h.recordFeedback.mock.calls[0] as [string, string];
    expect(linkId).toBe("task-zz-fb1");
    expect(recId).toBe("task-zz-fb1");
    expect(recSignal).toBe(linkSignal);
    expect(linkSignal.endsWith("rephrase")).toBe(true);
    expect(linkSignal).not.toBe("rephrase");
    expect(h.linkFeedback.mock.invocationCallOrder[0]).toBeLessThan(
      h.recordFeedback.mock.invocationCallOrder[0],
    );
    expect(
      logLines(logSpy).some((l) => l.includes("task-zz-fb1") && l.includes("rephrase")),
    ).toBe(true);
  });

  it("still records the outcome and the journal line when the scope link throws", async () => {
    h.implicit.mockReturnValue("positive");
    h.linkFeedback.mockImplementation(() => {
      throw new Error("zz-telemetry-down");
    });

    await twoTurns("tk-zz-imp-2", "task-zz-fb2");

    expect(h.recordFeedback).toHaveBeenCalledTimes(1);
    expect(h.recordFeedback.mock.calls[0][0]).toBe("task-zz-fb2");
    expect(String(h.recordFeedback.mock.calls[0][1]).endsWith("positive")).toBe(true);
    expect(
      logLines(logSpy).some((l) => l.includes("task-zz-fb2") && l.includes("positive")),
    ).toBe(true);
  });

  it("does nothing for a neutral signal", async () => {
    h.implicit.mockReturnValue("neutral");

    await twoTurns("tk-zz-imp-3", "task-zz-fb3");

    expect(h.implicit).toHaveBeenCalledTimes(1);
    expect(h.linkFeedback).not.toHaveBeenCalled();
    expect(h.recordFeedback).not.toHaveBeenCalled();
    expect(logLines(logSpy).some((l) => l.includes("task-zz-fb3"))).toBe(false);
  });

  it("does nothing without a prior turn or without a feedback task id", async () => {
    h.implicit.mockReturnValue("rephrase");

    await router["submitInboundTask"](msg("primer mensaje zz"), "tk-zz-imp-4", "task-zz-fb4");
    await router["submitInboundTask"](msg("segundo mensaje zz"), "tk-zz-imp-4", null);

    expect(h.implicit).not.toHaveBeenCalled();
    expect(h.linkFeedback).not.toHaveBeenCalled();
    expect(h.recordFeedback).not.toHaveBeenCalled();
  });
});
