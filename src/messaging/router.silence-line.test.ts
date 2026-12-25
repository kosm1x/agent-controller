/**
 * The line about a long silence that follows the time line of the current
 * message: the same on the first run, on a re-run with a wider scope and on
 * the continuation after a confirmation, and only in what the submitted task
 * reads. The store is the real schema in memory; every module that reaches
 * outside the process is mocked (as in router.exchange-time.test.ts); private
 * methods are reached by bracket access.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ConversationTurn } from "../runners/types.js";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  retain: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
  classify: vi.fn(async (..._a: unknown[]): Promise<null> => null),
  enrich: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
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
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({
    backend: "sqlite",
    retain: (...a: unknown[]) => h.retain(...a),
    recall: vi.fn(async () => []),
  }),
  initMemoryService: vi.fn().mockResolvedValue(undefined),
  resetMemoryService: vi.fn(),
}));
vi.mock("../memory/jme.js", () => ({
  writeEpisodic: vi.fn(),
  queryMemory: vi.fn().mockResolvedValue([]),
}));
vi.mock("../intelligence/enrichment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/enrichment.js")>()),
  enrichContext: (...a: unknown[]) => h.enrich(...a),
}));
vi.mock("../intelligence/execution-patterns.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/execution-patterns.js")>()),
  findRelevantPatterns: vi.fn(() => ""),
  extractPattern: vi.fn(async () => {}),
}));
vi.mock("./scope-classifier.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scope-classifier.js")>()),
  classifyScopeGroups: (...a: unknown[]) => h.classify(...a),
}));
vi.mock("./message-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-scope.js")>()),
  scopeToolsForMessage: () => ({
    tools: ["zz_tool"],
    activeGroups: ["grp-a"],
    baseGroups: ["grp-a"],
    requestGroups: ["grp-a"],
  }),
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

import { closeDatabase, initDatabase } from "../db/index.js";
import { peekToolEvidence } from "../lib/v8-4/numbers.js";
import { MessageRouter, _testSeedThread, _testThreadEntries } from "./router.js";

const OWNER_ENV = "TELEGRAM_OWNER_CHAT_ID";
const OWNER = "zz-owner-1";
/** 2026-01-01T03:04:05Z: 21:04 of the day before in Mexico City. */
const T0 = 1_767_236_645_000;
const HOUR = 3_600_000;
const TEXT = "pregunta sintetica zz";
const LINE =
  "\n[Intercambio anterior: 2025-12-31 06:04 CDMX, unas 15 horas antes de este mensaje]";
const timeLine = (time: string) => `[Hoy: 2025-12-31 (miércoles), ${time} CDMX]`;

let seq = 0;
let submitted = 0;
let router: MessageRouter;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: T0,
  });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  initDatabase(":memory:");
  submitted = 0;
  for (const fn of [h.submitTask, h.retain, h.classify, h.enrich]) fn.mockReset();
  h.submitTask.mockImplementation(async () => ({
    taskId: `task-zz-sl-${seq}-${++submitted}`,
    agentType: "fast",
  }));
  h.retain.mockResolvedValue(undefined);
  h.classify.mockResolvedValue(null);
  h.enrich.mockResolvedValue({
    contextBlock: "",
    toolHints: [],
    matchedSkillIds: [],
    confidence: "low",
  });
  vi.stubEnv(OWNER_ENV, OWNER);
  router = new MessageRouter();
  router.registerChannel({
    name: "telegram",
    start: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue("msg-zz"),
    onMessage: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn(() => true),
  } satisfies ChannelAdapter);
});

afterEach(() => {
  for (const p of router["pendingReplies"].values()) {
    clearTimeout(p.interimTimer);
    clearTimeout(p.finalTimer);
    clearTimeout(p.abandonTimer);
  }
  closeDatabase();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const incoming = (over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  channel: "telegram",
  from: OWNER,
  text: TEXT,
  timestamp: new Date(),
  ...over,
});

/** Submits a message that arrives now, after one exchange with the given time. */
async function chat(exchangeAt: unknown, over: Partial<IncomingMessage> = {}) {
  const tk = `telegram:zz-sl-${++seq}`;
  const entry = { text: "User: zz-q1\nJarvis: zz-a1", exchangeAt };
  _testSeedThread(tk, [entry as { text: string; exchangeAt?: number }]);
  const msg = incoming(over);
  await router["submitInboundTask"](msg, tk, null);
  const taskId = `task-zz-sl-${seq}-1`;
  return { tk, msg, taskId, pending: router["pendingReplies"].get(taskId)! };
}

/** The current message as the given submitted task reads it. */
const currentOf = (call: number): string =>
  (
    h.submitTask.mock.calls[call]![0] as { conversationHistory: ConversationTurn[] }
  ).conversationHistory.at(-1)!.content;

const rerun = async ({ taskId, pending }: Awaited<ReturnType<typeof chat>>) => {
  expect(router["rerunWithWiderScope"](taskId, pending, ["zz_tool"], true)).toBe("rerun");
  await vi.advanceTimersByTimeAsync(0);
};

const resume = async ({ msg, tk, taskId, pending }: Awaited<ReturnType<typeof chat>>) => {
  router["submitConfirmationContinuation"](
    msg,
    tk,
    { taskId, argsSha256s: [], originalRequest: TEXT, confirmed: [], spec: pending.rerunSpec! },
    [{ item: { toolName: "zz_tool", summary: "zz-step", args: {} }, result: "zz-done" }] as never,
    ["zz-done"],
  );
  await vi.advanceTimersByTimeAsync(0);
};

describe("the line about a long silence", () => {
  it("follows the time line of the first run", async () => {
    await chat(T0 - 15 * HOUR);
    expect(currentOf(0)).toBe(`${timeLine("21:04")}${LINE}\n\n${TEXT}`);
  });

  it("is the same on a later re-run with a wider scope, under that run's time line", async () => {
    const turn = await chat(T0 - 15 * HOUR);
    vi.setSystemTime(T0 + HOUR);
    await rerun(turn);
    expect(currentOf(1)).toBe(`${timeLine("22:04")}${LINE}\n\n${TEXT}`);
  });

  it("is the same on a later continuation after a confirmation, under that run's time line", async () => {
    const turn = await chat(T0 - 15 * HOUR);
    vi.setSystemTime(T0 + HOUR);
    await resume(turn);
    expect(currentOf(1).startsWith(`${timeLine("22:04")}${LINE}\n\n${TEXT}\n\n`)).toBe(true);
  });

  it("stands between the time line and the line of the /loop mode", async () => {
    await chat(T0 - 15 * HOUR, { loop: true });
    expect(currentOf(0).startsWith(`${timeLine("21:04")}${LINE}\n[MODO /loop`)).toBe(true);
  });

  it.each([
    ["is exactly two hours old", T0 - 2 * HOUR],
    ["has a text in its time field", "2025-12-31 12:04:05"],
    ["has no time", undefined],
    ["is later than the message", T0 + 3 * HOUR],
  ])("is absent from all three when the exchange %s", async (_name, exchangeAt) => {
    const turn = await chat(exchangeAt);
    vi.setSystemTime(T0 + HOUR);
    await rerun(turn);
    await resume(turn);
    expect(currentOf(0)).toBe(`${timeLine("21:04")}\n\n${TEXT}`);
    expect(currentOf(1)).toBe(`${timeLine("22:04")}\n\n${TEXT}`);
    expect(currentOf(2).startsWith(`${timeLine("22:04")}\n\n${TEXT}\n\n`)).toBe(true);
  });

  it("is absent when the thread has no earlier exchange", async () => {
    await router["submitInboundTask"](incoming(), `telegram:zz-sl-${++seq}`, null);
    expect(currentOf(0)).toBe(`${timeLine("21:04")}\n\n${TEXT}`);
  });

  it("measures from the message's arrival, one millisecond past two hours included", async () => {
    await chat(T0 - 2 * HOUR, { timestamp: new Date(T0 + 1) });
    expect(currentOf(0)).toContain("CDMX, unas 2 horas antes de este mensaje]\n\n");
  });
});

describe("outside the submitted task", () => {
  it("the scope classifier, the context gathering and the figure evidence get the message without the line", async () => {
    const turn = await chat(T0 - 15 * HOUR);
    await rerun(turn);
    expect(currentOf(1)).toContain(LINE);
    expect(h.classify).toHaveBeenCalled();
    expect(h.enrich).toHaveBeenCalled();
    const evidence = [1, 2].map((n) => peekToolEvidence(`task-zz-sl-${seq}-${n}`));
    expect(evidence[0]).toContain(TEXT);
    expect(evidence[1]).toEqual(evidence[0]);
    const read = JSON.stringify([h.classify.mock.calls, h.enrich.mock.calls, evidence]);
    expect(read).toContain(TEXT);
    expect(read).not.toContain("Intercambio anterior");
  });

  it("the stored exchange and the thread entry hold the message without the line", async () => {
    const { tk, taskId } = await chat(T0 - 15 * HOUR);
    router["handleTaskCompleted"]({
      task_id: taskId,
      agent_id: "fast",
      result: "zz-answer",
      duration_ms: 1,
    } as never);
    await vi.advanceTimersByTimeAsync(0);
    const exchange = `User: ${TEXT}\nJarvis: zz-answer`;
    expect(h.retain.mock.calls.map(([text]) => text)).toEqual([exchange]);
    expect(_testThreadEntries(tk).map((e) => e.text)).toEqual(["User: zz-q1\nJarvis: zz-a1", exchange]);
  });
});
