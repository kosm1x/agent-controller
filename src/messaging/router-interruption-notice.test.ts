/**
 * The notice about requests a restart cut off: each sender is told once, in one
 * message, and the row carries the time it was told. A real router and its real
 * recipient lookup on an in-memory store; the channels and their owner
 * addresses are stand-ins, and the memory service and the dispatcher fail
 * closed if anything reaches for them.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelAdapter, OutgoingMessage } from "./types.js";

const h = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
}));
vi.mock("../db/index.js", () => ({ getDatabase: () => h.db }));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => {
    throw new Error("the memory service must not be used in this test");
  },
}));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: () => {
    throw new Error("no task may be submitted in this test");
  },
  cancelTask: () => {
    throw new Error("no task may be cancelled in this test");
  },
}));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import { MessageRouter } from "./router.js";

const STOPPED = "Service shutdown";
const CRASHED = "Orphaned across non-graceful restart — task was running when service died";
const OWNERS: Record<string, string> = { telegram: "owner-zz-t", whatsapp: "owner-zz-w" };
const GROUP = "group-zz@g.us";

interface Row {
  title?: string;
  status?: string;
  error?: string;
  /** SQLite modifier applied to now. */
  age?: string;
  /** Gains the tags of a chat request unless it names its own (`undefined` = no such key). */
  metadata?: Record<string, unknown> | null;
}

/** The metadata of a chat request on the channel its thread key names. */
function chatMetadata(more: Record<string, unknown> = { threadId: "telegram" }) {
  const channel = String(more.threadId ?? "telegram").split(":")[0];
  return { tags: ["messaging", channel], ...more };
}

/** The router's parts that these cases call or replace. */
interface Inside {
  getOwnerAddress: (channel: string) => string;
  notifyOrphanedTasks: () => void;
}

describe("the notice about requests cut off by a restart", () => {
  let db: Database.Database;
  let router: MessageRouter;
  let sent: OutgoingMessage[];
  /** For each send, how many rows carried the told field at that moment. */
  let toldAtSend: number[];
  let errorSpy: ReturnType<typeof vi.spyOn>;

  const insert = (id: string, row: Row = {}) =>
    db
      .prepare(
        `INSERT INTO tasks (task_id, title, status, error, metadata, completed_at)
         VALUES (?, ?, ?, ?, ?, datetime('now', ?))`,
      )
      .run(
        id,
        row.title ?? `Chat: title of ${id}`,
        row.status ?? "failed",
        row.error ?? STOPPED,
        row.metadata === null ? null : JSON.stringify(chatMetadata(row.metadata)),
        row.age ?? "-1 minutes",
      );
  const metadataOf = (id: string): Record<string, unknown> | null => {
    const row = db.prepare("SELECT metadata FROM tasks WHERE task_id = ?").get(id) as {
      metadata: string | null;
    };
    return row.metadata === null ? null : JSON.parse(row.metadata);
  };
  const told = (id: string) => metadataOf(id)?.interruptionToldAt;
  const toldCount = () =>
    (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(metadata, '$.interruptionToldAt') IS NOT NULL",
        )
        .get() as { n: number }
    ).n;
  const notify = () => (router as unknown as Inside).notifyOrphanedTasks();
  const channel = (
    name: "telegram" | "whatsapp",
    outcome: () => Promise<string> = async () => "sent-zz",
  ): ChannelAdapter => ({
    name,
    start: async () => {},
    stop: async () => {},
    send: (msg) => {
      sent.push(msg);
      toldAtSend.push(toldCount());
      return outcome();
    },
    onMessage: () => {},
    isConnected: () => true,
  });

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(
      `CREATE TABLE tasks (task_id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL,
                           error TEXT, metadata TEXT, completed_at TEXT)`,
    );
    h.db = db;
    sent = [];
    toldAtSend = [];
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    router = new MessageRouter();
    vi.spyOn(router as unknown as Inside, "getOwnerAddress").mockImplementation(
      (name) => OWNERS[name] ?? "",
    );
    router.registerChannel(channel("telegram"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
  });

  it("a request cut off by an ordered stop: one notice to its owner, and the row was marked before the send", () => {
    insert("task-zz-1", { title: "Chat: alpha", metadata: { threadId: "telegram", kept: 7 } });
    notify();
    expect(sent).toEqual([
      { channel: "telegram", to: OWNERS.telegram, text: expect.stringContaining("alpha") },
    ]);
    expect(sent[0].text).not.toContain("Chat:");
    expect(toldAtSend).toEqual([1]);
    expect(metadataOf("task-zz-1")).toEqual({
      tags: ["messaging", "telegram"],
      threadId: "telegram",
      kept: 7,
      interruptionToldAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
    });
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a request cut off by a crash: one notice", () => {
    insert("task-zz-1", { title: "Chat: alpha", error: CRASHED });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("alpha");
    expect(told("task-zz-1")).toBeTruthy();
  });

  it("a second call sends nothing more and keeps the first time", () => {
    insert("task-zz-1");
    notify();
    const first = told("task-zz-1");
    expect(first).toBeTruthy();
    notify();
    expect(sent).toHaveLength(1);
    expect(told("task-zz-1")).toBe(first);
  });

  it("two requests of one sender: one message that names both", () => {
    insert("task-zz-1", { title: "Chat: alpha" });
    insert("task-zz-2", { title: "Chat: beta", error: CRASHED });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("alpha");
    expect(sent[0].text).toContain("beta");
    expect(toldAtSend).toEqual([2]);
  });

  it("seven requests: the five newest by title, the other two as a number, all seven marked", () => {
    for (let i = 1; i <= 7; i++)
      insert(`task-zz-${i}`, { title: `Chat: title-n${i}`, age: `-${i} minutes` });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text.match(/title-n\d/g)).toEqual([1, 2, 3, 4, 5].map((i) => `title-n${i}`));
    expect(sent[0].text).toMatch(/\b2 más/);
    expect(toldCount()).toBe(7);
  });

  it("the channel is not up: no message and no mark; once it is registered the next call tells", () => {
    router.unregisterChannel("telegram");
    insert("task-zz-1");
    notify();
    expect(sent).toEqual([]);
    expect(told("task-zz-1")).toBeUndefined();
    router.registerChannel(channel("telegram"));
    notify();
    expect(sent).toHaveLength(1);
    expect(told("task-zz-1")).toBeTruthy();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a row without a thread key: no message, no mark, no error line", () => {
    insert("task-zz-1", { metadata: { kept: 7 } });
    insert("task-zz-2", { metadata: null });
    notify();
    expect(sent).toEqual([]);
    expect(metadataOf("task-zz-1")).toEqual(chatMetadata({ kept: 7 }));
    expect(metadataOf("task-zz-2")).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it.each(["telegram:someone-zz", "channel-zz:x"])(
    "a thread key that resolves to nobody (%s): no message, no mark",
    (threadId) => {
      insert("task-zz-1", { metadata: { threadId } });
      notify();
      expect(sent).toEqual([]);
      expect(metadataOf("task-zz-1")).toEqual(chatMetadata({ threadId }));
    },
  );

  it("a row that failed for another reason, or did not fail: nothing", () => {
    insert("task-zz-1", { error: "zz other failure" });
    insert("task-zz-2", { status: "completed" });
    notify();
    expect(sent).toEqual([]);
    expect(toldCount()).toBe(0);
  });

  it("a row older than 24 hours: nothing; one just inside is told", () => {
    insert("task-zz-old", { title: "Chat: old-one", age: "-1445 minutes" });
    notify();
    expect(sent).toEqual([]);
    expect(toldCount()).toBe(0);
    insert("task-zz-new", { title: "Chat: new-one", age: "-1435 minutes" });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toContain("old-one");
  });

  it("a send that fails: no throw, the mark stays and the next call sends nothing", async () => {
    router.registerChannel(
      channel("telegram", async () => {
        throw new Error("zz send failure");
      }),
    );
    insert("task-zz-1");
    expect(notify).not.toThrow();
    await new Promise<void>((r) => setImmediate(r));
    expect(sent).toHaveLength(1);
    expect(told("task-zz-1")).toBeTruthy();
    notify();
    expect(sent).toHaveLength(1);
  });

  it("several recipients, two of them on one channel: each gets only its own titles", () => {
    router.registerChannel(channel("whatsapp"));
    insert("task-zz-1", { title: "Chat: alpha", age: "-1 minutes" });
    insert("task-zz-2", { title: "Chat: beta", age: "-2 minutes", metadata: { threadId: "whatsapp" } });
    insert("task-zz-3", {
      title: "Chat: gamma",
      age: "-3 minutes",
      metadata: { threadId: `whatsapp:${GROUP}:${OWNERS.whatsapp}` },
    });
    notify();
    expect(
      sent.map(({ channel: name, to, text }) => [name, to, text.match(/alpha|beta|gamma/g)]),
    ).toEqual([
      ["telegram", OWNERS.telegram, ["alpha"]],
      ["whatsapp", OWNERS.whatsapp, ["beta"]],
      ["whatsapp", GROUP, ["gamma"]],
    ]);
  });

  it("the message holds no task id and no error text", () => {
    insert("task-zz-1", { title: "Chat: alpha" });
    insert("task-zz-2", { title: "Chat: beta", error: CRASHED });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).not.toMatch(/task-zz|shutdown|Orphaned|non-graceful/i);
  });

  it("a store that fails: no throw, one error line", () => {
    h.db = {
      prepare: () => {
        throw new Error("zz store failure");
      },
    };
    expect(notify).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0].join(" ")).toContain("zz store failure");
    expect(sent).toEqual([]);
  });

  it("a task that is not a chat request: not told, not marked; a chat request beside it is told", () => {
    insert("task-zz-other-tag", {
      title: "Chat: beta",
      metadata: { threadId: "telegram", tags: ["background"] },
    });
    insert("task-zz-no-tags", {
      title: "Chat: gamma",
      metadata: { threadId: "telegram", tags: undefined },
    });
    insert("task-zz-longer-tag", {
      title: "Chat: delta",
      metadata: { threadId: "telegram", tags: ["messaging-zz"] },
    });
    insert("task-zz-case-tag", {
      title: "Chat: epsilon",
      metadata: { threadId: "telegram", tags: ["Messaging"] },
    });
    insert("task-zz-chat", { title: "Chat: alpha" });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text.match(/alpha|beta|gamma|delta|epsilon/g)).toEqual(["alpha"]);
    expect(metadataOf("task-zz-other-tag")).toEqual({ threadId: "telegram", tags: ["background"] });
    expect(metadataOf("task-zz-no-tags")).toEqual({ threadId: "telegram" });
    expect(metadataOf("task-zz-longer-tag")).toEqual({
      threadId: "telegram",
      tags: ["messaging-zz"],
    });
    expect(metadataOf("task-zz-case-tag")).toEqual({ threadId: "telegram", tags: ["Messaging"] });
    expect(told("task-zz-chat")).toBeTruthy();
  });

  it("the newest row resolves to nobody: an older one that resolves is still told and marked", () => {
    insert("task-zz-new", { age: "-1 minutes", metadata: { threadId: "telegram:someone-zz" } });
    insert("task-zz-old", { title: "Chat: alpha", age: "-2 minutes" });
    notify();
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toContain("alpha");
    expect(told("task-zz-old")).toBeTruthy();
    expect(told("task-zz-new")).toBeUndefined();
  });

  it("an error text that holds the crash phrase after other words: not told, not marked", () => {
    insert("task-zz-1", { error: `zz wrapped: ${CRASHED}` });
    notify();
    expect(sent).toEqual([]);
    expect(toldCount()).toBe(0);
  });

  it("21 requests of one sender: the 20 newest in one notice, the last one by the next call, then nothing", () => {
    // Oldest first, so that insertion order does not give the newest twenty.
    for (let i = 21; i >= 1; i--) insert(`task-zz-${i}`, { age: `-${i} minutes` });
    notify();
    expect(sent).toHaveLength(1);
    expect(toldCount()).toBe(20);
    expect(told("task-zz-21")).toBeUndefined();
    notify();
    expect(sent).toHaveLength(2);
    expect(sent[1].text).toContain("title of task-zz-21");
    expect(toldCount()).toBe(21);
    notify();
    expect(sent).toHaveLength(2);
  });
});
