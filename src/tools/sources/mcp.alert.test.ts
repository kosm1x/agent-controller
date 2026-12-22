/**
 * McpToolSource config-alert delivery: the alert function may be async (the
 * messaging broadcast is). A rejected send is non-fatal, like a synchronous
 * throw, and is handled at the seam, with one warn line per failed send,
 * instead of reaching the process as an unhandled rejection.
 *
 * The senders are plain functions, not vi.fn(): a spy records how a returned
 * promise settles, which attaches a handler and hides an unhandled rejection.
 */

import { describe, it, expect, vi } from "vitest";
import { McpToolSource } from "./mcp.js";

// The real module loggers, kept by module name so a case can spy on one.
const moduleLogs = vi.hoisted(
  () => new Map<string, ReturnType<typeof import("../../lib/logger.js").createLogger>>(),
);
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      moduleLogs.set(module, child);
      return child;
    },
  };
});

type Internals = { configAlerts: string[] };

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

/** A source holding two refused-server alerts that no channel has received yet. */
function sourceWithPending(): McpToolSource {
  const source = new McpToolSource();
  (source as unknown as Internals).configAlerts = ["[mcp] refused a", "[mcp] refused b"];
  return source;
}

describe("McpToolSource config-alert delivery", () => {
  it("pending config alerts reach a rejecting async alert function on wiring; nothing goes unhandled", async () => {
    const warn = vi.spyOn(moduleLogs.get("mcp-source")!, "warn").mockImplementation(() => {});
    const watch = watchUnhandled();
    try {
      const source = sourceWithPending();
      const calls: string[] = [];
      const send = async (msg: string): Promise<void> => {
        calls.push(msg);
        throw new Error("send failed");
      };
      expect(() => source.setAlertFn(send)).not.toThrow();
      await settle();
      expect(calls).toEqual(["[mcp] refused a", "[mcp] refused b"]);
      expect((source as unknown as Internals).configAlerts).toEqual([]);
      expect(watch.seen).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(2);
      for (const [line] of warn.mock.calls) {
        expect(String(line)).toContain("alert could not be delivered: send failed");
        expect(String(line)).not.toContain("refused");
      }
    } finally {
      watch.stop();
      warn.mockRestore();
    }
  });

  it("a synchronous throw stays non-fatal: every pending alert is still tried", () => {
    const warn = vi.spyOn(moduleLogs.get("mcp-source")!, "warn").mockImplementation(() => {});
    try {
      const source = sourceWithPending();
      const calls: string[] = [];
      expect(() =>
        source.setAlertFn((msg: string) => {
          calls.push(msg);
          throw new Error("sync failure");
        }),
      ).not.toThrow();
      expect(calls).toEqual(["[mcp] refused a", "[mcp] refused b"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("McpToolSource beginStop", () => {
  it("reaches the manager", () => {
    const source = new McpToolSource();
    const beginStop = vi.fn();
    (source as unknown as { manager: unknown }).manager = { beginStop };
    source.beginStop();
    expect(beginStop).toHaveBeenCalledTimes(1);
  });

  it("does nothing, without a throw, before a manager exists", () => {
    const source = new McpToolSource();
    expect(() => source.beginStop()).not.toThrow();
    expect((source as unknown as { manager: unknown }).manager).toBeNull();
  });
});
