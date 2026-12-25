/**
 * The time of an exchange in the conversation thread: stamped when the
 * exchange is added, taken from the stored row when the thread is rebuilt, and
 * carried by both of its turns to the submitted task. The store is the real
 * schema in memory; every module that reaches outside the process is mocked
 * (as in router.memory-trace.test.ts); private methods are reached by bracket
 * access.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ConversationTurn } from "../runners/types.js";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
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
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({
    backend: "sqlite",
    retain: vi.fn(async () => undefined),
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

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import {
  MessageRouter,
  _testPushToThread,
  _testSeedThread,
  _testThreadEntries,
  _testThreadTurns,
} from "./router.js";

const OWNER_ENV = "TELEGRAM_OWNER_CHAT_ID";
const OWNER = "zz-owner-1";
/** 2026-01-01T03:04:05Z. */
const T0 = 1_767_236_645_000;
const MINUTE = 60_000;

let seq = 0;
/** A thread key of its own per case; its rows are read by the tag "telegram". */
const freshKey = () => `telegram:zz-${++seq}`;

const store = (content: string, createdAt: string) =>
  getDatabase()
    .prepare("INSERT INTO conversations (tags, content, created_at) VALUES (?, ?, ?)")
    .run('["telegram"]', content, createdAt);

const exchange = (n: number) => `User: zz-q${n}\nJarvis: zz-a${n}`;
const turns = (n: number, exchangeAt?: number): ConversationTurn[] =>
  (["user", "assistant"] as const).map((role) => ({
    role,
    content: `zz-${role === "user" ? "q" : "a"}${n}`,
    ...(exchangeAt !== undefined && { exchangeAt }),
  }));

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: T0,
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an exchange added to the thread", () => {
  it("carries the clock's time, and a later one its own, on both turns", () => {
    const tk = freshKey();
    _testPushToThread(tk, exchange(1));
    vi.setSystemTime(T0 + 5 * MINUTE);
    _testPushToThread(tk, exchange(2), undefined, { verified: true });
    vi.setSystemTime(T0 + 9 * MINUTE);
    expect(_testThreadEntries(tk)).toEqual([
      { text: exchange(1), exchangeAt: T0 },
      { text: exchange(2), exchangeAt: T0 + 5 * MINUTE, verified: true },
    ]);
    expect(_testThreadTurns(tk)).toStrictEqual([
      ...turns(1, T0),
      ...turns(2, T0 + 5 * MINUTE),
    ]);
  });

  it("keeps its time when the cap drops the oldest entries", () => {
    const tk = freshKey();
    for (let n = 1; n <= 17; n++) {
      vi.setSystemTime(T0 + n * MINUTE);
      _testPushToThread(tk, exchange(n));
    }
    expect(_testThreadTurns(tk)).toStrictEqual(
      Array.from({ length: 15 }, (_, i) => turns(i + 3, T0 + (i + 3) * MINUTE)).flat(),
    );
  });

  it("an entry without a time gives turns without the field", () => {
    const tk = freshKey();
    _testSeedThread(tk, [{ text: exchange(1) }]);
    expect(_testThreadTurns(tk)).toStrictEqual(turns(1));
  });

  it("an entry whose reply is filtered on read gives the operator's turn alone, with its time", () => {
    const tk = freshKey();
    const entry = {
      text: "User: zz-q1\nJarvis: No tengo acceso a zz",
      exchangeAt: T0 - MINUTE,
    };
    _testSeedThread(tk, [entry]);
    expect(_testThreadTurns(tk)).toStrictEqual([
      { role: "user", content: "zz-q1", exchangeAt: T0 - MINUTE },
    ]);
  });

  it("an entry with an empty operator side gives the reply's turn alone, with its time", () => {
    const tk = freshKey();
    _testPushToThread(tk, "User: \nJarvis: zz-a1");
    vi.setSystemTime(T0 + MINUTE);
    expect(_testThreadTurns(tk)).toStrictEqual([
      { role: "assistant", content: "zz-a1", exchangeAt: T0 },
    ]);
  });
});

describe("a thread rebuilt from the store", () => {
  it("carries each row's stored time on both turns, oldest first", () => {
    store(exchange(1), "2025-12-25 03:04:05");
    store(exchange(2), "2026-01-01 03:03:05");
    expect(_testThreadTurns(freshKey())).toStrictEqual([
      ...turns(1, T0 - 7 * 24 * 60 * MINUTE),
      ...turns(2, T0 - MINUTE),
    ]);
  });

  it("a stored time that cannot be read gives turns without the field", () => {
    store(exchange(1), "2025-12-31 zz");
    store(exchange(2), "2026-01-01 03:03:05");
    expect(_testThreadTurns(freshKey())).toStrictEqual([
      ...turns(1),
      ...turns(2, T0 - MINUTE),
    ]);
  });

  it("keeps the stored times next to an exchange added after it", () => {
    store(exchange(1), "2026-01-01 03:03:05");
    const tk = freshKey();
    _testPushToThread(tk, exchange(2));
    expect(_testThreadTurns(tk)).toStrictEqual([
      ...turns(1, T0 - MINUTE),
      ...turns(2, T0),
    ]);
  });
});

describe("the history of a submitted task", () => {
  let router: MessageRouter;
  let submitted = 0;
  const historyOf = (call: number) =>
    (h.submitTask.mock.calls[call]![0] as { conversationHistory: ConversationTurn[] })
      .conversationHistory;

  beforeEach(() => {
    submitted = 0;
    h.submitTask.mockReset();
    h.submitTask.mockImplementation(async () => ({
      taskId: `task-zz-et-${++submitted}`,
      agentType: "fast",
    }));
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
    vi.unstubAllEnvs();
  });

  it("holds the times of the earlier turns and none on the current message, on a re-run too", async () => {
    store(exchange(1), "2026-01-01 03:03:05");
    const msg: IncomingMessage = {
      channel: "telegram",
      from: OWNER,
      text: "pregunta sintetica zz",
      timestamp: new Date(),
    };
    await router["submitInboundTask"](msg, freshKey(), null);
    const pending = router["pendingReplies"].get("task-zz-et-1")!;
    expect(
      router["rerunWithWiderScope"]("task-zz-et-1", pending, ["zz_tool"], true),
    ).toBe("rerun");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.submitTask).toHaveBeenCalledTimes(2);
    for (const call of [0, 1]) {
      const history = historyOf(call);
      expect(history.slice(0, -1)).toStrictEqual(turns(1, T0 - MINUTE));
      expect(Object.keys(history.at(-1)!).sort()).toEqual(["content", "role"]);
    }
  });
});
