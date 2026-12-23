/**
 * The chat channel's start: registered before it starts, stopped and
 * unregistered when the start fails or takes too long, and tried again with a
 * new adapter after a growing delay. The adapter, the router and the logger
 * are stand-ins; no real adapter, connection or store is loaded.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageRouter } from "./router.js";
import type { ChannelAdapter } from "./types.js";

type StartMode = "resolve" | "reject" | "hang";

interface FakeAdapter extends ChannelAdapter {
  id: number;
  settle: { resolve: () => void; reject: (err: Error) => void };
}

const h = vi.hoisted(() => ({
  /** What each new instance's start does, first come first served; then `fallback`. */
  modes: [] as string[],
  fallback: "resolve",
  stopRejects: false,
  stopHangs: false,
  instances: [] as unknown[],
  /** Every adapter and router call in order, as "<call> <instance or router>". */
  calls: [] as string[],
  warn: [] as unknown[][],
  /** Set by the one case that starts the phone channel; its adapter must not load otherwise. */
  phoneChannel: false,
}));

vi.mock("./channels/whatsapp.js", () => {
  if (h.phoneChannel)
    return {
      WhatsAppAdapter: class {
        readonly name = "whatsapp";
        readonly id = "phone";
        constructor() {
          h.calls.push("new #phone");
        }
        async start(): Promise<void> {
          h.calls.push("start #phone");
        }
        async stop(): Promise<void> {}
        async send(): Promise<string> {
          return "msg-zz-2";
        }
      },
    };
  throw new Error("channel adapter must not load in this test");
});
vi.mock("./channels/email.js", () => {
  throw new Error("channel adapter must not load in this test");
});
vi.mock("./channels/telegram.js", () => ({
  TelegramAdapter: class {
    readonly name = "telegram";
    readonly id: number;
    readonly mode: string;
    settle = { resolve: () => {}, reject: (_err: Error) => {} };
    constructor() {
      this.id = h.instances.push(this);
      this.mode = h.modes.shift() ?? h.fallback;
      h.calls.push(`new #${this.id}`);
    }
    start(): Promise<void> {
      h.calls.push(`start #${this.id}`);
      if (this.mode === "resolve") return Promise.resolve();
      if (this.mode === "reject") return Promise.reject(new Error("zz start failure"));
      return new Promise<void>((resolve, reject) => {
        this.settle = { resolve, reject };
      });
    }
    async stop(): Promise<void> {
      h.calls.push(`stop #${this.id}`);
      if (h.stopRejects) throw new Error("zz stop failure");
      if (h.stopHangs) await new Promise<void>(() => {});
    }
    async send(): Promise<string> {
      return "msg-zz-1";
    }
    onMessage(): void {}
    isConnected(): boolean {
      return true;
    }
  },
}));
vi.mock("../lib/logger.js", () => {
  const log = {
    info: () => {},
    debug: () => {},
    error: () => {},
    warn: (...args: unknown[]) => void h.warn.push(args),
    child: () => log,
  };
  return { logger: log, createLogger: () => log };
});

import { getRouter, initMessaging, shutdownMessaging } from "./index.js";

const FLAGS = ["WHATSAPP_ENABLED", "TELEGRAM_ENABLED", "EMAIL_ENABLED"];
const HOUR_MS = 3_600_000;
const realSetImmediate = globalThis.setImmediate;

const instances = () => h.instances as FakeAdapter[];

/** Lets pending promise work (the adapter import included) finish; no fake time passes. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise<void>((r) => realSetImmediate(r));
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function standIn(label: string) {
  const store = new Map<string, FakeAdapter>();
  const r = {
    store,
    /** For each registration, whether the adapter already carried its own wrapped `send`. */
    wrappedAtRegister: [] as boolean[],
    get channelCount() {
      return store.size;
    },
    registerChannel: vi.fn((a: FakeAdapter) => {
      h.calls.push(`register #${a.id} ${label}`);
      r.wrappedAtRegister.push(Object.hasOwn(a, "send"));
      store.set(a.name, a);
    }),
    unregisterChannel: vi.fn((name: string) => {
      h.calls.push(`unregister ${name} ${label}`);
      store.delete(name);
    }),
    subscribeTaskEvents: vi.fn(),
    unsubscribeTaskEvents: vi.fn(),
    startEventListeners: vi.fn(),
    rearmPendingApprovals: vi.fn(),
    notifyOrphanedTasks: vi.fn(),
    stopAll: vi.fn(async () => {
      store.clear();
    }),
  };
  return r;
}

const init = (r: ReturnType<typeof standIn>) => initMessaging(r as unknown as MessageRouter);

function startsAre(first: StartMode[], then: StartMode): void {
  h.modes = [...first];
  h.fallback = then;
}

describe("chat channel start", () => {
  const saved: Record<string, string | undefined> = {};
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    await import("./channels/telegram.js");
  });

  beforeEach(() => {
    for (const k of FLAGS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    process.env.TELEGRAM_ENABLED = "true";
    startsAre([], "resolve");
    h.stopRejects = false;
    h.stopHangs = false;
    h.instances.length = 0;
    h.calls.length = 0;
    h.warn.length = 0;
    vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await shutdownMessaging();
    vi.clearAllTimers();
    vi.useRealTimers();
    for (const k of FLAGS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
  });

  it("a start that succeeds: send wrapped, registered, then started; no second adapter follows", async () => {
    const r = standIn("A");
    expect(await init(r)).toBe(r);
    expect(h.calls).toEqual(["new #1", "register #1 A", "start #1"]);
    expect(r.wrappedAtRegister).toEqual([true]);
    expect(r.store.get("telegram")).toBe(instances()[0]);
    await advance(HOUR_MS);
    expect(h.calls).toEqual(["new #1", "register #1 A", "start #1"]);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(h.warn).toEqual([]);
  });

  it("a start that rejects: the adapter is unregistered by name and stopped, the failure is logged", async () => {
    startsAre(["reject"], "resolve");
    const r = standIn("A");
    await init(r);
    expect(h.calls).toEqual([
      "new #1",
      "register #1 A",
      "start #1",
      "unregister telegram A",
      "stop #1",
    ]);
    expect(errorSpy.mock.calls).toEqual([
      ["[messaging] Telegram channel FAILED — skipped:", "zz start failure"],
    ]);
    expect(r.channelCount).toBe(0);
  });

  it("a start that never settles: after 20 seconds the adapter is unregistered and stopped", async () => {
    startsAre(["hang"], "resolve");
    const r = standIn("A");
    const done = init(r);
    await settle();
    await advance(19_999);
    expect(h.calls).toEqual(["new #1", "register #1 A", "start #1"]);
    await advance(1);
    await done;
    expect(h.calls).toEqual([
      "new #1",
      "register #1 A",
      "start #1",
      "unregister telegram A",
      "stop #1",
    ]);
    expect(errorSpy.mock.calls).toEqual([
      ["[messaging] Telegram channel FAILED — skipped:", "Telegram start() timeout"],
    ]);
    expect(r.channelCount).toBe(0);
  });

  it("a failed start is retried after 30 seconds with a new adapter, which stays once it is up", async () => {
    startsAre(["reject"], "resolve");
    const r = standIn("A");
    await init(r);
    h.calls.length = 0;
    await advance(29_999);
    expect(h.calls).toEqual([]);
    await advance(1);
    expect(h.calls).toEqual(["new #2", "register #2 A", "start #2"]);
    expect(instances()[1]).not.toBe(instances()[0]);
    await advance(HOUR_MS);
    expect(h.calls).toEqual(["new #2", "register #2 A", "start #2"]);
    expect(r.store.get("telegram")).toBe(instances()[1]);
  });

  it("a late start that succeeds is followed by one call of the restart notice, after the start", async () => {
    startsAre(["reject"], "resolve");
    const r = standIn("A");
    r.notifyOrphanedTasks.mockImplementation(() => void h.calls.push("notice A"));
    await init(r);
    expect(r.notifyOrphanedTasks).not.toHaveBeenCalled();
    h.calls.length = 0;
    await advance(30_000);
    expect(h.calls).toEqual(["new #2", "register #2 A", "start #2", "notice A"]);
    await advance(HOUR_MS);
    expect(r.notifyOrphanedTasks).toHaveBeenCalledTimes(1);
  });

  it("a late start that fails makes no call of the restart notice", async () => {
    startsAre(["reject", "reject"], "resolve");
    const r = standIn("A");
    await init(r);
    await advance(30_000);
    expect(h.calls.at(-1)).toBe("stop #2");
    expect(r.notifyOrphanedTasks).not.toHaveBeenCalled();
  });

  it("while every start fails the delay doubles up to ten minutes and stays there", async () => {
    startsAre([], "reject");
    await init(standIn("A"));
    const gaps = [30, 60, 120, 240, 480, 600, 600];
    for (const [i, seconds] of gaps.entries()) {
      await advance(seconds * 1000 - 1);
      expect(instances().length, `before gap ${i} (${seconds}s) ends`).toBe(i + 1);
      await advance(1);
      expect(instances().length, `after gap ${i} (${seconds}s)`).toBe(i + 2);
    }
    // One line per scheduled retry: its delay in seconds, nothing of the failure.
    const lines = h.warn.map((args) => JSON.stringify(args));
    expect(lines.length).toBe(gaps.length + 1);
    for (const [i, seconds] of gaps.entries()) expect(lines[i]).toMatch(new RegExp(`\\b${seconds}\\b`));
    expect(lines.filter((l) => l.includes("zz start failure"))).toEqual([]);
  });

  it("the only channel fails and a retry is pending: the router is kept and wired", async () => {
    startsAre(["reject"], "resolve");
    const r = standIn("A");
    expect(await init(r)).toBe(r);
    expect(getRouter()).toBe(r);
    expect(r.startEventListeners).toHaveBeenCalledTimes(1);
    expect(r.rearmPendingApprovals).toHaveBeenCalledTimes(1);
  });

  it("the task events are subscribed once, before the first adapter is made; the listeners step follows the start", async () => {
    const r = standIn("A");
    r.subscribeTaskEvents.mockImplementation(() => void h.calls.push("subscribe A"));
    r.startEventListeners.mockImplementation(() => void h.calls.push("listeners A"));
    await init(r);
    expect(h.calls).toEqual(["subscribe A", "new #1", "register #1 A", "start #1", "listeners A"]);
  });

  it("the only channel fails and a retry is pending: the task events stay subscribed", async () => {
    startsAre(["reject"], "resolve");
    const r = standIn("A");
    await init(r);
    expect(r.subscribeTaskEvents).toHaveBeenCalledTimes(1);
    expect(r.unsubscribeTaskEvents).not.toHaveBeenCalled();
    expect(r.startEventListeners).toHaveBeenCalledTimes(1);
  });

  it("with the flag off and no channel: null, no adapter, no timer", async () => {
    delete process.env.TELEGRAM_ENABLED;
    const r = standIn("A");
    expect(await init(r)).toBeNull();
    expect(getRouter()).toBeNull();
    expect(h.calls).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shutdown while a retry is pending: the retry never runs", async () => {
    startsAre(["reject"], "resolve");
    await init(standIn("A"));
    expect(vi.getTimerCount()).toBe(1);
    h.calls.length = 0;
    await shutdownMessaging();
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR_MS);
    expect(h.calls).toEqual([]);
  });

  it("shutdown while a retry's start runs and that start then rejects: no further retry", async () => {
    startsAre(["reject", "hang"], "resolve");
    await init(standIn("A"));
    await advance(30_000);
    expect(h.calls.at(-1)).toBe("start #2");
    await shutdownMessaging();
    instances()[1].settle.reject(new Error("zz late failure"));
    await settle();
    expect(h.calls.slice(-2)).toEqual(["unregister telegram A", "stop #2"]);
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR_MS);
    expect(h.calls.at(-1)).toBe("stop #2");
  });

  it("shutdown while a retry's start runs and that start then succeeds: the adapter is unregistered and stopped", async () => {
    startsAre(["reject", "hang"], "resolve");
    const r = standIn("A");
    await init(r);
    await advance(30_000);
    expect(h.calls.at(-1)).toBe("start #2");
    await shutdownMessaging();
    instances()[1].settle.resolve();
    await settle();
    expect(h.calls.slice(-2)).toEqual(["unregister telegram A", "stop #2"]);
    expect([...r.store.keys()]).toEqual([]);
    await advance(HOUR_MS);
    expect(h.calls.at(-1)).toBe("stop #2");
  });

  it("a second init while a retry for the first router is pending: that retry never runs", async () => {
    startsAre(["reject"], "resolve");
    const a = standIn("A");
    const b = standIn("B");
    await init(a);
    expect(vi.getTimerCount()).toBe(1);
    h.calls.length = 0;
    expect(await init(b)).toBe(b);
    await advance(HOUR_MS);
    expect(h.calls).toEqual(["new #2", "register #2 B", "start #2"]);
    expect(a.registerChannel.mock.calls.map(([x]) => x.id)).toEqual([1]);
    expect(b.store.get("telegram")).toBe(instances()[1]);
  });

  it("a stop that rejects changes nothing: init resolves and the retry follows", async () => {
    startsAre(["reject"], "resolve");
    h.stopRejects = true;
    const r = standIn("A");
    expect(await init(r)).toBe(r);
    expect(h.calls.at(-1)).toBe("stop #1");
    h.calls.length = 0;
    await advance(30_000);
    expect(h.calls).toEqual(["new #2", "register #2 A", "start #2"]);
  });

  it("a retry's start that rejects while the router is still stopping: no further retry", async () => {
    startsAre(["reject", "hang"], "resolve");
    const r = standIn("A");
    let routerStopped = () => {};
    r.stopAll.mockImplementationOnce(() => new Promise<void>((resolve) => (routerStopped = resolve)));
    await init(r);
    await advance(30_000);
    expect(h.calls.at(-1)).toBe("start #2");
    const down = shutdownMessaging();
    await settle();
    expect(r.stopAll).toHaveBeenCalledTimes(1);
    instances()[1].settle.reject(new Error("zz late failure"));
    await settle();
    expect(h.calls.slice(-2)).toEqual(["unregister telegram A", "stop #2"]);
    routerStopped();
    await down;
    expect(getRouter()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR_MS);
    expect(h.calls.at(-1)).toBe("stop #2");
  });

  it("shutdown while the first start runs and that start then rejects: no retry", async () => {
    startsAre(["hang"], "resolve");
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => void unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      // How the interrupted init itself ends is not this case's subject.
      const booted = init(standIn("A")).then(
        () => {},
        () => {},
      );
      await settle();
      expect(h.calls.at(-1)).toBe("start #1");
      await shutdownMessaging();
      instances()[0].settle.reject(new Error("zz late failure"));
      await booted;
      await settle();
      expect(h.calls.slice(-2)).toEqual(["unregister telegram A", "stop #1"]);
      expect(vi.getTimerCount()).toBe(0);
      await advance(HOUR_MS);
      expect(h.calls.at(-1)).toBe("stop #1");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("a stop that never settles is given up after 20 seconds: init returns and the retry follows", async () => {
    startsAre(["reject"], "resolve");
    h.stopHangs = true;
    const r = standIn("A");
    let result: MessageRouter | null | undefined;
    void init(r).then((v) => (result = v));
    await settle();
    // Unregistered already while the stop is still awaited.
    expect(h.calls.slice(-2)).toEqual(["unregister telegram A", "stop #1"]);
    expect(r.channelCount).toBe(0);
    await advance(19_999);
    expect(result).toBeUndefined();
    await advance(1);
    expect(result).toBe(r);
    h.calls.length = 0;
    await advance(29_999);
    expect(h.calls).toEqual([]);
    await advance(1);
    expect(h.calls).toEqual(["new #2", "register #2 A", "start #2"]);
    expect(r.store.get("telegram")).toBe(instances()[1]);
  });

  it("a second init while the first router's first start runs and that start then rejects: no retry for the first router", async () => {
    startsAre(["hang"], "resolve");
    const a = standIn("A");
    const b = standIn("B");
    const first = init(a);
    await settle();
    expect(h.calls).toEqual(["new #1", "register #1 A", "start #1"]);
    expect(await init(b)).toBe(b);
    h.calls.length = 0;
    instances()[0].settle.reject(new Error("zz late failure"));
    await first;
    await settle();
    expect(h.calls).toEqual(["unregister telegram A", "stop #1"]);
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR_MS);
    expect(h.calls).toEqual(["unregister telegram A", "stop #1"]);
    expect(getRouter()).toBe(b);
    expect(b.store.get("telegram")).toBe(instances()[1]);
    expect(b.unregisterChannel).not.toHaveBeenCalled();
  });

  it("a second init while a retry's start for the first router runs and that start then rejects: no further retry for the first router", async () => {
    startsAre(["reject", "hang"], "resolve");
    const a = standIn("A");
    const b = standIn("B");
    await init(a);
    await advance(30_000);
    expect(h.calls.at(-1)).toBe("start #2");
    expect(await init(b)).toBe(b);
    h.calls.length = 0;
    instances()[1].settle.reject(new Error("zz late failure"));
    await settle();
    expect(h.calls).toEqual(["unregister telegram A", "stop #2"]);
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR_MS);
    expect(h.calls).toEqual(["unregister telegram A", "stop #2"]);
    expect(getRouter()).toBe(b);
    expect(b.store.get("telegram")).toBe(instances()[2]);
    expect(b.unregisterChannel).not.toHaveBeenCalled();
  });

  it("a retry is pending and the router takes longer to stop than the retry's delay: the retry never runs", async () => {
    startsAre(["reject"], "resolve");
    const r = standIn("A");
    let routerStopped = () => {};
    r.stopAll.mockImplementationOnce(
      () => new Promise<void>((resolve) => (routerStopped = resolve)),
    );
    await init(r);
    h.calls.length = 0;
    const down = shutdownMessaging();
    await advance(60_000);
    expect(r.stopAll).toHaveBeenCalledTimes(1);
    expect(getRouter()).toBe(r);
    expect(h.calls).toEqual([]);
    routerStopped();
    await down;
    expect(getRouter()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await advance(HOUR_MS);
    expect(h.calls).toEqual([]);
  });

  it("the pending retry timer does not keep the process alive", async () => {
    startsAre(["reject"], "resolve");
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    try {
      await init(standIn("A"));
      const retry = timeouts.mock.calls.findIndex(([, ms]) => ms === 30_000);
      expect(retry).toBeGreaterThanOrEqual(0);
      expect(vi.getTimerCount()).toBe(1);
      expect(timeouts.mock.results[retry].value.hasRef()).toBe(false);
    } finally {
      timeouts.mockRestore();
    }
  });

  it("the task events are subscribed before the phone channel, the first one handled, is made", async () => {
    delete process.env.TELEGRAM_ENABLED;
    process.env.WHATSAPP_ENABLED = "true";
    h.phoneChannel = true;
    try {
      const r = standIn("A");
      r.subscribeTaskEvents.mockImplementation(() => void h.calls.push("subscribe A"));
      expect(await init(r)).toBe(r);
      expect(h.calls).toEqual(["subscribe A", "new #phone", "start #phone", "register #phone A"]);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      h.phoneChannel = false;
    }
  });
});
