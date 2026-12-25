/**
 * The task id of a completed reply: where it is set, how it is stored and read
 * back, and what each reader of the conversation gets. The store is the real
 * schema in memory behind the real SQLite memory backend; every module that
 * reaches outside the process is mocked; private methods are reached by
 * bracket access.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationTurn } from "../runners/types.js";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  classify: vi.fn(async (..._a: unknown[]): Promise<null> => null),
  infer: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  memory: undefined as unknown,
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
vi.mock("../inference/adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/adapter.js")>()),
  infer: (...a: unknown[]) => h.infer(...a),
}));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => h.memory,
  initMemoryService: vi.fn().mockResolvedValue(undefined),
  resetMemoryService: vi.fn(),
}));
vi.mock("../memory/embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/embeddings.js")>()),
  embed: vi.fn(async () => null),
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
vi.mock("./completion-learning.js", () => ({ startCompletionLearning: vi.fn() }));
vi.mock("./critical-data.js", () => ({ ensureCriticalDataPersisted: vi.fn() }));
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
import { pointerLine, shownTurn } from "../lib/turn-text.js";
import { SqliteMemoryBackend } from "../memory/sqlite-backend.js";
import { buildPrecedentBlock } from "./precedent.js";
import { MessageRouter, _testSeedThread, _testThreadEntries, _testThreadTurns } from "./router.js";
import { _resetThreadPins, getPins } from "./thread-pins.js";

const OWNER = "zz-owner-1";
const WA_OWNER = "zz-wa-owner";
const GROUP = "zz-1@g.us";
const LONG = "a".repeat(5000);
const HEAD = `${"a".repeat(1200)}…`;

let seq = 0;
/** A thread key of its own per case; its rows are read by the tag "telegram". */
const freshKey = () => `telegram:zz-${++seq}`;
const uuid = (n: number) => `0a1b2c3d-1111-4222-8333-${String(n).padStart(12, "0")}`;

let router: MessageRouter;
let submitted = 0;
const send = vi.fn(async (_m: { text: string }) => "msg-zz");

const adapter = (name: "telegram" | "whatsapp") =>
  ({
    name,
    start: vi.fn().mockResolvedValue(undefined),
    send,
    onMessage: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn(() => true),
  }) as unknown as ChannelAdapter;

const message = (text: string, over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  channel: "telegram",
  from: OWNER,
  text,
  timestamp: new Date(),
  ...over,
});
const groupMessage = () =>
  message("pregunta sintetica zz", {
    channel: "whatsapp",
    from: GROUP,
    metadata: { isGroup: true, senderJid: WA_OWNER },
  });

/** Submits a message on `tk`; its task id. */
const ask = async (tk: string, msg = message("pregunta sintetica zz")) => {
  await router["submitInboundTask"](msg, tk, null);
  return uuid(submitted);
};
const complete = (taskId: string, result: unknown) =>
  router["handleTaskCompleted"]({ task_id: taskId, agent_id: "agent-zz", result, duration_ms: 7 } as never);
const rows = () =>
  getDatabase().prepare("SELECT content, tags FROM conversations ORDER BY id").all() as {
    content: string;
    tags: string;
  }[];
const storedRows = async (n: number) => {
  await vi.waitFor(() => expect(rows()).toHaveLength(n));
  return rows();
};
const insertRow = (reply: string, tags: string[], createdAt: string) =>
  getDatabase()
    .prepare("INSERT INTO conversations (bank, tags, content, created_at) VALUES ('mc-jarvis', ?, ?, ?)")
    .run(JSON.stringify(tags), `User: zz-q\nJarvis: ${reply}`, createdAt);
/** SQLite time text `minutes` before now. */
const ago = (minutes: number) =>
  new Date(Date.now() - minutes * 60_000).toISOString().slice(0, 19).replace("T", " ");
/** The conversation as the fast runner's messages show it before a next message. */
const rendered = (tk: string) => {
  const turns = [..._testThreadTurns(tk), { role: "user", content: "zz-now" }];
  return turns.map((_, i) => shownTurn(turns, i)).join("\n");
};

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubEnv("TELEGRAM_OWNER_CHAT_ID", OWNER);
  vi.stubEnv("WHATSAPP_OWNER_JID", WA_OWNER);
  initDatabase(":memory:");
  _resetThreadPins();
  h.memory = new SqliteMemoryBackend(false);
  submitted = 0;
  send.mockClear();
  h.classify.mockClear();
  h.infer.mockReset();
  h.submitTask.mockReset();
  h.submitTask.mockImplementation(async () => ({ taskId: uuid(++submitted), agentType: "fast" }));
  router = new MessageRouter();
  router.registerChannel(adapter("telegram"));
  router.registerChannel(adapter("whatsapp"));
});

afterEach(() => {
  for (const p of router["pendingReplies"].values()) {
    clearTimeout(p.interimTimer);
    clearTimeout(p.finalTimer);
    clearTimeout(p.abandonTimer);
  }
  closeDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the task id of a completed reply", () => {
  it("is on the entry, its reply's turn and the stored row of an owner turn", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    expect(h.submitTask.mock.calls[0]![0]).toMatchObject({ threadId: tk });
    complete(id, "zz-a1");
    expect(_testThreadEntries(tk)).toMatchObject([{ taskId: id }]);
    const [user, agent] = _testThreadTurns(tk);
    expect(Object.keys(user!).sort()).toEqual(["content", "exchangeAt", "role"]);
    expect(Object.keys(agent!).sort()).toEqual(["content", "exchangeAt", "role", "taskId"]);
    const [row] = await storedRows(1);
    expect(JSON.parse(row!.tags)).toEqual(["telegram", "conversation", expect.stringMatching(/^outcome:/), `thread-task:${id}`]);
  });

  it("is the same thread's for a later turn, whose history shows the opening and the pointer", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    complete(id, LONG);
    complete(await ask(tk), "zz-a2");
    await ask(tk);
    const threads = h.submitTask.mock.calls.map(([s]) => (s as { threadId: string }).threadId);
    expect(threads).toEqual([tk, tk, tk]);
    const { conversationHistory } = h.submitTask.mock.calls[2]![0] as { conversationHistory: ConversationTurn[] };
    expect(conversationHistory[1]).toMatchObject({ content: `${"a".repeat(3000)}…`, taskId: id, replyCut: true });
    expect(shownTurn(conversationHistory, 1)).toBe(`${HEAD}\n\n${pointerLine(id)}`);
  });

  it("is absent on a group turn, the owner's included", async () => {
    const tk = `whatsapp:${GROUP}:${WA_OWNER}-${++seq}`;
    const id = await ask(tk, groupMessage());
    expect(h.submitTask.mock.calls[0]![0]).toMatchObject({ threadId: tk });
    complete(id, LONG);
    expect(_testThreadEntries(tk)).toHaveLength(1);
    expect(_testThreadEntries(tk)[0]).not.toHaveProperty("taskId");
    expect(rows()).toEqual([]);
  });

  it("is absent for a task submitted without a thread: no id, no tag, today's text", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    delete router["pendingReplies"].get(id)!.rerunSpec!.threadId;
    complete(id, LONG);
    expect(_testThreadEntries(tk)[0]).not.toHaveProperty("taskId");
    expect(JSON.parse((await storedRows(1))[0]!.tags)).toHaveLength(3);
    complete(await ask(tk), "zz-a2");
    expect(rendered(tk)).toContain(`${"a".repeat(3000)}…\n`);
    expect(rendered(tk)).not.toContain("ritual_read");
  });

  it("is absent for a task whose thread is the empty string", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    router["pendingReplies"].get(id)!.rerunSpec!.threadId = "";
    complete(id, LONG);
    expect(_testThreadEntries(tk)[0]).not.toHaveProperty("taskId");
    expect(JSON.parse((await storedRows(1))[0]!.tags)).toHaveLength(3);
  });

  it("is absent on a pending entry without a re-run spec, as a background task's is", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    delete router["pendingReplies"].get(id)!.rerunSpec;
    complete(id, "zz-a1");
    expect(_testThreadEntries(tk)[0]).not.toHaveProperty("taskId");
    expect(JSON.parse((await storedRows(1))[0]!.tags)).toHaveLength(3);
  });

  it("is absent on a failed task's delivered text and on a fast-path reply", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    getDatabase().prepare("INSERT INTO tasks (task_id, title, description, status) VALUES (?, 'zz', 'zz', 'blocked')").run(id);
    router["handleTaskFailed"]({ task_id: id, agent_id: "fast", error: "zz", result: { text: "zz-bloqueo" } } as never);
    h.infer.mockResolvedValue({ content: "zz-saludo" });
    expect(await router["interceptConversationalFastPath"](message("hola"), tk)).toBe(true);
    const entries = _testThreadEntries(tk);
    expect(entries.map((e) => e.text.split("\nJarvis: ")[1])).toEqual(["zz-bloqueo", "zz-saludo"]);
    for (const e of entries) expect(e).not.toHaveProperty("taskId");
    for (const r of await storedRows(2)) expect(r.tags).not.toContain("thread-task");
  });
});

describe("a conversation rebuilt from the store", () => {
  it("carries the id of a tagged row and shows its opening and pointer; a row without the tag reads as today", async () => {
    const id = await ask(freshKey());
    complete(id, LONG);
    await storedRows(1);
    getDatabase().prepare("UPDATE conversations SET created_at = ?").run(ago(20));
    insertRow(LONG, ["telegram", "conversation"], ago(10));
    insertRow("zz-a3", ["telegram", "conversation"], ago(5));
    const tk = freshKey();
    const replies = _testThreadTurns(tk).filter((t) => t.role === "assistant");
    expect(replies[0]).toMatchObject({ taskId: id, replyCut: true });
    expect(Object.keys(replies[1]!).sort()).toEqual(["content", "exchangeAt", "role"]);
    expect(rendered(tk)).toContain(`${HEAD}\n\n${pointerLine(id)}\n`);
    expect(rendered(tk)).toContain(`${"a".repeat(3000)}…\n`);
  });

  it("recall returns a tagged row for its channel as it returns one without the tag", async () => {
    const memory = new SqliteMemoryBackend(false);
    const recall = async (tags: string[], channel: string) => {
      getDatabase().prepare("DELETE FROM conversations").run();
      for (let i = 0; i < 20; i++) insertRow(`relleno numero ${i}`, ["telegram"], ago(9));
      insertRow("palabra sintetica", tags, ago(5));
      const items = await memory.recall("palabra sintetica", { bank: "mc-jarvis", tags: [channel], maxResults: 5 });
      return items.map(({ content, tags: t }) => ({ content, tags: t }));
    };
    const plain = ["telegram", "conversation"];
    const tagged = [...plain, `thread-task:${uuid(1)}`];
    expect(await recall(plain, "telegram")).toHaveLength(1);
    expect(await recall(tagged, "telegram")).toEqual(await recall(plain, "telegram"));
    expect(await recall(tagged, "whatsapp")).toEqual([]);
  });
});

describe("the other readers of the conversation", () => {
  /** The same two exchanges, with and without the first one's id. */
  const seeded = (withId: boolean) => {
    const tk = freshKey();
    const text = `User: zz-q1\nJarvis: ${"b".repeat(1500)} https://zz.example/informe ${LONG}`;
    const at = Date.now() - 60_000;
    const entries = [
      { text, exchangeAt: at, ...(withId && { taskId: uuid(1) }) },
      // No operator side: the long reply is among the last three turns.
      { text: "User: \nJarvis: zz-a2", exchangeAt: at, ...(withId && { taskId: uuid(2) }) },
    ];
    _testSeedThread(tk, entries);
    expect(_testThreadTurns(tk).filter((t) => t.taskId)).toHaveLength(withId ? 2 : 0);
    return tk;
  };

  it("a confirmation pins a figure beyond the opening and no digits of a pointer", async () => {
    const reply = `${"a".repeat(5000)}\n\nEl total zz es $777,777.\n\n${"c".repeat(9000)}`;
    insertRow(reply, ["telegram", `thread-task:${uuid(1)}`], ago(5));
    const tk = freshKey();
    expect(_testThreadTurns(tk)[1]).toMatchObject({ taskId: uuid(1), replyCut: true });
    await ask(tk, message("confirmo"));
    expect(getPins(tk).map((p) => p.value)).toEqual(["$777,777"]);
  });

  it("the scope classifier is asked the same with and without ids", async () => {
    await ask(seeded(true));
    await ask(seeded(false));
    expect(h.classify).toHaveBeenCalledTimes(2);
    expect(h.classify.mock.calls[0]).toEqual(h.classify.mock.calls[1]);
  });

  it("the fast path is given the same messages with and without ids", async () => {
    h.infer.mockResolvedValue({ content: "zz-saludo" });
    for (const withId of [true, false])
      await router["interceptConversationalFastPath"](message("hola"), seeded(withId));
    const [one, two] = h.infer.mock.calls.map(([r]) => (r as { messages: { content: string }[] }).messages.slice(0, -1));
    expect(one).toHaveLength(4);
    expect(one).toEqual(two);
    expect(one![2]!.content).toContain("https://zz.example/informe");
  });

  it("the precedent helper writes the same text with and without ids, a link beyond the opening included", () => {
    const block = (withId: boolean) =>
      buildPrecedentBlock([..._testThreadTurns(seeded(withId)), { role: "user", content: "zz-now" }]);
    expect(block(true)).toBe(block(false));
    expect(block(true)).toContain("https://zz.example/informe");
  });
});

describe("a pointer line copied into a reply", () => {
  const reply = `zz-antes\n\n${pointerLine(uuid(9))}\n\nzz-despues`;
  const everywhere = async (tk: string) => {
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    return [send.mock.calls.at(-1)![0].text, _testThreadEntries(tk)[0]!.text, (await storedRows(1))[0]!.content];
  };

  it("reaches neither delivery, conversation nor store from a completed task", async () => {
    const tk = freshKey();
    complete(await ask(tk), reply);
    for (const text of await everywhere(tk)) {
      expect(text).toContain("zz-antes\n\nzz-despues");
      expect(text).not.toContain("ritual_read");
    }
  });

  it("reaches none of them from a blocked task's text", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    getDatabase().prepare("INSERT INTO tasks (task_id, title, description, status) VALUES (?, 'zz', 'zz', 'blocked')").run(id);
    router["handleTaskFailed"]({ task_id: id, agent_id: "fast", error: "zz", result: { text: reply } } as never);
    for (const text of await everywhere(tk)) {
      expect(text).toContain("zz-antes");
      expect(text).toContain("zz-despues");
      expect(text).not.toContain("ritual_read");
    }
  });

  it("reaches none of them from the fast path", async () => {
    const tk = freshKey();
    h.infer.mockResolvedValue({ content: reply });
    await router["interceptConversationalFastPath"](message("hola"), tk);
    for (const text of await everywhere(tk)) expect(text).not.toContain("ritual_read");
  });

  it("an ordinary line that names the tool is delivered, kept and stored", async () => {
    const tk = freshKey();
    const line = `Lo consulté con ritual_read, task_id "${uuid(9)}".`;
    complete(await ask(tk), line);
    for (const text of await everywhere(tk)) expect(text).toContain(line);
  });
});
