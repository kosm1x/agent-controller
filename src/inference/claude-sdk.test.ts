import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  beforeAll,
  afterAll,
} from "vitest";
import promClient from "prom-client";

type MockMessage = Record<string, unknown>;

const mockMessages: { value: MockMessage[] } = { value: [] };
const lastQueryArgs: { value: { prompt: unknown; options: unknown } | null } = {
  value: null,
};
// Opt-in: when set, the mock iterator throws this error AFTER yielding the
// fixtures. Lets us exercise the real `catch (err)` branch in queryClaudeSdk
// (line ~620) — natural-exit and thrown-abort are different code paths.
// Added 2026-05-23 (qa-audit W1 fold) so #225's catch-branch coverage is real.
const mockThrowAfterYield: { value: Error | null } = { value: null };
// Opt-in: query() itself throws synchronously (e.g. native CLI binary missing).
const mockQueryThrows: { value: Error | null } = { value: null };
// Opt-in: called with index i before fixture i is yielded, and with
// messages.length after the last one (before any throw). Lets a spec move a
// controlled clock between SDK messages.
const mockOnYield: { value: ((i: number) => void) | null } = { value: null };

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (
    name: string,
    desc: string,
    shape: unknown,
    handler: unknown,
    extras?: Record<string, unknown>,
  ) => ({
    name,
    desc,
    shape,
    handler,
    ...(extras ?? {}),
  }),
  createSdkMcpServer: (config: unknown) => ({ type: "mcp", config }),
  query: (args: { prompt: unknown; options: unknown }) => {
    if (mockQueryThrows.value) throw mockQueryThrows.value;
    lastQueryArgs.value = args;
    const messages = mockMessages.value;
    const throwAfter = mockThrowAfterYield.value;
    const onYield = mockOnYield.value;
    return (async function* () {
      for (const [i, m] of messages.entries()) {
        onYield?.(i);
        yield m;
      }
      onYield?.(messages.length);
      if (throwAfter) throw throwAfter;
    })();
  },
}));

vi.mock("../tools/registry.js", () => ({
  toolRegistry: {
    get: () => undefined,
    execute: async () => "",
    list: () => [] as string[],
  },
}));

// Seam metering + enforcement mocks (V8.5 Phase 3.3). claude-sdk.ts now
// statically imports recordCost/getRemainingBudgetUsd/getConfig — mocked so
// existing specs never touch a real DB and the 3.3 specs can assert.
const recordCostMock = vi.hoisted(() => vi.fn());
const remainingBudgetMock = vi.hoisted(() => vi.fn(() => 10));
const budgetFlags = vi.hoisted(() => ({ enabled: false, enforce: false }));

// V8.5 Phase 6: trace-emit seam mock (real module writes SQLite).
// V8.4 ledger wall seam: the factory is mocked so these tests never touch the
// DB; `stopHookFactory.impl` decides what the SDK layer receives.
const stopHookFactory = vi.hoisted(() => ({
  impl: (_taskId: string): unknown => null,
  calls: [] as string[],
}));
vi.mock("../lib/v8-4/stop-hook.js", async (importOriginal) => ({
  STOP_HOOK_SDK_TIMEOUT_S: (
    await importOriginal<typeof import("../lib/v8-4/stop-hook.js")>()
  ).STOP_HOOK_SDK_TIMEOUT_S,
  makeGatesStopHook: (taskId: string) => {
    stopHookFactory.calls.push(taskId);
    return stopHookFactory.impl(taskId);
  },
}));

const emitTraceMock = vi.hoisted(() => vi.fn());
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: emitTraceMock,
}));

vi.mock("../budget/service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../budget/service.js")>();
  return {
    ...actual,
    recordCost: recordCostMock,
    getRemainingBudgetUsd: remainingBudgetMock,
  };
});

vi.mock("../config.js", () => ({
  getConfig: () => ({
    budgetEnabled: budgetFlags.enabled,
    budgetEnforce: budgetFlags.enforce,
  }),
}));

import {
  queryClaudeSdk,
  queryClaudeSdkAsInfer,
  buildProbeTools,
  PROBE_STUB_TEXT,
  PROBE_SIMULATED_TEXT,
  buildMcpServer,
  wrapToolCached,
  toolSearchEnabled,
  queryClaudeSdkAsInferWithTools,
  queryClaudeSdkComplexWithFallback,
  dominantModel,
  HAIKU_MODEL_ID,
  OPUS_MODEL_ID,
  SONNET_MODEL_ID,
} from "./claude-sdk.js";
import { STOP_HOOK_SDK_TIMEOUT_S } from "../lib/v8-4/stop-hook.js";
import type { ChatMessage, ToolDefinition } from "./adapter.js";
import { providerMetrics } from "./adapter-openai.js";
import { BudgetExhaustedError } from "../budget/service.js";
import { asEarlierTurn } from "../lib/turn-text.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

beforeEach(() => {
  mockMessages.value = [];
  lastQueryArgs.value = null;
  mockThrowAfterYield.value = null;
  mockQueryThrows.value = null;
  mockOnYield.value = null;
  recordCostMock.mockReset();
  emitTraceMock.mockReset();
  remainingBudgetMock.mockReset().mockReturnValue(10);
  budgetFlags.enabled = false;
  budgetFlags.enforce = false;
  delete process.env.TOOL_SEARCH_ENABLED;
});

describe("queryClaudeSdk error_max_turns handling", () => {
  it("preserves streamed assistant text and emits DONE_WITH_CONCERNS STATUS on error_max_turns", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "text",
              text: "Partial synthesis result with meaningful content.",
            },
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
          ],
        },
      },
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns (20)"],
        num_turns: 20,
        usage: { input_tokens: 1000, output_tokens: 500 },
        total_cost_usd: 0.05,
        duration_ms: 12345,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain("[error_max_turns");
    expect(result.text).toContain(
      "Partial synthesis result with meaningful content.",
    );
    expect(result.text).toContain("STATUS: DONE_WITH_CONCERNS");
    expect(result.text).not.toMatch(/^Error: error_max_turns/);
    expect(result.toolCalls).toContain("jarvis_file_read");
    expect(result.numTurns).toBe(20);
    expect(result.usage.promptTokens).toBe(1000);
    expect(result.usage.completionTokens).toBe(500);
  });

  it("emits BLOCKED STATUS when error_max_turns hits with zero streamed output", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns (20)"],
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain("[error_max_turns");
    expect(result.text).toContain("STATUS: BLOCKED");
    expect(result.text).not.toMatch(/^Error: error_max_turns/);
  });

  it("applies the same preservation to error_max_budget_usd", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Research notes before budget hit." },
          ],
        },
      },
      {
        type: "result",
        subtype: "error_max_budget_usd",
        errors: ["Budget exceeded"],
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain("[error_max_budget_usd");
    expect(result.text).toContain("Research notes before budget hit.");
    expect(result.text).toContain("STATUS: DONE_WITH_CONCERNS");
  });

  it("passes vision images as a streaming user message with image blocks", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "Veo una imagen.\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 20 },
        total_cost_usd: 0.001,
        duration_ms: 500,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "¿Qué ves?",
      systemPrompt: "sys",
      toolNames: [],
      images: [{ mediaType: "image/jpeg", data: "BASE64DATA" }],
    });

    expect(result.text).toContain("Veo una imagen");

    // When images are present the SDK must receive an AsyncIterable prompt,
    // not a string — otherwise the pixels get silently dropped.
    const promptArg = lastQueryArgs.value?.prompt;
    expect(typeof promptArg).not.toBe("string");
    expect(promptArg).toBeDefined();

    const yielded: unknown[] = [];
    for await (const msg of promptArg as AsyncIterable<unknown>) {
      yielded.push(msg);
    }
    expect(yielded).toHaveLength(1);
    const userMsg = yielded[0] as {
      type: string;
      message: { role: string; content: Array<Record<string, unknown>> };
    };
    expect(userMsg.type).toBe("user");
    expect(userMsg.message.role).toBe("user");
    expect(userMsg.message.content).toHaveLength(2);
    expect(userMsg.message.content[0]).toEqual({
      type: "text",
      text: "¿Qué ves?",
    });
    expect(userMsg.message.content[1]).toMatchObject({
      type: "image",
      source: {
        type: "base64",
        media_type: "image/jpeg",
        data: "BASE64DATA",
      },
    });
  });

  it("sums input_tokens + cache_creation + cache_read into promptTokens", async () => {
    // Regression guard for the efficiency-audit instrumentation fix. Before
    // the fix, only `input_tokens` was captured, which (with SDK prompt
    // caching active) was ~8 avg while the real prompt was in the thousands.
    // The Anthropic Messages API spec states the total prompt size is the
    // sum of input_tokens, cache_creation_input_tokens, and cache_read_input_tokens.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok\n\nSTATUS: DONE",
        num_turns: 1,
        usage: {
          input_tokens: 200,
          output_tokens: 300,
          cache_creation_input_tokens: 500,
          cache_read_input_tokens: 4800,
        },
        modelUsage: { "claude-sonnet-4-6": {} },
        total_cost_usd: 0.025,
        duration_ms: 1500,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "hi",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.usage.promptTokens).toBe(200 + 500 + 4800);
    expect(result.usage.completionTokens).toBe(300);
    expect(result.usage.cacheReadTokens).toBe(4800);
    expect(result.usage.cacheCreationTokens).toBe(500);
    expect(result.model).toBe("claude-sonnet-4-6");
  });

  it("falls back to SONNET_MODEL_ID when SDK reports no modelUsage", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "hi",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.model).toBe(SONNET_MODEL_ID);
    expect(result.usage.cacheReadTokens).toBe(0);
    expect(result.usage.cacheCreationTokens).toBe(0);
  });

  it("uses plain string prompt when no images are provided", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    await queryClaudeSdk({
      prompt: "hola",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(lastQueryArgs.value?.prompt).toBe("hola");
  });

  it("prefers accumulated streamingText when final turn is tool-use-heavy", async () => {
    // Reproduces task 2378 (2026-04-14): "Me regalas un poema de Rumi"
    // Turn 1 produced the full poem. Turns 2-3 were tool_use only. The SDK
    // success.result then captured only the short final-turn closer, and the
    // earlier 848 chars of actual body text were silently dropped — Telegram
    // reply was empty. The fix: prefer the longer of streamingText vs
    // success.result so earlier-turn text cannot be lost on tool-heavy endings.
    const longPoem =
      "Ven, ven, quienquiera que seas...\n" +
      "Vagabundo, adorador, amante del irse...\n".repeat(10) +
      "No importa.\nNuestra caravana no es la del desespero.";
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: longPoem }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_update" },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "STATUS: DONE",
        num_turns: 3,
        usage: { input_tokens: 800, output_tokens: 400 },
        total_cost_usd: 0.17,
        duration_ms: 13373,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "Me regalas un poema de Rumi para dormir?",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain("Ven, ven, quienquiera que seas");
    expect(result.text).toContain("Nuestra caravana no es la del desespero");
    expect(result.text.length).toBeGreaterThan(longPoem.length - 20);
    expect(result.toolCalls).toEqual([
      "jarvis_file_read",
      "jarvis_file_update",
    ]);
    expect(result.numTurns).toBe(3);
  });

  it("still prefers success.result when it is longer than streamingText", async () => {
    // Single-turn happy path: the SDK's result field is authoritative and
    // there is no earlier-turn text to recover. streamingText equals
    // success.result here, so the tie-break falls to success.result.
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "Final answer\n\nSTATUS: DONE" }],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "Final answer\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "hola",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe("Final answer\n\nSTATUS: DONE");
  });

  it("still returns success result normally", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "Final answer\n\nSTATUS: DONE",
        num_turns: 5,
        usage: { input_tokens: 500, output_tokens: 200 },
        total_cost_usd: 0.01,
        duration_ms: 3000,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe("Final answer\n\nSTATUS: DONE");
    expect(result.numTurns).toBe(5);
    expect(result.costUsd).toBe(0.01);
  });

  it("returns the final answer, not the glued narration, on a multi-turn run", async () => {
    // success.result is the FINAL turn's text. When it is a full answer
    // (>= 200 chars), earlier-turn narration must not be prepended to it.
    const narration1 =
      "Voy a investigar las fuentes disponibles antes de responder la pregunta.";
    const narration2 = "Ahora leo el archivo que encontré para confirmar.";
    const finalAnswer =
      "## Resumen\n\n" + "Respuesta final detallada. ".repeat(18);
    expect(finalAnswer.length).toBeGreaterThanOrEqual(480);
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: narration1 },
            { type: "tool_use", name: "mcp__jarvis__web_search" },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: narration2 },
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: finalAnswer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: finalAnswer,
        num_turns: 3,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "investiga",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe(finalAnswer);
  });

  it("keeps earlier body text before a thin closer, separated by a blank line", async () => {
    const body = "x".repeat(848);
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: body }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_update" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Listo." }] },
      },
      {
        type: "result",
        subtype: "success",
        result: "Listo.",
        num_turns: 4,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "escribe",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain(body);
    expect(result.text.endsWith("\n\nListo.")).toBe(true);
  });

  it("separates text blocks from different turns with a blank line", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "A" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "B" }] },
      },
      {
        type: "result",
        subtype: "success",
        result: "B",
        num_turns: 2,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "hola",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe("A\n\nB");
  });

  it("does not add a separator after a block that already ends with a newline", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "A\n" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "B" }] },
      },
      {
        type: "result",
        subtype: "success",
        result: "B",
        num_turns: 2,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "hola",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe("A\nB");
  });

  it("excludes the final STATUS line from the thin-closer count", async () => {
    // "Guardado.\n\nSTATUS: DONE_WITH_CONCERNS — <long concern>" is a thin
    // closer: the fast runner strips the STATUS line, leaving "Guardado.".
    const body = "x".repeat(848);
    const closer =
      "Guardado.\n\nSTATUS: DONE_WITH_CONCERNS — " + "c".repeat(200);
    expect(closer.trim().length).toBeGreaterThanOrEqual(200);
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: body }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_update" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: closer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: closer,
        num_turns: 3,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "escribe",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain(body);
    expect(result.text.endsWith(closer)).toBe(true);
  });

  it("excludes a DONE_WITH_CONCERNS trailer that wraps onto a second line", async () => {
    // The concern runs past its first line, so the final line has no
    // `STATUS:`; the fast runner's stripConcernsTrailer still cuts from the
    // first `STATUS: DONE_WITH_CONCERNS`, leaving "Guardado.".
    const body = "x".repeat(848);
    const closer =
      "Guardado.\n\nSTATUS: DONE_WITH_CONCERNS — " +
      "c".repeat(100) +
      "\n" +
      "d".repeat(150);
    expect(closer.length).toBe(291);
    expect(closer.slice(closer.lastIndexOf("\n") + 1)).not.toContain("STATUS:");
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: body }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_update" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: closer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: closer,
        num_turns: 3,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "escribe",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain(body);
    expect(result.text.endsWith(closer)).toBe(true);
  });

  it("excludes a long non-concerns STATUS on the final line", async () => {
    // Not DONE_WITH_CONCERNS, so only the final-line cut applies.
    const body = "x".repeat(848);
    const closer = "Guardado.\n\nSTATUS: BLOCKED — " + "c".repeat(200);
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: body }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_update" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: closer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: closer,
        num_turns: 3,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "escribe",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain(body);
    expect(result.text.endsWith(closer)).toBe(true);
  });

  it("does not cut at a mid-body STATUS: that is not on the final line", async () => {
    const narration = "n".repeat(900);
    const finalAnswer = "Servidor STATUS: ok.\n" + "a".repeat(300);
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: narration },
            { type: "tool_use", name: "mcp__jarvis__web_search" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: finalAnswer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: finalAnswer,
        num_turns: 2,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "investiga",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe(finalAnswer);
  });

  it("measures the thin closer after trimming whitespace padding", async () => {
    const body = "x".repeat(848);
    const closer = "Hecho." + "\n \n".repeat(83) + " ";
    expect(closer.length).toBeGreaterThanOrEqual(250);
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: body }] },
      },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_update" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: closer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: closer,
        num_turns: 3,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "escribe",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toContain(body);
  });

  it("treats a final answer of exactly 200 chars as substantive", async () => {
    const narration = "n".repeat(500);
    const finalAnswer = "a".repeat(200);
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: narration },
            { type: "tool_use", name: "mcp__jarvis__web_search" },
          ],
        },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: finalAnswer }] },
      },
      {
        type: "result",
        subtype: "success",
        result: finalAnswer,
        num_turns: 2,
        usage: { input_tokens: 800, output_tokens: 400 },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "investiga",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.text).toBe(finalAnswer);
  });
});

// ---------------------------------------------------------------------------
// v7.9 Prometheus Sonnet port — adapter tests
// ---------------------------------------------------------------------------

/** Breaker state after enough failed queries to open it; with `fire`, each
 *  query's caller signal aborts while the query is running. */
async function breakerStateAfterFailures(
  call: (signal: AbortSignal) => Promise<unknown>,
  fire: boolean,
): Promise<string> {
  const { circuitRegistry } = await import("../lib/circuit-breaker.js");
  const { CB_FAILURE_THRESHOLD } = await import("../config/constants.js");
  circuitRegistry.reset();
  try {
    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
      const ac = new AbortController();
      mockMessages.value = [
        {
          type: "result",
          subtype: "error_during_execution",
          errors: ["query failed"],
        },
      ];
      mockOnYield.value = fire ? () => ac.abort() : null;
      await call(ac.signal);
      expect(ac.signal.aborted).toBe(fire);
    }
    return circuitRegistry.get("claude-sdk").getStatus().state;
  } finally {
    mockOnYield.value = null;
    circuitRegistry.reset();
  }
}

describe("queryClaudeSdkAsInfer (openai-path compatibility)", () => {
  it("maps SDK success to InferenceResponse shape", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: '{"goals": [{"id": "g1", "description": "..."}]}',
        num_turns: 1,
        usage: { input_tokens: 250, output_tokens: 120 },
        total_cost_usd: 0.004,
        duration_ms: 800,
      },
    ];

    const messages: ChatMessage[] = [
      { role: "system", content: "You are a planner." },
      { role: "user", content: "Decompose: read file and summarize." },
    ];
    const response = await queryClaudeSdkAsInfer(messages);

    expect(response.content).toContain("goals");
    expect(response.usage.prompt_tokens).toBe(250);
    expect(response.usage.completion_tokens).toBe(120);
    expect(response.usage.total_tokens).toBe(370);
    expect(response.provider).toBe("claude-sdk");
    expect(response.latency_ms).toBeGreaterThanOrEqual(0);
  });

  it("flattens multi-turn history into a single user prompt", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "OK",
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    ];

    const messages: ChatMessage[] = [
      { role: "system", content: "You are Jarvis." },
      { role: "user", content: "First question" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Second question" },
    ];
    await queryClaudeSdkAsInfer(messages);

    // The SDK receives a plain string prompt. Verify our flattening
    // preserves the assistant history as readable context so the retry
    // path doesn't lose what the model just did.
    const prompt = lastQueryArgs.value?.prompt as string;
    expect(prompt).toContain("First question");
    expect(prompt).toContain("[previous assistant response]");
    expect(prompt).toContain("First answer");
    expect(prompt).toContain("Second question");

    const opts = lastQueryArgs.value?.options as { systemPrompt: string };
    expect(opts.systemPrompt).toBe("You are Jarvis.");
  });

  it("falls back to default system prompt when none provided", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    ];

    await queryClaudeSdkAsInfer([{ role: "user", content: "hola" }]);
    const opts = lastQueryArgs.value?.options as { systemPrompt: string };
    expect(opts.systemPrompt.length).toBeGreaterThan(0);
  });

  it("forwards cache_read_tokens and cache_creation_tokens from SDK usage (v8 S4 phase 2)", async () => {
    // Without this forward, Prometheus modules calling through this shim
    // (planner, reflector, provenance, executor self-assess) lose cache
    // breakdown — heavy/swarm cost_ledger rows then log cache cols as 0
    // even when the underlying SDK call had cache data.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cache_read_input_tokens: 8000,
          cache_creation_input_tokens: 500,
        },
      },
    ];

    const response = await queryClaudeSdkAsInfer([
      { role: "user", content: "test" },
    ]);

    // SDK builds promptTokens as input + cache_creation + cache_read = full
    // billable input. The shim must surface cache fields separately so the
    // ratio cache_read / prompt_tokens is derivable downstream.
    expect(response.usage.prompt_tokens).toBe(9500);
    expect(response.usage.completion_tokens).toBe(200);
    expect(response.usage.cache_read_tokens).toBe(8000);
    expect(response.usage.cache_creation_tokens).toBe(500);
  });

  it("queryClaudeSdkAsInfer: a query cut by the caller's signal records no failure on the breaker", async () => {
    const state = await breakerStateAfterFailures(
      (signal) =>
        queryClaudeSdkAsInfer([{ role: "user", content: "hola" }], { signal }),
      true,
    );
    expect(state).toBe("CLOSED");
  });

  it("queryClaudeSdkAsInfer: a failed query whose caller signal never fires is recorded on the breaker", async () => {
    const state = await breakerStateAfterFailures(
      (signal) =>
        queryClaudeSdkAsInfer([{ role: "user", content: "hola" }], { signal }),
      false,
    );
    expect(state).toBe("OPEN");
  });

  it("queryClaudeSdkAsInfer: a failed query without a caller signal is recorded on the breaker", async () => {
    const state = await breakerStateAfterFailures(
      () => queryClaudeSdkAsInfer([{ role: "user", content: "hola" }]),
      false,
    );
    expect(state).toBe("OPEN");
  });
});

describe("queryClaudeSdkAsInfer selection probe (2026-07-10 eval fix)", () => {
  const webSearchDef: ToolDefinition = {
    type: "function",
    function: {
      name: "web_search",
      description: "Search the web",
      parameters: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    },
  };

  it("registers tools as probe stubs, forces maxTurns=1, returns tool_use as tool_calls", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            {
              type: "tool_use",
              name: "mcp__jarvis__web_search",
              input: { query: "clima cdmx" },
            },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "",
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 10 },
      },
    ];

    const response = await queryClaudeSdkAsInfer(
      [{ role: "user", content: "¿Cómo está el clima en CDMX?" }],
      { tools: [webSearchDef] },
    );

    // The model's first-turn tool_use surfaces as openai-shape tool_calls —
    // this is the channel the tuning eval reads. It was structurally absent
    // (tools dropped, no tool_calls key) from 2026-05-10 to 2026-07-10,
    // which pinned the eval's tool_selection subscore at its silence floor.
    expect(response.tool_calls).toHaveLength(1);
    expect(response.tool_calls?.[0].function.name).toBe("web_search");
    expect(JSON.parse(response.tool_calls![0].function.arguments)).toEqual({
      query: "clima cdmx",
    });

    const opts = lastQueryArgs.value?.options as {
      maxTurns: number;
      allowedTools: string[];
      mcpServers: { jarvis: { config: { tools: Array<{ name: string }> } } };
    };
    // Probe = selection only: one turn, never a tool-result round-trip.
    expect(opts.maxTurns).toBe(1);
    // The definition reached the model (registered + allow-listed).
    expect(opts.allowedTools).toContain("mcp__jarvis__web_search");
    expect(opts.mcpServers.jarvis.config.tools.map((t) => t.name)).toContain(
      "web_search",
    );
  });

  it("without tools keeps legacy behavior: no tool_calls key, maxTurns default", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "hola",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 2 },
      },
    ];

    const response = await queryClaudeSdkAsInfer([
      { role: "user", content: "hola" },
    ]);

    expect(response.tool_calls).toBeUndefined();
    const opts = lastQueryArgs.value?.options as { maxTurns: number };
    expect(opts.maxTurns).toBe(3);
  });

  it("probe with no tool_use in the reply omits tool_calls (silence stays representable)", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "No necesito buscar." }] },
      },
      {
        type: "result",
        subtype: "success",
        result: "No necesito buscar.",
        num_turns: 1,
        usage: { input_tokens: 50, output_tokens: 8 },
      },
    ];

    const response = await queryClaudeSdkAsInfer(
      [{ role: "user", content: "hola" }],
      { tools: [webSearchDef] },
    );

    expect(response.tool_calls).toBeUndefined();
  });
});

describe("queryClaudeSdkAsInfer multi-round selection probe (eval scoring v3)", () => {
  const def = (name: string): ToolDefinition => ({
    type: "function",
    function: {
      name,
      description: `synthetic ${name}`,
      parameters: { type: "object", properties: {} },
    },
  });
  const toolUse = (id: string, name: string) => ({
    type: "assistant",
    message: {
      id,
      content: [{ type: "tool_use", name: `mcp__jarvis__${name}`, input: {} }],
    },
  });
  type ProbeOpts = {
    maxTurns: number;
    mcpServers: {
      jarvis: {
        config: {
          tools: Array<{ name: string; handler: () => Promise<unknown> }>;
        };
      };
    };
  };

  it("returns calls of all rounds in order with their rounds; maxTurns = probeRounds", async () => {
    const [a, b, c] = ["tool_a", "tool_b", "tool_c"];
    mockMessages.value = [
      toolUse("m1", a),
      // Same message id split across two events = still round 1.
      toolUse("m1", b),
      toolUse("m2", c),
      { type: "result", subtype: "error_max_turns", errors: ["turn limit"] },
    ];
    const response = await queryClaudeSdkAsInfer(
      [{ role: "user", content: "synthetic request" }],
      { tools: [def(a), def(b), def(c)], probeRounds: 3 },
    );
    expect(response.tool_calls?.map((t) => t.function.name)).toEqual([a, b, c]);
    expect(response.probe_call_rounds).toEqual([1, 1, 2]);
    const opts = lastQueryArgs.value?.options as ProbeOpts;
    expect(opts.maxTurns).toBe(3);
  });

  it("stub handler text per mode; nothing from the registry is registered", async () => {
    const { toolRegistry } = await import("../tools/registry.js");
    const texts: Record<number, string> = {};
    const getSpy = vi.spyOn(toolRegistry, "get");
    for (const rounds of [1, 3]) {
      getSpy.mockClear();
      mockMessages.value = [
        { type: "result", subtype: "success", result: "", num_turns: 1 },
      ];
      await queryClaudeSdkAsInfer([{ role: "user", content: "x" }], {
        tools: [def("tool_a")],
        probeRounds: rounds,
      });
      const opts = lastQueryArgs.value?.options as ProbeOpts;
      const tools = opts.mcpServers.jarvis.config.tools;
      expect(tools.map((t) => t.name)).toEqual(["tool_a"]);
      expect(getSpy).not.toHaveBeenCalled();
      const out = (await tools[0].handler()) as {
        content: Array<{ text: string }>;
      };
      texts[rounds] = out.content[0].text;
    }
    getSpy.mockRestore();
    expect(texts[1]).toBe(PROBE_STUB_TEXT);
    expect(texts[3]).toBe(PROBE_SIMULATED_TEXT);
    expect(PROBE_SIMULATED_TEXT).toBe(
      "Simulated result (evaluation run): the call succeeded. Assume it returned what you needed and continue with the next step of the user's request.",
    );
  });

  it("rejects probeRounds outside 1-5", async () => {
    await expect(
      queryClaudeSdkAsInfer([{ role: "user", content: "x" }], {
        tools: [def("tool_a")],
        probeRounds: 6,
      }),
    ).rejects.toThrow(/probeRounds/);
  });

  it("buildProbeTools defaults to the single-round stub", () => {
    const [t] = buildProbeTools([def("tool_a")]) as unknown as Array<{
      handler: () => Promise<{ content: Array<{ text: string }> }>;
    }>;
    return t.handler().then((r) => expect(r.content[0].text).toBe(PROBE_STUB_TEXT));
  });
});

describe("queryClaudeSdkAsInferWithTools (openai-path compatibility)", () => {
  const fakeTool: ToolDefinition = {
    type: "function",
    function: {
      name: "jarvis_file_read",
      description: "Read a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  };

  it("queryClaudeSdkAsInferWithTools: a query cut by the caller's signal records no failure on the breaker", async () => {
    const state = await breakerStateAfterFailures(
      (signal) =>
        queryClaudeSdkAsInferWithTools(
          [{ role: "user", content: "hola" }],
          [fakeTool],
          async () => "",
          { signal },
        ),
      true,
    );
    expect(state).toBe("CLOSED");
  });

  it("queryClaudeSdkAsInferWithTools: a failed query whose caller signal never fires is recorded on the breaker", async () => {
    const state = await breakerStateAfterFailures(
      (signal) =>
        queryClaudeSdkAsInferWithTools(
          [{ role: "user", content: "hola" }],
          [fakeTool],
          async () => "",
          { signal },
        ),
      false,
    );
    expect(state).toBe("OPEN");
  });

  it("queryClaudeSdkAsInferWithTools: a failed query without a caller signal is recorded on the breaker", async () => {
    const state = await breakerStateAfterFailures(
      () =>
        queryClaudeSdkAsInferWithTools(
          [{ role: "user", content: "hola" }],
          [fakeTool],
          async () => "",
        ),
      false,
    );
    expect(state).toBe("OPEN");
  });

  it("maps SDK streaming result to inferWithTools shape with synthetic messages", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "Reading the file to check SOP..." },
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "Done — criteria met.",
        num_turns: 2,
        usage: { input_tokens: 500, output_tokens: 150 },
        total_cost_usd: 0.008,
        duration_ms: 2400,
      },
    ];

    const messages: ChatMessage[] = [
      { role: "system", content: "Execute this goal." },
      { role: "user", content: "Read rumi-poemas.md" },
    ];
    const executor = async () => "mock-result";
    const result = await queryClaudeSdkAsInferWithTools(
      messages,
      [fakeTool],
      executor,
      { maxRounds: 10 },
    );

    // The earlier claude-sdk text-drop fix (d80e29c) now prefers the longer
    // of streamingText vs success.result. Streaming produced "Reading the
    // file to check SOP..." (34 chars) before the short "Done" closer, so
    // the streaming body wins. This is the intended behavior.
    expect(result.content).toContain("Reading the file");
    expect(result.totalUsage.prompt_tokens).toBe(500);
    expect(result.totalUsage.completion_tokens).toBe(150);
    expect(result.exitReason).toBe("stop");
    expect(result.roundsCompleted).toBe(2);
    expect(result.toolRepairs).toEqual([]);

    // Synthetic messages: system + user + assistant with tool_calls
    expect(result.messages).toHaveLength(3);
    expect(result.messages[0].role).toBe("system");
    expect(result.messages[1].role).toBe("user");
    expect(result.messages[2].role).toBe("assistant");

    const asst = result.messages[2] as ChatMessage & {
      tool_calls?: Array<{ function: { name: string } }>;
    };
    expect(asst.tool_calls).toHaveLength(1);
    expect(asst.tool_calls?.[0].function.name).toBe("jarvis_file_read");
  });

  it("passes tool names through to SDK allowedTools list", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    const executor = async () => "mock";
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [fakeTool],
      executor,
    );

    const opts = lastQueryArgs.value?.options as {
      allowedTools: string[];
    };
    expect(opts.allowedTools).toContain("mcp__jarvis__jarvis_file_read");
  });

  it("maps STATUS: BLOCKED marker to exitReason=max_rounds", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns"],
      },
    ];

    const executor = async () => "mock";
    const result = await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [fakeTool],
      executor,
    );

    expect(result.exitReason).toBe("max_rounds");
    expect(result.content).toContain("STATUS: BLOCKED");
  });

  it("forwards cache_read_tokens and cache_creation_tokens from SDK usage (v8 S4 phase 2)", async () => {
    // Heavy-runner / Prometheus executor accumulators read from
    // result.totalUsage.cache_read_tokens. Without this forward, every
    // heavy/swarm goal-execution row in cost_ledger logs cache=0.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: {
          input_tokens: 2000,
          output_tokens: 300,
          cache_read_input_tokens: 15000,
          cache_creation_input_tokens: 1200,
        },
      },
    ];

    const executor = async () => "mock";
    const result = await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "go" }],
      [fakeTool],
      executor,
    );

    expect(result.totalUsage.prompt_tokens).toBe(18200);
    expect(result.totalUsage.completion_tokens).toBe(300);
    expect(result.totalUsage.cache_read_tokens).toBe(15000);
    expect(result.totalUsage.cache_creation_tokens).toBe(1200);
  });

  // ---------------------------------------------------------------------
  // v7.9 audit follow-ups (C1, C2, M1, m5)
  // ---------------------------------------------------------------------

  it("C1: preserves text from array-shaped content (vision/normalized blocks)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 50, output_tokens: 10 },
      },
    ];

    // Array-shaped user content — the openai-path does this for vision and
    // for some normalized assistant retry paths. Must not be silently erased.
    const messages = [
      { role: "system" as const, content: "sys" },
      {
        role: "user" as const,
        content: [
          { type: "text", text: "First text block" },
          { type: "text", text: "Second text block" },
          { type: "image_url", image_url: { url: "data:..." } },
        ],
      } as unknown as ChatMessage,
    ];

    await queryClaudeSdkAsInfer(messages);

    const prompt = lastQueryArgs.value?.prompt as string;
    expect(prompt).toContain("First text block");
    expect(prompt).toContain("Second text block");
    expect(prompt).toContain("[non-text block omitted: image_url]");
  });

  it("C1: handles null content without throwing", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    ];

    const messages = [
      { role: "user" as const, content: "hola" },
      { role: "assistant" as const, content: null as unknown as string },
      { role: "user" as const, content: "again" },
    ];

    // Should not throw on null content
    await queryClaudeSdkAsInfer(messages);
    const prompt = lastQueryArgs.value?.prompt as string;
    expect(prompt).toContain("hola");
    expect(prompt).toContain("again");
  });

  it("C2: maps DONE_WITH_CONCERNS to exitReason=max_rounds", async () => {
    // error_max_budget_usd produces a "STATUS: DONE_WITH_CONCERNS" marker
    // with the streamed text preserved. The wrapper must not treat this
    // as a clean "stop" exit.
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "Partial progress before budget." }],
        },
      },
      {
        type: "result",
        subtype: "error_max_budget_usd",
        errors: ["Budget exceeded"],
      },
    ];

    const executor = async () => "mock";
    const result = await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [fakeTool],
      executor,
    );

    expect(result.exitReason).toBe("max_rounds");
    expect(result.content).toContain("STATUS: DONE_WITH_CONCERNS");
  });

  it("M1: compressionContext is prepended to the user prompt", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 30, output_tokens: 5 },
      },
    ];

    const executor = async () => "mock";
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "Execute goal" }],
      [fakeTool],
      executor,
      {
        compressionContext: "Current goal: read file X\nCriteria: metadata",
      },
    );

    const prompt = lastQueryArgs.value?.prompt as string;
    expect(prompt).toContain("Current goal: read file X");
    expect(prompt.indexOf("Current goal")).toBeLessThan(
      prompt.indexOf("Execute goal"),
    );
  });

  it("m5: synthetic tool_call IDs include a nonce to avoid cross-run collisions", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
            { type: "tool_use", name: "mcp__jarvis__jarvis_file_read" },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "done",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    const executor = async () => "mock";
    const result = await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "test" }],
      [fakeTool],
      executor,
    );

    const asst = result.messages[2] as ChatMessage & {
      tool_calls?: Array<{ id: string }>;
    };
    // IDs are unique within a run and include a base36 nonce
    expect(asst.tool_calls?.[0].id).toMatch(/^sdk_call_[a-z0-9]+_0$/);
    expect(asst.tool_calls?.[1].id).toMatch(/^sdk_call_[a-z0-9]+_1$/);
    expect(asst.tool_calls?.[0].id).not.toBe(asst.tool_calls?.[1].id);
  });

  it("returns empty tool_calls array when SDK does not call any tools", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "Text-only response" }],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "Text-only response",
        num_turns: 1,
        usage: { input_tokens: 80, output_tokens: 40 },
      },
    ];

    const executor = async () => "mock";
    const result = await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "What is 2+2?" }],
      [fakeTool],
      executor,
    );

    const asst = result.messages[2] as ChatMessage & {
      tool_calls?: unknown[];
    };
    expect(asst.tool_calls).toBeUndefined();
  });
});

describe("queryClaudeSdk circuit breaker (Dim-4 R2 fix)", () => {
  // Import the shared registry inside the describe so each spec gets a
  // known-clean slate. The registry is a process-wide singleton — without
  // reset the 3-failure threshold persists across tests and causes false
  // positives when the shared breaker bleeds state between spec files.
  it("trips OPEN after CB_FAILURE_THRESHOLD failures and refuses subsequent calls until cooldown", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    const { CB_FAILURE_THRESHOLD } = await import("../config/constants.js");
    circuitRegistry.reset();

    // Each failure = error subtype with zero streamed text, which
    // providerOutcome='failure' already classifies correctly.
    const failure: MockMessage[] = [
      {
        type: "result",
        subtype: "error_during_execution",
        errors: ["provider 500"],
      },
    ];

    // CB_FAILURE_THRESHOLD (default 5) consecutive failures trip the breaker.
    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
      mockMessages.value = failure;
      await queryClaudeSdk({
        prompt: "ping",
        systemPrompt: "sys",
        toolNames: [],
      });
    }

    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("OPEN");

    // Fourth call must be refused before touching the SDK at all.
    lastQueryArgs.value = null;
    await expect(
      queryClaudeSdk({
        prompt: "refused",
        systemPrompt: "sys",
        toolNames: [],
      }),
    ).rejects.toThrow(/Circuit breaker OPEN/);
    // The SDK query() must not have been invoked — the breaker short-circuited.
    expect(lastQueryArgs.value).toBeNull();

    circuitRegistry.reset();
  });

  it("skipBreakerOnCallerAbort keeps a caller-aborted failure off the breaker (V9 W1 I2)", async () => {
    // The grader aborts on its own wall-clock budget. That outcome is not a
    // provider failure and must not trip the shared Opus breaker; without
    // the option the same aborted failure still counts.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    const { CB_FAILURE_THRESHOLD } = await import("../config/constants.js");
    circuitRegistry.reset();
    const failure: MockMessage[] = [
      {
        type: "result",
        subtype: "error_during_execution",
        errors: ["aborted"],
      },
    ];
    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
      mockMessages.value = failure;
      const ac = new AbortController();
      ac.abort();
      await queryClaudeSdk({
        prompt: "grade",
        systemPrompt: "sys",
        toolNames: [],
        abortSignal: ac.signal,
        skipBreakerOnCallerAbort: true,
      });
    }
    expect(circuitRegistry.get("claude-sdk").getStatus().state).toBe("CLOSED");

    // Control: the option off → the same aborted failures DO trip it.
    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
      mockMessages.value = failure;
      const ac = new AbortController();
      ac.abort();
      await queryClaudeSdk({
        prompt: "grade",
        systemPrompt: "sys",
        toolNames: [],
        abortSignal: ac.signal,
      });
    }
    expect(circuitRegistry.get("claude-sdk").getStatus().state).toBe("OPEN");
    circuitRegistry.reset();
  });

  it("skipBreakerOnCallerAbort without an aborted signal still counts the failure (R2 audit W4)", async () => {
    // The option only exempts the caller's own abort; a real provider
    // failure on a grader call must still trip the shared breaker.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    const { CB_FAILURE_THRESHOLD } = await import("../config/constants.js");
    circuitRegistry.reset();
    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
      mockMessages.value = [
        {
          type: "result",
          subtype: "error_during_execution",
          errors: ["provider 500"],
        },
      ];
      await queryClaudeSdk({
        prompt: "grade",
        systemPrompt: "sys",
        toolNames: [],
        abortSignal: new AbortController().signal, // never aborted
        skipBreakerOnCallerAbort: true,
      });
    }
    expect(circuitRegistry.get("claude-sdk").getStatus().state).toBe("OPEN");
    circuitRegistry.reset();
  });

  it("does NOT count partial content with error subtype as a failure", async () => {
    // error_max_turns with streamed content = provider was working until
    // SDK-internal limit. Must not trip the breaker on legitimate long runs.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();

    for (let i = 0; i < 5; i++) {
      mockMessages.value = [
        {
          type: "assistant",
          message: {
            content: [{ type: "text", text: "Working on it..." }],
          },
        },
        {
          type: "result",
          subtype: "error_max_turns",
          errors: ["turn limit"],
        },
      ];
      await queryClaudeSdk({
        prompt: "long task",
        systemPrompt: "sys",
        toolNames: [],
      });
    }

    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("CLOSED");

    circuitRegistry.reset();
  });

  it.each([
    { maxTurns: 1, selectionProbe: true },
    { maxTurns: 3, selectionProbe: true },
    { maxTurns: 1, selectionProbe: undefined },
  ])(
    "does NOT count tool_use-only turns with error_max_turns as failures (maxTurns=$maxTurns, selectionProbe=$selectionProbe)",
    async ({ maxTurns, selectionProbe }) => {
    // A selection probe (any round count) — or, as before multi-round probes,
    // any single-turn run (sycophancy check) — whose model goes STRAIGHT to a tool
    // call — the correct behavior — ends in error_max_turns with zero
    // streamed prose. That is a healthy provider, not an outage. Before the
    // fix, 51 consecutive eval probes tripped the claude-sdk breaker open
    // mid-run and cascaded every remaining case onto the Haiku retry leg.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();

    for (let i = 0; i < 5; i++) {
      mockMessages.value = [
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                name: "mcp__jarvis__web_search",
                input: { query: "x" },
              },
            ],
          },
        },
        {
          type: "result",
          subtype: "error_max_turns",
          errors: ["turn limit"],
        },
      ];
      const result = await queryClaudeSdk({
        prompt: "probe",
        systemPrompt: "sys",
        toolNames: [],
        maxTurns,
        selectionProbe,
      });
      expect(result.text).toContain("DONE_WITH_CONCERNS");
    }

    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("CLOSED");

    circuitRegistry.reset();
    },
  );

  it("MULTI-turn NON-probe zero-prose tool loops hitting max_turns still count as failures (qa-audit W1)", async () => {
    // A 20-turn run that looped tool calls to the ceiling without emitting
    // any prose is a wedge, not a healthy provider. The exemption above is
    // scoped to selection probes and maxTurns===1 — this pins that a doom-looping
    // fast-runner task keeps its BLOCKED/breaker-failure classification
    // instead of reporting soft-success.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    const { CB_FAILURE_THRESHOLD } = await import("../config/constants.js");
    circuitRegistry.reset();

    for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
      mockMessages.value = [
        {
          type: "assistant",
          message: {
            content: [
              {
                type: "tool_use",
                name: "mcp__jarvis__web_search",
                input: { query: "loop" },
              },
            ],
          },
        },
        {
          type: "result",
          subtype: "error_max_turns",
          errors: ["turn limit"],
        },
      ];
      const result = await queryClaudeSdk({
        prompt: "long task",
        systemPrompt: "sys",
        toolNames: [],
        maxTurns: 20,
      });
      expect(result.text).toContain("STATUS: BLOCKED");
    }

    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("OPEN");

    circuitRegistry.reset();
  });

  it("records success on normal completion and resets failure count", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();

    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Hello" }] },
      },
      {
        type: "result",
        subtype: "success",
        result: "Hello world\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    await queryClaudeSdk({
      prompt: "hi",
      systemPrompt: "sys",
      toolNames: [],
    });

    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("CLOSED");
    expect(breaker.getStatus().failures).toBe(0);

    circuitRegistry.reset();
  });

  it("buckets Sonnet, Haiku, and Opus into separate breakers (audit C2 + W4)", async () => {
    // Without this separation, Sonnet failures would trip the shared breaker
    // and the immediate Haiku fallback in inferViaClaudeSdk would also be
    // rejected — defeating the point of the fallback in the exact outage
    // window it was designed for.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();

    // Trip the Sonnet breaker by recording threshold consecutive failures.
    // 5 failures within the rolling window opens the breaker (CB defaults).
    const sonnetBreaker = circuitRegistry.get("claude-sdk");
    for (let i = 0; i < 5; i++) sonnetBreaker.recordFailure();
    expect(sonnetBreaker.getStatus().state).toBe("OPEN");

    // Haiku breaker is independent — should remain CLOSED and accept calls.
    const haikuBreaker = circuitRegistry.get("claude-sdk-haiku");
    expect(haikuBreaker.getStatus().state).toBe("CLOSED");
    expect(haikuBreaker.allowRequest()).toBe(true);

    // A successful Haiku call uses its own breaker; Sonnet's stays OPEN.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({
      prompt: "x",
      systemPrompt: "s",
      toolNames: [],
      model: HAIKU_MODEL_ID,
    });
    expect(circuitRegistry.get("claude-sdk").getStatus().state).toBe("OPEN");
    expect(circuitRegistry.get("claude-sdk-haiku").getStatus().state).toBe(
      "CLOSED",
    );

    // Opus also needs its own breaker — Opus 403s shouldn't poison the
    // Opus→Sonnet fallback's Sonnet retry (which lives on "claude-sdk").
    const opusBreaker = circuitRegistry.get("claude-sdk-opus");
    expect(opusBreaker.getStatus().state).toBe("CLOSED");
    expect(opusBreaker.allowRequest()).toBe(true);

    circuitRegistry.reset();
  });

  const opusFailure = (): MockMessage[] => [
    { type: "result", subtype: "error_during_execution", errors: ["x"] },
  ];
  const opusOk = (): MockMessage[] => [
    {
      type: "result",
      subtype: "success",
      result: "ok",
      num_turns: 1,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  ];

  it("a caller abort holding the HALF_OPEN Opus probe hands it back: the next Opus call is allowed", async () => {
    // Queue scenario: the grader's own budget abort took the single
    // HALF_OPEN probe and recorded nothing → every Opus caller refused until
    // restart.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    const { CB_FAILURE_THRESHOLD, CB_COOLDOWN_MS } =
      await import("../config/constants.js");
    circuitRegistry.reset();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < CB_FAILURE_THRESHOLD; i++) {
        mockMessages.value = opusFailure();
        await queryClaudeSdk({
          prompt: "p",
          systemPrompt: "s",
          toolNames: [],
          model: OPUS_MODEL_ID,
        });
      }
      const opus = circuitRegistry.get("claude-sdk-opus");
      expect(opus.getStatus().state).toBe("OPEN");
      vi.setSystemTime(Date.now() + CB_COOLDOWN_MS);

      // The grader call takes the probe; its abort signal fires.
      mockMessages.value = opusFailure();
      const ac = new AbortController();
      ac.abort();
      await queryClaudeSdk({
        prompt: "grade",
        systemPrompt: "s",
        toolNames: [],
        model: OPUS_MODEL_ID,
        abortSignal: ac.signal,
        skipBreakerOnCallerAbort: true,
      });

      mockMessages.value = opusOk();
      lastQueryArgs.value = null;
      const next = await queryClaudeSdk({
        prompt: "next",
        systemPrompt: "s",
        toolNames: [],
        model: OPUS_MODEL_ID,
      });
      expect(next.text).toBe("ok");
      expect(lastQueryArgs.value).not.toBeNull();
      expect(opus.getStatus().state).toBe("CLOSED");
    } finally {
      vi.useRealTimers();
      circuitRegistry.reset();
    }
  });

  it("a caller abort while CLOSED adds no failure", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    mockMessages.value = opusFailure();
    const ac = new AbortController();
    ac.abort();
    await queryClaudeSdk({
      prompt: "grade",
      systemPrompt: "s",
      toolNames: [],
      model: OPUS_MODEL_ID,
      abortSignal: ac.signal,
      skipBreakerOnCallerAbort: true,
    });
    const st = circuitRegistry.get("claude-sdk-opus").getStatus();
    expect(st.state).toBe("CLOSED");
    expect(st.failures).toBe(0);
    circuitRegistry.reset();
  });

  // Path (b): a local throw after the probe was granted, before the outcome
  // record, must hand the probe back (it says nothing about the provider).
  it.each([
    [
      "the Stop-hook factory (DB read)",
      () => {
        stopHookFactory.impl = () => {
          throw new Error("local: db busy");
        };
      },
    ],
    [
      "query() itself",
      () => {
        mockQueryThrows.value = new Error("local: native binary missing");
      },
    ],
  ])(
    "a throw from %s while holding the HALF_OPEN probe releases it",
    async (_label, arm) => {
      const { circuitRegistry } = await import("../lib/circuit-breaker.js");
      circuitRegistry.reset();
      const opus = circuitRegistry.get("claude-sdk-opus", {
        failureThreshold: 1,
        cooldownMs: 0,
      });
      opus.recordFailure();
      expect(opus.getStatus().state).toBe("OPEN");
      try {
        arm();
        await expect(
          queryClaudeSdk({
            prompt: "p",
            systemPrompt: "s",
            toolNames: [],
            model: OPUS_MODEL_ID,
            trace: { taskId: "task-b" },
          }),
        ).rejects.toThrow(/^local: /);
        stopHookFactory.impl = () => null;
        mockQueryThrows.value = null;

        mockMessages.value = opusOk();
        const next = await queryClaudeSdk({
          prompt: "next",
          systemPrompt: "s",
          toolNames: [],
          model: OPUS_MODEL_ID,
        });
        expect(next.text).toBe("ok");
        expect(opus.getStatus().state).toBe("CLOSED");
      } finally {
        stopHookFactory.impl = () => null;
        circuitRegistry.reset();
      }
    },
  );

  it("an inline-tool name collision (buildMcpServer throw) while holding the HALF_OPEN probe releases it", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    const opus = circuitRegistry.get("claude-sdk-opus", {
      failureThreshold: 1,
      cooldownMs: 0,
    });
    opus.recordFailure();
    const inline = {
      name: "dup",
      description: "d",
      inputSchema: {},
      handler: async () => ({ content: [] }),
    };
    try {
      await expect(
        queryClaudeSdk({
          prompt: "p",
          systemPrompt: "s",
          toolNames: ["dup"],
          extraTools: [inline as never],
          model: OPUS_MODEL_ID,
        }),
      ).rejects.toThrow(/collides/);
      expect(opus.getStatus().state).toBe("OPEN");
      expect(opus.allowRequest()).toBe(true); // probe available again
    } finally {
      circuitRegistry.reset();
    }
  });
});

describe("queryClaudeSdk: a call cut by its caller before the first reply", () => {
  let registry: typeof import("../lib/circuit-breaker.js").circuitRegistry;
  let clock = 0;

  beforeEach(async () => {
    ({ circuitRegistry: registry } = await import("../lib/circuit-breaker.js"));
    registry.reset();
    clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    registry.reset();
  });

  const errorNoContent: MockMessage = {
    type: "result",
    subtype: "error_during_execution",
    errors: ["made-up error"],
  };
  const textTurn: MockMessage = {
    type: "assistant",
    message: { content: [{ type: "text", text: "made-up reply" }] },
  };
  const toolTurn: MockMessage = {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          name: "mcp__jarvis__web_search",
          input: { query: "made-up" },
        },
      ],
    },
  };
  const successNoTurn: MockMessage = {
    type: "result",
    subtype: "success",
    result: "ok",
    num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
  };

  /** Spies on the breaker object the next call will use. */
  function spyBreaker() {
    const breaker = registry.get("claude-sdk");
    return {
      failure: vi.spyOn(breaker, "recordFailure"),
      release: vi.spyOn(breaker, "releaseProbe"),
      success: vi.spyOn(breaker, "recordSuccess"),
    };
  }

  /** One call: at stand-in index `at` the clock moves `afterMs` on and, with
   *  `fire`, the caller's signal aborts. */
  async function runCall({
    messages = [],
    afterMs,
    at = 0,
    fire = true,
    option = true,
    onCut,
  }: {
    messages?: MockMessage[];
    afterMs: number;
    at?: number;
    fire?: boolean;
    option?: boolean;
    onCut?: () => void;
  }): Promise<void> {
    const ac = new AbortController();
    let reached = false;
    mockMessages.value = messages;
    mockOnYield.value = (i) => {
      if (i !== at) return;
      reached = true;
      onCut?.();
      clock += afterMs;
      if (fire) ac.abort();
    };
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      abortSignal: ac.signal,
      ...(option ? { skipBreakerOnCallerAbort: true } : {}),
    });
    expect(reached).toBe(true);
    expect(ac.signal.aborted).toBe(fire);
  }

  it.each([
    { end: "the stream ends with no message", messages: [], throws: false },
    {
      end: "an error result with no content",
      messages: [errorNoContent],
      throws: false,
    },
    {
      end: "the stream throws an abort error after no message",
      messages: [],
      throws: true,
    },
  ])(
    "counts one failure when cut 120 s after the start: $end",
    async ({ messages, throws }) => {
      const spies = spyBreaker();
      if (throws) {
        mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
          name: "AbortError",
        });
      }
      await runCall({ messages, afterMs: 120_000 });
      expect(spies.failure).toHaveBeenCalledTimes(1);
      expect(spies.release).not.toHaveBeenCalled();
    },
  );

  it("does not count a cut one millisecond before the 120 s", async () => {
    const spies = spyBreaker();
    await runCall({ afterMs: 119_999 });
    expect(spies.release).toHaveBeenCalledTimes(1);
    expect(spies.failure).not.toHaveBeenCalled();
  });

  it("does not count a late cut after a turn with text", async () => {
    const spies = spyBreaker();
    await runCall({ messages: [textTurn], at: 1, afterMs: 600_000 });
    expect(spies.release).toHaveBeenCalledTimes(1);
    expect(spies.failure).not.toHaveBeenCalled();
  });

  it("does not count a late cut after a turn with only a tool call", async () => {
    const spies = spyBreaker();
    await runCall({ messages: [toolTurn], at: 1, afterMs: 600_000 });
    expect(spies.release).toHaveBeenCalledTimes(1);
    expect(spies.failure).not.toHaveBeenCalled();
  });

  it.each([0, 120_000])(
    "without the option a cut %i ms after the start counts one failure",
    async (afterMs) => {
      const spies = spyBreaker();
      await runCall({ afterMs, option: false });
      expect(spies.failure).toHaveBeenCalledTimes(1);
    },
  );

  it("with the option but no cut, an error result counts one failure", async () => {
    const spies = spyBreaker();
    await runCall({
      messages: [errorNoContent],
      afterMs: 120_000,
      fire: false,
    });
    expect(spies.failure).toHaveBeenCalledTimes(1);
  });

  it("a success result without a turn stays a success after a late cut", async () => {
    const spies = spyBreaker();
    await runCall({ messages: [successNoTurn], afterMs: 120_000 });
    expect(spies.success).toHaveBeenCalledTimes(1);
    expect(spies.failure).not.toHaveBeenCalled();
  });

  it.each([
    { afterMs: 120_000, outcome: "fails the probe", granted: false },
    { afterMs: 119_999, outcome: "hands the probe back", granted: true },
  ])(
    "a held probe: a cut $afterMs ms after the start $outcome",
    async ({ afterMs, granted }) => {
      const { CB_COOLDOWN_MS } = await import("../config/constants.js");
      const breaker = registry.get("claude-sdk", { failureThreshold: 1 });
      breaker.recordFailure();
      expect(breaker.getStatus().state).toBe("OPEN");
      clock += CB_COOLDOWN_MS;

      let stateDuringCall = "";
      await runCall({
        afterMs,
        onCut: () => {
          stateDuringCall = breaker.getStatus().state;
        },
      });
      expect(stateDuringCall).toBe("HALF_OPEN");

      expect(breaker.getStatus().state).toBe("OPEN");
      expect(breaker.admit() !== null).toBe(granted);
    },
  );
});

// ---------------------------------------------------------------------------
// Model selection threading (2026-05-10 Anthropic-only cutover)
// ---------------------------------------------------------------------------

describe("model selection threading (2026-05-10 cutover)", () => {
  it("exports distinct model IDs for Sonnet, Haiku, and Opus", () => {
    expect(SONNET_MODEL_ID).toBe("claude-sonnet-5-6");
    expect(HAIKU_MODEL_ID).toBe("claude-haiku-4-5-20251001");
    expect(OPUS_MODEL_ID).toBe("claude-opus-4-8");
    // No two ids should collide — drift guard for future model bumps.
    const ids = new Set([SONNET_MODEL_ID, HAIKU_MODEL_ID, OPUS_MODEL_ID]);
    expect(ids.size).toBe(3);
  });

  it("queryClaudeSdkAsInfer forwards caller-provided model to the SDK", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    ];
    await queryClaudeSdkAsInfer([{ role: "user", content: "hola" }], {
      model: OPUS_MODEL_ID,
    });
    const opts = lastQueryArgs.value?.options as { model: string };
    expect(opts.model).toBe(OPUS_MODEL_ID);
  });

  it("queryClaudeSdkAsInfer defaults to Sonnet when no model passed", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    ];
    await queryClaudeSdkAsInfer([{ role: "user", content: "hola" }]);
    const opts = lastQueryArgs.value?.options as { model: string };
    // queryClaudeSdk applies SONNET_MODEL_ID default when model param is undefined.
    expect(opts.model).toBe(SONNET_MODEL_ID);
  });

  it("queryClaudeSdkAsInferWithTools forwards caller-provided model", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
      },
    ];
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      { model: HAIKU_MODEL_ID },
    );
    const opts = lastQueryArgs.value?.options as { model: string };
    expect(opts.model).toBe(HAIKU_MODEL_ID);
  });

  it("queryClaudeSdkAsInfer surfaces SDK-reported model on InferenceResponse (audit C1)", async () => {
    // Without this, dispatcher.getModelFromTask() falls through to the
    // hardcoded SONNET_MODEL_ID branch under SDK mode — Opus and Haiku
    // traffic would be miscredited in cost_ledger.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
        modelUsage: { [OPUS_MODEL_ID]: {} },
      },
    ];
    const response = await queryClaudeSdkAsInfer(
      [{ role: "user", content: "hola" }],
      { model: OPUS_MODEL_ID },
    );
    expect(response.model).toBe(OPUS_MODEL_ID);
  });

  it("queryClaudeSdkAsInferWithTools surfaces SDK-reported model on totalUsage (audit C1)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
        modelUsage: { [HAIKU_MODEL_ID]: {} },
      },
    ];
    const result = await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      { model: HAIKU_MODEL_ID },
    );
    expect(result.model).toBe(HAIKU_MODEL_ID);
  });

  it("queryClaudeSdkComplexWithFallback retries with Sonnet when Opus throws (audit W4)", async () => {
    // Pin the Prometheus fallback contract: heavy/swarm tasks call Opus
    // first, but Opus access is plan-gated and can 403. The wrapper must
    // retry with Sonnet so the entire Prometheus task doesn't hard-fail.
    const calls: string[] = [];
    const result = await queryClaudeSdkComplexWithFallback(async (model) => {
      calls.push(model);
      if (model === OPUS_MODEL_ID) {
        throw new Error("synthetic Opus 403 (plan-gated)");
      }
      return { content: `served by ${model}`, model };
    });
    expect(calls).toEqual([OPUS_MODEL_ID, SONNET_MODEL_ID]);
    expect(result).toEqual({
      content: `served by ${SONNET_MODEL_ID}`,
      model: SONNET_MODEL_ID,
    });
  });

  it("queryClaudeSdkComplexWithFallback returns Opus result on success — no Sonnet attempt", async () => {
    const calls: string[] = [];
    const result = await queryClaudeSdkComplexWithFallback(async (model) => {
      calls.push(model);
      return { content: `served by ${model}`, model };
    });
    expect(calls).toEqual([OPUS_MODEL_ID]);
    expect(result.model).toBe(OPUS_MODEL_ID);
  });

  it("queryClaudeSdkComplexWithFallback propagates the Sonnet error when both Opus and Sonnet fail (round-2 W7)", async () => {
    // Pin the both-fail contract so a future change can't silently swallow
    // the second throw — Prometheus's classifyError relies on the error
    // surfacing to decide retry vs escalate.
    const calls: string[] = [];
    await expect(
      queryClaudeSdkComplexWithFallback(async (model) => {
        calls.push(model);
        if (model === OPUS_MODEL_ID) throw new Error("opus 403 plan-gate");
        throw new Error("sonnet 5xx upstream");
      }),
    ).rejects.toThrow(/sonnet 5xx upstream/);
    expect(calls).toEqual([OPUS_MODEL_ID, SONNET_MODEL_ID]);
  });

  it("queryClaudeSdkComplexWithFallback skips Sonnet retry on AbortError (round-2 W8)", async () => {
    // User-cancelled tasks shouldn't double-spend on the retry. The wrapper
    // detects AbortError by name OR an "aborted" substring in message.
    const calls: string[] = [];
    await expect(
      queryClaudeSdkComplexWithFallback(async (model) => {
        calls.push(model);
        const err = new Error("operation aborted by user");
        err.name = "AbortError";
        throw err;
      }),
    ).rejects.toThrow(/aborted/i);
    expect(calls).toEqual([OPUS_MODEL_ID]);
  });

  it("queryClaudeSdkComplexWithFallback skips Sonnet retry on aborted-message variant (round-2 W8)", async () => {
    // Some abort surfaces don't carry name='AbortError' (e.g. SDK throws a
    // plain Error with "aborted" in the message). The substring guard
    // covers that path.
    const calls: string[] = [];
    await expect(
      queryClaudeSdkComplexWithFallback(async (model) => {
        calls.push(model);
        throw new Error("[claude-sdk] Query aborted after 30s");
      }),
    ).rejects.toThrow(/aborted/i);
    expect(calls).toEqual([OPUS_MODEL_ID]);
  });

  it("breaker bucketing prefix-matches model family rather than exact-equality (round-2 W9)", async () => {
    // Future model ID bumps (e.g. claude-haiku-5-0-...) must still land in
    // the haiku bucket, not silently collapse to the shared 'claude-sdk' key.
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();

    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    // Hypothetical future-bumped Haiku ID — exact-equality match against
    // HAIKU_MODEL_ID would fail; prefix-match keeps it bucketed correctly.
    await queryClaudeSdk({
      prompt: "x",
      systemPrompt: "s",
      toolNames: [],
      model: "claude-haiku-5-0-future",
    });
    // The haiku breaker should have recorded a success; the default sonnet
    // breaker should be untouched.
    expect(circuitRegistry.get("claude-sdk-haiku").getStatus().state).toBe(
      "CLOSED",
    );
    expect(circuitRegistry.get("claude-sdk").getStatus().failures).toBe(0);

    circuitRegistry.reset();
  });
});

// ---------------------------------------------------------------------------
// 2026-05-23 fixes
//   (1) flattenMessagesForSdk respects ChatMessage.cacheable (#224)
//   (2) abort/timeout paths preserve per-turn token usage AND omit costUsd
//       so the dispatcher does not write phantom-$0 rows (#225)
// ---------------------------------------------------------------------------

describe("flattenMessagesForSdk respects cacheable hint (#224)", () => {
  it("default (cacheable undefined) keeps system content in systemPrompt", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    await queryClaudeSdkAsInfer([
      { role: "system", content: "Stable identity prefix" },
      { role: "user", content: "hi" },
    ]);

    const opts = lastQueryArgs.value?.options as { systemPrompt: string };
    expect(opts.systemPrompt).toBe("Stable identity prefix");
    const prompt = lastQueryArgs.value?.prompt as string;
    expect(prompt).toBe("hi");
  });

  it("an earlier operator turn gets its label after its time; any other user message has neither", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];
    // 2026-03-15 03:07 UTC is still 2026-03-14 in Mexico City.
    const at = Date.UTC(2026, 2, 15, 3, 7);
    await queryClaudeSdkAsInfer([
      asEarlierTurn({ role: "user", content: "zz-first" }, at),
      asEarlierTurn({ role: "assistant", content: "zz-reply" }, at),
      asEarlierTurn({ role: "user", content: "zz-undated" }, undefined),
      { role: "user", content: "zz-current" },
    ]);
    expect(lastQueryArgs.value?.prompt).toBe(
      "[2026-03-14 21:07] Usuario: zz-first\n\n" +
        "[previous assistant response]\nzz-reply\n\n" +
        "Usuario: zz-undated\n\n" +
        "zz-current",
    );
  });

  it("cacheable:false routes a system message into the user-prompt prefix", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    // Mimics fast-runner's stable/variable split: essentials is stable,
    // variableDescPart varies per task and must not invalidate the
    // cached systemPrompt prefix.
    await queryClaudeSdkAsInfer([
      { role: "system", content: "STABLE essentials" },
      {
        role: "system",
        content: "VARIABLE per-task description",
        cacheable: false,
      },
      { role: "user", content: "actual user question" },
    ]);

    const opts = lastQueryArgs.value?.options as { systemPrompt: string };
    // systemPrompt holds ONLY the stable portion — the byte-stable cache
    // prefix the SDK will place its one cache_control marker on.
    expect(opts.systemPrompt).toBe("STABLE essentials");
    expect(opts.systemPrompt).not.toContain("VARIABLE");

    // The variable portion is prepended to user blocks IN ORDER so the
    // model still sees it before the user turn.
    const prompt = lastQueryArgs.value?.prompt as string;
    expect(prompt.indexOf("VARIABLE per-task description")).toBeLessThan(
      prompt.indexOf("actual user question"),
    );
  });

  it("byte-stable systemPrompt across two calls with different variable content (the actual cache-hit property)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    await queryClaudeSdkAsInfer([
      { role: "system", content: "STABLE essentials" },
      {
        role: "system",
        content: "task A description (varies every task)",
        cacheable: false,
      },
      { role: "user", content: "q1" },
    ]);
    const firstSystem = (
      lastQueryArgs.value?.options as { systemPrompt: string }
    ).systemPrompt;

    // Reset SDK output stub for the second call.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    await queryClaudeSdkAsInfer([
      { role: "system", content: "STABLE essentials" },
      {
        role: "system",
        content: "task B description (completely different bytes)",
        cacheable: false,
      },
      { role: "user", content: "q2" },
    ]);
    const secondSystem = (
      lastQueryArgs.value?.options as { systemPrompt: string }
    ).systemPrompt;

    // The whole point of the fix: variable byte-drift does NOT touch the
    // systemPrompt the SDK will hash for cache lookup.
    expect(firstSystem).toBe(secondSystem);
  });

  it("multiple stable system messages still concatenate into systemPrompt", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    ];

    await queryClaudeSdkAsInfer([
      { role: "system", content: "section-A" },
      { role: "system", content: "section-B" },
      { role: "system", content: "section-C", cacheable: true },
      { role: "user", content: "go" },
    ]);

    const opts = lastQueryArgs.value?.options as { systemPrompt: string };
    expect(opts.systemPrompt).toBe("section-A\n\nsection-B\n\nsection-C");
  });
});

describe("/loop — queryClaudeSdk({unlimited}) arms no wall-clock timer (2026-08-27)", () => {
  const SDK_TIMEOUT_MS = 15 * 60_000;
  const ok = () =>
    [
      {
        type: "result",
        subtype: "success",
        result: "Listo.\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.001,
        duration_ms: 10,
      },
    ] as unknown as MockMessage[];

  it("unlimited:true → the 15-min setTimeout is never scheduled", async () => {
    mockMessages.value = ok();
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      await queryClaudeSdk({
        prompt: "t",
        systemPrompt: "s",
        toolNames: [],
        unlimited: true,
      });
      expect(spy.mock.calls.some((c) => c[1] === SDK_TIMEOUT_MS)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("default → the 15-min timer IS scheduled (the cap every other task keeps)", async () => {
    mockMessages.value = ok();
    const spy = vi.spyOn(globalThis, "setTimeout");
    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
      expect(spy.mock.calls.some((c) => c[1] === SDK_TIMEOUT_MS)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("an already-aborted signal aborts the query even without the timer (W6)", async () => {
    mockMessages.value = ok();
    const ac = new AbortController();
    ac.abort();
    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
      unlimited: true,
      abortSignal: ac.signal,
    });
    // The mocked generator still yields its result, but the query's own
    // controller must be aborted — assert via the options the SDK received.
    const opts = lastQueryArgs.value?.options as
      { abortController?: AbortController } | undefined;
    expect(opts?.abortController?.signal.aborted).toBe(true);
    expect(result).toBeDefined();
  });
});

describe("queryClaudeSdk removes the caller's abort listener when the query ends", () => {
  const ok = () =>
    [
      {
        type: "result",
        subtype: "success",
        result: "Listo.\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.001,
        duration_ms: 10,
      },
    ] as unknown as MockMessage[];

  it("removes its abort listener from a never-aborted caller signal when the query ends", async () => {
    mockMessages.value = ok();
    const ac = new AbortController();
    const add = vi.spyOn(ac.signal, "addEventListener");
    const remove = vi.spyOn(ac.signal, "removeEventListener");
    await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
      abortSignal: ac.signal,
    });
    const added = add.mock.calls.filter((c) => c[0] === "abort");
    expect(added).toHaveLength(1);
    expect(remove).toHaveBeenCalledWith("abort", added[0][1]);
    // Once-only: a caller abort during the query also detaches it.
    expect(added[0][2]).toEqual({ once: true });
  });
});

describe("queryClaudeSdk abort/timeout preserves usage + omits authoritative cost (#225)", () => {
  it("accumulates per-turn usage from assistant messages so abort writes non-zero tokens", async () => {
    // Three assistant turns with per-turn usage but NO terminal `result`
    // message — simulates the SDK aborting mid-stream (timeout / external
    // signal). Before the fix, usage stayed at zeros and cost_ledger
    // received a phantom-$0 row.
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "step 1" }],
          usage: {
            input_tokens: 100,
            output_tokens: 50,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 8000,
          },
        },
      },
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "step 2" }],
          usage: {
            input_tokens: 200,
            output_tokens: 75,
            cache_creation_input_tokens: 50,
            cache_read_input_tokens: 9000,
          },
        },
      },
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "step 3 (last before abort)" }],
          usage: {
            input_tokens: 30,
            output_tokens: 40,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 9500,
          },
        },
      },
      // No `result` message — the SDK aborts here. The catch block fires.
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    // promptTokens = sum across turns of (input + cache_creation + cache_read).
    // (100+0+8000) + (200+50+9000) + (30+0+9500) = 26,880.
    expect(result.usage.promptTokens).toBe(26_880);
    expect(result.usage.completionTokens).toBe(165); // 50+75+40
    expect(result.usage.cacheReadTokens).toBe(26_500); // 8000+9000+9500
    expect(result.usage.cacheCreationTokens).toBe(50);
  });

  it("flags costAuthoritative=false on abort path so adapter omits cost_usd", async () => {
    // Same shape: assistant turns without a terminal result message.
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "partial" }],
          usage: { input_tokens: 500, output_tokens: 100 },
        },
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    // The SDK never reported cost — costAuthoritative MUST be false so
    // downstream consumers (queryClaudeSdkAsInfer, queryClaudeSdkAsInferWithTools)
    // strip `cost_usd` from the response and the dispatcher falls back to
    // calculateCost() over the now-non-zero token totals.
    expect(result.costAuthoritative).toBe(false);
    expect(result.usage.promptTokens).toBe(500);
    expect(result.usage.completionTokens).toBe(100);
  });

  it("queryClaudeSdkAsInfer omits cost_usd when costAuthoritative=false (catch path)", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "partial" }],
          usage: { input_tokens: 1000, output_tokens: 200 },
        },
      },
    ];

    const response = await queryClaudeSdkAsInfer([
      { role: "user", content: "go" },
    ]);

    // Token columns preserved — they came from the per-turn accumulator.
    expect(response.usage.prompt_tokens).toBe(1000);
    expect(response.usage.completion_tokens).toBe(200);
    // cost_usd MUST be undefined so dispatcher.recordCost falls back to
    // calculateCost(). A literal 0 here would override and write phantom-$0.
    expect(response.usage.cost_usd).toBeUndefined();
  });

  it("success path keeps costAuthoritative=true (Max-plan $0 stays attributable)", async () => {
    // Max-plan billing legitimately reports $0 — that's authoritative data,
    // not a sentinel. Must be distinguishable from the abort path.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 50 },
        total_cost_usd: 0,
        duration_ms: 200,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    expect(result.costAuthoritative).toBe(true);
    expect(result.costUsd).toBe(0);

    // ... and the adapter SHOULD emit cost_usd: 0 in this case.
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 50 },
        total_cost_usd: 0,
        duration_ms: 200,
      },
    ];
    const response = await queryClaudeSdkAsInfer([
      { role: "user", content: "go" },
    ]);
    expect(response.usage.cost_usd).toBe(0);
  });

  it("real catch branch (thrown abort mid-stream) preserves accumulator AND keeps costAuthoritative=false (qa-audit W1)", async () => {
    // W1 fold: the prior tests in this block exercised the natural-exit path
    // (generator returns cleanly without a result message). This one actually
    // throws inside the iterator AFTER one assistant turn, hitting the
    // `catch (err)` block of `queryClaudeSdk`'s stream loop. Verifies that:
    //   (a) the per-turn accumulator survives the throw (token counts non-zero)
    //   (b) costAuthoritative stays false (no result message ever fired)
    //   (c) streamingText is recovered as the result text
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "partial before abort" }],
          usage: { input_tokens: 750, output_tokens: 250 },
        },
      },
    ];
    mockThrowAfterYield.value = new Error("AbortError: signal aborted");

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    // (a) accumulator survived
    expect(result.usage.promptTokens).toBe(750);
    expect(result.usage.completionTokens).toBe(250);
    // (b) no terminal result message ever fired
    expect(result.costAuthoritative).toBe(false);
    // (c) streamingText recovered
    expect(result.text).toContain("partial before abort");
  });

  it("error_max_turns branch (terminal result with usage) also sets costAuthoritative=true", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "partial" }],
          usage: { input_tokens: 1, output_tokens: 1 }, // would accumulate
        },
      },
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns (20)"],
        num_turns: 20,
        usage: { input_tokens: 1000, output_tokens: 500 },
        total_cost_usd: 0.05,
        duration_ms: 12345,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });

    // Error subtype reached terminal — cost IS authoritative.
    expect(result.costAuthoritative).toBe(true);
    expect(result.costUsd).toBe(0.05);
    // Error branch's `usage = { ... }` REPLACES the per-turn accumulator;
    // we must see the SDK-reported authoritative total, not the sum.
    expect(result.usage.promptTokens).toBe(1000);
    expect(result.usage.completionTokens).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// wrapToolCached memoization contract (2026-07-05 efficiency audit, Phase 3)
// ---------------------------------------------------------------------------

describe("wrapToolCached memoization", () => {
  it("returns the SAME wrapped instance for the same Tool object (no re-wrap per query)", async () => {
    const { wrapToolCached } = await import("./claude-sdk.js");
    const tool = {
      name: "memo_probe",
      definition: {
        type: "function" as const,
        function: {
          name: "memo_probe",
          description: "probe",
          parameters: {
            type: "object",
            properties: { q: { type: "string", description: "query" } },
            required: ["q"],
          },
        },
      },
      execute: async () => "ok",
    };
    const a = wrapToolCached(tool as never);
    const b = wrapToolCached(tool as never);
    expect(a).toBe(b); // identity — Zod shape built exactly once
  });

  it("re-wraps when a source re-registers a NEW Tool object (identity key, not name)", async () => {
    const { wrapToolCached } = await import("./claude-sdk.js");
    const make = () => ({
      name: "memo_probe2",
      definition: {
        type: "function" as const,
        function: {
          name: "memo_probe2",
          description: "probe",
          parameters: { type: "object", properties: {} },
        },
      },
      execute: async () => "ok",
    });
    const a = wrapToolCached(make() as never);
    const b = wrapToolCached(make() as never);
    expect(a).not.toBe(b); // fresh object → fresh wrap (no stale schema risk)
  });
});

describe("wrapToolCached readOnlyHint (audit 2026-09-22 speed-02)", () => {
  const make = (name: string, readOnlyHint?: boolean) => ({
    name,
    ...(readOnlyHint !== undefined && { readOnlyHint }),
    definition: {
      type: "function" as const,
      function: {
        name,
        description: "probe",
        parameters: { type: "object", properties: {} },
      },
    },
    execute: async () => "ok",
  });

  it("passes readOnlyHint so the CLI can run read-only calls concurrently", async () => {
    const { wrapToolCached } = await import("./claude-sdk.js");
    const w = wrapToolCached(make("ro_probe", true) as never) as unknown as {
      annotations?: Record<string, unknown>;
    };
    expect(w.annotations).toEqual({ readOnlyHint: true });
  });

  it("MCP-bridged and serial-listed read tools stay serial (qa R1 C1/W1)", async () => {
    const { wrapToolCached } = await import("./claude-sdk.js");
    for (const name of ["browser__goto", "playwright__browser_navigate", "gdrive_download"]) {
      const w = wrapToolCached(make(name, true) as never) as unknown as {
        annotations?: Record<string, unknown>;
      };
      expect(w.annotations).toEqual({ readOnlyHint: false });
    }
  });

  it("write tools and tools with no hint stay serial", async () => {
    const { wrapToolCached } = await import("./claude-sdk.js");
    for (const t of [make("rw_probe", false), make("nohint_probe")]) {
      const w = wrapToolCached(t as never) as unknown as {
        annotations?: Record<string, unknown>;
      };
      expect(w.annotations).toEqual({ readOnlyHint: false });
    }
  });
});

// ---------------------------------------------------------------------------
// Provider-health metrics on the claude-sdk path (Lane D observability, 2026-07-05)
//
// Before this, providerMetrics.record fired ONLY from the dormant OpenAI-compat
// path, so all mc_provider_* series were empty and /health.providers was {}.
// These assert the SDK hot path now records under the SAME label the circuit
// breaker buckets on, on BOTH success and failure.
// ---------------------------------------------------------------------------
describe("queryClaudeSdk provider metrics", () => {
  it("records a success metric under the 'claude-sdk' label with SDK latency + tokens", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "done\n\nSTATUS: DONE",
        num_turns: 1,
        usage: { input_tokens: 100, output_tokens: 20 },
        total_cost_usd: 0.001,
        duration_ms: 500,
      },
    ];

    await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });

    expect(spy).toHaveBeenCalledTimes(1);
    const [provider, entry, model] = spy.mock.calls[0];
    expect(provider).toBe("claude-sdk");
    expect(entry.success).toBe(true);
    expect(entry.promptTokens).toBe(100);
    expect(entry.completionTokens).toBe(20);
    expect(entry.latencyMs).toBe(500); // SDK-reported durationMs
    expect(model).toBe(SONNET_MODEL_ID);
    spy.mockRestore();
  });

  // 2026-09-19: an expired claude.ai login arrives as subtype "success" +
  // is_error true, the error text in BOTH the synthetic assistant message and
  // `result`. It was recorded as a provider success with the text as output.
  const DEAD_LOGIN =
    "Failed to authenticate: OAuth session expired and could not be refreshed";

  it("treats a success result with is_error as a provider failure (dead login)", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "assistant",
        error: "authentication_failed",
        message: { content: [{ type: "text", text: DEAD_LOGIN }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 401,
        result: DEAD_LOGIN,
        num_turns: 1,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
    });

    expect(spy.mock.calls[0][1].success).toBe(false);
    expect(result.text).toContain(
      `[error_api_response — authentication_failed, status 401: ${DEAD_LOGIN}]`,
    );
    expect(result.text).toContain("STATUS: BLOCKED");
    // Typed class on the result (SDK last line reads it, 2026-10-23).
    expect(result.errorClass).toBe("authentication_failed");
    spy.mockRestore();
    // this describe never resets the breaker; one more recorded failure would
    // open it for the abort spec below
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
  });

  it("keeps real streamed work when a later turn ends on an API error", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Hallazgos parciales." }] },
      },
      {
        type: "assistant",
        error: "overloaded",
        message: { content: [{ type: "text", text: "API Error: 529" }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: true,
        result: "API Error: 529",
        num_turns: 2,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
    });

    expect(spy.mock.calls[0][1].success).toBe(true);
    expect(result.text).toContain("overloaded, status n/a: API Error: 529]");
    expect(result.text).toContain("Hallazgos parciales.");
    expect(result.text).toContain("STATUS: DONE_WITH_CONCERNS");
    expect(result.errorClass).toBe("overloaded");
    // the error text appears once (the marker), not again as "content"
    expect(result.text.split("API Error: 529").length - 1).toBe(1);
    spy.mockRestore();
  });

  it("a request-shaped API error (invalid_request) does not count against the breaker", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "assistant",
        error: "invalid_request",
        message: { content: [{ type: "text", text: "API Error: 400 prompt is too long" }] },
      },
      {
        type: "result",
        subtype: "success",
        is_error: true,
        api_error_status: 400,
        result: "API Error: 400 prompt is too long",
        num_turns: 1,
      },
    ];

    const result = await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });

    expect(spy.mock.calls[0][1].success).toBe(true);
    expect(result.text).toContain("[error_api_response — invalid_request, status 400:");
    expect(result.text).toContain("STATUS: BLOCKED");
    spy.mockRestore();
  });

  it("labels the marker with the terminal turn's class, strips every copy, and never strips the placeholder", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        error: "authentication_failed", // recovered early error — must not label the end
        message: { content: [{ type: "text", text: "API Error: 529" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "El estado es unknown." }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "API Error: 529" }] },
      },
      { type: "result", subtype: "success", is_error: true, result: "API Error: 529", num_turns: 3 },
    ];
    const withText = await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    expect(withText.text).toContain("[error_api_response — unknown, status n/a: API Error: 529]");
    expect(withText.errorClass).toBe("unknown");
    expect(withText.text).not.toContain("authentication_failed");
    expect(withText.text.split("API Error: 529").length - 1).toBe(1);

    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "El estado es unknown." }] },
      },
      { type: "result", subtype: "success", is_error: true, result: "", num_turns: 1 },
    ];
    const noText = await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    expect(noText.text).toContain("El estado es unknown.");
  });

  it("records a failure metric when the SDK terminal result errors with zero output", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      { type: "result", subtype: "error_during_execution", errors: ["boom"] },
    ];

    const result = await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    // Only an is_error terminal carries the typed class.
    expect(result.errorClass).toBeUndefined();

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe("claude-sdk");
    expect(spy.mock.calls[0][1].success).toBe(false);
    spy.mockRestore();
  });

  it("labels the metric with the per-model breaker key (claude-sdk-opus)", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 5, output_tokens: 2 },
        total_cost_usd: 0,
        duration_ms: 10,
      },
    ];

    await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
      model: OPUS_MODEL_ID,
    });

    expect(spy.mock.calls[0][0]).toBe("claude-sdk-opus");
    spy.mockRestore();
  });

  it("falls back to wall-clock latency on the abort catch path (durationMs stays 0)", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [];
    mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
      name: "AbortError",
    });

    await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });

    expect(spy).toHaveBeenCalledTimes(1);
    const entry = spy.mock.calls[0][1];
    expect(entry.success).toBe(false);
    // durationMs never set (no terminal result) → wall-clock fallback, a real
    // non-negative sample rather than a phantom that would skew avg latency.
    expect(entry.latencyMs).toBeGreaterThanOrEqual(0);
    spy.mockRestore();
  });

  // 2026-11-04: the sample is model time PER CALL (duration_api_ms / turns),
  // not the whole-run wall time — a 10-turn 130 s run with 60 s of API time
  // is a 6 s provider sample, not a 130 s one (false p95 watchdog alarm).
  it("records per-call API latency on success while durationMs stays whole-run", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "done\n\nSTATUS: DONE",
        num_turns: 10,
        usage: { input_tokens: 100, output_tokens: 20 },
        total_cost_usd: 0.001,
        duration_ms: 130_000,
        duration_api_ms: 60_000,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
    });

    expect(spy.mock.calls[0][1].latencyMs).toBe(6_000);
    expect(result.durationMs).toBe(130_000);
    spy.mockRestore();
  });

  it("records per-call API latency on the error-result branch", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "Partial work." }] },
      },
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns (4)"],
        num_turns: 4,
        usage: { input_tokens: 100, output_tokens: 20 },
        total_cost_usd: 0.001,
        duration_ms: 90_000,
        duration_api_ms: 20_000,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
    });

    expect(spy.mock.calls[0][1].latencyMs).toBe(5_000);
    expect(result.durationMs).toBe(90_000);
    spy.mockRestore();
  });

  it("records the full elapsed wall time when an abort leaves no result and zero turns", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    const spy = vi.spyOn(providerMetrics, "record");
    // Every Date.now() read advances 1 s, so the run's elapsed wall time is
    // strictly positive without real waiting.
    let clock = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      clock += 1_000;
      return clock;
    });
    mockMessages.value = [];
    mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
      name: "AbortError",
    });

    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].latencyMs).toBeGreaterThan(0);
    spy.mockRestore();
    circuitRegistry.reset();
  });

  it("a zero-event abort records exactly the time since query start", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    const spy = vi.spyOn(providerMetrics, "record");
    // Start 100 s; nothing handed back; abort at 130 s.
    let clock = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockOnYield.value = () => {
      clock = 130_000;
    };
    mockMessages.value = [];
    mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
      name: "AbortError",
    });

    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spy.mock.calls[0][1].latencyMs).toBe(30_000);
    spy.mockRestore();
    circuitRegistry.reset();
  });

  it("an api_retry system message mid-wait does not shorten the abort sample", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    const spy = vi.spyOn(providerMetrics, "record");
    // Start 100 s; assistant at 101 s; api_retry at 140 s; abort at 150 s.
    // since assistant = 49 s · since retry = 10 s
    let clock = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockOnYield.value = (i) => {
      clock = [101_000, 140_000, 150_000][i];
    };
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "thinking" }] },
      },
      {
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 10,
        retry_delay_ms: 2_000,
        error_status: 529,
        error: "overloaded",
      },
    ];
    mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
      name: "AbortError",
    });

    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spy.mock.calls[0][1].latencyMs).toBe(49_000);
    spy.mockRestore();
    circuitRegistry.reset();
  });

  it("records the wait since the LAST assistant message, undivided, when an abort leaves no result", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    const spy = vi.spyOn(providerMetrics, "record");
    // Start 100 s; event 0 at 101 s; event 1 at 105 s; hang until 145 s.
    // gap since last = 40 s · whole elapsed = 45 s · elapsed / 2 turns = 22.5 s
    let clock = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockOnYield.value = (i) => {
      clock = [101_000, 105_000, 145_000][i];
    };
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "step 1" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "step 2" }] },
      },
    ];
    mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
      name: "AbortError",
    });

    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].latencyMs).toBe(40_000);
    spy.mockRestore();
    circuitRegistry.reset();
  });

  it("measures the abort wait from the last tool_result, so a finished tool is not provider wait", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    const spy = vi.spyOn(providerMetrics, "record");
    // Start 100 s; assistant (tool_use) at 101 s; 90 s tool → tool_result at
    // 191 s; next model call hangs until the abort at 196 s.
    // since tool_result = 5 s · since assistant = 95 s · whole = 96 s
    let clock = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockOnYield.value = (i) => {
      clock = [101_000, 191_000, 196_000][i];
    };
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "running the script" },
            { type: "tool_use", id: "tu1", name: "mcp__jarvis__shell_exec" },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }],
        },
        parent_tool_use_id: null,
      },
    ];
    mockThrowAfterYield.value = Object.assign(new Error("query aborted"), {
      name: "AbortError",
    });

    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1].latencyMs).toBe(5_000);
    spy.mockRestore();
    circuitRegistry.reset();
  });

  it("a tool_result between two turns leaves the Phase 6 turn.completed latencies unchanged", async () => {
    // Start 100 s; turn 1 at 101 s; tool_result at 150 s; turn 2 at 160 s.
    // turn.completed latency is assistant-to-assistant: 1 s, then 59 s.
    let clock = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockOnYield.value = (i) => {
      clock = [101_000, 150_000, 160_000, 160_000, 160_000][i];
    };
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "tu1", name: "mcp__jarvis__web_search" },
          ],
        },
      },
      {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tu1", content: "r" }],
        },
        parent_tool_use_id: null,
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "done" }] },
      },
      {
        type: "result",
        subtype: "success",
        result: "done",
        num_turns: 2,
        duration_ms: 60_000,
        duration_api_ms: 11_000,
      },
    ];

    try {
      await queryClaudeSdk({
        prompt: "t",
        systemPrompt: "s",
        toolNames: [],
        trace: { taskId: "task-lat", runId: "run-lat" },
      });
    } finally {
      nowSpy.mockRestore();
    }

    const turns = emitTraceMock.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "turn.completed");
    expect(turns.map((e) => e.latencyMs)).toEqual([1_000, 59_000]);
  });

  it("divides duration_ms by the turn count when a result arrives without duration_api_ms", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "done\n\nSTATUS: DONE",
        num_turns: 3,
        usage: { input_tokens: 100, output_tokens: 20 },
        total_cost_usd: 0.001,
        duration_ms: 30_000,
      },
    ];

    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
    });

    expect(spy.mock.calls[0][1].latencyMs).toBe(10_000);
    expect(result.durationMs).toBe(30_000);
    spy.mockRestore();
  });

  it("treats a zeroed result (no durations) as a result, not an abort: wall time / turns", async () => {
    const spy = vi.spyOn(providerMetrics, "record");
    // Start 100 s; events at 101 s and 105 s; zeroed result at 145 s.
    // result path = 45 s / 2 turns = 22.5 s · abort path would give 40 s
    let clock = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    mockOnYield.value = (i) => {
      clock = [101_000, 105_000, 145_000, 145_000][i];
    };
    mockMessages.value = [
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "step 1" }] },
      },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "step 2" }] },
      },
      {
        type: "result",
        subtype: "error_during_execution",
        errors: ["startup"],
        num_turns: 2,
      },
    ];

    try {
      await queryClaudeSdk({ prompt: "t", systemPrompt: "s", toolNames: [] });
    } finally {
      nowSpy.mockRestore();
    }

    expect(spy.mock.calls[0][1].latencyMs).toBe(22_500);
    spy.mockRestore();
  });
});

describe("SDK 0.3 migration (V8.5 Phase 1)", () => {
  // The breaker registry is shared module state — earlier spec blocks can
  // leave a breaker OPEN (same trap documented at the Dim-4 R2 block above).
  beforeEach(async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
  });

  it("structural refusal with zero prose → deterministic [refusal] BLOCKED text, never empty", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          stop_reason: "refusal",
          stop_details: { category: "cyber" },
          content: [],
        },
      },
      {
        type: "result",
        subtype: "error_during_execution",
        errors: ["refusal"],
      },
    ];
    const r = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "sys",
      toolNames: [],
    });
    expect(r.text).toContain("[refusal]");
    expect(r.text).toContain("category: cyber");
    expect(r.text).toContain("STATUS: BLOCKED");
  });

  it("a refused turn that ended success+is_error carries no errorClass (never an SDK last line)", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          stop_reason: "refusal",
          stop_details: { category: "cyber" },
          content: [],
        },
      },
      {
        type: "result",
        subtype: "success",
        is_error: true,
        result:
          "API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy",
        num_turns: 1,
      },
    ];
    const r = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "sys",
      toolNames: [],
    });
    expect(r.text).toContain("[refusal]");
    expect(r.errorClass).toBeUndefined();
  });

  it("a refused turn does NOT trip the circuit breaker (working provider, not an outage)", async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");

    for (let i = 0; i < 5; i++) {
      mockMessages.value = [
        {
          type: "assistant",
          message: { stop_reason: "refusal", content: [] },
        },
        {
          type: "result",
          subtype: "error_during_execution",
          errors: ["refusal"],
        },
      ];
      await queryClaudeSdk({
        prompt: "p",
        systemPrompt: "sys",
        toolNames: [],
      });
    }

    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("CLOSED");
  });

  it("a crash with zero content AFTER a refusal turn is still a provider failure (qa-audit W2)", async () => {
    // The refusal override must not mask a real outage that follows the
    // refused turn in the same query — subprocess death lands in the catch
    // block with no streamed text; that failure classification outranks
    // sawRefusal. (The analogous timeout precedence uses the real 15-min
    // timer and is documented in the source rather than simulated here.)
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");

    let lastText = "";
    for (let i = 0; i < 5; i++) {
      mockMessages.value = [
        {
          type: "assistant",
          message: { stop_reason: "refusal", content: [] },
        },
      ];
      mockThrowAfterYield.value = new Error(
        "Claude Code process exited with code 1",
      );
      const r = await queryClaudeSdk({
        prompt: "p",
        systemPrompt: "sys",
        toolNames: [],
      });
      lastText = r.text;
    }
    expect(lastText).toContain("query aborted");
    expect(lastText).not.toContain("[refusal]");

    // 5 crash-classified failures = threshold — had sawRefusal masked them,
    // the breaker would still be CLOSED.
    const breaker = circuitRegistry.get("claude-sdk");
    expect(breaker.getStatus().state).toBe("OPEN");
    circuitRegistry.reset();
  });

  it("refusal followed by real streamed text keeps the text (fallback-model retry succeeded)", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: { stop_reason: "refusal", content: [] },
      },
      {
        type: "system",
        subtype: "model_refusal_fallback",
      },
      {
        type: "assistant",
        message: {
          content: [{ type: "text", text: "Fallback model answered fine." }],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "Fallback model answered fine.",
        num_turns: 2,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.01,
        duration_ms: 100,
      },
    ];
    const r = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "sys",
      toolNames: [],
    });
    expect(r.text).toBe("Fallback model answered fine.");
    expect(r.text).not.toContain("[refusal]");
  });

  it("pins settingSources: [] — Jarvis must never load operator CLAUDE.md/rules (2026-07-12 leak)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as { settingSources?: string[] };
    expect(opts.settingSources).toEqual([]);
  });

  it("pins strictMcpConfig: true — Jarvis must never load operator MCP servers (2026-07-15 leak)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as {
      strictMcpConfig?: boolean;
    };
    expect(opts.strictMcpConfig).toBe(true);
  });

  it("pins the claude.ai skill/plugin sync opt-out — Jarvis must never load operator-synced skills or plugins (CLI 2.1.275+)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as {
      settings?: {
        syncClaudeAiSkills?: boolean;
        syncClaudeAiPlugins?: boolean;
      };
    };
    expect(opts.settings).toMatchObject({
      syncClaudeAiSkills: false,
      syncClaudeAiPlugins: false,
    });
  });

  it("pins autoMemoryEnabled: false — Jarvis must never read or write the operator's auto-memory MEMORY.md (2026-11-07 leak)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    // "0" is the dangerous inherit: the CLI reads any set non-truthy value as
    // "force auto-memory ON". The key must be set AFTER the process.env spread.
    const prior = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "0";
    try {
      await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    } finally {
      if (prior === undefined) delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY;
      else process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = prior;
    }
    const opts = lastQueryArgs.value?.options as {
      settingSources?: unknown[];
      settings?: Record<string, unknown>;
      env?: Record<string, string | undefined>;
    };
    // settingSources: [] does not cover auto-memory; only this key does.
    expect(opts.settingSources).toEqual([]);
    // Backstop the CLI checks first; set after the process.env spread so it wins.
    expect(opts.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe("1");
    expect(opts.settings?.autoMemoryEnabled).toBe(false);
    expect(opts.settings).toEqual({
      syncClaudeAiSkills: false,
      syncClaudeAiPlugins: false,
      autoMemoryEnabled: false,
    });
  });

  it("names how the inline settings reach the CLI: settingsDelivery is argv", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as { settingsDelivery?: string };
    expect(opts.settingsDelivery).toBe("argv");
  });

  it("the model-SDK child env never carries the agent's GitHub token (only GitHub children get it)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    vi.stubEnv("JARVIS_GH_TOKEN", "canary-gh-token");
    try {
      await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    } finally {
      vi.unstubAllEnvs();
    }
    const opts = lastQueryArgs.value?.options as {
      env?: Record<string, string | undefined>;
    };
    expect(opts.env?.JARVIS_GH_TOKEN).toBeUndefined();
    expect(Object.values(opts.env ?? {})).not.toContain("canary-gh-token");
  });

  it("pins alwaysLoad: true on the jarvis MCP server (0.3.x defers tools behind tool search)", async () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as {
      mcpServers: { jarvis: { config: { alwaysLoad?: boolean } } };
    };
    expect(opts.mcpServers.jarvis.config.alwaysLoad).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Effort wiring (V8.5 Phase 2.3) — queryClaudeSdk's effort option. Contract:
// effort passes through verbatim when set, and the key is ABSENT (not
// undefined/null) when it, the benchmark override and SONNET_EFFORT are all
// unset, so the SDK's own default applies.
// ---------------------------------------------------------------------------

describe("effort wiring (V8.5 Phase 2.3)", () => {
  beforeEach(async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
  });

  const successResult = () => [
    {
      type: "result",
      subtype: "success",
      result: "ok",
      num_turns: 1,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  ];

  it("queryClaudeSdk forwards effort to SDK options when provided", async () => {
    mockMessages.value = successResult();
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "sys",
      toolNames: [],
      effort: "medium",
    });
    const opts = lastQueryArgs.value?.options as { effort?: string };
    expect(opts.effort).toBe("medium");
  });

  it("queryClaudeSdk omits the effort key entirely when unset (SDK default applies)", async () => {
    const prior = process.env.SONNET_EFFORT;
    delete process.env.SONNET_EFFORT;
    try {
      mockMessages.value = successResult();
      await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
      const opts = lastQueryArgs.value?.options as Record<string, unknown>;
      expect("effort" in opts).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.SONNET_EFFORT;
      else process.env.SONNET_EFFORT = prior;
    }
  });

  // Opus-tier benchmark seam (2026-09-15): production shape is pinned here so
  // the override's default branch can never drift.
  it("queryClaudeSdk sends thinking adaptive by default (benchmark override unset)", async () => {
    mockMessages.value = successResult();
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as { thinking?: unknown };
    expect(opts.thinking).toEqual({ type: "adaptive" });
  });

  it("benchmark override routes thinking/effort into SDK options and taps the result; reset restores defaults", async () => {
    const prior = process.env.SONNET_EFFORT;
    delete process.env.SONNET_EFFORT;
    try {
      const { setOpusTierBenchmarkOverride } = await import("./claude-sdk.js");
      const tapped: unknown[] = [];
      setOpusTierBenchmarkOverride({
        thinking: { type: "disabled" },
        effort: "medium",
        tap: (r) => tapped.push(r),
      });
      try {
        mockMessages.value = successResult();
        const result = await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
        const opts = lastQueryArgs.value?.options as { thinking?: unknown; effort?: string };
        expect(opts.thinking).toEqual({ type: "disabled" });
        expect(opts.effort).toBe("medium");
        expect(tapped).toEqual([result]);
        // caller-supplied effort still wins over the override
        mockMessages.value = successResult();
        await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [], effort: "low" });
        expect((lastQueryArgs.value?.options as { effort?: string }).effort).toBe("low");
      } finally {
        setOpusTierBenchmarkOverride(undefined);
      }
      mockMessages.value = successResult();
      await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
      const opts = lastQueryArgs.value?.options as Record<string, unknown>;
      expect(opts.thinking).toEqual({ type: "adaptive" });
      expect("effort" in opts).toBe(false);
      expect(tapped).toHaveLength(2); // both override-time calls tapped; the post-reset call did not
    } finally {
      if (prior === undefined) delete process.env.SONNET_EFFORT;
      else process.env.SONNET_EFFORT = prior;
    }
  });

  it("queryClaudeSdkAsInferWithTools threads options.effort through to the SDK", async () => {
    mockMessages.value = successResult();
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      { effort: "low" },
    );
    const opts = lastQueryArgs.value?.options as { effort?: string };
    expect(opts.effort).toBe("low");
  });
});

describe("dominantModel attribution (2026-07-13 Phase 3.1)", () => {
  const usage = (costUSD: number, tokens = 0) => ({
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD,
    contextWindow: 200000,
    maxOutputTokens: 8192,
  });

  it("returns undefined for an empty map", () => {
    expect(dominantModel({})).toBeUndefined();
  });

  it("returns the single entry when only one model was invoked (0.2.x shape)", () => {
    expect(dominantModel({ [SONNET_MODEL_ID]: usage(0.42) })).toBe(
      SONNET_MODEL_ID,
    );
  });

  it("picks the higher-cost model even when the aux model is listed first (0.3.x binary shape)", () => {
    // Key order is Haiku-first — exactly the misattribution observed in
    // cost_ledger from the 07-12 SDK cutover.
    expect(
      dominantModel({
        [HAIKU_MODEL_ID]: usage(0.03),
        [SONNET_MODEL_ID]: usage(0.55),
      }),
    ).toBe(SONNET_MODEL_ID);
  });

  it("breaks cost ties (e.g. Max-plan 0-cost reporting) by total token volume", () => {
    expect(
      dominantModel({
        [HAIKU_MODEL_ID]: usage(0, 1200),
        [SONNET_MODEL_ID]: usage(0, 480000),
      }),
    ).toBe(SONNET_MODEL_ID);
  });

  it("counts cache tokens toward the volume tiebreak", () => {
    const sonnet = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 900000,
      cacheCreationInputTokens: 60000,
      webSearchRequests: 0,
      costUSD: 0,
      contextWindow: 200000,
      maxOutputTokens: 8192,
    };
    expect(
      dominantModel({
        [HAIKU_MODEL_ID]: usage(0, 5000),
        [SONNET_MODEL_ID]: sonnet,
      }),
    ).toBe(SONNET_MODEL_ID);
  });
});

describe("taskBudget pacing flag (V8.5 Phase 3.4)", () => {
  const successResult = {
    type: "result",
    subtype: "success",
    result: "ok",
    num_turns: 1,
    usage: { input_tokens: 5, output_tokens: 2 },
  };

  afterEach(() => {
    delete process.env.TASK_BUDGET_PACING_ENABLED;
  });

  it("maps tokenBudget to SDK taskBudget when TASK_BUDGET_PACING_ENABLED=true", async () => {
    process.env.TASK_BUDGET_PACING_ENABLED = "true";
    mockMessages.value = [successResult];
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      { tokenBudget: 120000 },
    );
    const opts = lastQueryArgs.value?.options as {
      taskBudget?: { total: number };
    };
    expect(opts.taskBudget).toEqual({ total: 120000 });
  });

  it("omits taskBudget entirely when the flag is unset (dormant default)", async () => {
    mockMessages.value = [successResult];
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      { tokenBudget: 120000 },
    );
    const opts = lastQueryArgs.value?.options as Record<string, unknown>;
    expect("taskBudget" in opts).toBe(false);
  });

  it("omits taskBudget when the flag is on but no tokenBudget was passed", async () => {
    process.env.TASK_BUDGET_PACING_ENABLED = "true";
    mockMessages.value = [successResult];
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      {},
    );
    const opts = lastQueryArgs.value?.options as Record<string, unknown>;
    expect("taskBudget" in opts).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// V8.5 Phase 3.3 — cost-ledger seam metering + budget enforcement
// ---------------------------------------------------------------------------

const SEAM_SUCCESS_RESULT = {
  type: "result",
  subtype: "success",
  result: "done\n\nSTATUS: DONE",
  num_turns: 1,
  usage: {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 10,
  },
  total_cost_usd: 0.0042,
  duration_ms: 500,
};

describe("cost-ledger seam metering (V8.5 Phase 3.3)", () => {
  it("records every call as sdk:unattributed by default (fail-toward-metered)", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });

    expect(recordCostMock).toHaveBeenCalledTimes(1);
    const rec = recordCostMock.mock.calls[0][0];
    expect(rec.agentType).toBe("sdk:unattributed");
    expect(rec.taskId).toBe("sdk:unattributed");
    expect(rec.runId).toMatch(/^sdk-/);
    // promptTokens = input + cache_creation + cache_read (Messages API spec)
    expect(rec.promptTokens).toBe(150);
    expect(rec.completionTokens).toBe(20);
    expect(rec.cacheReadTokens).toBe(40);
    expect(rec.cacheCreationTokens).toBe(10);
    // Terminal result fired → SDK cost is authoritative, passed verbatim.
    expect(rec.costUsdOverride).toBe(0.0042);
  });

  it("skips recording when the caller opts out (costLedger: false)", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      costLedger: false,
    });
    expect(recordCostMock).not.toHaveBeenCalled();
  });

  it("uses caller attribution; taskId falls back to agentType", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      costLedger: { agentType: "chat:fast-path" },
    });
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      costLedger: { agentType: "audit:critic", taskId: "task-9" },
    });

    expect(recordCostMock).toHaveBeenCalledTimes(2);
    expect(recordCostMock.mock.calls[0][0].agentType).toBe("chat:fast-path");
    expect(recordCostMock.mock.calls[0][0].taskId).toBe("chat:fast-path");
    expect(recordCostMock.mock.calls[1][0].agentType).toBe("audit:critic");
    expect(recordCostMock.mock.calls[1][0].taskId).toBe("task-9");
  });

  it("does not write a ledger row when nothing ran (no result, zero tokens)", async () => {
    mockMessages.value = []; // stream ends with no terminal result
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
    expect(recordCostMock).not.toHaveBeenCalled();
  });

  it("a ledger write failure never fails the inference call", async () => {
    recordCostMock.mockImplementation(() => {
      throw new Error("SQLITE_CANTOPEN: no db in this process");
    });
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    const result = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
    });
    expect(result.text).toContain("done");
  });

  describe("write-failure counter", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("every ledger write failure is counted as a cost_sdk write failure", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const sdkFailures = async (): Promise<number> => {
        const metric = promClient.register.getSingleMetric("mc_write_failures_total");
        if (!metric) return 0;
        const { values } = await metric.get();
        return values.find((v) => v.labels.site === "cost_sdk")?.value ?? 0;
      };
      recordCostMock.mockImplementation(() => {
        throw new Error("SQLITE_CANTOPEN: no db in this process");
      });
      const before = await sdkFailures();
      mockMessages.value = [SEAM_SUCCESS_RESULT];
      const first = await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
      mockMessages.value = [SEAM_SUCCESS_RESULT];
      await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
      expect(first.text).toContain("done");
      expect(await sdkFailures()).toBe(before + 2);
    });
  });

  it("threads costLedger through queryClaudeSdkAsInfer", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdkAsInfer([{ role: "user", content: "hola" }], {
      costLedger: false,
    });
    expect(recordCostMock).not.toHaveBeenCalled();
  });

  it("threads costLedger through queryClaudeSdkAsInferWithTools", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "hola" }],
      [],
      async () => "",
      { costLedger: { agentType: "v82:critic" } },
    );
    expect(recordCostMock).toHaveBeenCalledTimes(1);
    expect(recordCostMock.mock.calls[0][0].agentType).toBe("v82:critic");
  });
});

describe("SDK cost basis surfacing (queue 2026-10-07 item 5)", () => {
  const mu = (costUSD: number, extra: Record<string, unknown> = {}) => ({
    inputTokens: 100,
    outputTokens: 20,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD,
    contextWindow: 200000,
    maxOutputTokens: 8192,
    ...extra,
  });
  const completedLine = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.startsWith("[claude-sdk] Completed:"));

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("success: dominant model's costBasis + thinkingTokens reach the log line and the ledger row", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockMessages.value = [
      {
        ...SEAM_SUCCESS_RESULT,
        stop_reason: "end_turn",
        // Aux model listed first with a different basis: the dominant
        // (higher-cost) entry's basis is the one surfaced.
        modelUsage: {
          [HAIKU_MODEL_ID]: mu(0.0001, { costBasis: "unknown" }),
          [SONNET_MODEL_ID]: mu(0.004, {
            costBasis: "list",
            thinkingTokens: 12,
          }),
        },
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });

    const line = completedLine(logSpy);
    expect(line).toContain(" basis=list thinking=12");
    expect(line).toContain(" thinking=12 stop=end_turn");
    expect(recordCostMock).toHaveBeenCalledTimes(1);
    expect(recordCostMock.mock.calls[0][0].costBasis).toBe("list");
  });

  it("error subtype: costBasis is read from the error result's modelUsage too", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockMessages.value = [
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["Reached maximum number of turns (2)"],
        num_turns: 2,
        usage: { input_tokens: 100, output_tokens: 20 },
        modelUsage: { [OPUS_MODEL_ID]: mu(0.02, { costBasis: "managed" }) },
        total_cost_usd: 0.02,
        duration_ms: 900,
      },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });

    expect(completedLine(logSpy)).toContain(" basis=managed");
    expect(recordCostMock.mock.calls[0][0].costBasis).toBe("managed");
  });

  it("absent field: no basis=/thinking= text and no costBasis key — never a fabricated 'unknown'", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockMessages.value = [
      { ...SEAM_SUCCESS_RESULT, modelUsage: { [SONNET_MODEL_ID]: mu(0.004) } },
    ];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });

    const line = completedLine(logSpy);
    expect(line).toBeDefined();
    expect(line).not.toContain("basis=");
    expect(line).not.toContain("thinking=");
    expect("costBasis" in recordCostMock.mock.calls[0][0]).toBe(false);
  });
});

describe("budget enforcement gate (V8.5 Phase 3.3)", () => {
  it("is dormant by default — no headroom read, no maxBudgetUsd", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
    expect(remainingBudgetMock).not.toHaveBeenCalled();
    const options = lastQueryArgs.value?.options as { maxBudgetUsd?: number };
    expect(options.maxBudgetUsd).toBeUndefined();
  });

  it("budgetEnabled alone does not enforce (soft-cap posture preserved)", async () => {
    budgetFlags.enabled = true;
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
    expect(remainingBudgetMock).not.toHaveBeenCalled();
  });

  it("armed: forwards remaining headroom as SDK maxBudgetUsd (loop-cut tooth)", async () => {
    budgetFlags.enabled = true;
    budgetFlags.enforce = true;
    remainingBudgetMock.mockReturnValue(5.5);
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
    const options = lastQueryArgs.value?.options as { maxBudgetUsd?: number };
    expect(options.maxBudgetUsd).toBe(5.5);
  });

  it("armed + exhausted: refuses BEFORE the SDK spawns, zero spend", async () => {
    budgetFlags.enabled = true;
    budgetFlags.enforce = true;
    remainingBudgetMock.mockReturnValue(0);
    await expect(
      queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] }),
    ).rejects.toThrow(BudgetExhaustedError);
    expect(lastQueryArgs.value).toBeNull(); // never reached query()
    expect(recordCostMock).not.toHaveBeenCalled();
  });

  it("armed + breached (negative headroom): refuses identically", async () => {
    budgetFlags.enabled = true;
    budgetFlags.enforce = true;
    remainingBudgetMock.mockReturnValue(-0.25);
    await expect(
      queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] }),
    ).rejects.toThrow(/budget_exhausted/);
  });

  it("fails OPEN when the headroom read itself errors (availability over budget)", async () => {
    budgetFlags.enabled = true;
    budgetFlags.enforce = true;
    remainingBudgetMock.mockImplementation(() => {
      throw new Error("db locked");
    });
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    const result = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
    });
    expect(result.text).toContain("done");
    const options = lastQueryArgs.value?.options as { maxBudgetUsd?: number };
    expect(options.maxBudgetUsd).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// V8.5 Phase 3.2 — first-party SDK tool search (flag-gated, dormant default)
// ---------------------------------------------------------------------------

import type { Tool } from "../tools/types.js";

function fakeTool(overrides: Partial<Tool> & { name: string }): Tool {
  return {
    definition: {
      type: "function",
      function: {
        name: overrides.name,
        description: `desc for ${overrides.name}`,
        parameters: { type: "object", properties: {} },
      },
    },
    execute: async () => "",
    ...overrides,
  } as unknown as Tool;
}

describe("tool search (V8.5 Phase 3.2)", () => {
  it("is DORMANT by default: server alwaysLoad pinned true, no subprocess flag", async () => {
    expect(toolSearchEnabled()).toBe(false);
    const server = buildMcpServer([]) as unknown as {
      config: { alwaysLoad?: boolean };
    };
    expect(server.config.alwaysLoad).toBe(true);

    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
    const env = (
      lastQueryArgs.value?.options as { env: Record<string, string> }
    ).env;
    expect(env.ENABLE_TOOL_SEARCH).toBeUndefined();
  });

  it("armed: server pin drops and the subprocess env carries ENABLE_TOOL_SEARCH", async () => {
    process.env.TOOL_SEARCH_ENABLED = "true";
    const server = buildMcpServer([]) as unknown as {
      config: { alwaysLoad?: boolean };
    };
    expect(server.config.alwaysLoad).toBe(false);

    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: [] });
    const env = (
      lastQueryArgs.value?.options as { env: Record<string, string> }
    ).env;
    expect(env.ENABLE_TOOL_SEARCH).toBe("true");
  });

  it("armed: admits the built-in ToolSearchTool (tools + allowedTools) — the CLI's mode decision requires it", async () => {
    process.env.TOOL_SEARCH_ENABLED = "true";
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: ["x"] });
    const options = lastQueryArgs.value?.options as {
      tools: string[];
      allowedTools: string[];
    };
    expect(options.tools).toEqual(["ToolSearch"]);
    expect(options.allowedTools).toContain("ToolSearch");
  });

  it("dormant: built-in tools stay fully disabled (tools: [])", async () => {
    mockMessages.value = [SEAM_SUCCESS_RESULT];
    await queryClaudeSdk({ prompt: "p", systemPrompt: "s", toolNames: ["x"] });
    const options = lastQueryArgs.value?.options as {
      tools: string[];
      allowedTools: string[];
    };
    expect(options.tools).toEqual([]);
    expect(options.allowedTools).not.toContain("ToolSearch");
  });

  it("bakes per-tool alwaysLoad from the registry deferred annotation", () => {
    const core = wrapToolCached(fakeTool({ name: "core_tool" })) as unknown as {
      alwaysLoad?: boolean;
    };
    const tail = wrapToolCached(
      fakeTool({ name: "tail_tool", deferred: true }),
    ) as unknown as { alwaysLoad?: boolean };
    expect(core.alwaysLoad).toBe(true);
    expect(tail.alwaysLoad).toBe(false);
  });

  it("maps triggerPhrases to the search hint", () => {
    const wrapped = wrapToolCached(
      fakeTool({
        name: "hinted_tool",
        deferred: true,
        triggerPhrases: ["manda un correo", "send email"],
      }),
    ) as unknown as { searchHint?: string };
    expect(wrapped.searchHint).toBe("manda un correo, send email");

    const bare = wrapToolCached(fakeTool({ name: "bare_tool" })) as unknown as {
      searchHint?: string;
    };
    expect(bare.searchHint).toBeUndefined();
  });

  it("forces inline extraTools always-loaded regardless of the flag (probe stubs must never defer)", () => {
    process.env.TOOL_SEARCH_ENABLED = "true";
    const inline = {
      name: "submit_verdict",
      description: "d",
      inputSchema: {},
      handler: async () => ({ content: [] }),
    };
    const server = buildMcpServer([], [inline as never]) as unknown as {
      config: { tools: Array<{ _meta?: Record<string, unknown> }> };
    };
    expect(server.config.tools[0]._meta?.["anthropic/alwaysLoad"]).toBe(true);
  });

  const serverLoadFlag = (load?: { loadToolsUpFront?: boolean }): unknown =>
    (
      (load === undefined
        ? buildMcpServer([])
        : buildMcpServer([], [], load)) as unknown as {
        config: { alwaysLoad?: boolean };
      }
    ).config.alwaysLoad;

  it("tool search off: the server load flag is true whether loadToolsUpFront is absent, false or true", () => {
    expect(toolSearchEnabled()).toBe(false);
    expect(serverLoadFlag()).toBe(true);
    expect(serverLoadFlag({})).toBe(true);
    expect(serverLoadFlag({ loadToolsUpFront: false })).toBe(true);
    expect(serverLoadFlag({ loadToolsUpFront: true })).toBe(true);
  });

  it("tool search on: the server load flag is false with loadToolsUpFront absent or false, and true with it true", () => {
    process.env.TOOL_SEARCH_ENABLED = "true";
    expect(serverLoadFlag()).toBe(false);
    expect(serverLoadFlag({})).toBe(false);
    expect(serverLoadFlag({ loadToolsUpFront: false })).toBe(false);
    expect(serverLoadFlag({ loadToolsUpFront: true })).toBe(true);
  });

  it("queryClaudeSdk hands loadToolsUpFront to the server it registers", async () => {
    process.env.TOOL_SEARCH_ENABLED = "true";
    const sentFlag = async (loadToolsUpFront?: boolean): Promise<unknown> => {
      mockMessages.value = [SEAM_SUCCESS_RESULT];
      await queryClaudeSdk({
        prompt: "p",
        systemPrompt: "s",
        toolNames: ["x"],
        ...(loadToolsUpFront !== undefined && { loadToolsUpFront }),
      });
      return (
        lastQueryArgs.value?.options as {
          mcpServers: { jarvis: { config: { alwaysLoad?: boolean } } };
        }
      ).mcpServers.jarvis.config.alwaysLoad;
    };
    expect(await sentFlag(true)).toBe(true);
    expect(await sentFlag(false)).toBe(false);
    expect(await sentFlag()).toBe(false);
  });
});

describe("queryClaudeSdk task-trace emission (V8.5 Phase 6)", () => {
  const twoTurnFixture = (): MockMessage[] => [
    {
      type: "assistant",
      message: {
        usage: { input_tokens: 100, output_tokens: 20 },
        content: [
          {
            type: "tool_use",
            name: "mcp__jarvis__web_search",
            input: { query: "q" },
          },
          {
            type: "tool_use",
            name: "mcp__jarvis__jarvis_file_read",
            input: { path: "p" },
          },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        usage: {
          input_tokens: 50,
          output_tokens: 80,
          cache_read_input_tokens: 900,
        },
        content: [{ type: "text", text: "done" }],
      },
    },
    {
      type: "result",
      subtype: "success",
      result: "done",
      num_turns: 2,
      usage: { input_tokens: 150, output_tokens: 100 },
      total_cost_usd: 0.01,
      duration_ms: 500,
    },
  ];

  it("emits tool.called per tool_use and turn.completed per assistant turn when trace is set", async () => {
    mockMessages.value = twoTurnFixture();

    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-42", runId: "run-7" },
    });

    const calls = emitTraceMock.mock.calls.map((c) => c[0]);
    expect(calls.map((e) => e.name)).toEqual([
      "tool.called",
      "tool.called",
      "turn.completed",
      "turn.completed",
      "inference.completed",
    ]);
    // Bare tool names (mcp__jarvis__ prefix stripped), correct round.
    expect(calls[0]).toMatchObject({
      taskId: "task-42",
      runId: "run-7",
      tool: "web_search",
      round: 1,
    });
    expect(calls[1]).toMatchObject({ tool: "jarvis_file_read", round: 1 });
    expect(calls[0].attrs).toEqual({ arg_keys: ["query"] });
    expect(calls[1].attrs).toEqual({ arg_keys: ["path"] });
    // arg_keys belong to tool.called rows only, never to turn.completed.
    expect(calls[2].attrs?.arg_keys).toBeUndefined();
    expect(calls[3].attrs?.arg_keys).toBeUndefined();
    // Turn tokens are per-turn (incl. cache read), not cumulative.
    expect(calls[2]).toMatchObject({ round: 1, tokensIn: 100, tokensOut: 20 });
    expect(calls[3]).toMatchObject({
      round: 2,
      tokensIn: 950,
      tokensOut: 80,
    });
    expect(typeof calls[2].latencyMs).toBe("number");
  });

  it("emits NOTHING when trace is unset (non-task callers)", async () => {
    mockMessages.value = twoTurnFixture();
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
    });
    expect(emitTraceMock).not.toHaveBeenCalled();
  });

  // PF5 (2026-12-21): one inference.completed row per traced run, carrying
  // the model time without tools and the model-call count.
  const runRow = async (messages: MockMessage[]) => {
    mockMessages.value = messages;
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-pf5", runId: "run-pf5" },
    });
    const calls = emitTraceMock.mock.calls.map((c) => c[0]);
    expect(
      calls.filter((e) => e.name === "inference.completed"),
    ).toHaveLength(1);
    return calls[calls.length - 1];
  };
  const textTurn = (text: string): MockMessage => ({
    type: "assistant",
    message: {
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text }],
    },
  });

  it("inference.completed is the last row and carries the API time, model calls and run time", async () => {
    const row = await runRow([
      textTurn("a"),
      {
        type: "result",
        subtype: "success",
        result: "a",
        num_turns: 2,
        usage: { input_tokens: 1, output_tokens: 1 },
        duration_ms: 500,
        duration_api_ms: 321,
      },
    ]);
    expect(row).toMatchObject({
      name: "inference.completed",
      taskId: "task-pf5",
      runId: "run-pf5",
      latencyMs: 321,
    });
    expect(row.attrs).toEqual({
      model_calls: 2,
      run_ms: 500,
      terminal: true,
      result_subtype: "success",
    });
  });

  it("inference.completed leaves latencyMs out when the result has no duration_api_ms (never 0)", async () => {
    const row = await runRow([
      textTurn("a"),
      {
        type: "result",
        subtype: "success",
        result: "a",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
        duration_ms: 400,
      },
    ]);
    expect(row.name).toBe("inference.completed");
    expect(row).not.toHaveProperty("latencyMs");
    expect(row.attrs).toEqual({
      model_calls: 1,
      run_ms: 400,
      terminal: true,
      result_subtype: "success",
    });
  });

  it("inference.completed carries the durations of an error-subtype result", async () => {
    const row = await runRow([
      textTurn("partial"),
      {
        type: "result",
        subtype: "error_max_turns",
        errors: ["turn limit"],
        num_turns: 3,
        usage: { input_tokens: 1, output_tokens: 1 },
        duration_ms: 900,
        duration_api_ms: 654,
      },
    ]);
    expect(row.name).toBe("inference.completed");
    expect(row.latencyMs).toBe(654);
    expect(row.attrs).toEqual({
      model_calls: 3,
      run_ms: 900,
      terminal: true,
      result_subtype: "error_max_turns",
    });
  });

  it("inference.completed without a terminal result: terminal false, no times, model_calls = assistant messages seen", async () => {
    const row = await runRow([textTurn("a"), textTurn("b"), textTurn("c")]);
    expect(row.name).toBe("inference.completed");
    expect(row).not.toHaveProperty("latencyMs");
    expect(row.attrs).toEqual({ model_calls: 3, terminal: false });
    expect(row.attrs).not.toHaveProperty("run_ms");
  });

  it("inference.completed on a terminal result reporting num_turns 0: terminal true, times kept, model_calls = assistant messages seen", async () => {
    const row = await runRow([
      textTurn("a"),
      textTurn("b"),
      {
        type: "result",
        subtype: "success",
        result: "ab",
        num_turns: 0,
        usage: { input_tokens: 1, output_tokens: 1 },
        duration_ms: 80,
        duration_api_ms: 50,
      },
    ]);
    expect(row.name).toBe("inference.completed");
    expect(row.latencyMs).toBe(50);
    expect(row.attrs).toEqual({
      model_calls: 2,
      run_ms: 80,
      terminal: true,
      result_subtype: "success",
    });
  });

  it("inference.completed is still written when the stream throws after yielding: terminal false, no times", async () => {
    mockThrowAfterYield.value = new Error("AbortError: signal aborted");
    const row = await runRow([textTurn("a"), textTurn("b")]);
    expect(row.name).toBe("inference.completed");
    expect(row).not.toHaveProperty("latencyMs");
    expect(row.attrs).toEqual({ model_calls: 2, terminal: false });
    expect(row.attrs).not.toHaveProperty("run_ms");
  });

  // STP1 (2026-12-22): the row and the completion line record how the run's
  // final reply stopped. Measurement only.
  const stopResult = (extra: Record<string, unknown> = {}): MockMessage => ({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "a",
    stop_reason: null,
    num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
    duration_ms: 500,
    duration_api_ms: 321,
    ...extra,
  });
  const OLD_ATTRS = { model_calls: 1, run_ms: 500, terminal: true };
  const STOP_KEYS = [
    "stop_kind",
    "terminal_reason",
    "result_subtype",
    "refusal_notice",
  ];

  it("inference.completed records the stop kind and subtype of a success result", async () => {
    const row = await runRow([
      textTurn("a"),
      stopResult({ stop_reason: "max_tokens" }),
    ]);
    expect(row.attrs).toEqual({
      ...OLD_ATTRS,
      stop_kind: "max_tokens",
      result_subtype: "success",
    });
  });

  it("inference.completed leaves out a null stop kind and a missing terminal reason", async () => {
    const row = await runRow([textTurn("a"), stopResult()]);
    expect(Object.keys(row.attrs)).toEqual([
      "model_calls",
      "run_ms",
      "terminal",
      "result_subtype",
    ]);
    expect(row.attrs).toEqual({ ...OLD_ATTRS, result_subtype: "success" });
  });

  it("inference.completed records the stop kind and subtype of an error result", async () => {
    const row = await runRow([
      textTurn("partial"),
      stopResult({
        subtype: "error_max_turns",
        is_error: true,
        result: undefined,
        errors: ["turn limit"],
        stop_reason: "tool_use",
        terminal_reason: "max_turns",
      }),
    ]);
    expect(row.attrs).toEqual({
      ...OLD_ATTRS,
      stop_kind: "tool_use",
      terminal_reason: "max_turns",
      result_subtype: "error_max_turns",
    });
  });

  it("inference.completed records the terminal reason of a success result", async () => {
    const row = await runRow([
      textTurn("a"),
      stopResult({ terminal_reason: "completed" }),
    ]);
    expect(row.attrs).toEqual({
      ...OLD_ATTRS,
      terminal_reason: "completed",
      result_subtype: "success",
    });
  });

  it.each([
    [["model_refusal_no_fallback"], "no_fallback"],
    [["model_refusal_fallback"], "fallback"],
    [["model_refusal_fallback", "model_refusal_no_fallback"], "no_fallback"],
    [["model_refusal_no_fallback", "model_refusal_fallback"], "no_fallback"],
  ])(
    "inference.completed records the refusal notice: %j → %s",
    async (subtypes, notice) => {
      const row = await runRow([
        ...subtypes.map((subtype) => ({ type: "system", subtype })),
        textTurn("a"),
        stopResult(),
      ]);
      expect(row.attrs).toEqual({
        ...OLD_ATTRS,
        result_subtype: "success",
        refusal_notice: notice,
      });
    },
  );

  it("inference.completed without a terminal result has none of the stop keys", async () => {
    const row = await runRow([textTurn("a")]);
    for (const key of STOP_KEYS) expect(row.attrs).not.toHaveProperty(key);
  });

  it("a stop kind changes the completion line only by its stop= part, and the returned result not at all", async () => {
    const run = async (extra: Record<string, unknown>) => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      mockMessages.value = [textTurn("a"), stopResult(extra)];
      const result = await queryClaudeSdk({
        prompt: "test",
        systemPrompt: "sys",
        toolNames: [],
      });
      const line = logSpy.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.startsWith("[claude-sdk] Completed:"));
      logSpy.mockRestore();
      return { result, line };
    };
    const plain = await run({});
    const cut = await run({ stop_reason: "max_tokens" });
    expect(plain.line).toBeDefined();
    expect(plain.line).not.toContain(" stop=");
    expect(cut.line).toBe(`${plain.line} stop=max_tokens`);
    expect(plain.result.text).toBe("a");
    // Text, turns, cost, model, error class: the whole result.
    expect(cut.result).toEqual(plain.result);
  });

  it("a stop reason that is a sentence is recorded as other, in the row and on the completion line", async () => {
    const sentence = "The model stopped because of Something";
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const row = await runRow([
      textTurn("a"),
      stopResult({ stop_reason: sentence }),
    ]);
    const line = logSpy.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.startsWith("[claude-sdk] Completed:"));
    logSpy.mockRestore();
    expect(row.attrs).toEqual({
      ...OLD_ATTRS,
      stop_kind: "other",
      result_subtype: "success",
    });
    expect(line).toContain(" stop=other");
    expect(line).not.toContain(sentence);
  });

  it("a 41-character lowercase stop reason is recorded as other", async () => {
    const row = await runRow([
      textTurn("a"),
      stopResult({ stop_reason: "a".repeat(41) }),
    ]);
    expect(row.attrs.stop_kind).toBe("other");
  });

  it("a second terminal result without a stop kind or terminal reason clears the first one's", async () => {
    const row = await runRow([
      textTurn("a"),
      stopResult({ stop_reason: "max_tokens", terminal_reason: "completed" }),
      stopResult(),
    ]);
    expect(row.attrs).not.toHaveProperty("stop_kind");
    expect(row.attrs).not.toHaveProperty("terminal_reason");
    expect(row.attrs.result_subtype).toBe("success");
  });

  // Queue 3p readout 2026-10-23: Prometheus goal legs reach the SDK through
  // queryClaudeSdkAsInferWithTools, which dropped `trace`.
  it("queryClaudeSdkAsInferWithTools forwards trace: tool.called rows carry the task and run", async () => {
    mockMessages.value = twoTurnFixture();
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "goal" }],
      [],
      async () => "unused",
      { trace: { taskId: "task-p", runId: "run-p" } },
    );
    const calls = emitTraceMock.mock.calls.map((c) => c[0]);
    expect(
      calls.filter((e) => e.name === "tool.called").map((e) => e.tool),
    ).toEqual(["web_search", "jarvis_file_read"]);
    for (const e of calls) {
      expect(e).toMatchObject({ taskId: "task-p", runId: "run-p" });
    }
  });

  // Queue 4ah-c (ruling 2026-10-23): tool.called rows carry the KEY NAMES of
  // the tool_use input, never the values.
  const toolUseTurn = (blocks: Record<string, unknown>[]): MockMessage[] => [
    {
      type: "assistant",
      message: {
        usage: { input_tokens: 1, output_tokens: 1 },
        content: blocks.map((b) => ({ type: "tool_use", ...b })),
      },
    },
    {
      type: "result",
      subtype: "success",
      result: "ok",
      num_turns: 1,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  ];
  const toolCalledEvents = async (blocks: Record<string, unknown>[]) => {
    mockMessages.value = toolUseTurn(blocks);
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-ak" },
    });
    return emitTraceMock.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "tool.called");
  };

  it("tool.called attrs carry the input's key names in order, never its values", async () => {
    const [ev] = await toolCalledEvents([
      {
        name: "mcp__jarvis__web_read",
        input: {
          url: "https://example.com/zz-private-path",
          selector: "#zz-secret",
          opts: { token: "zz-nested" },
        },
      },
    ]);
    expect(ev.tool).toBe("web_read");
    expect(ev.attrs).toEqual({ arg_keys: ["url", "selector", "opts"] });
    const json = JSON.stringify(ev.attrs);
    expect(json).not.toContain("example.com");
    expect(json).not.toContain("zz-secret");
    expect(json).not.toContain("zz-private-path");
    expect(json).not.toContain("zz-nested");
    expect(json).not.toContain("token");
  });

  it("tool.called with an empty input object carries arg_keys: []", async () => {
    const [ev] = await toolCalledEvents([
      { name: "mcp__jarvis__web_search", input: {} },
    ]);
    expect(ev.attrs).toEqual({ arg_keys: [] });
  });

  it("tool.called with missing / non-object input carries no attrs", async () => {
    const evs = await toolCalledEvents([
      { name: "mcp__jarvis__a" },
      { name: "mcp__jarvis__b", input: null },
      { name: "mcp__jarvis__c", input: "zz-string-input" },
      { name: "mcp__jarvis__d", input: 7 },
      { name: "mcp__jarvis__e", input: ["zz-array-item"] },
    ]);
    expect(evs.map((e) => e.tool)).toEqual(["a", "b", "c", "d", "e"]);
    for (const ev of evs) expect(ev).not.toHaveProperty("attrs");
  });

  it("tool.called lists only the input's own keys, never inherited ones", async () => {
    const input = Object.create({ zz_inherited: 1 }) as Record<string, unknown>;
    input.own = 2;
    const [ev] = await toolCalledEvents([{ name: "mcp__jarvis__x", input }]);
    expect(ev.attrs).toEqual({ arg_keys: ["own"] });
  });

  it("tool.called caps arg_keys at 32 and flags arg_keys_truncated", async () => {
    const input = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`k${i}`, `zz-v${i}`]),
    );
    const [ev] = await toolCalledEvents([{ name: "mcp__jarvis__x", input }]);
    expect(ev.attrs.arg_keys).toEqual(
      Array.from({ length: 32 }, (_, i) => `k${i}`),
    );
    expect(ev.attrs.arg_keys_truncated).toBe(true);
    expect(Object.keys(ev.attrs).sort()).toEqual([
      "arg_keys",
      "arg_keys_truncated",
    ]);
  });

  it("tool.called with exactly 32 keys keeps all and sets no truncated flag", async () => {
    const input = Object.fromEntries(
      Array.from({ length: 32 }, (_, i) => [`k${i}`, i]),
    );
    const [ev] = await toolCalledEvents([{ name: "mcp__jarvis__x", input }]);
    expect(ev.attrs.arg_keys).toHaveLength(32);
    expect(ev.attrs).not.toHaveProperty("arg_keys_truncated");
  });

  it("tool.called cuts each key to 48 chars", async () => {
    const longKey = "q".repeat(100);
    const [ev] = await toolCalledEvents([
      { name: "mcp__jarvis__x", input: { [longKey]: 1, short: 2 } },
    ]);
    expect(ev.attrs).toEqual({ arg_keys: ["q".repeat(48), "short"] });
  });

  // Queue 4ce (ruling 2026-11-09): file_read on a spill file carries the
  // boolean evicted_spill marker; the path never enters attrs.
  describe("tool.called evicted_spill marker", () => {
    let root: string;
    let evictDir: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "mc-4ce-"));
      evictDir = join(root, "tool-results");
      vi.stubEnv("MC_TOOL_RESULTS_DIR", evictDir);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    });

    it("file_read inside the evict dir carries evicted_spill: true and never the path", async () => {
      const spill = join(evictDir, "zz-spill-4ce.txt");
      const [ev] = await toolCalledEvents([
        { name: "mcp__jarvis__file_read", input: { path: spill } },
      ]);
      expect(ev.tool).toBe("file_read");
      expect(ev.attrs).toEqual({ arg_keys: ["path"], evicted_spill: true });
      const json = JSON.stringify(ev.attrs);
      expect(json).not.toContain(spill);
      expect(json).not.toContain("zz-spill-4ce");
      expect(json).not.toContain(root);
    });

    it("file_read outside the evict dir (incl. a sibling prefix) carries no marker", async () => {
      const evs = await toolCalledEvents([
        {
          name: "mcp__jarvis__file_read",
          input: { path: join(root, "tool-results-x", "a.txt") },
        },
        { name: "mcp__jarvis__file_read", input: { path: evictDir } },
        {
          name: "mcp__jarvis__file_read",
          input: { path: "/root/claude/zz-other.md" },
        },
      ]);
      expect(evs).toHaveLength(3);
      for (const ev of evs) {
        expect(ev.attrs).toEqual({ arg_keys: ["path"] });
        expect(ev.attrs).not.toHaveProperty("evicted_spill");
      }
    });

    it("a non-file_read tool with a path inside the evict dir carries no marker", async () => {
      const [ev] = await toolCalledEvents([
        {
          name: "mcp__jarvis__file_write",
          input: { path: join(evictDir, "a.txt"), content: "zz" },
        },
      ]);
      expect(ev.tool).toBe("file_write");
      expect(ev.attrs).toEqual({ arg_keys: ["path", "content"] });
    });

    it("file_read with a non-string path carries no marker and does not throw", async () => {
      const evs = await toolCalledEvents([
        { name: "mcp__jarvis__file_read", input: { path: 7 } },
        { name: "mcp__jarvis__file_read", input: { path: null } },
        { name: "mcp__jarvis__file_read", input: { path: [evictDir] } },
        { name: "mcp__jarvis__file_read", input: {} },
      ]);
      expect(evs.map((e) => e.attrs)).toEqual([
        { arg_keys: ["path"] },
        { arg_keys: ["path"] },
        { arg_keys: ["path"] },
        { arg_keys: [] },
      ]);
    });

    it("file_read under the file_path / filepath aliases follows file_read's own key chain", async () => {
      const evs = await toolCalledEvents([
        {
          name: "mcp__jarvis__file_read",
          input: { file_path: join(evictDir, "zz-alias.txt") },
        },
        {
          name: "mcp__jarvis__file_read",
          input: { filepath: join(root, "tool-results-x", "a.txt") },
        },
      ]);
      expect(evs.map((e) => e.attrs)).toEqual([
        { arg_keys: ["file_path"], evicted_spill: true },
        { arg_keys: ["filepath"] },
      ]);
      expect(JSON.stringify(evs[0].attrs)).not.toContain("zz-alias");
    });

    it("file_read's key chain order wins: path before file_path / filepath", async () => {
      const outside = join(root, "tool-results-x", "a.txt");
      const evs = await toolCalledEvents([
        {
          name: "mcp__jarvis__file_read",
          input: { path: join(evictDir, "zz-order.txt"), filepath: outside },
        },
        {
          name: "mcp__jarvis__file_read",
          input: { path: outside, file_path: join(evictDir, "zz-order.txt") },
        },
      ]);
      expect(evs[0].attrs).toEqual({
        arg_keys: ["path", "filepath"],
        evicted_spill: true,
      });
      expect(evs[1].attrs).toEqual({ arg_keys: ["path", "file_path"] });
      expect(evs[1].attrs).not.toHaveProperty("evicted_spill");
    });

    it("worst case (40 long keys + a spill path) is stored whole with the marker, no truncated wrapper", async () => {
      const input: Record<string, unknown> = Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [
          String(i).padStart(2, "0") + "w".repeat(98),
          i,
        ]),
      );
      input.path = join(evictDir, "zz-worst.txt");
      const [ev] = await toolCalledEvents([
        { name: "mcp__jarvis__file_read", input },
      ]);
      const actual = await vi.importActual<
        typeof import("../observability/task-trace.js")
      >("../observability/task-trace.js");
      const { initDatabase, closeDatabase } = await import("../db/index.js");
      initDatabase(":memory:");
      try {
        actual.emitTraceEvent(ev);
        const [row] = actual.getTrace(ev.taskId);
        expect(row.attrs!.length).toBeLessThan(actual.ATTRS_MAX_CHARS);
        const stored = JSON.parse(row.attrs!);
        expect(stored).not.toHaveProperty("truncated");
        expect(stored.arg_keys).toHaveLength(32);
        expect(stored.arg_keys_truncated).toBe(true);
        expect(stored.evicted_spill).toBe(true);
        expect(row.attrs).not.toContain("zz-worst");
      } finally {
        closeDatabase();
      }
    });
  });

  // 2026-12-21: a ToolSearch row says which REGISTERED tools its query named
  // (whole words, registry order, at most 5) and how many of them are loaded;
  // the query text itself never enters attrs.
  describe("tool.called lookup attrs", () => {
    const REGISTERED: Array<[string, boolean]> = [
      ["zz_loaded_a", false],
      ["zz_deferred_b", true],
      ["zz_loaded_c", false],
      ["zz_loaded_d", false],
      ["zz_loaded_e", false],
      ["zz_deferred_f", true],
    ];
    const spies: Array<{ mockRestore: () => void }> = [];
    beforeEach(async () => {
      const { toolRegistry } = await import("../tools/registry.js");
      const deferredOf = new Map(REGISTERED);
      spies.push(
        vi
          .spyOn(toolRegistry, "list")
          .mockImplementation(() => REGISTERED.map(([n]) => n)),
        vi.spyOn(toolRegistry, "get").mockImplementation((n: string) =>
          deferredOf.has(n)
            ? ({ name: n, deferred: deferredOf.get(n) || undefined } as never)
            : undefined,
        ),
      );
    });
    afterEach(() => {
      for (const s of spies.splice(0)) s.mockRestore();
    });
    const lookup = async (input: unknown) => {
      const [ev] = await toolCalledEvents([{ name: "ToolSearch", input }]);
      expect(ev.tool).toBe("ToolSearch");
      return ev.attrs as Record<string, unknown>;
    };

    it("(a) names one loaded and one deferred tool → named both, named_loaded 1, query_len", async () => {
      const query = "select:zz_deferred_b,zz_loaded_a zzquerycanary";
      const attrs = await lookup({ query, max_results: 5 });
      expect(attrs).toEqual({
        arg_keys: ["query", "max_results"],
        query_len: query.length,
        named: ["zz_loaded_a", "zz_deferred_b"],
        named_loaded: 1,
      });
      expect(JSON.stringify(attrs)).not.toContain("zzquerycanary");
      expect(JSON.stringify(attrs)).not.toContain("select:");
    });

    it("(b) a keyword query naming no tool → query_len only", async () => {
      const attrs = await lookup({ query: "calendar event zzkeyword" });
      expect(attrs).toEqual({
        arg_keys: ["query"],
        query_len: "calendar event zzkeyword".length,
      });
    });

    it("(c) a name inside a longer word does not count", async () => {
      const query = "xzz_loaded_a zz_loaded_ax zz_deferred_b2 my-zz_loaded_c";
      const attrs = await lookup({ query });
      expect(attrs).toEqual({ arg_keys: ["query"], query_len: query.length });
    });

    it("(d) six named tools → the first five in registry order kept", async () => {
      const query =
        "zz_deferred_f zz_loaded_e zz_loaded_d zz_loaded_c zz_deferred_b zz_loaded_a";
      const attrs = await lookup({ query });
      expect(attrs.named).toEqual([
        "zz_loaded_a",
        "zz_deferred_b",
        "zz_loaded_c",
        "zz_loaded_d",
        "zz_loaded_e",
      ]);
      expect(attrs.named_loaded).toBe(4);
      expect(attrs.query_len).toBe(query.length);
    });

    it("(e) a non-lookup tool's attrs are exactly what they were", async () => {
      const evs = await toolCalledEvents([
        { name: "mcp__jarvis__web_search", input: { query: "zz_loaded_a" } },
        { name: "mcp__jarvis__toolsearch", input: { query: "zz_loaded_a" } },
      ]);
      expect(evs.map((e) => e.attrs)).toEqual([
        { arg_keys: ["query"] },
        { arg_keys: ["query"] },
      ]);
    });

    it("(f) no string query → nothing added and nothing thrown", async () => {
      const evs = await toolCalledEvents([
        { name: "ToolSearch", input: { query: 42 } },
        { name: "ToolSearch", input: { query: null } },
        { name: "ToolSearch", input: { query: ["zz_loaded_a"] } },
        { name: "ToolSearch", input: {} },
        { name: "ToolSearch", input: "zz_loaded_a" },
      ]);
      expect(evs.map((e) => e.attrs)).toEqual([
        { arg_keys: ["query"] },
        { arg_keys: ["query"] },
        { arg_keys: ["query"] },
        { arg_keys: [] },
        undefined,
      ]);
    });

    it("(g) names written with the server prefix → bare names counted", async () => {
      const query = "select:mcp__jarvis__zz_deferred_b,mcp__jarvis__zz_loaded_a";
      const attrs = await lookup({ query });
      expect(attrs).toEqual({
        arg_keys: ["query"],
        query_len: query.length,
        named: ["zz_loaded_a", "zz_deferred_b"],
        named_loaded: 1,
      });
    });

    it("(h) a tool name that only starts with the lookup name adds nothing", async () => {
      const [ev] = await toolCalledEvents([
        { name: "ToolSearchX", input: { query: "select:zz_loaded_a" } },
      ]);
      expect(ev.attrs).toEqual({ arg_keys: ["query"] });
    });

    it("(i) query_len is the length of the query as given, spaces included", async () => {
      const query = "  zz_loaded_a  ";
      const attrs = await lookup({ query });
      expect(attrs.query_len).toBe(15);
      expect(attrs.named).toEqual(["zz_loaded_a"]);
    });

    it("(j) a name in another letter case is not a match", async () => {
      const query = "select:ZZ_LOADED_A";
      const attrs = await lookup({ query });
      expect(attrs).toEqual({ arg_keys: ["query"], query_len: query.length });
    });
  });

  it("worst case (40 keys of 100 chars) is stored whole by the real emitTraceEvent, no truncated wrapper", async () => {
    const input = Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [
        String(i).padStart(2, "0") + "w".repeat(98),
        i,
      ]),
    );
    const [ev] = await toolCalledEvents([{ name: "mcp__jarvis__x", input }]);
    const actual = await vi.importActual<
      typeof import("../observability/task-trace.js")
    >("../observability/task-trace.js");
    const { initDatabase, closeDatabase } = await import("../db/index.js");
    initDatabase(":memory:");
    try {
      actual.emitTraceEvent(ev);
      const [row] = actual.getTrace(ev.taskId);
      expect(row.attrs!.length).toBeLessThan(actual.ATTRS_MAX_CHARS);
      const stored = JSON.parse(row.attrs!);
      expect(stored).not.toHaveProperty("truncated");
      expect(stored.arg_keys).toHaveLength(32);
      for (const k of stored.arg_keys) expect(k).toHaveLength(48);
      expect(stored.arg_keys_truncated).toBe(true);
    } finally {
      closeDatabase();
    }
  });

  it("a second assistant turn's tool.called row carries the turn-2 keys", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          id: "msg-1",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [
            {
              type: "tool_use",
              name: "mcp__jarvis__web_read",
              input: { url: "u" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          id: "msg-2",
          usage: { input_tokens: 1, output_tokens: 1 },
          content: [
            {
              type: "tool_use",
              name: "mcp__jarvis__web_search",
              input: { query: "q", limit: 3 },
            },
          ],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 2,
        usage: { input_tokens: 2, output_tokens: 2 },
      },
    ];
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-ak2" },
    });
    const evs = emitTraceMock.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "tool.called");
    expect(evs.map((e) => [e.round, e.tool, e.attrs])).toEqual([
      [1, "web_read", { arg_keys: ["url"] }],
      [2, "web_search", { arg_keys: ["query", "limit"] }],
    ]);
  });

  it("two tool_use blocks in one turn each keep their own keys", async () => {
    const evs = await toolCalledEvents([
      { name: "mcp__jarvis__web_read", input: { url: "u", selector: "s" } },
      { name: "mcp__jarvis__web_search", input: { query: "q" } },
    ]);
    expect(evs.map((e) => [e.tool, e.attrs])).toEqual([
      ["web_read", { arg_keys: ["url", "selector"] }],
      ["web_search", { arg_keys: ["query"] }],
    ]);
  });

  // V8.1 gate instrumentation (ruling 2026-10-06): per-turn cache split.
  const turnEvents = () =>
    emitTraceMock.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "turn.completed");

  it("turn.completed carries cache_read_tokens / cache_creation_tokens from that turn's usage", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 700,
            cache_creation_input_tokens: 40,
          },
          content: [{ type: "text", text: "a" }],
        },
      },
      {
        type: "assistant",
        message: {
          usage: {
            input_tokens: 3,
            output_tokens: 2,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 12,
          },
          content: [{ type: "text", text: "b" }],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "ab",
        num_turns: 2,
        usage: { input_tokens: 13, output_tokens: 7 },
      },
    ];
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-c1" },
    });
    const turns = turnEvents();
    expect(turns).toHaveLength(2);
    // Per-turn, not cumulative; a reported 0 stays a measured 0.
    expect(turns[0].attrs).toEqual({
      cache_read_tokens: 700,
      cache_creation_tokens: 40,
    });
    expect(turns[1].attrs).toEqual({
      cache_read_tokens: 0,
      cache_creation_tokens: 12,
    });
  });

  it("omits the cache attrs when the usage object has no cache fields (never 0 for unknown)", async () => {
    mockMessages.value = twoTurnFixture();
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-c2" },
    });
    const turns = turnEvents();
    // Turn 1 usage has neither field → no attrs at all.
    expect(turns[0].attrs).toBeUndefined();
    // Turn 2 reports only cache_read → only that key, no creation key.
    expect(turns[1].attrs).toEqual({ cache_read_tokens: 900 });
    expect(turns[1].attrs).not.toHaveProperty("cache_creation_tokens");
  });

  it("turn.completed attrs hold only the two integer cache keys (no text)", async () => {
    mockMessages.value = [
      {
        type: "assistant",
        message: {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 5,
            cache_creation_input_tokens: 6,
          },
          content: [{ type: "text", text: "SYNTHETIC-SECRET-TEXT" }],
        },
      },
      {
        type: "result",
        subtype: "success",
        result: "SYNTHETIC-SECRET-TEXT",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
    await queryClaudeSdk({
      prompt: "test",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-c3" },
    });
    const [turn] = turnEvents();
    expect(Object.keys(turn.attrs).sort()).toEqual([
      "cache_creation_tokens",
      "cache_read_tokens",
    ]);
    for (const v of Object.values(turn.attrs)) {
      expect(Number.isInteger(v)).toBe(true);
    }
    expect(JSON.stringify(turn)).not.toContain("SYNTHETIC-SECRET-TEXT");
  });
});

describe("V8.4 ledger wall — hooks.Stop wiring (2026-08-16)", () => {
  const okResult = () => {
    mockMessages.value = [
      {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    ];
  };
  beforeEach(() => {
    stopHookFactory.impl = () => null;
    stopHookFactory.calls = [];
  });
  afterEach(() => {
    stopHookFactory.impl = () => null;
  });

  it("dormant: no `hooks` key in the SDK options (byte-for-byte today's shape); factory not consulted without a task id", async () => {
    okResult();
    await queryClaudeSdk({ prompt: "p", systemPrompt: "sys", toolNames: [] });
    const opts = lastQueryArgs.value?.options as Record<string, unknown>;
    expect(opts).not.toHaveProperty("hooks");
    expect(stopHookFactory.calls).toEqual([]);
  });

  it("with a task id the factory is consulted; a null factory result still yields no hooks key", async () => {
    okResult();
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-1", runId: "run-1" },
    });
    expect(stopHookFactory.calls).toEqual(["task-1"]);
    const opts = lastQueryArgs.value?.options as Record<string, unknown>;
    expect(opts).not.toHaveProperty("hooks");
  });

  // Queue 3p readout 2026-10-23: a Prometheus goal leg's trace is rows only.
  // The hook judges the whole task ledger, so a sibling goal's plan gate
  // would block this leg; plan gates never block by contract.
  it("queryClaudeSdkAsInferWithTools with a trace never arms the wall, even when the factory would", async () => {
    stopHookFactory.impl = () =>
      vi.fn(async () => ({ decision: "block", reason: "r" }));
    okResult();
    await queryClaudeSdkAsInferWithTools(
      [{ role: "user", content: "goal" }],
      [],
      async () => "unused",
      { trace: { taskId: "task-g", runId: "run-g" } },
    );
    expect(stopHookFactory.calls).toEqual([]);
    const opts = lastQueryArgs.value?.options as Record<string, unknown>;
    expect(opts).not.toHaveProperty("hooks");
  });

  it("armed: the ledger hook is attached under hooks.Stop with a timeout", async () => {
    const hook = vi.fn(async () => ({ decision: "block", reason: "r" }));
    stopHookFactory.impl = () => hook;
    okResult();
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "sys",
      toolNames: [],
      trace: { taskId: "task-2", runId: "run-2" },
    });
    const opts = lastQueryArgs.value?.options as {
      hooks?: { Stop?: Array<{ hooks: unknown[]; timeout?: number }> };
    };
    expect(opts.hooks?.Stop).toHaveLength(1);
    // The attached hook is the ledger hook behind the outbound scrub wrapper
    // (ruling 3c, audit round 4): it delegates and returns its decision.
    const attached = opts.hooks?.Stop?.[0]?.hooks ?? [];
    expect(attached).toHaveLength(1);
    const out = await (attached[0] as (...a: unknown[]) => Promise<unknown>)(
      {},
      undefined,
      {},
    );
    expect(hook).toHaveBeenCalledTimes(1);
    expect(out).toEqual({ decision: "block", reason: "r" });
    expect(opts.hooks?.Stop?.[0]?.timeout).toBe(STOP_HOOK_SDK_TIMEOUT_S);
  });
});

// ---------------------------------------------------------------------------
// Queue 4t: the SDK tool bridge records file mutations in task_mutations
// (bypassed since 2026-04-11 — only the task executor recorded).
// ---------------------------------------------------------------------------

describe("task_mutations on the SDK tool path (queue 4t)", () => {
  type Handler = (
    args: Record<string, unknown>,
  ) => Promise<{ content: Array<{ text: string }> }>;
  type GateRegistry = {
    getEffectiveRiskTier?: unknown;
    has?: unknown;
  };

  beforeAll(async () => {
    const { initDatabase } = await import("../db/index.js");
    initDatabase(":memory:");
  });
  afterAll(async () => {
    const { closeDatabase } = await import("../db/index.js");
    closeDatabase();
  });

  async function callFileWrite(result: string): Promise<string> {
    const { toolRegistry } = await import("../tools/registry.js");
    const reg = toolRegistry as unknown as GateRegistry;
    reg.getEffectiveRiskTier = () => "low";
    reg.has = () => false;
    const exec = vi.spyOn(toolRegistry, "execute").mockResolvedValue(result);
    try {
      const w = wrapToolCached(
        fakeTool({ name: "file_write" }),
      ) as unknown as { handler: Handler };
      const out = await w.handler({ path: "/tmp/4t-probe.txt" });
      expect(exec).toHaveBeenCalledTimes(1);
      return out.content[0].text;
    } finally {
      exec.mockRestore();
      delete reg.getEffectiveRiskTier;
      delete reg.has;
    }
  }

  it("a successful file_write inside a run leaves one row for the run's task", async () => {
    const { enterRunToolContext } = await import("../tools/rule-of-two.js");
    const { getMutations } = await import("../db/task-mutations.js");
    await enterRunToolContext("task-4t-probe", () =>
      callFileWrite(JSON.stringify({ ok: true })),
    );
    const rows = getMutations("task-4t-probe");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tool_name: "file_write",
      operation: "modify",
      file_path: "/tmp/4t-probe.txt",
    });
  });

  it("a failed file_write inside a run records nothing", async () => {
    const { enterRunToolContext } = await import("../tools/rule-of-two.js");
    const { getMutations } = await import("../db/task-mutations.js");
    await enterRunToolContext("task-4t-failed", () =>
      callFileWrite(JSON.stringify({ error: "EACCES" })),
    );
    expect(getMutations("task-4t-failed")).toEqual([]);
  });

  it("outside a run context nothing is recorded", async () => {
    const { getDatabase } = await import("../db/index.js");
    const { getMutations } = await import("../db/task-mutations.js");
    getMutations("ensure-table"); // creates the table if no test did
    const before = (
      getDatabase()
        .prepare("SELECT COUNT(*) AS n FROM task_mutations")
        .get() as { n: number }
    ).n;
    await callFileWrite(JSON.stringify({ ok: true }));
    const after = (
      getDatabase()
        .prepare("SELECT COUNT(*) AS n FROM task_mutations")
        .get() as { n: number }
    ).n;
    expect(after).toBe(before);
  });
});

describe("zero-content failures are counted and marked on the run's trace row", () => {
  const SDK_TIMEOUT_MS = 15 * 60_000;
  const zeroContentMetric = () =>
    promClient.register.getSingleMetric("mc_inference_zero_content_failures_total");

  beforeEach(async () => {
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
    zeroContentMetric()?.reset();
  });
  afterEach(async () => {
    vi.useRealTimers();
    const { circuitRegistry } = await import("../lib/circuit-breaker.js");
    circuitRegistry.reset();
  });

  /** Every kind with a count above 0; empty when the metric does not exist. */
  const counts = async (): Promise<Record<string, number>> => {
    const { values } = (await zeroContentMetric()?.get()) ?? { values: [] };
    return Object.fromEntries(
      values.filter((v) => v.value > 0).map((v) => [v.labels.kind, v.value]),
    );
  };
  const run = async (
    messages: MockMessage[],
    opts: { throws?: boolean; abortSignal?: AbortSignal } = {},
  ): Promise<string> => {
    mockMessages.value = messages;
    if (opts.throws) mockThrowAfterYield.value = new Error("stream broke");
    const result = await queryClaudeSdk({
      prompt: "t",
      systemPrompt: "s",
      toolNames: [],
      trace: { taskId: "task-zc", runId: "run-zc" },
      ...(opts.abortSignal && { abortSignal: opts.abortSignal }),
    });
    synthetic = result.syntheticStatus;
    return result.text;
  };
  /** The last run's `syntheticStatus`: who wrote its closing status line. */
  let synthetic: true | undefined;
  const expectKind = async (kind: string) => {
    expect(await counts()).toEqual({ [kind]: 1 });
    expect(completedAttrs()).toMatchObject({ zero_content: kind });
  };
  const expectNone = async () => {
    expect(await counts()).toEqual({});
    expect(completedAttrs()).not.toHaveProperty("zero_content");
  };
  const completedAttrs = () => {
    const rows = emitTraceMock.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "inference.completed");
    expect(rows).toHaveLength(1);
    return rows[0].attrs;
  };
  /** The call's own timer fires after `afterMessages` messages, before the next one (or the throw). */
  const fireOwnTimer = (afterMessages = 0) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mockOnYield.value = (i) => {
      if (i === afterMessages) vi.advanceTimersByTime(SDK_TIMEOUT_MS);
    };
  };

  const text = (value: string, error?: string): MockMessage => ({
    type: "assistant",
    ...(error && { error }),
    message: { content: [{ type: "text", text: value }] },
  });
  const apiError = (result: string): MockMessage => ({
    type: "result",
    subtype: "success",
    is_error: true,
    result,
    num_turns: 1,
  });
  const errorResult: MockMessage = {
    type: "result",
    subtype: "error_during_execution",
    errors: ["boom"],
  };
  const success = (result: string): MockMessage => ({
    type: "result",
    subtype: "success",
    result,
    num_turns: 1,
  });
  const refusal: MockMessage = {
    type: "assistant",
    message: { stop_reason: "refusal", content: [] },
  };

  it.each([
    ["the error text copied into the stream", "overloaded", [text("API Error: 529", "overloaded")]],
    ["nothing streamed at all", "unknown", []],
    ["a request-fault class", "invalid_request", [text("API Error: 529", "invalid_request")]],
  ])("an API error with no content counts api_error: %s", async (_name, cls, streamed) => {
    const out = await run([...streamed, apiError("API Error: 529")]);
    expect(out).toContain(`[error_api_response — ${cls}, status n/a: API Error: 529]`);
    expect(out).toContain("STATUS: BLOCKED");
    await expectKind("api_error");
  });

  it("an error result with no text and no tool calls counts sdk_error", async () => {
    const out = await run([errorResult]);
    expect(out).toContain("[error_during_execution");
    expect(out).toContain("STATUS: BLOCKED");
    await expectKind("sdk_error");
  });

  it.each([
    ["with nothing streamed", []],
    ["after a refused turn", [refusal]],
  ])("a stream that throws %s counts crash", async (_name, messages) => {
    const out = await run(messages, { throws: true });
    expect(out).toContain("query aborted — stream broke");
    await expectKind("crash");
  });

  it.each([
    ["the stream then throws", [], true, "query aborted — stream broke"],
    ["an error result then arrives", [errorResult], false, "STATUS: BLOCKED"],
  ])(
    "the call's own timer firing with nothing streamed counts timeout: %s",
    async (_name, messages, throws, expected) => {
      fireOwnTimer();
      const out = await run(messages, { throws });
      expect(out).toContain("[timeout after");
      expect(out).toContain(expected);
      await expectKind("timeout");
    },
  );

  it("an API error result followed by a throwing stream counts once", async () => {
    const out = await run([apiError("API Error: 529")], { throws: true });
    expect(out).toContain("STATUS: BLOCKED");
    await expectKind("api_error");
  });

  it.each([
    ["a refusal ended by an error result", [refusal, errorResult]],
    ["a refusal ended by an API error", [refusal, apiError("API Error: 400")]],
    ["a plain empty success", [success("")]],
    [
      "an API error after partial content",
      [text("Hallazgos parciales."), text("API Error: 529", "overloaded"), apiError("API Error: 529")],
    ],
    ["an error result after streamed text", [text("partial"), errorResult]],
    ["an ordinary reply", [text("ok"), success("ok")]],
    ["streamed text with no result message", [text("partial")]],
  ])("not counted: %s", async (_name, messages) => {
    await run(messages);
    await expectNone();
  });

  it.each([
    ["a cap after streamed text", [text("parcial"), errorResult]],
    ["a cap with nothing streamed", [errorResult]],
    ["an API error after partial content", [text("parcial"), apiError("API Error: 529")]],
    ["an API error with no content", [apiError("API Error: 529")]],
    ["a refusal with no text", [refusal, success("")]],
  ])("the adapter marks its own status line: %s", async (_name, messages) => {
    expect(await run(messages)).toContain("STATUS: ");
    expect(synthetic).toBe(true);
  });

  it("the adapter marks its own status line: the call's own timer firing after streamed text", async () => {
    fireOwnTimer(1);
    expect(await run([text("parcial")], { throws: true })).toContain("STATUS: ");
    expect(synthetic).toBe(true);
  });

  it("a status line the model wrote is not marked", async () => {
    await run([text("Listo."), success("Listo.\n\nSTATUS: DONE_WITH_CONCERNS — faltó una fuente")]);
    expect(synthetic).toBeUndefined();
  });

  it("a stream that ends normally with no result and no text counts no_result", async () => {
    expect(await run([])).toBe("");
    await expectKind("no_result");
  });

  it("not counted: the call's own timer firing after streamed text", async () => {
    fireOwnTimer(1);
    const out = await run([text("partial")], { throws: true });
    expect(out).toContain("[timeout after");
    await expectNone();
  });

  it("not counted: a stream that throws after streamed text", async () => {
    await run([text("partial")], { throws: true });
    await expectNone();
  });

  it.each([
    ["an error result", [errorResult], false],
    ["a throwing stream", [], true],
    ["a normal end with no result", [], false],
  ])("not counted: the caller's signal fired, then %s", async (_name, messages, throws) => {
    const ac = new AbortController();
    mockOnYield.value = () => ac.abort();
    await run(messages, { throws, abortSignal: ac.signal });
    await expectNone();
  });
});
