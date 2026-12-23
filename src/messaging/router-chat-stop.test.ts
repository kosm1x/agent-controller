/**
 * A stop written in chat answers with one message. `cancelTask` publishes the
 * cancelled-task event before it returns, so the router's own handler runs in
 * the middle of the stop; it stores the exchange and stays quiet. A cancel from
 * elsewhere still sends the handler's line. A real router on a stand-in bus; the
 * store, the memory service, the dispatcher and the channel are stand-ins.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  submitTask: () => {
    throw new Error("no task may be submitted in this test");
  },
  cancelTask: h.cancelTask,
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
}

/** Deliver a cancelled-task event through the router's real subscription. */
function publishCancelled(taskId: string, cancelledBy: string): void {
  for (const s of subs)
    if (s.pattern === "task.cancelled")
      s.handler({ data: { task_id: taskId, cancelled_by: cancelledBy } });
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

    sent = [];
    const channel = (name: Entry["channel"]): ChannelAdapter => ({
      name,
      start: async () => {},
      stop: async () => {},
      send: async (msg) => {
        sent.push(msg);
        return "sent-zz";
      },
      onMessage: () => {},
      isConnected: () => true,
    });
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
    expect(sent[0].text.startsWith(STOP_PREFIX)).toBe(false);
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
});
