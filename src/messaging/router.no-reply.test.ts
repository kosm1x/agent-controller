/**
 * A request that ends without a reply (failed, cancelled, abandoned, cut off
 * by a stop) stays in the conversation as one entry whose reply is a fixed
 * marker, live and stored. The store is the real schema in memory behind the
 * real SQLite memory backend; every module that reaches outside the process is
 * mocked; private methods are reached by bracket access.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  cancelTask: vi.fn((_id: string): boolean => true),
  memory: undefined as unknown,
  /** The live push of the exchange of this request throws. */
  pushThrowsOn: undefined as string | undefined,
}));

// One synthetic stored value stands in for the secret files.
const SCRUB_SYN = vi.hoisted(() => "syn-" + "m".repeat(14));
vi.mock("../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => {
    if (h.pushThrowsOn && t.startsWith(`User: ${h.pushThrowsOn}\n`)) throw new Error("zz-push");
    return t.replaceAll(SCRUB_SYN, "[oculto]");
  },
}));
vi.mock("./index.js", () => ({ getRouter: () => null }));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: (...a: unknown[]) => h.submitTask(...a),
  cancelTask: (id: string) => h.cancelTask(id),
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
  infer: vi.fn(async () => undefined),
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
import { NO_REPLY_MARKERS, type NoReplyKind } from "../lib/thread-reply.js";
import { passwordFingerprint } from "../lib/v8-4/password-gate.js";
import { setStoreSeenCheck } from "../lib/v8-4/store-withhold.js";
import { SqliteMemoryBackend } from "../memory/sqlite-backend.js";
import { isPoisonedExchange } from "./poisoned-exchange.js";
import { buildPrecedentBlock } from "./precedent.js";
import { MessageRouter, _testThreadEntries, _testThreadTurns } from "./router.js";
import { _resetThreadPins } from "./thread-pins.js";

const OWNER = "zz-owner-1";
const WA_OWNER = "zz-wa-owner";
const GROUP = "zz-1@g.us";
const REQUEST = "pregunta sintetica zz";
const ERROR = "zz-detalle-interno";
const IMAGE = "data:image/png;base64,enp6";
/** The synthetic mailbox value of store-withhold.test.ts. */
const WITHHELD_SYN = "FakeTestPassWordXYZ2345";
/** Past the longest abandon time of a chat task that writes no code. */
const PAST_ABANDON_MS = 15 * 60_000;

let seq = 0;
/** A thread key of its own per case; its rows are read by the tag "telegram". */
const freshKey = () => `telegram:zz-nr-${++seq}`;
const uuid = (n: number) => `0a1b2c3d-1111-4222-8333-${String(n).padStart(12, "0")}`;

let router: MessageRouter;
let submitted = 0;

const adapter = (name: "telegram" | "whatsapp") =>
  ({
    name,
    start: vi.fn().mockResolvedValue(undefined),
    send: vi.fn(async () => "msg-zz"),
    onMessage: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn(() => true),
  }) as unknown as ChannelAdapter;

const message = (text = REQUEST, over: Partial<IncomingMessage> = {}): IncomingMessage => ({
  channel: "telegram",
  from: OWNER,
  text,
  timestamp: new Date(),
  ...over,
});
const groupMessage = () =>
  message(REQUEST, {
    channel: "whatsapp",
    from: GROUP,
    metadata: { isGroup: true, senderJid: WA_OWNER },
  });

/** Submits a message on `tk`; its task id. */
const ask = async (tk: string, msg = message()) => {
  await router["submitInboundTask"](msg, tk, null);
  return uuid(submitted);
};
const taskRow = (id: string, status: string) =>
  getDatabase()
    .prepare("INSERT INTO tasks (task_id, title, description, status) VALUES (?, 'zz', 'zz', ?)")
    .run(id, status);
const fail = (id: string, result?: unknown) =>
  router["handleTaskFailed"]({ task_id: id, agent_id: "fast", error: ERROR, result } as never);
const cancel = (id: string) =>
  router["handleTaskCancelled"]({ task_id: id, cancelled_by: "user", reason: ERROR } as never);
const complete = (id: string) =>
  router["handleTaskCompleted"]({ task_id: id, agent_id: "agent-zz", result: "zz-tarde", duration_ms: 7 } as never);

/** Each ending as the running service reaches it. */
const END: Record<NoReplyKind, (id: string) => unknown> = {
  failed: (id) => {
    taskRow(id, "failed");
    fail(id);
  },
  cancelled: (id) => {
    taskRow(id, "cancelled");
    cancel(id);
  },
  unanswered: () => vi.advanceTimersByTime(PAST_ABANDON_MS),
  interrupted: (id) => {
    taskRow(id, "running");
    return router.stopAll();
  },
};
const KINDS = Object.keys(END) as NoReplyKind[];

const rows = () =>
  getDatabase().prepare("SELECT content, tags FROM conversations ORDER BY id").all() as {
    content: string;
    tags: string;
  }[];
const texts = (tk: string) => _testThreadEntries(tk).map((e) => e.text);
const entry = (kind: NoReplyKind, request = REQUEST) => `User: ${request}\nJarvis: ${NO_REPLY_MARKERS[kind]}`;
/** The entries of a thread this process has not read, rebuilt from the store. */
const rebuilt = () => {
  const tk = freshKey();
  _testThreadTurns(tk);
  return texts(tk);
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubEnv("TELEGRAM_OWNER_CHAT_ID", OWNER);
  vi.stubEnv("WHATSAPP_OWNER_JID", WA_OWNER);
  initDatabase(":memory:");
  _resetThreadPins();
  h.memory = new SqliteMemoryBackend(false);
  submitted = 0;
  h.submitTask.mockReset();
  h.submitTask.mockImplementation(async () => ({ taskId: uuid(++submitted), agentType: "fast" }));
  h.cancelTask.mockReset();
  // The bus is synchronous: the cancel call returns after the cancel handler ran.
  h.cancelTask.mockImplementation((id) => {
    taskRow(id, "cancelled");
    cancel(id);
    return true;
  });
  router = new MessageRouter();
  router.registerChannel(adapter("telegram"));
  router.registerChannel(adapter("whatsapp"));
});

afterEach(() => {
  vi.useRealTimers();
  closeDatabase();
  h.pushThrowsOn = undefined;
  setStoreSeenCheck(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the four markers", () => {
  it("are four different single bracketed lines without a digit or a link, at most 80 characters", () => {
    const markers = Object.values(NO_REPLY_MARKERS);
    expect(new Set(markers).size).toBe(4);
    for (const m of markers) {
      expect(m).toMatch(/^\[[^[\]\n\d]+\]$/);
      expect(m).not.toMatch(/https?:|www\./);
      expect(m.length).toBeLessThanOrEqual(80);
    }
  });

  it.each(KINDS)("%s: is neither a poisoned reply nor a precedent label", (kind) => {
    const marker = NO_REPLY_MARKERS[kind];
    expect(isPoisonedExchange(marker)).toBe(false);
    expect(buildPrecedentBlock([{ role: "assistant", content: marker }])).toBe("");
    // The prompt-blob runners put the next turn on the line below.
    expect(buildPrecedentBlock([{ role: "assistant", content: `${marker}\nUsuario: zz algo mas` }])).toBe("");
  });
});

describe.each(KINDS)("a request that ends without a reply: %s", (kind) => {
  it("is in the live thread with its marker, and the stored row rebuilds to the same entry", async () => {
    const tk = freshKey();
    await END[kind](await ask(tk));
    expect(_testThreadTurns(tk)).toMatchObject([
      { role: "user", content: REQUEST },
      { role: "assistant", content: NO_REPLY_MARKERS[kind] },
    ]);
    expect(texts(tk)).toEqual([entry(kind)]);
    expect(rebuilt()).toEqual(texts(tk));
  });

  it("is stored with the channel, conversation and failure tags, without error text or task id", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    await END[kind](id);
    expect(rows()).toHaveLength(1);
    expect(JSON.parse(rows()[0]!.tags)).toEqual(["telegram", "conversation", "outcome:failed"]);
    expect(rows()[0]!.content).not.toContain(ERROR);
    expect(rows()[0]!.content).not.toContain(id);
    expect(_testThreadEntries(tk)[0]).not.toHaveProperty("taskId");
  });

  it("is one entry in a thread this process has not read", async () => {
    const id = await ask(freshKey());
    const tk = freshKey();
    router["pendingReplies"].get(id)!.tk = tk;
    await END[kind](id);
    expect(texts(tk)).toEqual([entry(kind)]);
  });

  it("keeps the request's image for the next turn", async () => {
    const tk = freshKey();
    await END[kind](await ask(tk, message(REQUEST, { imageUrl: IMAGE })));
    expect(_testThreadEntries(tk)).toMatchObject([{ imageUrl: IMAGE }]);
  });

  it("holds the same cut of a long request live and stored", async () => {
    const tk = freshKey();
    await END[kind](await ask(tk, message("z".repeat(5000))));
    expect(texts(tk)).toEqual([entry(kind, "z".repeat(2000))]);
    expect(rebuilt()).toEqual(texts(tk));
  });

  it("of a group turn is live, as a completed exchange is, and not stored", async () => {
    const done = `whatsapp:${GROUP}:${WA_OWNER}-nr-${++seq}`;
    complete(await ask(done, groupMessage()));
    expect(texts(done)).toHaveLength(1);
    expect(rows()).toEqual([]);
    const tk = `whatsapp:${GROUP}:${WA_OWNER}-nr-${++seq}`;
    await END[kind](await ask(tk, groupMessage()));
    expect(texts(tk)).toEqual([entry(kind)]);
    expect(rows()).toEqual([]);
  });
});

describe("a request that ends twice leaves one entry", () => {
  const once = (tk: string, kind: NoReplyKind) => {
    expect(texts(tk)).toEqual([entry(kind)]);
    expect(rows().map((r) => r.content)).toEqual([entry(kind)]);
  };

  it.each(["cancelled", undefined])("a cancel, then a failure event (task row: %s)", async (status) => {
    const tk = freshKey();
    const id = await ask(tk);
    if (status) taskRow(id, status);
    cancel(id);
    fail(id);
    once(tk, "cancelled");
  });

  it("a cancel, then the stop", async () => {
    const tk = freshKey();
    cancel(await ask(tk));
    await router.stopAll();
    once(tk, "cancelled");
  });

  it("the abandon timer, then a completion", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    END.unanswered(id);
    complete(id);
    once(tk, "unanswered");
  });

  it("a failure, then the time of the abandon timer", async () => {
    const tk = freshKey();
    const id = await ask(tk);
    fail(id);
    END.unanswered(id);
    once(tk, "failed");
  });

  it("the stop, then a second stop", async () => {
    const tk = freshKey();
    await ask(tk);
    await router.stopAll();
    await router.stopAll();
    once(tk, "interrupted");
  });
});

describe("a stop written in chat", () => {
  it("comes after the entry of the request it cancelled, live and stored", async () => {
    const tk = freshKey();
    await ask(tk);
    expect(router["interceptTaskCancel"](message("Para"), tk)).toBe(true);
    expect(texts(tk)).toEqual([entry("cancelled"), expect.stringMatching(/^User: Para\n/)]);
    expect(rows().map((r) => r.content)).toEqual(texts(tk));
  });
});

describe("the stop of the service", () => {
  it("stores every pending request once, before its first wait and without waiting for the memory service", async () => {
    const local = new SqliteMemoryBackend(false);
    // Like the network backend: the local row first, then a call that may never return.
    h.memory = {
      retain: async (...a: Parameters<SqliteMemoryBackend["retain"]>) => {
        await local.retain(...a);
        await new Promise(() => {});
      },
    };
    const keys = [freshKey(), freshKey()];
    await ask(keys[0]!, message("zz-uno"));
    await ask(keys[1]!, message("zz-dos"));
    const stopped = router.stopAll();
    const expected = [entry("interrupted", "zz-uno"), entry("interrupted", "zz-dos")];
    expect(rows().map((r) => r.content)).toEqual(expected);
    await stopped;
    expect(rows().map((r) => r.content)).toEqual(expected);
    expect(router["pendingReplies"].size).toBe(0);
    expect(keys.map(texts)).toEqual(expected.map((e) => [e]));
  });
});

describe("the stop of the service, one request at a time", () => {
  it("a push that throws and a store that rejects do not keep the other requests from being kept", async () => {
    const local = new SqliteMemoryBackend(false);
    h.memory = {
      retain: async (...a: Parameters<SqliteMemoryBackend["retain"]>) => {
        if (a[0].includes("zz-tres")) throw new Error("zz-store");
        await local.retain(...a);
      },
    };
    const telegram = adapter("telegram");
    router.registerChannel(telegram);
    const names = ["zz-uno", "zz-dos", "zz-tres", "zz-cuatro"];
    const keys = names.map(() => freshKey());
    for (const [i, name] of names.entries()) await ask(keys[i]!, message(name));
    h.pushThrowsOn = "zz-dos";
    await expect(router.stopAll()).resolves.toBeUndefined();
    expect(telegram.stop).toHaveBeenCalledOnce();
    expect(router["pendingReplies"].size).toBe(0);
    const kept = (name: string) => entry("interrupted", name);
    expect(keys.map(texts)).toEqual([[kept("zz-uno")], [], [kept("zz-tres")], [kept("zz-cuatro")]]);
    expect(rows().map((r) => r.content)).toEqual([kept("zz-uno"), kept("zz-cuatro")]);
  });
});

describe("a value across the 2,000-character cut", () => {
  /** `value` starts ten characters before the cut; spaces keep it a word of its own. */
  const across = (value: string) => `${"z ".repeat(995)}${value} zz-fin`;

  it.each(KINDS)("%s: a stored credential leaves no fragment, live or stored", async (kind) => {
    const tk = freshKey();
    await END[kind](await ask(tk, message(across(SCRUB_SYN))));
    expect(texts(tk)).toHaveLength(1);
    expect(rows()).toHaveLength(1);
    for (const text of [...texts(tk), rows()[0]!.content]) {
      expect(text).toContain(NO_REPLY_MARKERS[kind]);
      expect(text).not.toContain(SCRUB_SYN.slice(0, 4));
    }
  });

  it.each(KINDS)("%s: a withheld mailbox value leaves no fragment, live or stored", async (kind) => {
    const seen = passwordFingerprint(WITHHELD_SYN);
    setStoreSeenCheck({ size: () => 1, has: (fp) => fp === seen });
    const tk = freshKey();
    await END[kind](await ask(tk, message(across(WITHHELD_SYN))));
    expect(texts(tk)).toHaveLength(1);
    expect(rows()).toHaveLength(1);
    for (const text of [...texts(tk), rows()[0]!.content]) {
      expect(text).toContain(NO_REPLY_MARKERS[kind]);
      expect(text).not.toContain(WITHHELD_SYN.slice(0, 4));
    }
  });
});

describe("the run that continues a confirmed action", () => {
  const settle = () => new Promise((r) => setImmediate(r));

  /** Submits the continuation of a request already answered on `tk`; its task id. */
  const continuation = async (tk: string) => {
    const first = await ask(tk);
    const spec = router["pendingReplies"].get(first)!.rerunSpec!;
    complete(first);
    router["submitConfirmationContinuation"](
      message("zz-va"),
      tk,
      { taskId: first, argsSha256s: ["zz"], spec, originalRequest: REQUEST, confirmed: [] },
      [{ item: { toolName: "zz_tool", summary: "zz-accion" }, result: "zz-hecho" }] as never,
      ["zz-hecho"],
    );
    await settle();
    return uuid(submitted);
  };
  /** Its scope-miss re-run, through the method that submits it. */
  const rerun = async (tk: string) => {
    const id = await continuation(tk);
    const pending = router["pendingReplies"].get(id)!;
    router["pendingReplies"].delete(id);
    expect(router["rerunWithWiderScope"](id, pending, ["zz_tool"], true)).toBe("rerun");
    await settle();
    expect(router["pendingReplies"].get(uuid(submitted))!.rerunOf).toBe(id);
    return uuid(submitted);
  };

  it.each([
    ["continuation", "failed", continuation],
    ["continuation", "cancelled", continuation],
    ["continuation", "unanswered", continuation],
    ["continuation", "interrupted", continuation],
    ["re-run of a continuation", "failed", rerun],
    ["re-run of a continuation", "cancelled", rerun],
    ["re-run of a continuation", "unanswered", rerun],
    ["re-run of a continuation", "interrupted", rerun],
  ] as const)("%s, %s: no new live entry, a row only if it failed or was cancelled", async (_name, kind, submit) => {
    const tk = freshKey();
    const id = await submit(tk);
    expect(router["pendingReplies"].has(id)).toBe(true);
    const live = texts(tk);
    const stored = rows();
    expect(live).toHaveLength(1);
    await END[kind](id);
    expect(router["pendingReplies"].has(id)).toBe(false);
    expect(texts(tk)).toEqual(live);
    const row = { content: entry(kind, "zz-va"), tags: '["telegram","conversation","outcome:failed"]' };
    expect(rows()).toEqual(kind === "failed" || kind === "cancelled" ? [...stored, row] : stored);
  });
});

describe("a failure whose runner text was delivered", () => {
  it("keeps its live and stored text", async () => {
    const tk = freshKey();
    const request = "z".repeat(2500);
    const id = await ask(tk, message(request, { imageUrl: IMAGE }));
    taskRow(id, "blocked");
    fail(id, { text: "b".repeat(3000) });
    expect(_testThreadEntries(tk)).toMatchObject([
      { text: `User: ${request}\nJarvis: ${"b".repeat(3000)}`, imageUrl: IMAGE },
    ]);
    expect(rows()).toEqual([
      {
        content: `User: ${"z".repeat(2000)}\nJarvis: ${"b".repeat(2000)}`,
        tags: '["telegram","conversation","outcome:failed"]',
      },
    ]);
  });
});
