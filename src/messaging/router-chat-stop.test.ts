/**
 * A stop written in chat answers with one message. `cancelTask` publishes the
 * cancelled-task event before it returns, so the router's own handler runs in
 * the middle of the stop; it stores the exchange and stays quiet. A cancel from
 * elsewhere still sends the handler's line. A stop also ends a request that is
 * still being prepared. A real router on a stand-in bus; the store, the memory
 * service, the dispatcher, the two preparation stages and the channel are
 * stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { ChannelAdapter, IncomingMessage, OutgoingMessage } from "./types.js";

interface Sub {
  pattern: string;
  handler: (event: { data: unknown }) => void;
}

const h = vi.hoisted(() => ({
  subs: [] as unknown[],
  agent: undefined as { task_id: string; title: string } | undefined,
  cancelTask: vi.fn<(taskId: string) => boolean>(),
  retain: vi.fn<(text: string, options: { tags: string[] }) => Promise<void>>(),
  fetch: vi.fn<() => Promise<never>>(),
  submitTask: vi.fn<() => Promise<{ taskId: string; agentType: string }>>(),
  classify: vi.fn<(text: string) => Promise<null>>(),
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
    prepare: (sql: string) => ({
      get: () => (sql.includes("user-background") ? h.agent : undefined),
      all: () => [],
      run: () => ({ changes: 0 }),
    }),
  }),
}));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({ retain: h.retain }),
}));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: h.submitTask,
  cancelTask: h.cancelTask,
}));
vi.mock("../intelligence/enrichment.js", () => ({
  enrichContext: async () => ({
    contextBlock: "",
    toolHints: [],
    matchedSkillIds: [],
    confidence: "low",
  }),
}));
vi.mock("./scope-classifier.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scope-classifier.js")>()),
  classifyScopeGroups: h.classify,
}));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import { MessageRouter } from "./router.js";

const STOP_PREFIX = "Detenido:";
const THREAD = "thread-zz";
const SENDER = "user-zz";

interface Entry {
  channel: "telegram" | "whatsapp";
  to: string;
  originalText: string;
  interimTimer: ReturnType<typeof setTimeout>;
  finalTimer: ReturnType<typeof setTimeout>;
  abandonTimer: ReturnType<typeof setTimeout>;
  streamController?: { finalize: (text: string) => Promise<void> };
  tk: string;
  stoppedFromChat?: true;
}

/** The private parts of the router that these cases seed and call. */
interface Inside {
  pendingReplies: Map<string, Entry>;
  interceptTaskCancel: (msg: IncomingMessage, tk: string) => boolean;
  interceptAgentCancel: (msg: IncomingMessage) => boolean;
  handleInbound: (msg: IncomingMessage) => Promise<void>;
  preparing: Map<IncomingMessage, unknown>;
}

/** Deliver a cancelled-task event through the router's real subscription. */
function publishCancelled(taskId: string, cancelledBy?: string, reason?: string): void {
  for (const s of subs)
    if (s.pattern === "task.cancelled")
      s.handler({ data: { task_id: taskId, cancelled_by: cancelledBy, reason } });
}

const message = (text: string): IncomingMessage => ({
  channel: "telegram",
  from: SENDER,
  text,
  timestamp: new Date(0),
});

describe("a stop written in chat", () => {
  let inside: Inside;
  let sent: OutgoingMessage[];
  /** The bot behind the telegram channel; a case that wants an hourglass sets it. */
  let bot: { api: { sendMessage: Mock; editMessageText: Mock } } | null;

  const texts = () => sent.map((m) => m.text);
  const seed = (taskId: string, more: Partial<Entry> = {}) =>
    inside.pendingReplies.set(taskId, {
      channel: "telegram",
      to: SENDER,
      originalText: `request of ${taskId}`,
      interimTimer: setTimeout(() => {}, 0),
      finalTimer: setTimeout(() => {}, 0),
      abandonTimer: setTimeout(() => {}, 0),
      tk: THREAD,
      ...more,
    });

  beforeEach(() => {
    subs.length = 0;
    h.agent = undefined;
    h.retain.mockReset().mockResolvedValue(undefined);
    h.fetch.mockReset().mockRejectedValue(new Error("no network in this test"));
    vi.stubGlobal("fetch", h.fetch);
    h.cancelTask.mockReset().mockImplementation((taskId) => {
      publishCancelled(taskId, "api");
      return true;
    });

    h.submitTask.mockReset().mockImplementation(() => {
      throw new Error("no task may be submitted in this case");
    });
    h.classify.mockReset().mockResolvedValue(null);

    sent = [];
    bot = null;
    const channel = (name: Entry["channel"]) => ({
      name,
      start: async () => {},
      stop: async () => {},
      send: async (msg: OutgoingMessage) => {
        sent.push(msg);
        return "sent-zz";
      },
      onMessage: () => {},
      isConnected: () => true,
      getBot: () => (name === "telegram" ? bot : null),
    }) satisfies ChannelAdapter & { getBot: unknown };
    const router = new MessageRouter();
    router.registerChannel(channel("telegram"));
    router.registerChannel(channel("whatsapp"));
    router.subscribeTaskEvents();
    inside = router as unknown as Inside;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("one pending task: one message, the stop's own reply", () => {
    seed("task-zz-1");
    expect(inside.interceptTaskCancel(message("stop"), THREAD)).toBe(true);
    expect(texts()).toEqual([expect.stringMatching(/^Detenido:/)]);
    expect(h.cancelTask.mock.calls).toEqual([["task-zz-1"]]);
    expect(inside.pendingReplies.size).toBe(0);
  });

  it("two pending tasks: one message with the count; another thread's task is untouched and its later cancel is told", () => {
    seed("task-zz-1");
    seed("task-zz-other", { tk: "thread-zz-other" });
    seed("task-zz-2");
    inside.interceptTaskCancel(message("stop"), THREAD);
    expect(texts()).toEqual([expect.stringMatching(/^Detenido: 2\b/)]);
    expect(h.cancelTask.mock.calls).toEqual([["task-zz-1"], ["task-zz-2"]]);
    expect([...inside.pendingReplies.keys()]).toEqual(["task-zz-other"]);
    expect(inside.pendingReplies.get("task-zz-other")?.stoppedFromChat).toBeUndefined();

    publishCancelled("task-zz-other", "api");
    expect(sent).toHaveLength(2);
    expect(sent[1].text.startsWith(STOP_PREFIX)).toBe(false);
  });

  it("the handler still stores the exchange of a task stopped from chat", () => {
    seed("task-zz-1");
    inside.interceptTaskCancel(message("stop"), THREAD);
    // Two stores: the handler's (the task's own request), then the stop's (tagged hard-stop).
    expect(h.retain).toHaveBeenCalledTimes(2);
    const [ofHandler, ofStop] = h.retain.mock.calls;
    expect(ofHandler[0]).toContain("request of task-zz-1");
    expect(ofHandler[1].tags).not.toContain("hard-stop");
    expect(ofStop[0]).not.toContain("request of task-zz-1");
    expect(ofStop[1].tags).toContain("hard-stop");
  });

  it("a cancel from elsewhere: one message, the handler's line", () => {
    seed("task-zz-1");
    publishCancelled("task-zz-1", "api");
    expect(sent).toHaveLength(1);
    expect(sent[0].text).toBe(
      "Tu solicitud se canceló: la detuvieron desde fuera de este chat. Si todavía la necesitas, mándamela de nuevo.",
    );
    expect(inside.pendingReplies.size).toBe(0);
  });

  it("a cancel published as made by the user: no message", () => {
    seed("task-zz-1");
    publishCancelled("task-zz-1", "user");
    expect(sent).toEqual([]);
    expect(inside.pendingReplies.size).toBe(0);
  });

  it("a cancel that is refused and publishes nothing: still one stop reply", () => {
    h.cancelTask.mockReset().mockReturnValue(false);
    seed("task-zz-1");
    inside.interceptTaskCancel(message("stop"), THREAD);
    expect(texts()).toEqual([expect.stringMatching(/^Detenido:/)]);
    expect(inside.pendingReplies.size).toBe(0);
  });

  it("a background agent with a pending entry: one message, the agent stop's reply", () => {
    h.agent = { task_id: "task-zz-agent", title: "title-zz" };
    seed("task-zz-agent");
    expect(inside.interceptAgentCancel(message("cancela agente"))).toBe(true);
    expect(texts()).toEqual([expect.stringContaining("title-zz")]);
    expect(h.cancelTask.mock.calls).toEqual([["task-zz-agent"]]);
    expect(inside.pendingReplies.size).toBe(0);
  });

  it("a background agent without a pending entry: one message, the agent stop's reply", () => {
    h.agent = { task_id: "task-zz-agent", title: "title-zz" };
    expect(inside.interceptAgentCancel(message("cancela agente"))).toBe(true);
    expect(texts()).toEqual([expect.stringContaining("title-zz")]);
    expect(h.cancelTask.mock.calls).toEqual([["task-zz-agent"]]);
    expect(h.retain).not.toHaveBeenCalled();
  });

  it.each<[string, Pick<Entry, "channel" | "to">]>([
    ["another sender", { channel: "telegram", to: "user-zz-other" }],
    ["another channel", { channel: "whatsapp", to: SENDER }],
  ])("an agent stopped from another chat (%s): the starting chat is still told", (_, start) => {
    h.agent = { task_id: "task-zz-agent", title: "title-zz" };
    seed("task-zz-agent", start);
    expect(inside.interceptAgentCancel(message("cancela agente"))).toBe(true);
    // The handler's line to the starting chat, then the stop's reply to the chat that wrote it.
    expect(sent.map(({ channel, to }) => ({ channel, to }))).toEqual([
      start,
      { channel: "telegram", to: SENDER },
    ]);
    expect(sent[0].text).not.toContain("title-zz");
    expect(sent[1].text).toContain("title-zz");
  });

  it("a background agent stopped from chat leaves none of its entry's timers running", () => {
    vi.useFakeTimers();
    h.agent = { task_id: "task-zz-agent", title: "title-zz" };
    seed("task-zz-agent");
    expect(vi.getTimerCount()).toBe(3);
    inside.interceptAgentCancel(message("cancela agente"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a streaming reply is finalized once", () => {
    const finalize = vi.fn(async () => {});
    seed("task-zz-1", { streamController: { finalize } });
    inside.interceptTaskCancel(message("stop"), THREAD);
    expect(finalize).toHaveBeenCalledTimes(1);
  });

  describe("a cancel by the system", () => {
    const RAW = "raw reason zz";
    const lineOf = (cancelledBy: string | undefined): string => {
      seed("task-zz-line");
      publishCancelled("task-zz-line", cancelledBy, RAW);
      return sent.pop()!.text;
    };

    it.each(["signal", "db", "api", "hung-run", "cause-zz", undefined])(
      "%s: one plain line, in the hourglass or as a message, never both",
      (cause) => {
        seed("task-zz-1");
        publishCancelled("task-zz-1", cause, RAW);
        expect(sent).toHaveLength(1);
        const line = sent[0].text;
        expect(line).toMatch(/^Tu solicitud se canceló: /);
        expect(line.length).toBeLessThanOrEqual(160);
        expect(line).not.toContain(RAW);
        if (cause) expect(line).not.toMatch(new RegExp(`\\b${cause}\\b`));

        const finalize = vi.fn(async () => {});
        seed("task-zz-2", { streamController: { finalize } });
        publishCancelled("task-zz-2", cause, RAW);
        expect(finalize.mock.calls).toEqual([[line]]);
        expect(sent).toHaveLength(1);
        expect(inside.pendingReplies.size).toBe(0);
      },
    );

    it("each of the four causes has its own wording, any other the same one", () => {
      const lines = ["signal", "db", "api", "hung-run", "cause-zz"].map(lineOf);
      expect(new Set(lines).size).toBe(5);
      expect(lineOf("cause-zz-2")).toBe(lines[4]);
    });

    it("an hourglass that cannot be written: the line goes out as one message", async () => {
      const finalize = vi.fn(async () => {
        throw new Error("not delivered");
      });
      seed("task-zz-1", { streamController: { finalize } });
      publishCancelled("task-zz-1", "db", RAW);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      expect(texts()).toEqual([lineOf("db")]);
    });

    it("the user's own cancel leaves a stream as it is and sends nothing", () => {
      const finalize = vi.fn(async () => {});
      seed("task-zz-1", { streamController: { finalize } });
      publishCancelled("task-zz-1", "user", RAW);
      expect(finalize).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
    });
  });

  describe("a stop while the request is being prepared", () => {
    const WORK = "revisa las ventas del trimestre y arma un resumen con tablas zz";
    const OWN = "telegram"; // the thread key of the owner's telegram chat
    /** Ends the held scope classification of every request that reached it. */
    let release: () => void;
    let edits: () => string[];

    const settle = () => new Promise((r) => setTimeout(r, 0));
    const reached = (n: number) =>
      vi.waitFor(() => expect(h.classify).toHaveBeenCalledTimes(n));
    const inbound = (text: string, more: Partial<IncomingMessage> = {}) =>
      inside.handleInbound({ ...message(text), ...more });

    beforeEach(() => {
      const held = new Promise<null>((r) => (release = () => r(null)));
      h.classify.mockReset().mockReturnValue(held);
      let n = 0;
      h.submitTask.mockReset().mockImplementation(async () => ({
        taskId: `task-zz-new-${++n}`,
        agentType: "fast",
      }));
      const api = {
        sendMessage: vi.fn(async () => ({ message_id: 7 })),
        editMessageText: vi.fn(async () => true),
      };
      bot = { api };
      edits = () => api.editMessageText.mock.calls.map((c: unknown[]) => String(c[2]));
    });

    afterEach(() => {
      for (const p of inside.pendingReplies.values()) {
        clearTimeout(p.interimTimer);
        clearTimeout(p.finalTimer);
        clearTimeout(p.abandonTimer);
      }
    });

    it.each(["para", "/para"])("`%s`: counted, never submitted, hourglass closed once, message kept", async (stop) => {
      const first = inbound(WORK);
      await reached(1);
      await inbound(stop);
      expect(texts()).toEqual(["Detenido: 1 tarea cancelada."]);
      const stores = h.retain.mock.calls.filter(([text]) => text.includes(WORK));
      expect(stores).toHaveLength(1);
      expect(stores[0][1].tags).not.toContain("hard-stop");
      release();
      await first;
      await settle();
      expect(h.submitTask).not.toHaveBeenCalled();
      expect(h.cancelTask).not.toHaveBeenCalled();
      expect(edits()).toEqual(["🛑 Detenido."]);
      expect(sent).toHaveLength(1);
      expect(inside.preparing.size + inside.pendingReplies.size).toBe(0);
    });

    it("before the hourglass is in the chat: it is closed when it lands, not sent twice", async () => {
      let land!: () => void;
      bot!.api.sendMessage.mockReturnValue(
        new Promise((r) => (land = () => r({ message_id: 7 }))),
      );
      const first = inbound(WORK);
      await vi.waitFor(() => expect(bot!.api.sendMessage).toHaveBeenCalledTimes(1));
      await inbound("para");
      expect(texts()).toEqual(["Detenido: 1 tarea cancelada."]);
      land();
      await first;
      await settle();
      expect(edits()).toEqual(["🛑 Detenido."]);
      expect(bot!.api.sendMessage).toHaveBeenCalledTimes(1);
      expect(h.classify).not.toHaveBeenCalled();
      expect(h.submitTask).not.toHaveBeenCalled();
      expect(inside.preparing.size).toBe(0);
    });

    it("during the submit: the task is cancelled as soon as it is registered", async () => {
      let submitted!: () => void;
      h.submitTask.mockReturnValue(
        new Promise((r) => (submitted = () => r({ taskId: "task-zz-new", agentType: "fast" }))),
      );
      const first = inbound(WORK);
      await reached(1);
      release();
      await vi.waitFor(() => expect(h.submitTask).toHaveBeenCalledTimes(1));
      await inbound("para");
      expect(texts()).toEqual(["Detenido: 1 tarea cancelada."]);
      expect(h.cancelTask).not.toHaveBeenCalled();
      submitted();
      await first;
      await settle();
      expect(h.cancelTask.mock.calls).toEqual([["task-zz-new"]]);
      expect(edits()).toEqual(["🛑 Detenido."]);
      expect(sent).toHaveLength(1);
      expect(h.retain.mock.calls.filter(([text]) => text.includes(WORK))).toHaveLength(1);
      expect(inside.preparing.size + inside.pendingReplies.size).toBe(0);
    });

    it("during a submit that then fails: the message is kept once and the error goes on", async () => {
      let fail!: () => void;
      h.submitTask.mockReturnValue(
        new Promise((_, reject) => (fail = () => reject(new Error("submit failed zz")))),
      );
      const first = inbound(WORK);
      const ended = expect(first).rejects.toThrow("submit failed zz");
      await reached(1);
      release();
      await vi.waitFor(() => expect(h.submitTask).toHaveBeenCalledTimes(1));
      await inbound("para");
      expect(texts()).toEqual(["Detenido: 1 tarea cancelada."]);
      fail();
      await ended;
      await settle();
      const stores = h.retain.mock.calls.filter(([text]) => text.includes(WORK));
      expect(stores).toHaveLength(1);
      expect(stores[0][1].tags).not.toContain("hard-stop");
      expect(edits()).toEqual(["🛑 Detenido."]);
      expect(sent).toHaveLength(1);
      expect(inside.preparing.size + inside.pendingReplies.size).toBe(0);
    });

    it("a second stop while the stopped request is on its way out: not counted, closed or kept again", async () => {
      const first = inbound(WORK);
      await reached(1);
      await inbound("para");
      await inbound("para");
      expect(texts()).toEqual([
        "Detenido: 1 tarea cancelada.",
        "Detenido: no había tareas activas.",
      ]);
      release();
      await first;
      await settle();
      expect(edits()).toEqual(["🛑 Detenido."]);
      expect(h.retain.mock.calls.filter(([text]) => text.includes(WORK))).toHaveLength(1);
      expect(h.submitTask).not.toHaveBeenCalled();
    });

    it("a group message stopped while it is prepared: not in the thread, not stored", async () => {
      const member = {
        channel: "whatsapp" as const,
        from: "120363000000000099@g.us",
        metadata: { senderJid: "5210000000099@s.whatsapp.net" },
      };
      const first = inbound(WORK, member);
      await reached(1);
      await inbound("para", member);
      expect(texts()).toContain("Detenido: 1 tarea cancelada.");
      release();
      await first;
      expect(h.submitTask).not.toHaveBeenCalled();
      expect(h.retain).not.toHaveBeenCalled();
      // The member's next turn reads the thread: the stop is in it, the request is not.
      await inbound("compara los precios de lista por región yy", member);
      const read = JSON.stringify(h.classify.mock.calls[1]);
      expect(read).toContain("Detenido: 1 tarea cancelada.");
      expect(read).not.toContain(WORK);
    });

    it("at any later step: never submitted after the stop, and nothing keeps running", async () => {
      let before = 0;
      for (let step = 0; step < 60; step++) {
        h.submitTask.mockClear();
        h.cancelTask.mockClear();
        let go!: () => void;
        h.classify.mockClear().mockReturnValue(new Promise((r) => (go = () => r(null))));
        const first = inbound(WORK);
        await reached(1);
        go();
        for (let i = 0; i < step; i++) await Promise.resolve();
        const already = h.submitTask.mock.calls.length;
        if (!already) before++;
        inside.interceptTaskCancel(message("para"), OWN);
        await first;
        expect([step, h.submitTask.mock.calls.length]).toEqual([step, already]);
        expect([step, h.cancelTask.mock.calls.length]).toEqual([step, already]);
        expect(sent.pop()!.text).toBe("Detenido: 1 tarea cancelada.");
        expect(inside.preparing.size + inside.pendingReplies.size).toBe(0);
      }
      // The steps reach from before the submit to after it.
      expect(before).toBeGreaterThan(0);
      expect(before).toBeLessThan(60);
    });

    it("another thread's request being prepared goes on", async () => {
      const own = inbound(WORK);
      const other = inbound(WORK, { channel: "whatsapp" });
      await reached(2);
      await inbound("para");
      expect(texts().filter((t) => t.startsWith(STOP_PREFIX))).toEqual([
        "Detenido: 1 tarea cancelada.",
      ]);
      release();
      await Promise.all([own, other]);
      expect(h.submitTask).toHaveBeenCalledTimes(1);
      expect([...inside.pendingReplies.values()].map((p) => p.channel)).toEqual(["whatsapp"]);
      expect(h.cancelTask).not.toHaveBeenCalled();
      expect(inside.preparing.size).toBe(0);
    });

    it("the next message of a stopped thread is submitted", async () => {
      const first = inbound(WORK);
      await reached(1);
      await inbound("para");
      const second = inbound(`${WORK} otra vez`);
      await reached(2);
      release();
      await Promise.all([first, second]);
      expect(h.submitTask).toHaveBeenCalledTimes(1);
      expect([...inside.pendingReplies.values()].map((p) => p.originalText)).toEqual([
        `${WORK} otra vez`,
      ]);
      expect(h.cancelTask).not.toHaveBeenCalled();
      expect(inside.preparing.size).toBe(0);
    });

    it("a normal end leaves no mark: the running task is counted once", async () => {
      release();
      await inbound(WORK);
      expect(inside.preparing.size).toBe(0);
      expect(inside.pendingReplies.size).toBe(1);
      await inbound("para");
      expect(texts()).toEqual(["Detenido: 1 tarea cancelada."]);
    });

    it("a preparation that throws leaves no mark: a later stop finds nothing", async () => {
      h.classify.mockImplementation(() => {
        throw new Error("preparation failed zz");
      });
      await expect(inbound(WORK)).rejects.toThrow("preparation failed zz");
      expect(inside.preparing.size).toBe(0);
      await inbound("para");
      expect(texts()).toEqual(["Detenido: no había tareas activas."]);
    });
  });
});
