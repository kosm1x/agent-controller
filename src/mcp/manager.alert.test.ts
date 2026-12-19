/**
 * McpManager alert delivery: the alert function may be async (the messaging
 * broadcast is). A rejected send is non-fatal, like a synchronous throw, and
 * is handled at the seam, with one warn line, instead of reaching the
 * process as an unhandled rejection.
 *
 * The senders are plain functions, not vi.fn(): a spy records how a returned
 * promise settles, which attaches a handler and hides an unhandled rejection.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { McpManager } from "./manager.js";

// The real module loggers, kept by module name so a case can spy on one.
const moduleLogs = vi.hoisted(
  () => new Map<string, ReturnType<typeof import("../lib/logger.js").createLogger>>(),
);
vi.mock("../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      moduleLogs.set(module, child);
      return child;
    },
  };
});

/** Silences and records the manager's warn lines. */
const spyWarn = () => vi.spyOn(moduleLogs.get("mcp")!, "warn").mockImplementation(() => {});

type Internals = { alert(msg: string): void; pendingBootAlert: string | null };

/** Two macrotask turns: a floating rejection is reported by then. */
const settle = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};

function watchUnhandled() {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => seen.push(reason);
  process.on("unhandledRejection", onRejection);
  return { seen, stop: () => process.off("unhandledRejection", onRejection) };
}

/** An async sender that always rejects, recording what it was asked to send. */
function rejectingSender() {
  const calls: string[] = [];
  const send = async (msg: string): Promise<void> => {
    calls.push(msg);
    throw new Error("send failed");
  };
  return { calls, send };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("McpManager alert delivery", () => {
  it("a rejected async send is absorbed: alert() returns and nothing goes unhandled", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const warn = spyWarn();
    const watch = watchUnhandled();
    try {
      const manager = new McpManager();
      const { calls, send } = rejectingSender();
      manager.setAlertFn(send);
      expect(() => (manager as unknown as Internals).alert("[mcp] x down")).not.toThrow();
      await settle();
      expect(calls).toEqual(["[mcp] x down"]);
      expect(watch.seen).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("alert could not be delivered: send failed");
      expect(String(warn.mock.calls[0]![0])).not.toContain("x down");
    } finally {
      watch.stop();
    }
  });

  it("a pending boot alert handed to a rejecting async send on wiring goes nowhere unhandled", async () => {
    const warn = spyWarn();
    const watch = watchUnhandled();
    try {
      const manager = new McpManager();
      (manager as unknown as Internals).pendingBootAlert = "[mcp] boot degraded";
      const { calls, send } = rejectingSender();
      expect(() => manager.setAlertFn(send)).not.toThrow();
      await settle();
      expect(calls).toEqual(["[mcp] boot degraded"]);
      expect(watch.seen).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain("alert could not be delivered: send failed");
      expect(String(warn.mock.calls[0]![0])).not.toContain("boot degraded");
    } finally {
      watch.stop();
    }
  });

  it("a synchronous throw stays non-fatal; a resolving send gets the message", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const warn = spyWarn();
    const manager = new McpManager();
    manager.setAlertFn(() => {
      throw new Error("sync failure");
    });
    expect(() => (manager as unknown as Internals).alert("[mcp] a")).not.toThrow();
    expect(warn).not.toHaveBeenCalled();

    const got: string[] = [];
    manager.setAlertFn(async (msg: string) => {
      got.push(msg);
      return true;
    });
    (manager as unknown as Internals).alert("[mcp] b");
    await settle();
    expect(got).toEqual(["[mcp] b"]);
  });
});
