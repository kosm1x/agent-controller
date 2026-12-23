/**
 * initMessaging takes the router from its caller: the singleton the accessors
 * return is the very object handed in, and with no channel enabled the layer
 * is a no-op that returns null. A stand-in router is used so that the router
 * module (and the database and services it loads) is never loaded here; the
 * channel adapters fail closed if anything tries to load one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageRouter } from "./router.js";

vi.mock("./channels/whatsapp.js", () => {
  throw new Error("channel adapter must not load in this test");
});
vi.mock("./channels/telegram.js", () => {
  throw new Error("channel adapter must not load in this test");
});
vi.mock("./channels/email.js", () => {
  throw new Error("channel adapter must not load in this test");
});

import client from "prom-client";
import type { ChannelAdapter, OutgoingMessage } from "./types.js";
import {
  countSends,
  getRouter,
  initMessaging,
  shutdownMessaging,
} from "./index.js";

const FLAGS = ["WHATSAPP_ENABLED", "TELEGRAM_ENABLED", "EMAIL_ENABLED"];

function standIn(channelCount: number) {
  return {
    channelCount,
    subscribeTaskEvents: vi.fn(),
    unsubscribeTaskEvents: vi.fn(),
    startEventListeners: vi.fn(),
    rearmPendingApprovals: vi.fn(),
    stopAll: vi.fn(async () => {}),
  };
}

describe("initMessaging", () => {
  const saved: Record<string, string | undefined> = {};
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const k of FLAGS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    vi.spyOn(console, "log").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    await shutdownMessaging();
    for (const k of FLAGS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.restoreAllMocks();
  });

  it("keeps the router it is handed: the accessor returns that same object", async () => {
    const r = standIn(1);
    const result = await initMessaging(r as unknown as MessageRouter);
    expect(result).toBe(r);
    expect(getRouter()).toBe(r);
    expect(r.startEventListeners).toHaveBeenCalledTimes(1);
    expect(r.rearmPendingApprovals).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a second init replaces an earlier router: the accessor returns the latest one handed in", async () => {
    const a = standIn(1);
    const b = standIn(1);
    await initMessaging(a as unknown as MessageRouter);
    const result = await initMessaging(b as unknown as MessageRouter);
    expect(result).toBe(b);
    expect(getRouter()).toBe(b);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("with no channel enabled returns null and leaves no router behind", async () => {
    const r = standIn(0);
    const result = await initMessaging(r as unknown as MessageRouter);
    expect(result).toBeNull();
    expect(getRouter()).toBeNull();
    expect(r.startEventListeners).not.toHaveBeenCalled();
    expect(r.rearmPendingApprovals).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("with no channel enabled the task events are subscribed, then unsubscribed once", async () => {
    const r = standIn(0);
    expect(await initMessaging(r as unknown as MessageRouter)).toBeNull();
    expect(r.subscribeTaskEvents).toHaveBeenCalledTimes(1);
    expect(r.unsubscribeTaskEvents).toHaveBeenCalledTimes(1);
    expect(r.unsubscribeTaskEvents.mock.invocationCallOrder[0]).toBeGreaterThan(
      r.subscribeTaskEvents.mock.invocationCallOrder[0],
    );
    expect(r.startEventListeners).not.toHaveBeenCalled();
    expect(getRouter()).toBeNull();
  });

  it("with a channel up the task events are subscribed once and stay subscribed", async () => {
    const r = standIn(1);
    await initMessaging(r as unknown as MessageRouter);
    expect(r.subscribeTaskEvents).toHaveBeenCalledTimes(1);
    expect(r.startEventListeners).toHaveBeenCalledTimes(1);
    expect(r.unsubscribeTaskEvents).not.toHaveBeenCalled();
  });
});

describe("countSends", () => {
  const MSG: OutgoingMessage = { channel: "telegram", to: "chat-zz-1", text: "zz text" };

  /** mc_outbound_sends_total for one channel kind, by outcome. */
  function counts(channel: string): Record<string, number> {
    const metric = client.register.getSingleMetric("mc_outbound_sends_total") as unknown as {
      hashMap: Record<string, { value: number; labels: { channel: string; outcome: string } }>;
    };
    const out: Record<string, number> = { sent: 0, queued: 0, failed: 0 };
    for (const e of Object.values(metric.hashMap))
      if (e.labels.channel === channel) out[e.labels.outcome] = e.value;
    return out;
  }

  function adapter(name: ChannelAdapter["name"], send: ChannelAdapter["send"]) {
    const onMessage = vi.fn();
    const a = {
      name,
      start: vi.fn(async () => {}),
      send,
      onMessage,
      stop: vi.fn(async () => {}),
      isConnected: () => true,
    } satisfies ChannelAdapter;
    return a;
  }

  async function delta(channel: string, run: () => Promise<unknown>) {
    const before = counts(channel);
    await run();
    const after = counts(channel);
    return {
      sent: after.sent - before.sent,
      queued: after.queued - before.queued,
      failed: after.failed - before.failed,
    };
  }

  it("wraps in place: same object, other members untouched, the same value handed back, counted sent", async () => {
    const a = adapter("telegram", vi.fn(async () => "msg-zz-1"));
    const { start, onMessage, stop, isConnected } = a;
    const original = a.send;
    countSends(a);
    expect(a.send).not.toBe(original);
    expect({ start: a.start, onMessage: a.onMessage, stop: a.stop, isConnected: a.isConnected }).toEqual({
      start,
      onMessage,
      stop,
      isConnected,
    });
    let got: string | undefined;
    expect(await delta("telegram", async () => (got = await a.send(MSG)))).toEqual({ sent: 1, queued: 0, failed: 0 });
    expect(got).toBe("msg-zz-1");
    expect(original).toHaveBeenCalledWith(MSG);
  });

  it("the queued marker is handed back and counted queued", async () => {
    const a = adapter("whatsapp", async () => "queued");
    countSends(a);
    let got: string | undefined;
    expect(await delta("whatsapp", async () => (got = await a.send({ ...MSG, channel: "whatsapp" })))).toEqual({
      sent: 0,
      queued: 1,
      failed: 0,
    });
    expect(got).toBe("queued");
  });

  it("a rejection is counted failed and the same error object is rethrown; a mailbox counts under email", async () => {
    const boom = new Error("zz send failure");
    const a = adapter("email:box-zz-1", async () => {
      throw boom;
    });
    countSends(a);
    let caught: unknown;
    expect(
      await delta("email", async () => {
        try {
          await a.send({ ...MSG, channel: "email:box-zz-1" });
        } catch (err) {
          caught = err;
        }
      }),
    ).toEqual({ sent: 0, queued: 0, failed: 1 });
    expect(caught).toBe(boom);
  });

  it("the adapter's own send still runs with the adapter as this", async () => {
    const seen: unknown[] = [];
    const a = adapter("telegram", async () => "x");
    a.send = async function (this: unknown) {
      seen.push(this);
      return "msg-zz-2";
    };
    countSends(a);
    await a.send(MSG);
    expect(seen).toEqual([a]);
  });
});
