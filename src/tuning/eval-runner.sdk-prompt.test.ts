/**
 * Eval runner, from its entry point to the SDK call: the prompt string the SDK
 * gets for a case with earlier turns. Everything between `runEvaluation` with
 * its default inference function and the SDK's `query` is real; `query` itself
 * is a stand-in that records its arguments, so no model is ever called.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ prompts: [] as unknown[] }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, desc: string, shape: unknown, handler: unknown) => ({ name, desc, shape, handler }),
  createSdkMcpServer: (config: unknown) => ({ type: "mcp", config }),
  query: ({ prompt }: { prompt: unknown }) => {
    h.prompts.push(prompt);
    return (async function* () {
      yield {
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "mcp__jarvis__web_search", input: {} }] },
      };
      yield {
        type: "result",
        subtype: "success",
        result: "",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    })();
  },
}));
vi.mock("../config.js", () => ({
  getConfig: () => ({ inferencePrimaryProvider: "claude-sdk", budgetEnabled: false, budgetEnforce: false }),
}));
vi.mock("../budget/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../budget/service.js")>()),
  recordCost: vi.fn(),
  getRemainingBudgetUsd: () => 10,
}));
vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));

import { closeDatabase, initDatabase } from "../db/index.js";
import { turnTagNote } from "../lib/turn-text.js";
import { toolRegistry } from "../tools/registry.js";
import { runEvaluation } from "./eval-runner.js";
import { ensureTuningTables, insertTestCase } from "./schema.js";

const RUN_AT = Date.UTC(2026, 11, 24, 12);
const NOTE = turnTagNote([
  { role: "user", content: "", exchangeAt: RUN_AT },
  { role: "user", content: "" },
]);

beforeEach(() => {
  h.prompts.length = 0;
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

it("the SDK's prompt holds each earlier operator turn with its time and label, and the explaining line once", async () => {
  insertTestCase({
    case_id: "ts-sdk-prompt",
    category: "tool_selection",
    input: {
      message: "zz current ask",
      conversationHistory: [
        { role: "user", content: "zz first ask" },
        { role: "assistant", content: "zz first reply" },
        { role: "user", content: "zz second ask" },
        { role: "assistant", content: "zz second reply" },
      ],
    },
    expected: { tools: ["web_search"] },
    weight: 1,
    source: "manual",
    active: true,
  });

  const r = await runEvaluation({}, { category: "tool_selection" }, undefined, RUN_AT);

  expect(r.perCase[0]!.details).not.toHaveProperty("error");
  expect(r.perCase[0]!.score).toBe(1);
  expect(h.prompts).toEqual([
    [
      NOTE,
      "[2026-12-24 05:40] Usuario: zz first ask",
      "[previous assistant response]\nzz first reply",
      "[2026-12-24 05:50] Usuario: zz second ask",
      "[previous assistant response]\nzz second reply",
      "[Hoy: 2026-12-24 (jueves), 06:00 CDMX]\n\nzz current ask",
    ].join("\n\n"),
  ]);
  expect(NOTE).not.toBe("");
});
