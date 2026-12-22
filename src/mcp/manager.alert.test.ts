/**
 * McpManager alert delivery: the alert function may be async (the messaging
 * broadcast is). A rejected send is non-fatal, like a synchronous throw, and
 * is handled at the seam, with one warn line, instead of reaching the
 * process as an unhandled rejection.
 *
 * The senders are plain functions, not vi.fn(): a spy records how a returned
 * promise settles, which attaches a handler and hides an unhandled rejection.
 *
 * After beginStop() (the service is stopping) nothing is sent at all; a close
 * outside a stop still alerts once.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { ToolRegistry } from "../tools/registry.js";
import { McpManager } from "./manager.js";

/** The stand-in SDK: every client built, in order; `failConnect` refuses new ones. */
const sdk = vi.hoisted(() => ({
  clients: [] as Array<{ closes: number; onclose?: () => void }>,
  failConnect: false,
}));
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    closes = 0;
    onclose?: () => void;
    constructor() {
      sdk.clients.push(this);
    }
    async connect(): Promise<void> {
      if (sdk.failConnect) throw new Error("connect refused");
    }
    async listTools() {
      return { tools: [{ name: "read_file", inputSchema: { type: "object" } }] };
    }
    async close(): Promise<void> {
      this.closes++;
      this.onclose?.(); // the real SDK fires it from inside close()
    }
  },
}));
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
  StdioClientTransport: class {},
  getDefaultEnvironment: () => ({ PATH: "/usr/bin" }),
}));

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

type Internals = {
  alert(msg: string): void;
  pendingBootAlert: string | null;
  reconnectTimer: unknown;
};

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

describe("McpManager beginStop", () => {
  beforeEach(() => {
    sdk.clients.length = 0;
    sdk.failConnect = false;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  /** A manager started with the two servers `a` and `b`, and what it sent. */
  async function startedManager() {
    const manager = new McpManager();
    const sent: string[] = [];
    manager.setAlertFn((msg: string) => {
      sent.push(msg);
    });
    await manager.init({ a: { command: "x" }, b: { command: "x" } }, new ToolRegistry());
    return { manager, sent, internals: manager as unknown as Internals };
  }

  it("a server that closes afterwards is only removed: no alert, no failed entry, no reconnect", async () => {
    const { manager, sent, internals } = await startedManager();
    expect(manager.getServerIds()).toEqual(["a", "b"]);

    manager.beginStop();
    expect(manager.getServerIds()).toEqual(["a", "b"]);
    expect(sdk.clients.map((c) => c.closes)).toEqual([0, 0]);

    sdk.clients[0]!.onclose!();
    expect(sent).toEqual([]);
    expect(internals.reconnectTimer).toBeNull();
    expect(manager.getFailedServerIds()).toEqual([]);
    expect(manager.getServerIds()).toEqual(["b"]);
  });

  it("without beginStop() the same close alerts once, lists the server as failed and schedules a reconnect", async () => {
    const { manager, sent, internals } = await startedManager();
    try {
      expect(internals.reconnectTimer).toBeNull();
      sdk.clients[0]!.onclose!();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("MCP server a disconnected");
      expect(manager.getFailedServerIds()).toEqual(["a"]);
      expect(internals.reconnectTimer).not.toBeNull();
      expect(manager.getServerIds()).toEqual(["b"]);
    } finally {
      await manager.shutdown();
    }
  });

  it("an alert raised afterwards (a reconnect already in flight) is not sent", async () => {
    const { manager, sent, internals } = await startedManager();
    internals.alert("[mcp] before");
    manager.beginStop();
    internals.alert("[mcp] after");
    expect(sent).toEqual(["[mcp] before"]);
  });

  it("stops a running reconnect loop", async () => {
    sdk.failConnect = true;
    const { manager, internals } = await startedManager();
    try {
      expect(internals.reconnectTimer).not.toBeNull();
      manager.beginStop();
      expect(internals.reconnectTimer).toBeNull();
    } finally {
      await manager.shutdown();
    }
  });

  it("the manager's own stop routine still completes and closes the remaining clients", async () => {
    const { manager, sent } = await startedManager();
    manager.beginStop();
    sdk.clients[0]!.onclose!();
    await manager.shutdown();
    expect(sdk.clients.map((c) => c.closes)).toEqual([0, 1]);
    expect(manager.getServerIds()).toEqual([]);
    expect(sent).toEqual([]);
  });
});
