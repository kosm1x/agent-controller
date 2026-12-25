/**
 * A cleared conversation stays cleared: the thread rebuilt from stored rows,
 * and the notes about earlier sessions, start after the clear. The store is
 * the real schema in memory; every module that reaches outside the process is
 * mocked (as in router.silence-line.test.ts); private methods are reached by
 * bracket access.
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
  THREAD_HYDRATION_SQL,
  _testOpenWorkBlock,
  _testPushToThread,
  _testSeedThread,
  _testThreadEntries,
  _testThreadTurns,
} from "./router.js";
import { enrichContext } from "../intelligence/enrichment.js";
import { clearEssentialsCache, getEssentialFacts } from "../memory/essentials.js";
import { getPins } from "./thread-pins.js";

const OWNER = "zz-owner-1";
/** 2026-01-01T03:04:05Z. */
const T0 = 1_767_236_645_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CLEAR = "limpia tu contexto";
const SILENCE = "Intercambio anterior";

let seq = 0;
let router: MessageRouter;

/** A thread key of its own per case; its rows are read by the tag "telegram". */
const freshKey = () => `telegram:zz-tc-${++seq}`;
const exchange = (n: number) => `User: zz-q${n}\nJarvis: zz-a${n}`;

const store = (content: string, atMs: number) =>
  getDatabase()
    .prepare("INSERT INTO conversations (tags, content, created_at) VALUES (?, ?, ?)")
    .run(
      '["telegram"]',
      content,
      new Date(atMs).toISOString().slice(0, 19).replace("T", " "),
    );

const incoming = (text: string): IncomingMessage => ({
  channel: "telegram",
  from: OWNER,
  text,
  timestamp: new Date(),
});

const clear = (tk: string) =>
  expect(router["interceptContextClear"](incoming(CLEAR), tk, false)).toBe(true);

const asked = (tk: string) =>
  _testThreadTurns(tk)
    .filter((t) => t.role === "user")
    .map((t) => t.content);

const clearRows = () =>
  getDatabase()
    .prepare("SELECT key, value FROM safeguard_state WHERE key LIKE 'thread_clear_at:%'")
    .all();

/** Drops the thread the way the 24-hour rule does: a day passes, then the sweep. */
function dropFromMemory(tk: string): void {
  _testThreadTurns(tk);
  vi.setSystemTime(Date.now() + 25 * HOUR);
  const other = freshKey();
  for (let i = 0; i < 100; i++) _testThreadTurns(other);
  expect(_testThreadEntries(tk)).toEqual([]);
}

const currentOf = (call: number): string =>
  (
    h.submitTask.mock.calls[call]![0] as { conversationHistory: ConversationTurn[] }
  ).conversationHistory.at(-1)!.content;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
    now: T0,
  });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  initDatabase(":memory:");
  let submitted = 0;
  h.submitTask.mockReset();
  h.submitTask.mockImplementation(async () => ({
    taskId: `task-zz-tc-${seq}-${++submitted}`,
    agentType: "fast",
  }));
  vi.stubEnv("TELEGRAM_OWNER_CHAT_ID", OWNER);
  vi.stubEnv("MEMORY_OPEN_WORK", "off");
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
  vi.restoreAllMocks();
  closeDatabase();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("a thread rebuilt after a clear", () => {
  it("holds the exchanges stored after the clear and none stored before it", () => {
    const tk = freshKey();
    store(exchange(1), T0 - HOUR);
    expect(asked(tk)).toEqual(["zz-q1"]);
    clear(tk);
    expect(asked(tk)).toEqual([]);
    store(exchange(2), T0 + HOUR);
    dropFromMemory(tk);
    expect(asked(tk)).toEqual(["zz-q2"]);
  });

  it("leaves out a row of the clear's own second and holds one of the next", () => {
    const tk = freshKey();
    vi.setSystemTime(T0 + 400);
    clear(tk);
    store(exchange(1), T0);
    store(exchange(2), T0 + 1000);
    dropFromMemory(tk);
    expect(asked(tk)).toEqual(["zz-q2"]);
  });

  it("holds an exchange that was running at the clear, as the thread in memory does", () => {
    const tk = freshKey();
    clear(tk);
    vi.setSystemTime(T0 + 5000);
    _testPushToThread(tk, exchange(1));
    store(exchange(1), T0 + 5000);
    expect(asked(tk)).toEqual(["zz-q1"]);
    dropFromMemory(tk);
    expect(asked(tk)).toEqual(["zz-q1"]);
  });

  it("follows the newest of two clears", () => {
    const tk = freshKey();
    clear(tk);
    store(exchange(1), T0 + HOUR);
    vi.setSystemTime(T0 + 2 * HOUR);
    clear(tk);
    store(exchange(2), T0 + 3 * HOUR);
    dropFromMemory(tk);
    expect(asked(tk)).toEqual(["zz-q2"]);
  });

  it("is cut in its own thread and not in another one of the channel", () => {
    const [cleared, other] = [freshKey(), freshKey()];
    store(exchange(1), T0 - HOUR);
    clear(cleared);
    dropFromMemory(cleared);
    expect(asked(cleared)).toEqual([]);
    expect(asked(other)).toEqual(["zz-q1"]);
  });

  it("is cut after the command arrives as a message, under the channel's thread key", async () => {
    store(exchange(1), T0 - HOUR);
    await router.handleInbound(incoming(CLEAR));
    expect(
      getDatabase().prepare("SELECT key, value FROM safeguard_state").all(),
    ).toEqual([{ key: "thread_clear_at:telegram", value: String(T0) }]);
    dropFromMemory("telegram");
    expect(asked("telegram")).toEqual([]);
  });

  it("is cut too when more text follows the command, which is submitted without it", async () => {
    store(exchange(1), T0 - HOUR);
    await router.handleInbound(incoming(`${CLEAR}. pregunta sintetica zz`));
    expect(h.submitTask).toHaveBeenCalledTimes(1);
    expect(currentOf(0)).toContain("pregunta sintetica zz");
    expect(currentOf(0)).not.toContain(CLEAR);
    expect(clearRows()).toEqual([{ key: "thread_clear_at:telegram", value: String(T0) }]);
    dropFromMemory("telegram");
    expect(asked("telegram")).toEqual([]);
  });
});

describe("a clear on a non-owner turn", () => {
  const GROUP = "zz-group@g.us";
  const MAILBOX = "email:zz";
  const SENDER = "zz-sender@example.test";

  it.each<[string, Partial<IncomingMessage>, string]>([
    [
      "in a group",
      { from: GROUP, metadata: { isGroup: true, senderJid: "zz-sender" } },
      `telegram:${GROUP}:zz-sender`,
    ],
    ["to a public mailbox", { channel: MAILBOX, from: SENDER }, `${MAILBOX}:${SENDER}`],
  ])("%s empties the thread in memory and stores no row", async (_name, over, tk) => {
    router.registerChannel({
      name: MAILBOX,
      mode: "community-manager",
      start: vi.fn().mockResolvedValue(undefined),
      send: vi.fn().mockResolvedValue("msg-zz"),
      onMessage: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      isConnected: vi.fn(() => true),
    } satisfies ChannelAdapter);
    _testSeedThread(tk, [{ text: exchange(1) }]);
    await router.handleInbound({ ...incoming(CLEAR), ...over });
    expect(_testThreadEntries(tk)).toEqual([]);
    expect(h.submitTask).not.toHaveBeenCalled();
    expect(clearRows()).toEqual([]);
  });
});

describe("the read of the stored clear", () => {
  /** What the rebuild statement is given, and how often the clear is looked up. */
  function watch() {
    const seen = { bound: [] as unknown[][], lookups: 0 };
    const db = getDatabase();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("SELECT value FROM safeguard_state")) seen.lookups++;
      if (sql === THREAD_HYDRATION_SQL) {
        const all = statement.all.bind(statement);
        statement.all = (...params: unknown[]) => {
          seen.bound.push(params);
          return all(...params);
        };
      }
      return statement;
    }) as typeof db.prepare);
    return seen;
  }

  it("without a clear, the rebuild is given the 14-day window start", () => {
    const seen = watch();
    _testThreadTurns(freshKey());
    expect(seen.bound).toEqual([
      ["thread-verified", "2025-12-18 03:04:05", 3000, "telegram", 15],
    ]);
  });

  it("happens once per rebuild and not on later turns", () => {
    const seen = watch();
    const tk = freshKey();
    for (let i = 0; i < 5; i++) _testThreadTurns(tk);
    expect(seen.lookups).toBe(1);
  });
});

describe("a store that fails", () => {
  it("a clear that cannot be stored still empties the thread in memory", () => {
    const tk = freshKey();
    store(exchange(1), T0 - HOUR);
    expect(asked(tk)).toEqual(["zz-q1"]);
    getDatabase().pragma("query_only = ON");
    clear(tk);
    expect(asked(tk)).toEqual([]);
  });

  it("a clear that cannot be read leaves the rebuild on the 14-day window", () => {
    const tk = freshKey();
    store(exchange(1), T0 - HOUR);
    clear(tk);
    getDatabase().exec("DROP TABLE safeguard_state");
    dropFromMemory(tk);
    expect(asked(tk)).toEqual(["zz-q1"]);
  });
});

describe("what a clear drops from memory", () => {
  const LINK = "https://zz-pin.example.test/a";
  const pinned = (tk: string) => getPins(tk).map((p) => p.value);

  it.each([
    ["stored", false, false],
    ["not stored: the write fails", false, true],
    ["not stored: a non-owner turn", true, false],
  ])("the thread's pins, and no other thread's (its time is %s)", (_name, nonOwner, failing) => {
    const [cleared, other] = [freshKey(), freshKey()];
    for (const tk of [cleared, other]) _testPushToThread(tk, `User: zz\nJarvis: ${LINK}`);
    expect(pinned(cleared)).toEqual([LINK]);
    if (failing) getDatabase().pragma("query_only = ON");
    expect(router["interceptContextClear"](incoming(CLEAR), cleared, nonOwner)).toBe(true);
    expect(clearRows()).toHaveLength(nonOwner || failing ? 0 : 1);
    expect(pinned(cleared)).toEqual([]);
    expect(pinned(other)).toEqual([LINK]);
  });

  it("the cached key-facts block: read again at once, it holds no cleared row", () => {
    const tier2 = (content: string, tags: string) =>
      getDatabase()
        .prepare(
          "INSERT INTO conversations (bank, tags, content, trust_tier, created_at) VALUES ('mc-jarvis', ?, ?, 2, '2026-01-01 01:00:00')",
        )
        .run(tags, content);
    clearEssentialsCache();
    tier2("zz-cleared-row", '["telegram"]');
    tier2("zz-other-row", '["whatsapp"]');
    expect(getEssentialFacts()).toContain("zz-cleared-row");
    clear("telegram");
    const block = getEssentialFacts();
    expect(block).toContain("zz-other-row");
    expect(block).not.toContain("zz-cleared-row");
  });
});

describe("a group turn after a clear of the channel", () => {
  it("is given no recall and no key facts, and looks up no clear", async () => {
    clear("telegram");
    const from = "zz-group@g.us";
    const msg = { ...incoming("pregunta zz"), from, metadata: { isGroup: true, senderJid: "zz-s" } };
    const prepare = vi.spyOn(getDatabase(), "prepare");
    vi.mocked(enrichContext).mockClear();
    await router["submitInboundTask"](msg, `telegram:${from}:zz-s`, null);
    expect(h.submitTask).toHaveBeenCalledTimes(1);
    // The runner builds the key-facts block for no submission with this field.
    expect(h.submitTask.mock.calls[0]![0]).toMatchObject({ external: {} });
    expect(enrichContext).not.toHaveBeenCalled();
    expect(prepare.mock.calls.filter(([sql]) => sql.includes("FROM safeguard_state"))).toEqual([]);
  });
});

describe("the recall for an owner turn", () => {
  const boundGiven = async (tk: string) => {
    vi.mocked(enrichContext).mockClear();
    await router["submitInboundTask"](incoming("pregunta zz"), tk, null);
    expect(enrichContext).toHaveBeenCalledTimes(1);
    const args = vi.mocked(enrichContext).mock.calls[0]!;
    expect(args).toHaveLength(3);
    return args[2];
  };

  it("is given the time of the oldest exchange in the live thread", async () => {
    const tk = freshKey();
    vi.setSystemTime(T0 + 700);
    _testPushToThread(tk, exchange(1));
    vi.setSystemTime(T0 + 60_000);
    _testPushToThread(tk, exchange(2));
    expect(await boundGiven(tk)).toBe("2026-01-01 03:04:05");
  });

  it("is given no time when the thread is empty", async () => {
    expect(await boundGiven(freshKey())).toBeUndefined();
  });
});

describe("the notes about earlier sessions", () => {
  const BEFORE = "User: Preparemos el inventario de la bodega norte.\nJarvis: Faltan cajas grandes, etiquetas nuevas y avisar al proveedor.";
  const AFTER = "User: Ordenemos las facturas del taller mecánico.\nJarvis: Quedan tres recibos pendientes, sumar totales y archivar copias.";
  const session = (last: string, atMs: number) => {
    store(exchange(1), atMs - 120_000);
    store(last, atMs);
  };
  /** The notes for a thread with nothing in memory, three days after T0. */
  const notesOf = (tk: string) => {
    vi.setSystemTime(T0 + 3 * DAY);
    _testSeedThread(tk, []);
    return _testOpenWorkBlock(tk);
  };

  it("hold sessions from after the clear and none from before it", () => {
    vi.stubEnv("MEMORY_OPEN_WORK", "on");
    const [cleared, other] = [freshKey(), freshKey()];
    session(BEFORE, T0 - DAY);
    clear(cleared);
    session(AFTER, T0 + DAY);
    const { injected, items } = notesOf(cleared);
    expect(items).toHaveLength(1);
    expect(injected).toContain(AFTER);
    expect(injected).not.toContain(BEFORE);
    expect(notesOf(other).items).toHaveLength(2);
  });

  it("are not computed with the switch off", () => {
    const tk = freshKey();
    session(BEFORE, T0 - DAY);
    clear(tk);
    expect(notesOf(tk)).toEqual({
      mode: "off",
      reason: "off",
      block: "",
      items: [],
      injected: "",
    });
  });
});

describe("the line about a long silence", () => {
  it("is absent from the first message after a clear, also after a rebuild", async () => {
    const [cleared, other] = [freshKey(), freshKey()];
    store(exchange(1), T0 - 15 * HOUR);
    clear(cleared);
    await router["submitInboundTask"](incoming("pregunta zz"), cleared, null);
    dropFromMemory(cleared);
    await router["submitInboundTask"](incoming("pregunta zz"), cleared, null);
    await router["submitInboundTask"](incoming("pregunta zz"), other, null);
    expect([0, 1, 2].map((n) => currentOf(n).includes(SILENCE))).toEqual([
      false,
      false,
      true,
    ]);
  });
});
