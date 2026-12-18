/**
 * Fast runner — pins of the output steps after the model call that no other
 * test asserts: the status promotions, the inference-failure concern, the
 * verification note, the confirmation concern, the telemetry arguments and
 * the mapping of a run to its output on both model paths.
 *
 * Same mock surface as fast-runner.integration.test.ts: inference, the SDK
 * query, config, the tool registry, telemetry, checkpoint, trace, metrics and
 * the prompt-building side modules are stand-ins; no database is opened.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ChatMessage } from "../inference/adapter.js";
import type { RunnerOutput } from "./types.js";

vi.mock("../dispatch/dispatcher.js", () => ({
  registerRunner: vi.fn(),
}));

vi.mock("../config.js", () => ({
  getConfig: vi.fn(() => ({
    inferencePrimaryProvider: "openai",
    inferencePrimaryUrl: "http://localhost:9999",
    inferencePrimaryKey: "test-key",
    inferencePrimaryModel: "test-model",
    inferenceContextLimit: 200_000,
    compressionThreshold: 0.85,
    inferenceTimeoutMs: 30_000,
    inferenceMaxTokens: 4096,
    inferenceMaxRetries: 3,
  })),
}));

vi.mock("../tools/registry.js", async (importOriginal) => ({
  writeTargetKeys: (
    await importOriginal<typeof import("../tools/registry.js")>()
  ).writeTargetKeys,
  toolRegistry: {
    getDefinitions: vi.fn(() =>
      ["file_read", "file_write", "shell_exec", "web_search"].map((name) => ({
        type: "function",
        function: {
          name,
          description: "Stand-in.",
          parameters: { type: "object", properties: {}, required: [] },
        },
      })),
    ),
    getDeferredCatalog: vi.fn(() => ""),
    get: vi.fn(
      (name: string) =>
        ({
          file_read: { readOnlyHint: true },
          web_search: { readOnlyHint: true },
          file_write: { readOnlyHint: false },
          shell_exec: { readOnlyHint: false },
        })[name],
    ),
    has: vi.fn((name: string) =>
      ["file_read", "file_write", "shell_exec", "web_search"].includes(name),
    ),
    findClosest: vi.fn(() => null),
  },
}));

vi.mock("../inference/adapter.js", async (importOriginal) => ({
  inferWithTools: vi.fn(),
  sdkLastline: vi.fn(() => null),
  lastlineEligible: (
    await importOriginal<typeof import("../inference/adapter.js")>()
  ).lastlineEligible,
  inferWithToolsLastline: vi.fn(),
}));

vi.mock("../intelligence/scope-telemetry.js", () => ({
  recordToolExecution: vi.fn(),
  recordToolRepairs: vi.fn(),
}));

vi.mock("../inference/claude-sdk.js", () => ({
  queryClaudeSdk: vi.fn(),
  toolSearchEnabled: () => false,
}));

vi.mock("./checkpoint.js", () => ({
  writeCheckpoint: vi.fn(),
}));

vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));

vi.mock("./prompt-dump.js", () => ({ dumpPrompt: vi.fn() }));

vi.mock("../observability/prometheus.js", () => ({
  recordFastRetryOutcome: vi.fn(),
  recordMemoryInjection: vi.fn(),
}));

vi.mock("../messaging/precedent.js", () => ({
  buildPrecedentBlock: vi.fn(() => ""),
}));

vi.mock("../messaging/kb-injection.js", () => ({
  buildKnowledgeBaseSection: vi.fn(() => ""),
  buildKnowledgeBaseSections: vi.fn(() => ({ stable: null, variable: null })),
  conditionMatches: vi.fn(() => false),
}));

vi.mock("../jev/shadow-kb.js", () => ({ shadowKbRows: vi.fn() }));
vi.mock("../jev/shadow.js", () => ({ shadowMemoryRecall: vi.fn() }));
vi.mock("../memory/jme.js", async () => ({
  queryMemory: vi.fn(async () => []),
  orderForInjection: <T>(facts: T[]) => facts,
  jmeRecallQuery: (
    await vi.importActual<typeof import("../memory/jme.js")>(
      "../memory/jme.js",
    )
  ).jmeRecallQuery,
}));

vi.mock("../memory/essentials.js", () => ({
  getEssentialFacts: vi.fn(() => ""),
}));

vi.mock("../messaging/cache-marker.js", () => ({
  CACHE_BREAK_MARKER: "###CACHE_BREAK###",
}));

vi.mock("../messaging/confirmation-verbs.js", () => ({
  buildConfirmRegex: vi.fn(() => /confirma/i),
}));

import { fastRunner } from "./fast-runner.js";
import {
  inferWithTools,
  inferWithToolsLastline,
  sdkLastline,
} from "../inference/adapter.js";
import { queryClaudeSdk } from "../inference/claude-sdk.js";
import { getConfig } from "../config.js";
import {
  recordToolExecution,
  recordToolRepairs,
} from "../intelligence/scope-telemetry.js";
import {
  currentExecutionContext,
  TaskExecutionContext,
} from "../inference/execution-context.js";
import { terminationFromExit } from "./termination.js";
import { calculateCost } from "../budget/pricing.js";

const mockInfer = vi.mocked(inferWithTools);
const mockSdk = vi.mocked(queryClaudeSdk);
const mockGetConfig = vi.mocked(getConfig);
const ALL_TOOLS = ["file_read", "file_write", "shell_exec", "web_search"];

const outputOf = (r: RunnerOutput) =>
  r.output as {
    text: string;
    toolCalls: string[];
    statusSource?: string;
    exitReason?: string;
    roundsCompleted?: number;
    maxRounds?: number;
    contextPressure?: number;
    compactionApplied?: unknown;
  };

function inferResult(
  overrides: Partial<{
    content: string;
    messages: ChatMessage[];
    totalUsage: { prompt_tokens: number; completion_tokens: number };
    toolRepairs: Array<{ original: string; repaired: string }>;
    exitReason: string;
    roundsCompleted: number;
    contextPressure: number;
    compactionApplied: unknown;
  }> = {},
) {
  return {
    content: "STATUS: DONE\nReady.",
    messages: [] as ChatMessage[],
    totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
    toolRepairs: [] as Array<{ original: string; repaired: string }>,
    exitReason: "done",
    roundsCompleted: 1,
    contextPressure: 0.1,
    compactionApplied: undefined,
    model: "test-model",
    ...overrides,
  } as Awaited<ReturnType<typeof inferWithTools>>;
}

function sdkResult(
  overrides: Partial<{
    text: string;
    toolCalls: string[];
    costUsd: number;
    costAuthoritative: boolean;
    durationMs: number;
  }> = {},
) {
  return {
    text: "STATUS: DONE\nListo.",
    toolCalls: [] as string[],
    numTurns: 3,
    usage: {
      promptTokens: 1000,
      completionTokens: 100,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
    },
    model: "stand-in-model",
    costUsd: 0.01,
    costAuthoritative: true,
    durationMs: 500,
    ...overrides,
  } as Awaited<ReturnType<typeof queryClaudeSdk>>;
}

/** One assistant turn that calls `names` in order, each with its result. */
function callsWith(results: Array<[string, string]>): ChatMessage[] {
  const msgs: ChatMessage[] = [
    {
      role: "assistant",
      content: null,
      tool_calls: results.map(([name], i) => ({
        id: `zz-${i}`,
        type: "function",
        function: { name, arguments: "{}" },
      })),
    },
  ];
  results.forEach(([, content], i) =>
    msgs.push({ role: "tool", content, tool_call_id: `zz-${i}` }),
  );
  return msgs;
}

const run = (taskId: string, extra: Record<string, unknown> = {}) =>
  fastRunner.execute({
    taskId,
    runId: `run-${taskId}`,
    title: "Pin task",
    description: "Pin task description",
    ...extra,
  });

const LONG_BODY = "Contenido de prueba con detalle suficiente. ".repeat(4);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("tool-loop path: status of the parsed answer", () => {
  it("a long BLOCKED answer is promoted to DONE_WITH_CONCERNS with the original status named", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({ content: `${LONG_BODY}\n\nSTATUS: BLOCKED` }),
    );
    const r = await run("task-zz-p1");
    expect(r.success).toBe(true);
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns?.[0]).toMatch(/^Original status: BLOCKED\. /);
  });

  it("a short BLOCKED answer stays BLOCKED", async () => {
    mockInfer.mockResolvedValueOnce(inferResult({ content: "STATUS: BLOCKED" }));
    const r = await run("task-zz-p1b");
    expect(r.success).toBe(false);
    expect(r.status).toBe("BLOCKED");
  });

  it.each(["provider_failure", "wrapup_failed"])(
    "a %s exit forces DONE_WITH_CONCERNS with one inference-failure concern",
    async (exitReason) => {
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "Parcial.\n\nSTATUS: DONE",
          exitReason,
          roundsCompleted: 2,
        }),
      );
      const r = await run("task-zz-p2");
      expect(r.status).toBe("DONE_WITH_CONCERNS");
      expect(r.concerns).toHaveLength(1);
      expect(r.concerns?.[0]).toMatch(
        new RegExp(`^Inference failed mid-execution \\(${exitReason}, round 2/\\d+\\)`),
      );
    },
  );
});

describe("tool-loop path: verification note", () => {
  const three: Array<[string, string]> = [
    ["file_read", '{"ok":true}'],
    ["web_search", '{"ok":true}'],
    ["file_write", '{"ok":true}'],
  ];

  it("three successful calls with a write, DONE and a natural exit get the note appended", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "Listo.\n\nSTATUS: DONE",
        messages: callsWith(three),
        exitReason: "natural",
      }),
    );
    const r = await run("task-zz-p3");
    const text = outputOf(r).text;
    expect(r.status).toBe("DONE");
    expect(text.startsWith("Listo.")).toBe(true);
    expect(text.length).toBeGreaterThan("Listo.".length);
    expect(text.slice("Listo.".length).startsWith("\n\n---\n")).toBe(true);
  });

  it.each([
    ["only read tools", [["file_read", "{}"], ["web_search", "{}"], ["file_read", "{}"]], "natural"],
    ["another exit", three, "done"],
    ["two calls", three.slice(1), "natural"],
  ] as Array<[string, Array<[string, string]>, string]>)(
    "no note with %s",
    async (_label, calls, exitReason) => {
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "Listo.\n\nSTATUS: DONE",
          messages: callsWith(calls),
          exitReason,
        }),
      );
      const r = await run("task-zz-p3b");
      expect(outputOf(r).text).toBe("Listo.");
    },
  );
});

describe("tool-loop path: telemetry and the run's output", () => {
  it("records the successful and the failed calls with the fallback context, and the repairs", async () => {
    const repairs = [{ original: "file_reed", repaired: "file_read" }];
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "Leído.\n\nSTATUS: DONE",
        messages: callsWith([
          ["file_read", '{"ok":true}'],
          ["web_search", '{"error":"zz failure"}'],
        ]),
        toolRepairs: repairs,
      }),
    );
    await run("task-zz-p4");
    expect(recordToolExecution).toHaveBeenCalledTimes(1);
    expect(recordToolExecution).toHaveBeenCalledWith(
      "task-zz-p4",
      ["file_read"],
      ["web_search"],
      {
        message: "Pin task description",
        activeGroups: [],
        toolsInScope: ALL_TOOLS,
      },
    );
    expect(recordToolRepairs).toHaveBeenCalledWith("task-zz-p4", repairs);
  });

  it("no repairs: no repair record", async () => {
    mockInfer.mockResolvedValueOnce(inferResult());
    await run("task-zz-p4b");
    expect(recordToolExecution).toHaveBeenCalledTimes(1);
    expect(recordToolRepairs).not.toHaveBeenCalled();
  });

  it("maps the loop result to the output fields, the termination and the usage", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "Hecho.\n\nSTATUS: DONE",
        messages: callsWith([["file_read", '{"ok":true}']]),
        exitReason: "natural",
        roundsCompleted: 4,
        contextPressure: 0.42,
        compactionApplied: { kind: "zz" },
        totalUsage: { prompt_tokens: 321, completion_tokens: 12 },
      }),
    );
    const r = await run("task-zz-p5");
    const out = outputOf(r);
    expect(r.success).toBe(true);
    expect(out.text).toBe("Hecho.");
    expect(out.toolCalls).toEqual(["file_read"]);
    expect(out.exitReason).toBe("natural");
    expect(out.roundsCompleted).toBe(4);
    expect(typeof out.maxRounds).toBe("number");
    expect(out.contextPressure).toBe(0.42);
    expect(out.compactionApplied).toEqual({ kind: "zz" });
    expect(out.statusSource).toBeDefined();
    expect(r.toolCalls).toEqual(["file_read"]);
    expect(r.terminationReason).toBe(terminationFromExit("natural", "DONE", true));
    expect(r.tokenUsage).toEqual({
      promptTokens: 321,
      completionTokens: 12,
      actualModel: "test-model",
    });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("a pending confirmation is carried on the output", async () => {
    // The loop path holds its context in the tool executor, not ambiently:
    // the stand-in answers for every context of this run.
    const pending = {
      toolName: "file_write",
      args: { path: "/tmp/zz" },
      items: [{ toolName: "file_write", args: { path: "/tmp/zz" } }],
    };
    const spy = vi
      .spyOn(TaskExecutionContext.prototype, "getPendingConfirmation")
      .mockReturnValue(pending);
    try {
      mockInfer.mockResolvedValueOnce(
        inferResult({ content: "¿Procedo?\n\nSTATUS: DONE" }),
      );
      const r = await run("task-zz-p6");
      expect(
        (r.output as { pendingConfirmation?: unknown }).pendingConfirmation,
      ).toEqual(pending);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("claude-sdk path: the parsed answer and the run's output", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue({
      inferencePrimaryProvider: "claude-sdk",
      inferencePrimaryUrl: "http://localhost:9999",
      inferencePrimaryKey: "test-key",
      inferencePrimaryModel: "test-model",
      inferenceContextLimit: 200_000,
      compressionThreshold: 0.85,
      inferenceTimeoutMs: 30_000,
      inferenceMaxTokens: 4096,
      inferenceMaxRetries: 3,
    } as ReturnType<typeof getConfig>);
  });

  it("a long BLOCKED answer is promoted to DONE_WITH_CONCERNS with the original status named", async () => {
    mockSdk.mockResolvedValueOnce(
      sdkResult({ text: `${LONG_BODY}\n\nSTATUS: BLOCKED` }),
    );
    const r = await run("task-zz-s1");
    expect(mockSdk).toHaveBeenCalledTimes(1);
    expect(r.success).toBe(true);
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns?.[0]).toMatch(/^Original status: BLOCKED\. /);
  });

  it("a short BLOCKED reply with a pending confirmation names the tool waiting for the operator", async () => {
    mockSdk.mockImplementationOnce(async () => {
      const ctx = currentExecutionContext()!;
      ctx.setPendingConfirmation("file_write", { path: "/tmp/zz" });
      ctx.recordGatedCall("file_write");
      return sdkResult({
        text: "¿Procedo?\n\nSTATUS: BLOCKED",
        toolCalls: ["file_read", "file_write"],
      });
    });
    const r = await run("task-zz-s2");
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(
      (r.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toEqual({
      toolName: "file_write",
      args: { path: "/tmp/zz" },
      items: [{ toolName: "file_write", args: { path: "/tmp/zz" } }],
    });
    expect(r.concerns).toHaveLength(1);
    expect(r.concerns?.[0]).toMatch(
      /^Original status: BLOCKED\. .*file_write\.$/,
    );
    expect(recordToolExecution).toHaveBeenCalledWith(
      "task-zz-s2",
      ["file_read"],
      [],
      {
        message: "Pin task description",
        activeGroups: [],
        toolsInScope: ALL_TOOLS,
      },
    );
  });

  it("a budget-capped conversational turn is not resumed and maps to budget_exhausted; a non-authoritative cost is left out", async () => {
    mockSdk.mockResolvedValueOnce(
      sdkResult({
        text: "[error_max_budget_usd — budget] Parcial.\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
        costAuthoritative: false,
        durationMs: 0,
      }),
    );
    const r = await run("task-zz-s3", {
      conversationHistory: [{ role: "user", content: "gracias" }],
    });
    expect(mockSdk).toHaveBeenCalledTimes(1);
    expect(r.terminationReason).toBe("budget_exhausted");
    expect(r.tokenUsage).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      actualModel: "stand-in-model",
    });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("a turn-capped conversational turn maps to max_rounds; a plain answer to the exit rule with its authoritative cost", async () => {
    mockSdk.mockResolvedValueOnce(
      sdkResult({
        text: "[error_max_turns — turns] Parcial.\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
      }),
    );
    const capped = await run("task-zz-s4", {
      conversationHistory: [{ role: "user", content: "gracias" }],
    });
    expect(capped.terminationReason).toBe("max_rounds");

    mockSdk.mockResolvedValueOnce(
      sdkResult({ text: "Hecho.\n\nSTATUS: DONE", toolCalls: ["file_read"] }),
    );
    const plain = await run("task-zz-s5");
    expect(plain.success).toBe(true);
    expect(plain.terminationReason).toBe(terminationFromExit("stop", "DONE", true));
    expect(plain.tokenUsage?.actualCostUsd).toBe(0.01);
    expect(plain.durationMs).toBe(500);
    expect(plain.toolCalls).toEqual(["file_read"]);
    expect(outputOf(plain).text).toBe("Hecho.");
    expect(outputOf(plain).statusSource).toBeDefined();
    expect(
      (plain.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toBeUndefined();
  });

  it("an SDK duration of 0 reports the wall-clock time of the run", async () => {
    const t0 = Date.parse("2026-01-01T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t0);
      mockSdk.mockImplementationOnce(async () => {
        vi.setSystemTime(t0 + 1234);
        return sdkResult({ text: "Hecho.\n\nSTATUS: DONE", durationMs: 0 });
      });
      const r = await run("task-zz-s6");
      expect(r.durationMs).toBe(1234);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an SDK attempt abandoned to the last line adds its usage to the loop's", async () => {
    mockSdk.mockResolvedValueOnce({
      ...sdkResult({ text: "[error_zz] Servicio no disponible." }),
      errorClass: "overloaded",
    } as Awaited<ReturnType<typeof queryClaudeSdk>>);
    vi.mocked(sdkLastline).mockReturnValueOnce({ model: "zz-fallback" });
    vi.mocked(inferWithToolsLastline).mockResolvedValueOnce(
      inferResult({
        content: "Hecho.\n\nSTATUS: DONE",
        totalUsage: { prompt_tokens: 200, completion_tokens: 20 },
      }),
    );
    const r = await run("task-zz-s7");
    expect(mockInfer).not.toHaveBeenCalled();
    expect(inferWithToolsLastline).toHaveBeenCalledTimes(1);
    expect(r.tokenUsage).toEqual({
      promptTokens: 1200,
      completionTokens: 120,
      cacheReadTokens: 7,
      cacheCreationTokens: 3,
      actualModel: "test-model",
      // The SDK attempt's own dollars plus the loop's tokens at its model.
      actualCostUsd: 0.01 + calculateCost("test-model", 200, 20, 0, 0),
    });
  });
});
