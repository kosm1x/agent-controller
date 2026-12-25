/**
 * The paid check's messages for a case whose earlier long reply names its
 * task. The inference function is a stand-in that records what it is given.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));

import { closeDatabase, initDatabase } from "../db/index.js";
import type { ChatMessage } from "../inference/adapter.js";
import { pointerLine } from "../lib/turn-text.js";
import { toolRegistry } from "../tools/registry.js";
import { runEvaluation } from "./eval-runner.js";
import { ensureTuningTables, insertTestCase } from "./schema.js";

const taskId = "0a1b2c3d-1111-4222-8333-abcdefabcdef";
const long = `${"a".repeat(3000)}…`;

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  initDatabase(":memory:");
  ensureTuningTables();
  toolRegistry.register({
    name: "web_search",
    definition: {
      type: "function",
      function: { name: "web_search", description: "t", parameters: { type: "object", properties: {} } },
    },
    execute: async () => "",
  } as never);
});
afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

const repliesGiven = async (extra: object) => {
  insertTestCase({
    case_id: "ts-reply-pointer",
    category: "tool_selection",
    input: {
      message: "zz current ask",
      conversationHistory: [
        { role: "user", content: "zz-q1" },
        { role: "assistant", content: long, ...extra },
        { role: "user", content: "zz-q2" },
        { role: "assistant", content: long, ...extra },
      ],
    },
    expected: { tools: ["web_search"] },
    weight: 1,
    source: "manual",
    active: true,
  });
  const given: ChatMessage[] = [];
  await runEvaluation(
    {},
    { category: "tool_selection" },
    async (messages) => {
      given.push(...messages);
      return { toolsCalled: ["web_search"], tokensUsed: 1 };
    },
    Date.UTC(2026, 11, 24, 12),
  );
  return given.filter((m) => m.role === "assistant");
};

it("the older reply is its opening and pointer, the newest one whole", async () => {
  expect(await repliesGiven({ taskId, replyCut: true })).toEqual([
    { role: "assistant", content: `${"a".repeat(1200)}…\n\n${pointerLine(taskId)}` },
    { role: "assistant", content: long },
  ]);
});

it("without an id both replies are as the case holds them", async () => {
  expect(await repliesGiven({})).toEqual([
    { role: "assistant", content: long },
    { role: "assistant", content: long },
  ]);
});
