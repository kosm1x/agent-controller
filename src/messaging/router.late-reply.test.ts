/**
 * A long task on Telegram: each progress line says how long and how many steps,
 * and tells the stream controller that the chat has moved on, so the reply goes
 * out as a new message below them. A real router and a real controller on a
 * stand-in bus and bot; the trace table is real, in memory.
 */
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

interface Sub {
  pattern: string;
  handler: (event: { data: unknown }) => void;
}

const h = vi.hoisted(() => ({
  subs: [] as unknown[],
  trace: undefined as unknown,
  traceDown: false,
  status: "running",
  fetch: vi.fn<() => Promise<never>>(),
}));
const subs = h.subs as Sub[];

vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    subscribe: (pattern: string, handler: Sub["handler"]) => {
      const sub = { pattern, handler, unsubscribe: () => {} };
      subs.push(sub);
      return sub;
    },
  }),
}));
vi.mock("../db/index.js", () => ({
  getDatabase: () => ({
    prepare: (sql: string) => {
      if (sql.includes("task_trace_events")) {
        if (h.traceDown) throw new Error("database is locked");
        return (h.trace as Database.Database).prepare(sql);
      }
      return {
        get: () =>
          sql.startsWith("SELECT status FROM tasks") ? { status: h.status } : undefined,
        all: () => [],
        run: () => ({ changes: 0 }),
      };
    },
  }),
}));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({ retain: async () => {} }),
}));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: () => {
    throw new Error("no task may be submitted in this test");
  },
  cancelTask: () => true,
}));
vi.mock("./completion-learning.js", () => ({ startCompletionLearning: () => {} }));
vi.mock("./day-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./day-log.js")>()),
  appendDayLog: () => {},
}));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import { MessageRouter } from "./router.js";
import { TelegramStreamController } from "./channels/telegram-stream.js";

const THREAD = "thread-zz";
const SENDER = "user-zz";
const TASK = "task-zz-1";
const POINTER = "Respuesta abajo ↓";
const MIN = 60_000;

type Timers = Record<
  "interimTimer" | "finalTimer" | "abandonTimer",
  ReturnType<typeof setTimeout>
>;
/** The private parts of the router that these cases seed and call. */
interface Inside {
  pendingReplies: Map<string, unknown>;
  interceptTaskCancel: (msg: IncomingMessage, tk: string) => boolean;
  armPendingTimers: (
    taskId: string,
    channel: "telegram",
    to: string,
    isCodingTask: boolean,
    opts: { stream?: TelegramStreamController; unlimited?: boolean },
  ) => Timers;
}

describe("a long task on Telegram", () => {
  let inside: Inside;
  let stream: TelegramStreamController;
  /** What the chat was sent, in order: progress lines, bot messages, edits. */
  let chat: string[];
  let sendFails: boolean;

  /** `count` trace rows of one task. */
  const rows = (name: string, count: number, taskId = TASK) => {
    const insert = (h.trace as Database.Database).prepare(
      "INSERT INTO task_trace_events (task_id, name) VALUES (?, ?)",
    );
    for (let i = 0; i < count; i++) insert.run(taskId, name);
  };
  const deliveries = () =>
    (
      (h.trace as Database.Database)
        .prepare(
          "SELECT task_id, attrs FROM task_trace_events WHERE name = 'reply.stream_delivery'",
        )
        .all() as { task_id: string; attrs: string }[]
    ).map((r) => ({ taskId: r.task_id, ...JSON.parse(r.attrs) }));
  const publish = async (pattern: string, data: object) => {
    for (const s of subs)
      if (s.pattern === pattern) s.handler({ data: { task_id: TASK, ...data } });
    await vi.advanceTimersByTimeAsync(1_000);
  };
  const complete = (result: string) =>
    publish("task.completed", { agent_id: "fast", result, duration_ms: 1 });

  async function start(opts: { unlimited?: boolean } = {}): Promise<void> {
    await stream.sendPlaceholder("⏳");
    inside.pendingReplies.set(TASK, {
      channel: "telegram",
      to: SENDER,
      originalText: "request-zz",
      tk: THREAD,
      streamController: stream,
      ...inside.armPendingTimers(TASK, "telegram", SENDER, false, { stream, ...opts }),
    });
    chat.length = 0;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    subs.length = 0;
    h.traceDown = false;
    h.status = "running";
    h.fetch.mockReset().mockRejectedValue(new Error("no network in this test"));
    vi.stubGlobal("fetch", h.fetch);
    const trace = new Database(":memory:");
    trace.exec(
      `CREATE TABLE task_trace_events (id INTEGER PRIMARY KEY, task_id TEXT, run_id TEXT,
        name TEXT, round INTEGER, tool TEXT, tokens_in INTEGER, tokens_out INTEGER,
        cost_usd REAL, latency_ms INTEGER, attrs TEXT)`,
    );
    h.trace = trace;

    chat = [];
    sendFails = false;
    const bot = {
      api: {
        sendMessage: async (_c: string, text: string) => {
          if (sendFails) throw new Error("refused");
          chat.push(`new: ${text}`);
          return { message_id: 777 };
        },
        editMessageText: async (_c: string, _id: number, text: string) => {
          chat.push(`edit: ${text}`);
          return true;
        },
      },
    };
    stream = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      SENDER,
    );
    const router = new MessageRouter();
    router.registerChannel({
      name: "telegram",
      start: async () => {},
      stop: async () => {},
      send: async (msg) => {
        chat.push(`line: ${msg.text}`);
        return "sent-zz";
      },
      onMessage: () => {},
      isConnected: () => true,
    } satisfies ChannelAdapter);
    router.subscribeTaskEvents();
    inside = router as unknown as Inside;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    (h.trace as Database.Database).close();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("each progress line gives the minutes and the tool calls so far, and marks the controller", async () => {
    const mark = vi.spyOn(stream, "markLate");
    await start();
    rows("tool.called", 1);
    rows("tool.completed", 4);
    rows("tool.called", 7, "task-zz-other");
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(mark).toHaveBeenCalledTimes(1);
    rows("tool.called", 19);
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(mark).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    expect(mark).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(11 * MIN);
    expect(mark).toHaveBeenCalledTimes(4);
    expect(chat).toEqual([
      "line: Sigo trabajando en eso — 2 min, 1 paso.",
      "line: Sigo trabajando, esto está tomando más de lo esperado — 5 min, 20 pasos.",
      "line: Sigo trabajando — 11 min, 20 pasos. Te aviso cuando termine.",
      "line: Sigo trabajando — 22 min, 20 pasos. Te aviso cuando termine.",
    ]);
  });

  it("the /loop line does the same", async () => {
    const mark = vi.spyOn(stream, "markLate");
    await start({ unlimited: true });
    rows("tool.called", 3);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(mark).toHaveBeenCalledTimes(3);
    expect(chat.at(-1)).toBe(
      "line: Sigo en /loop — 10 min, 3 pasos. «Para» lo detiene.",
    );
  });

  it.each([
    ["no tool call yet", false],
    ["the trace read throws", true],
  ])("%s: the line goes out with the minutes alone", async (_, down) => {
    await start();
    rows("tool.completed", 2);
    h.traceDown = down;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(chat).toEqual([
      "line: Sigo trabajando en eso — 2 min.",
      "line: Sigo trabajando, esto está tomando más de lo esperado — 5 min.",
    ]);
  });

  it.each([
    ["with a controller: from the placeholder", true, "6 min"],
    ["without one: from the arming", false, "2 min"],
  ])("timers armed again after 4 minutes, %s", async (_, streamed, waited) => {
    await start();
    vi.clearAllTimers();
    await vi.advanceTimersByTimeAsync(4 * MIN);
    if (!streamed)
      Object.assign(inside.pendingReplies.get(TASK) as object, {
        streamController: undefined,
      });
    inside.armPendingTimers(TASK, "telegram", SENDER, false, {});
    await vi.advanceTimersByTimeAsync(2 * MIN - 1);
    expect(chat).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(chat).toEqual([`line: Sigo trabajando en eso — ${waited}.`]);
  });

  it("the answer after a progress line is a new message, then the pointer; one trace record", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await complete("Publicado.");
    expect(chat.slice(1)).toEqual(["new: Publicado.", `edit: ${POINTER}`]);
    expect(deliveries()).toEqual([
      { taskId: TASK, way: "new", chunks: 1, waited_s: 120, outcome: "sent" },
    ]);
  });

  it("the answer before any progress line is the edit and leaves no trace record", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(MIN);
    await complete("Publicado.");
    expect(chat).toEqual(["edit: Publicado."]);
    expect(deliveries()).toEqual([]);
  });

  it("an empty answer after a progress line is a new message too", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await complete("");
    expect(chat.slice(1)).toEqual(["new: ✓", `edit: ${POINTER}`]);
    expect(deliveries()).toHaveLength(1);
  });

  it("a failure after a progress line is a new message too", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await publish("task.failed", {
      agent_id: "fast",
      error: "error-zz",
      recoverable: false,
      attempts: 1,
    });
    expect(chat).toHaveLength(3);
    expect(chat[1]).toMatch(/^new: /);
    expect(chat[2]).toBe(`edit: ${POINTER}`);
    expect(deliveries()).toHaveLength(1);
  });

  it("the give-up line after the progress lines is a new message too", async () => {
    await start();
    h.status = "failed";
    await vi.advanceTimersByTimeAsync(11 * MIN);
    expect(chat.slice(2)).toEqual([
      expect.stringMatching(/^new: Se agotó el tiempo/),
      `edit: ${POINTER}`,
    ]);
    expect(deliveries()).toMatchObject([{ way: "new", waited_s: 660 }]);
  });

  it("a late answer that cannot be sent: the router's own resend, and the record says failed", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    sendFails = true;
    await complete("Publicado.");
    expect(chat.slice(1)).toEqual(["line: Publicado."]);
    expect(deliveries()).toEqual([
      {
        taskId: TASK,
        way: "new",
        chunks: 1,
        waited_s: 120,
        resumed_from: 1,
        outcome: "failed",
      },
    ]);
  });

  it("a stop after a progress line still edits the placeholder", async () => {
    await start();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    inside.interceptTaskCancel(
      { channel: "telegram", from: SENDER, text: "stop", timestamp: new Date(0) },
      THREAD,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(chat.slice(1)).toEqual([
      expect.stringMatching(/^edit: .*Detenido/),
      expect.stringMatching(/^line: Detenido:/),
    ]);
    expect(deliveries()).toEqual([]);
  });
});
