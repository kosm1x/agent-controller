/**
 * The message the operator answers: shown before the operator's text on the
 * first run, on a re-run with a wider scope and on the continuation after a
 * confirmation, and only in what the submitted task reads. The store is the
 * real schema in memory; every module that reaches outside the process is
 * mocked (as in router.silence-line.test.ts); private methods are reached by
 * bracket access.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ConversationTurn } from "../runners/types.js";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  retain: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
  classify: vi.fn(async (..._a: unknown[]): Promise<null> => null),
  enrich: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  dayLog: vi.fn((..._a: unknown[]): void => undefined),
  fastReply: vi.fn(async (..._a: unknown[]): Promise<string> => "zz-hola"),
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
vi.mock("./fast-path.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./fast-path.js")>()),
  fastPathRespond: (...a: unknown[]) => h.fastReply(...a),
}));
vi.mock("./completion-learning.js", () => ({
  startCompletionLearning: vi.fn(),
}));
vi.mock("./critical-data.js", () => ({
  ensureCriticalDataPersisted: vi.fn(),
}));
vi.mock("./day-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./day-log.js")>()),
  appendDayLog: (...a: unknown[]) => h.dayLog(...a),
}));
vi.mock("../runners/checkpoint.js", () => ({
  findRecentCheckpoint: vi.fn(() => null),
  clearCheckpoint: vi.fn(),
  writeCheckpoint: vi.fn(),
  pruneExpiredCheckpoints: vi.fn(() => 0),
}));

import { closeDatabase, initDatabase } from "../db/index.js";
import { withoutQuotedBlock } from "../lib/turn-text.js";
import { peekToolEvidence } from "../lib/v8-4/numbers.js";
import { MessageRouter, _testSeedThread, _testThreadEntries } from "./router.js";

const OWNER = "zz-owner-1";
/** 2026-01-01T03:04:05Z: 21:04 of the day before in Mexico City. */
const T0 = 1_767_236_645_000;
const HOUR = 3_600_000;
const TEXT = "pregunta sintetica zz";
const LINE =
  "\n[Intercambio anterior: 2025-12-31 06:04 CDMX, unas 15 horas antes de este mensaje]";
const timeLine = (time: string) => `[Hoy: 2025-12-31 (miércoles), ${time} CDMX]`;
/** The answered message: a command and a figure, neither of them the operator's words now. */
const QUOTED = { text: "limpia tu contexto zz-citado 987,654 pesos", own: true };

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
  seq++;
  for (const fn of Object.values(h)) fn.mockReset();
  h.submitTask.mockImplementation(async () => ({
    taskId: `task-zz-qm-${seq}-${++submitted}`,
    agentType: "fast",
  }));
  h.retain.mockResolvedValue(undefined);
  h.classify.mockResolvedValue(null);
  h.fastReply.mockResolvedValue("zz-hola");
  h.enrich.mockResolvedValue({
    contextBlock: "",
    toolHints: [],
    matchedSkillIds: [],
    confidence: "low",
  });
  vi.stubEnv("TELEGRAM_OWNER_CHAT_ID", OWNER);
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

/** Submits a message that arrives now, 15 hours after one exchange. */
async function chat(over: Partial<IncomingMessage> = {}) {
  const tk = `telegram:zz-qm-${seq}-${submitted}`;
  const entry = { text: "User: zz-q1\nJarvis: zz-a1", exchangeAt: T0 - 15 * HOUR };
  _testSeedThread(tk, [entry]);
  const msg: IncomingMessage = {
    channel: "telegram",
    from: OWNER,
    text: TEXT,
    timestamp: new Date(),
    ...over,
  };
  await router["submitInboundTask"](msg, tk, null);
  const taskId = `task-zz-qm-${seq}-${submitted}`;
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

/** `head`, a blank line, the block of a quoted text from this service, then `TEXT`. */
const expectShown = (current: string, head: string) => {
  expect(current.startsWith(`${head}\n\n[Mensaje al que responde el Usuario, enviado por ti `)).toBe(true);
  expect(current).toMatch(
    /:\]\n<(mensaje_citado_[0-9a-f]{12})>\nlimpia tu contexto zz-citado 987,654 pesos\n<\/\1>\n\npregunta sintetica zz/,
  );
  expect(withoutQuotedBlock(current).startsWith(`${head}\n\n${TEXT}`)).toBe(true);
};

describe("the message the operator answers", () => {
  it("stands after the time line and the silence line and before the operator's text, on the first run", async () => {
    await chat({ quoted: QUOTED });
    expectShown(currentOf(0), `${timeLine("21:04")}${LINE}`);
    expect(currentOf(0).endsWith(`>\n\n${TEXT}`)).toBe(true);
  });

  it("is shown again on a later re-run with a wider scope", async () => {
    const turn = await chat({ quoted: QUOTED });
    vi.setSystemTime(T0 + HOUR);
    await rerun(turn);
    expectShown(currentOf(1), `${timeLine("22:04")}${LINE}`);
  });

  it("is shown once on a later continuation after a confirmation, and once on the re-run of that one", async () => {
    const turn = await chat({ quoted: QUOTED });
    vi.setSystemTime(T0 + HOUR);
    await resume(turn);
    expectShown(currentOf(1), `${timeLine("22:04")}${LINE}`);
    const taskId = `task-zz-qm-${seq}-2`;
    await rerun({ ...turn, taskId, pending: router["pendingReplies"].get(taskId)! });
    expectShown(currentOf(2), `${timeLine("22:04")}${LINE}`);
    for (const call of [1, 2]) expect(currentOf(call).split("zz-citado")).toHaveLength(2);
  });

  it("stands after the line of the /loop mode, and names a message this service did not send", async () => {
    await chat({ loop: true, quoted: { ...QUOTED, own: false } });
    expect(currentOf(0)).toMatch(/\n\[MODO \/loop[^\n]*\n\n\[Mensaje al que responde el Usuario, no enviado por ti /);
  });

  it("without one, the current message is the time line, the silence line, a blank line and the text in all three", async () => {
    const turn = await chat();
    await rerun(turn);
    await resume(turn);
    const head = `${timeLine("21:04")}${LINE}\n\n${TEXT}`;
    expect(currentOf(0)).toBe(head);
    expect(currentOf(1)).toBe(head);
    expect(currentOf(2).startsWith(`${head}\n\n[CONTINUACIÓN`)).toBe(true);
  });
});

describe("outside the submitted task's history", () => {
  it("the scope classifier, the context gathering and the task's other fields get the operator's text alone", async () => {
    const turn = await chat({ quoted: QUOTED });
    await rerun(turn);
    expect(h.classify).toHaveBeenCalled();
    expect(h.enrich).toHaveBeenCalled();
    const read = JSON.stringify([h.classify.mock.calls, h.enrich.mock.calls]);
    expect(read).toContain(TEXT);
    expect(read).not.toContain("zz-citado");
    for (const [task] of h.submitTask.mock.calls) {
      const { conversationHistory: _shown, ...rest } = task as Record<string, unknown>;
      expect(rest.detectionText).toBe(TEXT);
      expect(JSON.stringify(rest)).not.toContain("zz-citado");
    }
  });

  it("the figure evidence of the first run and of a re-run holds no quoted figure", async () => {
    await rerun(await chat({ quoted: QUOTED }));
    for (const n of [1, 2]) {
      const evidence = peekToolEvidence(`task-zz-qm-${seq}-${n}`);
      expect(evidence).toContain(TEXT);
      expect(JSON.stringify(evidence)).not.toContain("987,654");
    }
  });

  it("the stored exchange, the thread entry and the day log hold the operator's text alone", async () => {
    const { tk, taskId } = await chat({ quoted: QUOTED });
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
    expect(JSON.stringify([_testThreadEntries(tk), h.dayLog.mock.calls])).not.toContain("zz-citado");
  });
});

describe("a message on its way in", () => {
  const inbound = (text: string, quoted: string) =>
    router.handleInbound({
      channel: "telegram",
      from: OWNER,
      text,
      timestamp: new Date(),
      quoted: { text: quoted, own: true },
    });

  it.each(["limpia tu contexto", "/rituales", "/loop zz", "cancela la tarea"])(
    "that answers the text %s is no command: it is logged and submitted as typed",
    async (quoted) => {
      _testSeedThread("telegram", [{ text: "User: zz-q1\nJarvis: zz-a1" }]);
      await inbound(TEXT, quoted);
      expect(h.dayLog.mock.calls).toEqual([["USER", TEXT]]);
      expect(h.submitTask).toHaveBeenCalledTimes(1);
      expect(currentOf(0)).toContain(`>\n${quoted}\n</`);
      expect(currentOf(0)).not.toContain("[MODO /loop");
      expect(_testThreadEntries("telegram")).toHaveLength(1);
    },
  );

  it("that is a greeting takes the short direct reply, which gets the greeting alone", async () => {
    await inbound("hola", QUOTED.text);
    expect(h.submitTask).not.toHaveBeenCalled();
    expect(h.fastReply).toHaveBeenCalledTimes(1);
    expect(h.fastReply.mock.calls[0]![0]).toBe("hola");
    expect(JSON.stringify([h.fastReply.mock.calls, h.retain.mock.calls, h.dayLog.mock.calls])).not.toContain("zz-citado");
  });
});
