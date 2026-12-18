/**
 * Registration pins for registerJarvisTools: the order in which the
 * jarvis_* tools are registered, the input schema each name carries, and
 * one registration per tool on the server object that was passed in.
 *
 * Runs on initDatabase(":memory:") with a mocked MemoryService; the only
 * handler called here is jarvis_status, to pin that it reads the caller's
 * start time (tools.test.ts exercises the handlers).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { registerJarvisTools } from "./tools.js";
import type { McpDeps } from "./types.js";

type Registration = {
  name: string;
  config: { description?: unknown; inputSchema?: Record<string, unknown> };
  handler: unknown;
  self: unknown;
};

class RecordingServer {
  calls: Registration[] = [];
  registerTool(
    name: string,
    config: Registration["config"],
    handler: unknown,
  ): void {
    this.calls.push({ name, config, handler, self: this });
  }
}

let server: RecordingServer;

beforeEach(() => {
  const db = initDatabase(":memory:");
  const memory: McpDeps["memory"] = {
    retain: vi.fn(async () => {}),
    recall: vi.fn(async () => []),
    reflect: vi.fn(async () => ""),
    isHealthy: vi.fn(async () => true),
    backend: "sqlite",
  };
  server = new RecordingServer();
  registerJarvisTools(
    server as unknown as Parameters<typeof registerJarvisTools>[0],
    { db, memory, startedAt: Date.now() },
  );
});

afterEach(() => {
  closeDatabase();
});

describe("registerJarvisTools registration pins", () => {
  it("registers the tools in their fixed order", () => {
    expect(server.calls.map((c) => c.name)).toEqual([
      "jarvis_status",
      "jarvis_task_list",
      "jarvis_task_detail",
      "jarvis_memory_query",
      "jarvis_schedule_list",
      "jarvis_recent_events",
      "jarvis_reflector_gap_stats",
      "jarvis_feedback_search",
    ]);
  });

  it("pairs each tool name with its own input schema", () => {
    const schemaKeys = server.calls.map((c) => [
      c.name,
      Object.keys(c.config.inputSchema ?? {}),
    ]);
    expect(schemaKeys).toEqual([
      ["jarvis_status", []],
      ["jarvis_task_list", ["status", "since", "limit"]],
      ["jarvis_task_detail", ["task_id"]],
      ["jarvis_memory_query", ["query", "bank", "tags", "limit"]],
      ["jarvis_schedule_list", ["active"]],
      ["jarvis_recent_events", ["hours", "category", "type", "limit"]],
      ["jarvis_reflector_gap_stats", ["days"]],
      ["jarvis_feedback_search", ["query", "limit"]],
    ]);
  });

  it("gives every tool a distinct non-empty description and a handler", () => {
    const descriptions = server.calls.map((c) => c.config.description);
    for (const d of descriptions) {
      expect(typeof d).toBe("string");
      expect((d as string).length).toBeGreaterThan(0);
    }
    expect(new Set(descriptions).size).toBe(server.calls.length);
    for (const c of server.calls) {
      expect(typeof c.handler).toBe("function");
    }
  });

  it("registers each tool once, on the server object passed in", () => {
    expect(server.calls).toHaveLength(8);
    expect(new Set(server.calls.map((c) => c.name)).size).toBe(8);
    for (const c of server.calls) {
      expect(c.self).toBe(server);
    }
  });

  it("jarvis_status reports the uptime from the start time the caller passed in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-08-15T12:00:00Z"));
      const own = new RecordingServer();
      registerJarvisTools(
        own as unknown as Parameters<typeof registerJarvisTools>[0],
        {
          db: getDatabase(),
          memory: {
            retain: vi.fn(async () => {}),
            recall: vi.fn(async () => []),
            reflect: vi.fn(async () => ""),
            isHealthy: vi.fn(async () => true),
            backend: "sqlite",
          },
          startedAt: Date.now() - 7_000,
        },
      );
      const status = own.calls.find((c) => c.name === "jarvis_status");
      const res = await (
        status?.handler as () => Promise<{ content: { text: string }[] }>
      )();
      const body = JSON.parse(res.content[0].text) as {
        ok: boolean;
        data: { uptimeSec: number };
      };
      expect(body.ok).toBe(true);
      expect(body.data.uptimeSec).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });
});
