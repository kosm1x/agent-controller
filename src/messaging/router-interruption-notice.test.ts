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
                           error TEXT, metadata TEXT, completed_at TEXT);
       CREATE TABLE tool_approvals (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_key TEXT NOT NULL,
         tool TEXT NOT NULL, args_sha256 TEXT NOT NULL, args_json TEXT NOT NULL, summary TEXT,
         requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), decided_at TEXT,
         decision TEXT NOT NULL DEFAULT 'pending', approver TEXT, task_id TEXT);
       CREATE TABLE task_trace_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL,
         run_id TEXT, ts TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), name TEXT NOT NULL,
         round INTEGER, tool TEXT, tokens_in INTEGER, tokens_out INTEGER, cost_usd REAL,
         latency_ms INTEGER, attrs TEXT);`,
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

  it("a store that fails: no throw, one error line for each of the two steps", () => {
    h.db = {
      prepare: () => {
        throw new Error("zz store failure");
      },
    };
    expect(notify).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(2);
    expect(errorSpy.mock.calls[0].join(" ")).toContain("zz store failure");
    expect(errorSpy.mock.calls[1].join(" ")).toContain("zz store failure");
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

  describe("and about confirmed actions a restart cut off", () => {
    interface Action {
      /** The approval's stored summary. */
      summary?: string | null;
      threadKey?: string;
      task?: string;
      /** SQLite modifier applied to now, for the start record. */
      age?: string;
    }
    /** For each send, how many end records existed at that moment. */
    let endsAtSend: number[];

    const trace = (name: string, task: string, attrs: object, age: string) =>
      db
        .prepare(
          `INSERT INTO task_trace_events (task_id, ts, name, tool, attrs)
           VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?), ?, 'zz_tool', ?)`,
        )
        .run(task, age, name, JSON.stringify(attrs));
    /** An approval row and the start record of its action; the approval's id. */
    const start = (a: Action = {}): number => {
      const task = a.task ?? "task-zz-a";
      const id = Number(
        db
          .prepare(
            `INSERT INTO tool_approvals (thread_key, tool, args_sha256, args_json, summary, decision, task_id)
             VALUES (?, 'zz_tool', 'zz-sha', '{"ref":"zz-args"}', ?, 'confirmed', ?)`,
          )
          .run(a.threadKey ?? "telegram", a.summary === undefined ? "zz act" : a.summary, task)
          .lastInsertRowid,
      );
      trace(
        "confirmation.action_started",
        task,
        { approval_id: id, item: 1, items: 1 },
        a.age ?? "-1 minutes",
      );
      return id;
    };
    const end = (id: number, outcome = "ok", task = "task-zz-a") =>
      trace(
        "confirmation.action_ended",
        task,
        { approval_id: id, item: 1, items: 1, outcome },
        "-1 minutes",
      );
    const ends = () =>
      (
        db
          .prepare(
            `SELECT task_id, tool, attrs FROM task_trace_events
             WHERE name = 'confirmation.action_ended' ORDER BY id`,
          )
          .all() as Array<{ task_id: string; tool: string; attrs: string }>
      ).map((r) => ({ ...r, attrs: JSON.parse(r.attrs) }));
    const interrupted = (id: number, task = "task-zz-a") => ({
      task_id: task,
      tool: "zz_tool",
      attrs: { approval_id: id, item: 1, items: 1, outcome: "interrupted" },
    });
    const recorder = (name: "telegram" | "whatsapp"): ChannelAdapter => ({
      ...channel(name),
      send: async (msg) => {
        endsAtSend.push(ends().length);
        sent.push(msg);
        return "sent-zz";
      },
    });
    /** The service comes back: a router made now, after the rows. */
    const restart = (...names: Array<"telegram" | "whatsapp">) => {
      router = new MessageRouter();
      vi.spyOn(router as unknown as Inside, "getOwnerAddress").mockImplementation(
        (name) => OWNERS[name] ?? "",
      );
      for (const name of names) router.registerChannel(recorder(name));
    };

    beforeEach(() => {
      endsAtSend = [];
    });

    it("a start without an end: its owner is told once, and the end record was written before the send", () => {
      const id = start({ summary: "zz alpha" });
      restart("telegram");
      notify();
      expect(sent).toEqual([
        { channel: "telegram", to: OWNERS.telegram, text: expect.stringContaining('"zz alpha"') },
      ]);
      expect(ends()).toEqual([interrupted(id)]);
      expect(endsAtSend).toEqual([1]);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("a second call: nothing sent, no second end record", () => {
      start();
      restart("telegram");
      notify();
      notify();
      expect(sent).toHaveLength(1);
      expect(ends()).toHaveLength(1);
    });

    it("a start that has its end: nothing sent, nothing written", () => {
      end(start());
      restart("telegram");
      notify();
      expect(sent).toEqual([]);
      expect(ends()).toHaveLength(1);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("an action started after this router was made: not told, not ended, by a later call either", () => {
      restart("telegram");
      start({ age: "+1 seconds" });
      notify();
      notify();
      expect(sent).toEqual([]);
      expect(ends()).toEqual([]);
    });

    it("an action started after this router was made is still not told a minute later", () => {
      restart("telegram");
      start({ age: "+1 seconds" });
      // Only the JavaScript clock moves; the store's own clock does not.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
      try {
        notify();
      } finally {
        vi.useRealTimers();
      }
      expect(sent).toEqual([]);
      expect(ends()).toEqual([]);
    });

    it("a start older than 24 hours: nothing; one just inside is told", () => {
      start({ summary: "zz old", age: "-1445 minutes" });
      restart("telegram");
      notify();
      expect(sent).toEqual([]);
      expect(ends()).toEqual([]);
      const id = start({ summary: "zz new", age: "-1435 minutes" });
      notify();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).not.toContain("zz old");
      expect(ends()).toEqual([interrupted(id)]);
    });

    it("the channel is not up: no message and no end record; once it is registered the next call tells", () => {
      const id = start();
      restart();
      notify();
      expect(sent).toEqual([]);
      expect(ends()).toEqual([]);
      router.registerChannel(recorder("telegram"));
      notify();
      notify();
      expect(sent).toHaveLength(1);
      expect(ends()).toEqual([interrupted(id)]);
    });

    it("several recipients: each gets only its own labels", () => {
      start({ summary: "alpha" });
      start({ summary: "beta", threadKey: "whatsapp" });
      start({ summary: "gamma", threadKey: `whatsapp:${GROUP}:${OWNERS.whatsapp}` });
      restart("telegram", "whatsapp");
      notify();
      expect(
        sent.map(({ channel: name, to, text }) => [name, to, text.match(/alpha|beta|gamma/g)]),
      ).toEqual([
        ["whatsapp", GROUP, ["gamma"]],
        ["whatsapp", OWNERS.whatsapp, ["beta"]],
        ["telegram", OWNERS.telegram, ["alpha"]],
      ]);
    });

    it("seven starts of one recipient: the five newest by name, the other two as a number, all seven ended", () => {
      for (let i = 1; i <= 7; i++) start({ summary: `zz-n${i}` });
      restart("telegram");
      notify();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain('"zz-n7", "zz-n6", "zz-n5", "zz-n4", "zz-n3" y 2 más.');
      expect(ends()).toHaveLength(7);
    });

    it("22 starts of one recipient: the twenty newest first, the two oldest by the next call", () => {
      const ids = Array.from({ length: 22 }, (_, i) => start({ summary: `zz-n${i + 1}` }));
      restart("telegram");
      notify();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain(" y 15 más.");
      expect(ends()).toEqual(ids.slice(2).reverse().map((id) => interrupted(id)));
      notify();
      expect(sent).toHaveLength(2);
      expect(sent[1].text).toContain('"zz-n2", "zz-n1".');
      expect(ends()).toHaveLength(22);
    });

    it.each([
      ["line breaks and a long text", `  zz one\n\n two\t${"x".repeat(100)}`, `zz one two ${"x".repeat(69)}`],
      ["no summary", null, "zz_tool"],
      ["a blank summary", " \n ", "zz_tool"],
    ])("the label of an action with %s", (_what, summary, label) => {
      start({ summary });
      restart("telegram");
      notify();
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain(`: "${label}". `);
    });

    it("a start without an approval id, or whose approval has no row: nothing, and no error line", () => {
      trace("confirmation.action_started", "task-zz-a", { item: 1, items: 1 }, "-1 minutes");
      trace(
        "confirmation.action_started",
        "task-zz-b",
        { approval_id: 999, item: 1, items: 1 },
        "-1 minutes",
      );
      restart("telegram");
      expect(notify).not.toThrow();
      expect(sent).toEqual([]);
      expect(ends()).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("one label and several labels each have their own sentence; no id and no argument in either", () => {
      start({ summary: "alpha" });
      restart("telegram");
      notify();
      start({ summary: "beta" });
      start({ summary: "gamma" });
      restart("telegram");
      notify();
      expect(sent.map((m) => m.text)).toEqual([
        'El servicio se reinició mientras ejecutaba una acción que confirmaste: "alpha". No sé si llegó a completarse; revísalo antes de pedirla otra vez. No la vuelvo a ejecutar automáticamente.',
        'El servicio se reinició mientras ejecutaba acciones que confirmaste: "gamma", "beta". No sé si llegaron a completarse; revísalo antes de pedirlas otra vez. No las vuelvo a ejecutar automáticamente.',
      ]);
      for (const { text } of sent) expect(text).not.toMatch(/task-zz|zz-args|approval:/);
    });

    it("a cut-off request and a cut-off action in one call: both are told", () => {
      insert("task-zz-1", { title: "Chat: alpha" });
      start({ summary: "beta" });
      restart("telegram");
      notify();
      expect(sent.map((m) => m.text.match(/alpha|beta/g))).toEqual([["alpha"], ["beta"]]);
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it("the request step fails: the action is still told, with one error line", () => {
      const id = start({ summary: "beta" });
      db.exec("DROP TABLE tasks");
      restart("telegram");
      expect(notify).not.toThrow();
      expect(sent.map((m) => m.text.match(/beta/g))).toEqual([["beta"]]);
      expect(ends()).toEqual([interrupted(id)]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    });

    it.each(["before", "after"])(
      "two actions of one card, the first one's end written %s the second one's start: only the second is told",
      (when) => {
        const first = start({ summary: "alpha" });
        if (when === "before") end(first);
        const second = start({ summary: "beta" });
        if (when === "after") end(first);
        restart("telegram");
        notify();
        expect(sent.map((m) => m.text.match(/alpha|beta/g))).toEqual([["beta"]]);
        expect(ends().slice(1)).toEqual([interrupted(second)]);
      },
    );
  });
});
