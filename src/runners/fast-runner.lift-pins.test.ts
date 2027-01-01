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

import { readFileSync } from "node:fs";
import ts from "typescript";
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

// The heartbeat's bus: a stand-in that throws on use unless a case hands it
// a bus (the real one is never initialised in tests).
vi.mock("../lib/event-bus.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/event-bus.js")>()),
  getEventBus: vi.fn(),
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
import { emitTraceEvent } from "../observability/task-trace.js";
import { recordFastRetryOutcome } from "../observability/prometheus.js";
import { getEventBus } from "../lib/event-bus.js";
import { toolRegistry } from "../tools/registry.js";
import { writeCheckpoint } from "./checkpoint.js";
import {
  HALLUCINATION_RETRY_HEADROOM,
  MAX_ROUNDS_DEFAULT,
  TOKEN_BUDGET_FAST,
} from "../config/constants.js";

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

// ────────────────────────────────────────────────────────────────────
// The recovery legs of the tool loop (automatic resume, auth retry, write
// retry), the reply for a pending confirmation on the SDK path and the
// liveness heartbeat: their calls, events, order and the values they change.
// ────────────────────────────────────────────────────────────────────

const mockLastline = vi.mocked(inferWithToolsLastline);
const mockTrace = vi.mocked(emitTraceEvent);
const mockRetryOutcome = vi.mocked(recordFastRetryOutcome);
type TraceEvent = Parameters<typeof emitTraceEvent>[0];
type LoopResult = Awaited<ReturnType<typeof inferWithTools>>;

/** Every traced event with this name, in order. */
const traced = (name: string): TraceEvent[] =>
  mockTrace.mock.calls.map(([e]) => e).filter((e) => e.name === name);

/** The global call order of the first call whose first argument matches. */
function orderOf(
  fn: { mock: { calls: unknown[][]; invocationCallOrder: number[] } },
  match: (first: unknown) => boolean,
): number {
  const i = fn.mock.calls.findIndex((c) => match(c[0]));
  expect(i).toBeGreaterThanOrEqual(0);
  return fn.mock.invocationCallOrder[i];
}
const startsWith = (prefix: string) => (m: unknown) =>
  String(m).startsWith(prefix);
const named = (name: string) => (e: unknown) =>
  (e as TraceEvent).name === name;

function useSdkPath(): void {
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
}

/** The SDK leg ends on an unavailable-service error and the last line is armed. */
function abandonSdkToLastline(): void {
  useSdkPath();
  mockSdk.mockResolvedValueOnce({
    ...sdkResult({ text: "[error_zz] Servicio no disponible." }),
    errorClass: "overloaded",
  } as Awaited<ReturnType<typeof queryClaudeSdk>>);
  vi.mocked(sdkLastline).mockReturnValueOnce({ model: "zz-fallback" });
}

describe("tool-loop path: the automatic resume of a capped leg", () => {
  it("a capped leg is resumed once: journal line, leg trace, the second call, finished line; rounds and usage summed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ac = new AbortController();
      const chunk = vi.fn();
      const leg1Msgs: ChatMessage[] = [
        { role: "user", content: "zz pedido" },
        { role: "assistant", content: "zz parcial" },
      ];
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "Parcial zz.",
          messages: leg1Msgs,
          exitReason: "max_rounds",
          roundsCompleted: 7,
        }),
      );
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "Hecho.\n\nSTATUS: DONE",
          exitReason: "done",
          roundsCompleted: 2,
          totalUsage: { prompt_tokens: 300, completion_tokens: 30 },
        }),
      );
      const r = await run("task-zz-e1", {
        onTextChunk: chunk,
        signal: ac.signal,
        modelTier: "flash",
      });

      expect(mockInfer).toHaveBeenCalledTimes(2);
      const [first, second] = mockInfer.mock.calls;
      const sent = second[0];
      expect(sent).not.toBe(first[0]);
      expect(sent).toHaveLength(leg1Msgs.length + 1);
      expect(sent[0]).toBe(leg1Msgs[0]);
      expect(sent[1]).toBe(leg1Msgs[1]);
      expect(sent[2].role).toBe("user");
      expect(sent[2].content).toEqual(expect.any(String));
      expect(second[1]).toBe(first[1]);
      expect(second[2]).toBe(first[2]);
      expect(first[3]?.maxRounds).toBe(MAX_ROUNDS_DEFAULT);
      expect(first[3]?.onTextChunk).toBe(chunk);
      expect(second[3]).toEqual({
        maxRounds: Math.max(4, Math.ceil(MAX_ROUNDS_DEFAULT / 2)),
        providerName: "primary",
        effort: "low",
        tokenBudget: TOKEN_BUDGET_FAST,
        signal: ac.signal,
        taskId: "task-zz-e1",
        costLedger: false,
      });
      expect(second[3]).not.toHaveProperty("onTextChunk");

      const journal = orderOf(
        log,
        startsWith(
          `[recovery] auto-resume after max_rounds round 7/${MAX_ROUNDS_DEFAULT} (task task-zz-e1)`,
        ),
      );
      const legTrace = orderOf(mockTrace, named("recovery.leg_started"));
      const secondCall = mockInfer.mock.invocationCallOrder[1];
      const finished = orderOf(
        log,
        startsWith("[recovery] auto-resume finished: done (task task-zz-e1)"),
      );
      expect(journal).toBeLessThan(legTrace);
      expect(legTrace).toBeLessThan(secondCall);
      expect(secondCall).toBeLessThan(finished);
      expect(traced("recovery.leg_started")).toEqual([
        {
          taskId: "task-zz-e1",
          name: "recovery.leg_started",
          attrs: { kind: "auto_resume", path: "openai", reason: "max_rounds" },
        },
      ]);
      expect(traced("recovery.leg_failed")).toEqual([]);

      const out = outputOf(r);
      expect(out.text).toBe("Hecho.");
      expect(out.exitReason).toBe("done");
      expect(out.roundsCompleted).toBe(9);
      expect(r.tokenUsage).toEqual({
        promptTokens: 1300,
        completionTokens: 130,
        actualModel: "test-model",
      });
      expect(writeCheckpoint).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("a resume leg that throws: the leg-failed trace after the leg-started one, and the first leg's partial delivered", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "Parcial zz.",
          exitReason: "token_budget",
          roundsCompleted: 7,
        }),
      );
      mockInfer.mockRejectedValueOnce(new Error("zz resume down"));
      const r = await run("task-zz-e2");

      expect(mockInfer).toHaveBeenCalledTimes(2);
      expect(traced("recovery.leg_started")).toEqual([
        {
          taskId: "task-zz-e2",
          name: "recovery.leg_started",
          attrs: {
            kind: "auto_resume",
            path: "openai",
            reason: "token_budget",
          },
        },
      ]);
      expect(traced("recovery.leg_failed")).toEqual([
        {
          taskId: "task-zz-e2",
          name: "recovery.leg_failed",
          attrs: { kind: "auto_resume", path: "openai" },
        },
      ]);
      expect(orderOf(mockTrace, named("recovery.leg_started"))).toBeLessThan(
        orderOf(mockTrace, named("recovery.leg_failed")),
      );
      expect(
        warn.mock.calls.some(([m]) => String(m).includes("zz resume down")),
      ).toBe(true);
      const out = outputOf(r);
      expect(out.text).toBe("Parcial zz.");
      expect(out.exitReason).toBe("token_budget");
      expect(out.roundsCompleted).toBe(7);
      expect(r.tokenUsage).toEqual({
        promptTokens: 1000,
        completionTokens: 100,
        actualModel: "test-model",
      });
      expect(writeCheckpoint).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("a capped conversational turn is not resumed: one call, no leg trace, the checkpoint written", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "Parcial zz.",
        exitReason: "max_rounds",
        roundsCompleted: 7,
      }),
    );
    const r = await run("task-zz-e3", {
      conversationHistory: [{ role: "user", content: "gracias" }],
    });
    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(traced("recovery.leg_started")).toEqual([]);
    expect(outputOf(r).exitReason).toBe("max_rounds");
    expect(outputOf(r).roundsCompleted).toBe(7);
    expect(writeCheckpoint).toHaveBeenCalledTimes(1);
  });

  it("under the last line the resume leg runs on the fallback provider too", async () => {
    abandonSdkToLastline();
    mockLastline.mockResolvedValueOnce(
      inferResult({ content: "Parcial zz.", exitReason: "max_rounds" }),
    );
    mockLastline.mockResolvedValueOnce(
      inferResult({ content: "Hecho.\n\nSTATUS: DONE" }),
    );
    const r = await run("task-zz-e4");
    expect(mockInfer).not.toHaveBeenCalled();
    expect(mockLastline).toHaveBeenCalledTimes(2);
    expect(outputOf(r).text).toBe("Hecho.");
  });
});

describe("tool-loop path: the auth retry", () => {
  it("an auth-class provider failure is retried once with the original messages; both legs' usage summed", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const ac = new AbortController();
      const chunk = vi.fn();
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "zz 401 Unauthorized",
          exitReason: "provider_failure",
          roundsCompleted: 3,
        }),
      );
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "Hecho.\n\nSTATUS: DONE",
          exitReason: "done",
          roundsCompleted: 2,
          totalUsage: { prompt_tokens: 200, completion_tokens: 20 },
        }),
      );
      const r = await run("task-zz-f1", {
        onTextChunk: chunk,
        signal: ac.signal,
        modelTier: "flash",
      });

      expect(mockInfer).toHaveBeenCalledTimes(2);
      const [first, second] = mockInfer.mock.calls;
      expect(second[0]).toBe(first[0]);
      expect(second[1]).toBe(first[1]);
      expect(second[2]).toBe(first[2]);
      expect(second[3]).toEqual({
        maxRounds: MAX_ROUNDS_DEFAULT,
        providerName: "primary",
        effort: "low",
        tokenBudget: TOKEN_BUDGET_FAST,
        onTextChunk: chunk,
        signal: ac.signal,
        taskId: "task-zz-f1",
        costLedger: false,
      });

      const journal = orderOf(
        log,
        startsWith(
          "[recovery] auth-class failure detected, retrying once (task task-zz-f1)",
        ),
      );
      const legTrace = orderOf(mockTrace, named("recovery.leg_started"));
      const secondCall = mockInfer.mock.invocationCallOrder[1];
      const succeeded = orderOf(
        log,
        startsWith("[recovery] auth retry succeeded (task task-zz-f1)"),
      );
      expect(journal).toBeLessThan(legTrace);
      expect(legTrace).toBeLessThan(secondCall);
      expect(secondCall).toBeLessThan(succeeded);
      expect(traced("recovery.leg_started")).toEqual([
        {
          taskId: "task-zz-f1",
          name: "recovery.leg_started",
          attrs: { kind: "auth_retry", path: "openai" },
        },
      ]);
      expect(traced("answer.replaced")).toEqual([]);

      const out = outputOf(r);
      expect(out.text).toBe("Hecho.");
      expect(out.exitReason).toBe("done");
      expect(out.roundsCompleted).toBe(2);
      expect(r.tokenUsage).toEqual({
        promptTokens: 1200,
        completionTokens: 120,
        actualModel: "test-model",
      });
    } finally {
      log.mockRestore();
    }
  });

  it("a retry still failing escalates: the raw texts are not delivered, the escalation trace, both legs' usage", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "zz 401 Unauthorized",
          exitReason: "provider_failure",
          roundsCompleted: 3,
        }),
      );
      mockInfer.mockResolvedValueOnce(
        inferResult({
          content: "zz 401 again",
          exitReason: "provider_failure",
          totalUsage: { prompt_tokens: 200, completion_tokens: 20 },
        }),
      );
      const r = await run("task-zz-f2");

      expect(mockInfer).toHaveBeenCalledTimes(2);
      expect(traced("answer.replaced")).toEqual([
        {
          taskId: "task-zz-f2",
          name: "answer.replaced",
          attrs: { kind: "auth_escalation", path: "openai" },
        },
      ]);
      expect(orderOf(mockTrace, named("answer.replaced"))).toBeLessThan(
        orderOf(
          warn,
          startsWith("[recovery] auth retry still failing — escalating (task task-zz-f2)"),
        ),
      );
      const out = outputOf(r);
      expect(out.text.length).toBeGreaterThan(0);
      expect(out.text).not.toContain("zz");
      expect(r.status).toBe("DONE_WITH_CONCERNS");
      expect(out.exitReason).toBe("provider_failure");
      expect(out.roundsCompleted).toBe(3);
      expect(r.tokenUsage).toEqual({
        promptTokens: 1200,
        completionTokens: 120,
        actualModel: "test-model",
      });
    } finally {
      warn.mockRestore();
    }
  });

  it("a retry that throws: the leg-failed trace after the leg-started one, leg 1's answer and usage kept", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "zz 401 Unauthorized",
        exitReason: "provider_failure",
      }),
    );
    mockInfer.mockRejectedValueOnce(new Error("zz auth down"));
    const r = await run("task-zz-f3");

    expect(mockInfer).toHaveBeenCalledTimes(2);
    expect(traced("recovery.leg_failed")).toEqual([
      {
        taskId: "task-zz-f3",
        name: "recovery.leg_failed",
        attrs: { kind: "auth_retry", path: "openai" },
      },
    ]);
    expect(orderOf(mockTrace, named("recovery.leg_started"))).toBeLessThan(
      orderOf(mockTrace, named("recovery.leg_failed")),
    );
    expect(traced("answer.replaced")).toEqual([]);
    expect(outputOf(r).text).toContain("zz 401 Unauthorized");
    expect(r.tokenUsage).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      actualModel: "test-model",
    });
  });

  it("no auth retry after an automatic resume, even when the resume leg ends on an auth failure", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({ content: "Parcial zz.", exitReason: "max_rounds" }),
    );
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "zz 401 Unauthorized",
        exitReason: "provider_failure",
      }),
    );
    await run("task-zz-f4");
    expect(mockInfer).toHaveBeenCalledTimes(2);
    expect(
      traced("recovery.leg_started").map((e) => e.attrs?.kind),
    ).toEqual(["auto_resume"]);
  });

  it("an auth retry that ends on the round limit is not resumed afterwards", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "zz 401 Unauthorized",
        exitReason: "provider_failure",
      }),
    );
    mockInfer.mockResolvedValueOnce(
      inferResult({ content: "Parcial zz.", exitReason: "max_rounds" }),
    );
    const r = await run("task-zz-f5");
    expect(mockInfer).toHaveBeenCalledTimes(2);
    expect(
      traced("recovery.leg_started").map((e) => e.attrs?.kind),
    ).toEqual(["auth_retry"]);
    expect(outputOf(r).exitReason).toBe("max_rounds");
  });

  it("a 401 in an answer that ended normally is not retried", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({ content: "Depuramos el 401 de zz.\n\nSTATUS: DONE" }),
    );
    const r = await run("task-zz-f6");
    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(traced("recovery.leg_started")).toEqual([]);
    expect(outputOf(r).text).toContain("401");
  });

  it("under the last line the auth retry runs on the fallback provider too", async () => {
    abandonSdkToLastline();
    mockLastline.mockResolvedValueOnce(
      inferResult({
        content: "zz 401 Unauthorized",
        exitReason: "provider_failure",
      }),
    );
    mockLastline.mockResolvedValueOnce(
      inferResult({ content: "Hecho.\n\nSTATUS: DONE" }),
    );
    const r = await run("task-zz-f7");
    expect(mockInfer).not.toHaveBeenCalled();
    expect(mockLastline).toHaveBeenCalledTimes(2);
    expect(outputOf(r).text).toBe("Hecho.");
  });
});

describe("tool-loop path: the write retry after a narrated write", () => {
  const WRITE_ARGS = '{"path":"/tmp/zz.txt","content":"zz"}';
  const DOC_ARGS = '{"document_id":"doc-12345678","text":"zz"}';
  const OK = '{"ok":true}';
  const FAIL = '{"error":"timeout after 30s"}';
  const callOf = (id: string, name: string, args = WRITE_ARGS): ChatMessage => ({
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
  });
  const resOf = (id: string, content: string): ChatMessage => ({
    role: "tool",
    content,
    tool_call_id: id,
  });
  /** A successful read, then a write that failed. */
  const readThenFailedWrite = (): ChatMessage[] => [
    callOf("c0", "file_read", '{"path":"/tmp/zz.txt"}'),
    resOf("c0", '{"ok":true,"content":"zz"}'),
    callOf("c1", "file_write"),
    resOf("c1", FAIL),
  ];

  /** Leg 1 claims success over `leg1`; the retry leg repeats leg 1's
   *  messages as a prefix (as the tool loop returns them), then `retryNew`. */
  function legs(
    leg1: ChatMessage[],
    retryNew: ChatMessage[],
    retry: { content?: string; exitReason?: string } = {},
  ): { first: LoopResult; second: LoopResult } {
    const first = inferResult({
      content: "✅ Escribí el archivo.",
      messages: leg1,
    });
    const second = inferResult({
      content: "✅ Archivo escrito de nuevo.\n\nSTATUS: DONE",
      messages: [...leg1, { role: "user", content: "zz corrección" }, ...retryNew],
      totalUsage: { prompt_tokens: 500, completion_tokens: 50 },
      ...retry,
    });
    mockInfer.mockResolvedValueOnce(first);
    mockInfer.mockResolvedValueOnce(second);
    return { first, second };
  }

  it("a retry that completes the failed write: its call, the success outcome, the tool list replaced, usage summed into leg 1's own object", async () => {
    const ac = new AbortController();
    const chunk = vi.fn();
    const leg1 = readThenFailedWrite();
    const { first } = legs(leg1, [callOf("c2", "file_write"), resOf("c2", OK)]);
    const r = await run("task-zz-g1", {
      onTextChunk: chunk,
      signal: ac.signal,
      modelTier: "flash",
    });

    expect(mockInfer).toHaveBeenCalledTimes(2);
    const [c1, c2] = mockInfer.mock.calls;
    expect(c2[0]).toHaveLength(leg1.length + 1);
    expect(c2[0][0]).toBe(leg1[0]);
    expect(c2[0][leg1.length].role).toBe("user");
    expect(c2[1]).toBe(c1[1]);
    expect(c2[2]).toBe(c1[2]);
    expect(c2[3]).toEqual({
      maxRounds: 5,
      providerName: "primary",
      effort: "low",
      tokenBudget: TOKEN_BUDGET_FAST,
      signal: ac.signal,
      taskId: "task-zz-g1",
      costLedger: false,
    });
    expect(c2[3]).not.toHaveProperty("onTextChunk");
    expect(orderOf(mockTrace, named("recovery.leg_started"))).toBeLessThan(
      mockInfer.mock.invocationCallOrder[1],
    );
    expect(mockInfer.mock.invocationCallOrder[1]).toBeLessThan(
      orderOf(mockTrace, named("recovery.write_retry_outcome")),
    );

    expect(mockRetryOutcome.mock.calls).toEqual([["success"]]);
    expect(mockRetryOutcome.mock.invocationCallOrder[0]).toBeLessThan(
      orderOf(mockTrace, named("recovery.write_retry_outcome")),
    );
    expect(traced("recovery.leg_started")).toEqual([
      {
        taskId: "task-zz-g1",
        name: "recovery.leg_started",
        attrs: { kind: "write_retry", path: "openai", failedWrites: 1 },
      },
    ]);
    expect(traced("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-zz-g1",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "success", unresolved: 0, aborted: false },
      },
    ]);
    expect(traced("answer.replaced")).toEqual([]);
    expect(r.status).toBe("DONE");
    expect(outputOf(r).text).toBe("✅ Archivo escrito de nuevo.");
    expect(outputOf(r).toolCalls).toEqual(["file_read", "file_write"]);
    expect(r.toolCalls).toEqual(["file_read", "file_write"]);
    expect(first.totalUsage).toEqual({
      prompt_tokens: 1500,
      completion_tokens: 150,
    });
    expect(r.tokenUsage).toEqual({
      promptTokens: 1500,
      completionTokens: 150,
      actualModel: "test-model",
    });
  });

  it("a leg-1 write the retry completed with its marker raises no verification concern", async () => {
    legs([callOf("c1", "gdocs_write", DOC_ARGS), resOf("c1", FAIL)], [
      callOf("c2", "gdocs_write", DOC_ARGS),
      resOf("c2", '{"document_id":"doc-12345678"}'),
    ]);
    const r = await run("task-zz-g2");
    expect(r.status).toBe("DONE");
    expect(r.concerns ?? []).toEqual([]);
    expect(traced("write.verification_concern")).toEqual([]);
  });

  it("the retry leg's own write is checked for its marker", async () => {
    legs([callOf("c1", "gdocs_write", DOC_ARGS), resOf("c1", FAIL)], [
      callOf("c2", "gdocs_write", DOC_ARGS),
      resOf("c2", OK),
    ]);
    const r = await run("task-zz-g3");
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns).toHaveLength(1);
    expect(r.concerns?.[0]).toContain("gdocs_write");
    expect(traced("write.verification_concern")).toEqual([
      {
        taskId: "task-zz-g3",
        name: "write.verification_concern",
        attrs: { concerns: 1 },
      },
    ]);
  });

  it("a retry whose write fails again: the fail outcome before the replacement, usage still summed", async () => {
    const { first } = legs([callOf("c1", "file_write"), resOf("c1", FAIL)], [
      callOf("c2", "file_write"),
      resOf("c2", FAIL),
    ]);
    const r = await run("task-zz-g4");
    expect(mockInfer).toHaveBeenCalledTimes(2);
    expect(mockRetryOutcome.mock.calls).toEqual([["fail"]]);
    expect(traced("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-zz-g4",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "fail", unresolved: 1, aborted: false },
      },
    ]);
    expect(traced("answer.replaced")).toEqual([
      {
        taskId: "task-zz-g4",
        name: "answer.replaced",
        attrs: { kind: "not_completed", path: "openai" },
      },
    ]);
    expect(
      orderOf(mockTrace, named("recovery.write_retry_outcome")),
    ).toBeLessThan(orderOf(mockTrace, named("answer.replaced")));
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns?.[0]).not.toContain("permanent");
    expect(outputOf(r).text).toContain(FAIL);
    expect(outputOf(r).text).not.toContain("✅");
    expect(outputOf(r).toolCalls).toEqual([]);
    expect(first.totalUsage).toEqual({
      prompt_tokens: 1500,
      completion_tokens: 150,
    });
  });

  it("no token headroom: the retry is skipped, no leg trace, the answer replaced", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "✅ Escribí el archivo.",
        messages: [callOf("c1", "file_write"), resOf("c1", FAIL)],
        totalUsage: {
          prompt_tokens:
            Math.ceil(TOKEN_BUDGET_FAST * HALLUCINATION_RETRY_HEADROOM) + 1000,
          completion_tokens: 100,
        },
      }),
    );
    const r = await run("task-zz-g5");
    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(mockRetryOutcome.mock.calls).toEqual([["skipped"]]);
    expect(traced("recovery.leg_started")).toEqual([]);
    expect(traced("recovery.write_retry_outcome")).toEqual([]);
    expect(traced("answer.replaced")).toEqual([
      {
        taskId: "task-zz-g5",
        name: "answer.replaced",
        attrs: { kind: "not_completed", path: "openai" },
      },
    ]);
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns?.[0]).not.toContain("permanent");
    expect(outputOf(r).text).toContain(FAIL);
  });

  it("a permanent write error: the retry is skipped and the concern names the permanent errors", async () => {
    const NOT_FOUND = '{"error":"zz not found"}';
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "✅ Escribí el archivo.",
        messages: [callOf("c1", "file_write"), resOf("c1", NOT_FOUND)],
      }),
    );
    const r = await run("task-zz-g6");
    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(mockRetryOutcome.mock.calls).toEqual([["skipped"]]);
    expect(r.concerns?.[0]).toContain("permanent");
    expect(outputOf(r).text).toContain(NOT_FOUND);
  });

  it("an aborted retry is never the answer, resolves nothing and leaves the tool list as it was", async () => {
    legs(
      readThenFailedWrite(),
      [callOf("c2", "file_write"), resOf("c2", OK)],
      { content: "[aborted]", exitReason: "aborted" },
    );
    const r = await run("task-zz-g7");
    expect(outputOf(r).text).not.toContain("[aborted]");
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(mockRetryOutcome.mock.calls).toEqual([["fail"]]);
    expect(traced("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-zz-g7",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "fail", unresolved: 1, aborted: true },
      },
    ]);
    expect(outputOf(r).toolCalls).toEqual(["file_read"]);
  });

  it("a retry leg that throws reaches the run's error exit after its leg trace; no outcome recorded", async () => {
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "✅ Escribí el archivo.",
        messages: [callOf("c1", "file_write"), resOf("c1", FAIL)],
      }),
    );
    mockInfer.mockRejectedValueOnce(new Error("zz retry down"));
    const r = await run("task-zz-g8");
    expect(r.success).toBe(false);
    expect(r.error).toBe("zz retry down");
    expect(r.terminationReason).toBe("error");
    expect(traced("recovery.leg_started")).toHaveLength(1);
    expect(traced("recovery.write_retry_outcome")).toEqual([]);
    expect(mockRetryOutcome).not.toHaveBeenCalled();
  });

  it("a vision turn skips the guard; the same turn without the image does not", async () => {
    const history = (imageUrl?: string) => [
      { role: "user", content: "zz", ...(imageUrl ? { imageUrl } : {}) },
    ];
    legs([callOf("c1", "file_write"), resOf("c1", FAIL)], [
      callOf("c2", "file_write"),
      resOf("c2", OK),
    ]);
    await run("task-zz-g9a", { conversationHistory: history() });
    expect(mockInfer).toHaveBeenCalledTimes(2);

    mockInfer.mockClear();
    mockInfer.mockResolvedValueOnce(
      inferResult({
        content: "✅ Escribí el archivo.",
        messages: [callOf("c1", "file_write"), resOf("c1", FAIL)],
      }),
    );
    const r = await run("task-zz-g9b", {
      conversationHistory: history("data:image/png;base64,AAAA"),
    });
    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(outputOf(r).text).toBe("✅ Escribí el archivo.");
    expect(
      traced("answer.replaced").filter((e) => e.taskId === "task-zz-g9b"),
    ).toEqual([]);
  });
});

describe("claude-sdk path: the reply for a pending confirmation", () => {
  beforeEach(() => {
    useSdkPath();
  });

  /** One SDK leg that leaves `names` queued on the confirmation card. */
  function sdkWithPending(text: string, names: string[]): void {
    mockSdk.mockImplementationOnce(async () => {
      const ctx = currentExecutionContext()!;
      ctx.setPendingConfirmation(names[0], { path: "/tmp/zz-0" });
      names
        .slice(1)
        .forEach((n, i) =>
          ctx.addPendingConfirmation(n, { path: `/tmp/zz-${i + 1}` }),
        );
      return sdkResult({ text });
    });
  }

  it("an empty reply with one queued call gets the question naming it; one trace", async () => {
    sdkWithPending("STATUS: DONE", ["file_write"]);
    const r = await run("task-zz-c1");
    const text = outputOf(r).text;
    expect(text).toContain("file_write");
    expect(text).not.toMatch(/\d/);
    expect(r.status).toBe("DONE");
    expect(traced("answer.replaced")).toEqual([
      {
        taskId: "task-zz-c1",
        name: "answer.replaced",
        attrs: { kind: "confirmation_prompt", path: "sdk" },
      },
    ]);
  });

  it("an empty BLOCKED reply with two queued calls: the concern and the question name both, in order", async () => {
    sdkWithPending("STATUS: BLOCKED", ["file_write", "shell_exec"]);
    const r = await run("task-zz-c2");
    const text = outputOf(r).text;
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns).toHaveLength(1);
    expect(r.concerns?.[0]).toMatch(
      /^Original status: BLOCKED\. .*file_write, shell_exec\.$/,
    );
    expect(text).toContain("file_write, shell_exec");
    expect(text).toMatch(/\b2\b/);
    expect(traced("answer.replaced")).toEqual([
      {
        taskId: "task-zz-c2",
        name: "answer.replaced",
        attrs: { kind: "confirmation_prompt", path: "sdk" },
      },
    ]);
  });

  it("a reply with text keeps its text and status: no trace", async () => {
    sdkWithPending("¿Procedo con zz?\n\nSTATUS: DONE", ["file_write"]);
    const r = await run("task-zz-c3");
    expect(outputOf(r).text).toBe("¿Procedo con zz?");
    expect(r.status).toBe("DONE");
    expect(r.concerns ?? []).toEqual([]);
    expect(traced("answer.replaced")).toEqual([]);
  });
});

describe("liveness heartbeat", () => {
  it("one progress event per interval while the model call is pending; the interval is cleared after the run", async () => {
    const emitEvent = vi.fn();
    vi.mocked(getEventBus).mockReturnValue({
      emitEvent,
    } as unknown as ReturnType<typeof getEventBus>);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      let release!: (v: LoopResult) => void;
      let entered!: () => void;
      const inCall = new Promise<void>((res) => {
        entered = res;
      });
      mockInfer.mockImplementationOnce(() => {
        entered();
        return new Promise<LoopResult>((res) => {
          release = res;
        });
      });
      const pending = run("task-zz-a1");
      await inCall;
      expect(emitEvent).not.toHaveBeenCalled();
      vi.advanceTimersByTime(60_000);
      expect(emitEvent).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(60_000);
      expect(emitEvent).toHaveBeenCalledTimes(2);
      for (const c of emitEvent.mock.calls) {
        expect(c).toEqual([
          "task.progress",
          {
            task_id: "task-zz-a1",
            agent_id: "fast",
            progress: Number.NaN,
            phase: "execute",
            message: expect.any(String),
          },
        ]);
      }
      release(inferResult());
      const r = await pending;
      expect(r.success).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(180_000);
      expect(emitEvent).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the no-tools early return starts no heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      vi.mocked(toolRegistry.getDefinitions).mockReturnValueOnce([]);
      const r = await run("task-zz-a2");
      expect(r.success).toBe(false);
      expect(mockInfer).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Every value `source` gives an `exitReason` variable or field; one that is not a literal is returned as its source text, so it cannot pass unread. */
function exitLiterals(source: string): string[] {
  const found: string[] = [];
  const read = (value: ts.Expression): void => {
    if (ts.isConditionalExpression(value)) {
      read(value.whenTrue);
      read(value.whenFalse);
    } else {
      found.push(ts.isStringLiteralLike(value) ? value.text : value.getText());
    }
  };
  // `exitReason`, `x.exitReason`, and the quoted forms `"exitReason"`, `["exitReason"]` and `x["exitReason"]`.
  const isExit = (target: ts.Node): boolean => /(^|\.|\[)(["'`]?)exitReason\2\]?$/.test(target.getText());
  const ASSIGNMENTS = [
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ];
  const visit = (node: ts.Node): void => {
    if (ts.hasOnlyExpressionInitializer(node) && isExit(node.name)) {
      if (node.initializer) read(node.initializer);
    } else if (ts.isBinaryExpression(node) && ASSIGNMENTS.includes(node.operatorToken.kind) && isExit(node.left)) {
      read(node.right);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("adapter.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}

describe("where a concerns flag came from, and the model's own reason", () => {
  const facts = (r: RunnerOutput) => [r.status, r.concernOrigin, r.modelReason];
  const REASON = "falta la fecha de la reunión";
  const CAP = `[error_max_turns — zz] zz\n\n${LONG_BODY}\n\nSTATUS: DONE_WITH_CONCERNS — zz del adaptador`;

  describe("claude-sdk path", () => {
    beforeEach(() => {
      useSdkPath();
    });
    const sdkRun = (text: string, extra: Record<string, unknown> = {}) => {
      mockSdk.mockResolvedValue(sdkResult({ text, ...extra } as Parameters<typeof sdkResult>[0]));
      return run("task-zz-o1", { conversationHistory: [{ role: "user", content: "hola" }] });
    };

    it("the model's own concerns line: model, with its reason", async () => {
      const r = await sdkRun(`Listo.\n\nSTATUS: DONE_WITH_CONCERNS — ${REASON}`);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { model: true }, REASON]);
      expect(r.concerns).toEqual([REASON]);
    });

    it("the adapter's status line: forced, never the model's, no reason of the model's; the concern as before", async () => {
      const r = await sdkRun(CAP, { syntheticStatus: true });
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
      expect(r.concerns).toEqual(["zz del adaptador"]);
    });

    it("the adapter's BLOCKED line, kept or promoted, gives no reason of the model's", async () => {
      const short = await sdkRun("zz\n\nSTATUS: BLOCKED — zz del adaptador", { syntheticStatus: true });
      expect([short.status, short.modelReason]).toEqual(["BLOCKED", undefined]);
      const long = await sdkRun(`${LONG_BODY}\n\nSTATUS: BLOCKED — zz del adaptador`, { syntheticStatus: true });
      expect(facts(long)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
    });

    it("a promoted NEEDS_CONTEXT: forced, the model's reason kept beside the harness sentence", async () => {
      const r = await sdkRun(`${LONG_BODY}\n\nSTATUS: NEEDS_CONTEXT — ${REASON}`);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, REASON]);
      expect(r.concerns?.[0]).toMatch(/^Original status: NEEDS_CONTEXT\. /);
    });

    it("a promoted BLOCKED without a reason: forced, no reason of the model's", async () => {
      const r = await sdkRun(`${LONG_BODY}\n\nSTATUS: BLOCKED`);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
    });

    it.each(["NEEDS_CONTEXT", "BLOCKED"])("a short %s ending: status kept, no fact, the model's reason", async (status) => {
      const r = await sdkRun(`Corto.\n\nSTATUS: ${status} — ${REASON}`);
      expect(facts(r)).toEqual([status, undefined, REASON]);
      expect(r.success).toBe(false);
      expect(r.concerns).toBeUndefined();
    });

    it("a clean DONE sets nothing", async () => {
      expect(facts(await sdkRun("Listo.\n\nSTATUS: DONE"))).toEqual(["DONE", undefined, undefined]);
    });

    it("a raw API error is not a reason of the model's", async () => {
      const r = await sdkRun("API Error: 400 zz");
      expect(facts(r)).toEqual(["BLOCKED", undefined, undefined]);
    });

    it("a blocked reply waiting on a confirmation card: forced, the model's reason kept", async () => {
      mockSdk.mockImplementationOnce(async () => {
        currentExecutionContext()!.setPendingConfirmation("file_write", { path: "/tmp/zz" });
        return sdkResult({ text: `¿Procedo?\n\nSTATUS: BLOCKED — ${REASON}` });
      });
      const r = await run("task-zz-o2");
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, REASON]);
    });

    it("the runner's own escalation after a failed auth retry: forced, never the model's", async () => {
      const r = await sdkRun("[error_api_response — authentication_failed, status 401: zz 401 Unauthorized] zz", {
        toolCalls: ["file_write"],
        syntheticStatus: undefined,
      });
      expect(mockSdk).toHaveBeenCalledTimes(2);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
    });

    /** An adapter text with nothing streamed: its error text holds a closing bracket and runs long after it. */
    const blockedLeg = (marker: string) => ({
      ...sdkResult({
        text: `[${marker} zz [a] ${LONG_BODY}${LONG_BODY}] No content produced.\n\nSTATUS: BLOCKED — zz del adaptador`,
        toolCalls: ["file_write"],
      }),
      syntheticStatus: true as const,
    });

    it.each([
      ["the auth retry", "error_api_response — authentication_failed, status 401:", "DONE"],
      ["the auth retry", "error_api_response — authentication_failed, status 401:", `DONE_WITH_CONCERNS — ${REASON}`],
      ["the cap resume", "error_max_turns —", "DONE"],
      ["the cap resume", "error_max_turns —", `DONE_WITH_CONCERNS — ${REASON}`],
    ])("%s keeps a leg 1 the adapter closed (%s), leg 2 ends %s: forced, the adapter's line is no reason", async (_leg, marker, closing) => {
      mockSdk.mockResolvedValueOnce(blockedLeg(marker));
      mockSdk.mockResolvedValueOnce(sdkResult({ text: `Listo.\n\nSTATUS: ${closing}` }));
      const r = await run("task-zz-o4");
      expect(mockSdk).toHaveBeenCalledTimes(2);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
      expect(r.concerns?.[0]).toMatch(/^Original status: BLOCKED\. /);
    });

    it("a kept partial whose adapter trailer was cut: leg 2's own line decides", async () => {
      mockSdk.mockResolvedValueOnce({
        ...sdkResult({ text: `[error_max_turns — zz] Partial response below — zz\n\n${LONG_BODY}${LONG_BODY}\n\nSTATUS: DONE_WITH_CONCERNS — zz del adaptador` }),
        syntheticStatus: true,
      });
      mockSdk.mockResolvedValueOnce(sdkResult({ text: `Listo.\n\nSTATUS: DONE_WITH_CONCERNS — ${REASON}` }));
      const r = await run("task-zz-o5");
      expect(outputOf(r).text).toContain(LONG_BODY.trim());
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { model: true }, REASON]);
    });

    describe.each([
      ["the auth retry", "error_api_response — authentication_failed, status 401:"],
      ["the cap resume", "error_max_turns —"],
    ])("%s keeps a leg 1 that ended with the model's own blocked line", (_leg, marker) => {
      const keptRun = (body: string) => {
        mockSdk.mockResolvedValueOnce(sdkResult({ text: `[${marker} zz] Partial response below — zz\n\n${body}`, toolCalls: ["file_write"] }));
        mockSdk.mockResolvedValueOnce(sdkResult({ text: "Listo.\n\nSTATUS: DONE" }));
        return run("task-zz-o9");
      };

      it("promoted: the stored reason is the model's", async () => {
        const r = await keptRun(`${LONG_BODY}${LONG_BODY}\n\nSTATUS: BLOCKED — ${REASON}`);
        expect(mockSdk).toHaveBeenCalledTimes(2);
        expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, REASON]);
      });

      it("too short to promote: the model's reason, and no forced mark", async () => {
        const longReason = `${REASON}, ${LONG_BODY}${LONG_BODY}`.trim();
        const r = await keptRun(`Corto.\n\nSTATUS: BLOCKED — ${longReason}`);
        expect(mockSdk).toHaveBeenCalledTimes(2);
        expect(facts(r)).toEqual(["BLOCKED", undefined, longReason]);
      });
    });
  });

  describe("tool-loop path", () => {
    const loopRun = (over: Parameters<typeof inferResult>[0]) => {
      mockInfer.mockResolvedValueOnce(inferResult(over));
      return run("task-zz-o3");
    };
    const unverifiedWrite = (content: string) => ({
      content,
      messages: callsWith([["gdocs_write", '{"ok":true}']]),
    });

    it.each(["provider_failure", "wrapup_failed"])("a %s exit: forced only, whatever the text says", async (exitReason) => {
      const r = await loopRun({ content: `Parcial.\n\nSTATUS: DONE_WITH_CONCERNS — ${REASON}`, exitReason });
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
    });

    /** Leg 1 claims a write that failed; the retry leg writes it and ends at `exitReason`. */
    const retryRun = (exitReason: string, content: string, main: Parameters<typeof inferResult>[0] = {}) => {
      const leg1 = callsWith([["file_write", '{"error":"timeout after 30s"}']]);
      const wrote = callsWith([["file_write", '{"ok":true}']]).map((m) => ({
        ...m,
        ...(m.tool_calls && { tool_calls: m.tool_calls.map((tc) => ({ ...tc, id: "zz-r" })) }),
        ...(m.tool_call_id && { tool_call_id: "zz-r" }),
      }));
      // A capped main leg is resumed once: the resume ends the same way.
      const mainLegs = ["max_rounds", "token_budget"].includes(main.exitReason ?? "") ? 2 : 1;
      for (let i = 0; i < mainLegs; i++) {
        mockInfer.mockResolvedValueOnce(inferResult({ content: "✅ Escribí el archivo.", messages: leg1, ...main }));
      }
      mockInfer.mockResolvedValueOnce(inferResult({ content, messages: [...leg1, ...wrote], exitReason }));
      return run("task-zz-o6");
    };
    /** One leg that ends at `exitReason`; a capped one is resumed and ends there again. */
    const mainRun = (exitReason: string, content: string) => {
      mockInfer.mockResolvedValue(inferResult({ content, exitReason }));
      return run("task-zz-o7");
    };
    const OWN = `Parcial.\n\nSTATUS: DONE_WITH_CONCERNS — ${REASON}`;
    const LEGS = [["main", mainRun], ["write-retry", retryRun]] as const;

    /** What the runner records for each exit a status line can follow; "aborted" has its own case. */
    const EXITS: Array<[string, RunnerOutput["concernOrigin"], string | undefined]> = [
      ["natural", { model: true }, REASON],
      ["stop", { model: true }, REASON],
      ["max_rounds", { model: true, forced: true }, REASON],
      ["token_budget", { model: true, forced: true }, REASON],
      ["compaction_exhausted", { model: true, forced: true }, REASON],
      ["think_exhaustion", { model: true, forced: true }, REASON],
      ["escalation_wrapup", { model: true, forced: true }, REASON],
      ["escalation_abort", { model: true, forced: true }, REASON],
      ["provider_failure", { forced: true }, undefined],
      ["wrapup_failed", { forced: true }, undefined],
    ];

    describe.each(LEGS)("how the %s leg ended", (_leg, legRun) => {
      it.each(EXITS)("%s", async (exitReason, origin, reason) => {
        const r = await legRun(exitReason, OWN);
        expect(outputOf(r).text).toContain("Parcial.");
        expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", origin, reason]);
      });
    });

    it("every exit the adapters can report is classified above", () => {
      const reported = ["../inference/adapter.ts", "../inference/adapter-openai.ts", "../inference/claude-sdk.ts"].flatMap((file) =>
        exitLiterals(readFileSync(new URL(file, import.meta.url), "utf8")),
      );
      expect([...new Set(reported)].sort()).toEqual([...EXITS.map(([exit]) => exit), "aborted"].sort());
    });

    it.each(EXITS)("main leg ended at %s, the retry's own status adopted: the model's line kept, forced iff the main exit was", async (exitReason, origin) => {
      const r = await retryRun("natural", OWN, { exitReason });
      expect(outputOf(r).text).toContain("Parcial.");
      expect(outputOf(r).exitReason).toBe(exitReason);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { model: true, ...(origin?.forced && { forced: true }) }, REASON]);
    });

    it("a capped main leg without a status line, retry adopted: its missing line is logged once, the record says forced", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const r = await retryRun("natural", OWN, { exitReason: "max_rounds" });
      const missing = log.mock.calls.filter(([line]) => String(line).startsWith("[status] No STATUS line"));
      log.mockRestore();
      expect(missing).toHaveLength(1);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { model: true, forced: true }, REASON]);
    });

    it("a main leg that ended by itself and was promoted leaves no mark on the adopted retry", async () => {
      const r = await retryRun("natural", OWN, {
        exitReason: "natural",
        content: `✅ Escribí el archivo. ${LONG_BODY}\n\nSTATUS: BLOCKED`,
      });
      expect(outputOf(r).text).toContain("Parcial.");
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { model: true }, REASON]);
    });

    it("a capped run that said DONE and failed a write check: check and forced", async () => {
      mockInfer.mockResolvedValue(inferResult({ ...unverifiedWrite("Listo.\n\nSTATUS: DONE"), exitReason: "max_rounds" }));
      expect(facts(await run("task-zz-o8"))).toEqual(["DONE_WITH_CONCERNS", { check: true, forced: true }, undefined]);
    });

    it("an aborted loop ends with no status: no concerns flag to explain", async () => {
      const r = await mainRun("aborted", OWN);
      expect([r.success, r.status]).toEqual([false, undefined]);
    });

    it("a promoted BLOCKED: forced, the model's reason kept", async () => {
      const r = await loopRun({ content: `${LONG_BODY}\n\nSTATUS: BLOCKED — ${REASON}` });
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, REASON]);
    });

    it("a failed write verification on a finished task: check only", async () => {
      const r = await loopRun(unverifiedWrite("Listo.\n\nSTATUS: DONE"));
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { check: true }, undefined]);
    });

    it("the model's concern and a failed write verification: both", async () => {
      const r = await loopRun(unverifiedWrite(`Listo.\n\nSTATUS: DONE_WITH_CONCERNS — ${REASON}`));
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { model: true, check: true }, REASON]);
    });

    it("a claimed write that failed, answer replaced: check only", async () => {
      const r = await loopRun({
        content: "✅ Escribí el archivo.",
        messages: callsWith([["file_write", '{"error":"zz not found"}']]),
      });
      expect(r.concerns?.[0]).toContain("Hallucination detected");
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { check: true }, undefined]);
    });

    it("a refusal replaced by the tool's result: forced", async () => {
      const r = await loopRun({
        content: "No puedo.\n\nSTATUS: DONE",
        messages: callsWith([["file_read", `{"ok":true,"content":"${LONG_BODY}"}`]]),
      });
      expect(r.concerns?.[0]).toMatch(/^LLM refused/);
      expect(facts(r)).toEqual(["DONE_WITH_CONCERNS", { forced: true }, undefined]);
    });
  });
});
