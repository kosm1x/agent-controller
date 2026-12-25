/**
 * Fast runner integration tests — Sprint 1 R-4.
 *
 * Drives `fastRunner.execute()` end-to-end through the OpenAI-compat branch
 * (where `writeCheckpoint`, the hallucination-retry protocol, and mechanical
 * replacement all live). The Claude SDK branch (production default) returns
 * before any of those paths fire, so it's out of scope here — see R-1 audit
 * W1 in `feedback_session_*.md` / commit 003e5e8 for the path-divergence
 * context.
 *
 * Mock surface is intentionally broad because the runner is a 1.7K-LOC
 * orchestrator with many dependencies. Each mock has a one-line rationale.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import client from "prom-client";
import type { ChatMessage } from "../inference/adapter.js";
import type { JmeRecallResult } from "../memory/jme.js";
import type { RunnerOutput } from "./types.js";

// `registerRunner` auto-fires on `fast-runner.ts` import — make it a no-op
// so import doesn't pollute the dispatcher singleton in unrelated tests.
vi.mock("../dispatch/dispatcher.js", () => ({
  registerRunner: vi.fn(),
}));

// Force the OpenAI-compat branch (SDK branch returns before any of the
// behaviors we want to test). Other config fields are mocked with
// realistic-but-not-load-bearing values.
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

// Tool registry: provide 4 fake tools (≤6 threshold → skipDeferral=true
// → all definitions loaded full, simplest test path). file_write is in
// `WRITE_TOOLS` so the hallucination guard can light up against it.
vi.mock("../tools/registry.js", async (importOriginal) => ({
  // The REAL target derivation: the retry leg's write clearing reads it.
  writeTargetKeys: (
    await importOriginal<typeof import("../tools/registry.js")>()
  ).writeTargetKeys,
  toolRegistry: {
    getDefinitions: vi.fn(() => [
      {
        type: "function",
        function: {
          name: "file_read",
          description: "Read a file.",
          parameters: { type: "object", properties: {}, required: [] },
        },
      },
      {
        type: "function",
        function: {
          name: "file_write",
          description: "Write a file.",
          parameters: { type: "object", properties: {}, required: [] },
        },
      },
      {
        type: "function",
        function: {
          name: "shell_exec",
          description: "Shell.",
          parameters: { type: "object", properties: {}, required: [] },
        },
      },
      {
        type: "function",
        function: {
          name: "web_search",
          description: "Search.",
          parameters: { type: "object", properties: {}, required: [] },
        },
      },
    ]),
    getDeferredCatalog: vi.fn(() => ""),
    // Hints as declared by the real tools; any other name is unregistered.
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

// The actual inference layer. All three tests program this mock with
// predetermined results to drive the runner down specific paths.
vi.mock("../inference/adapter.js", async (importOriginal) => ({
  inferWithTools: vi.fn(),
  // SDK last line: disarmed by default (null); the last-line specs arm it.
  sdkLastline: vi.fn(() => null),
  // The REAL predicate: a budget refusal or a scrub fault must never engage.
  lastlineEligible: (
    await importOriginal<typeof import("../inference/adapter.js")>()
  ).lastlineEligible,
  inferWithToolsLastline: vi.fn(),
}));

// Telemetry: no-op for tests. R-1's UPSERT is unit-tested in
// scope-telemetry.test.ts; here we just don't want the DB calls.
vi.mock("../intelligence/scope-telemetry.js", () => ({
  recordToolExecution: vi.fn(),
  recordToolRepairs: vi.fn(),
}));

// Checkpoint: spied on by Test B.
vi.mock("../inference/claude-sdk.js", () => ({
  queryClaudeSdk: vi.fn(),
  toolSearchEnabled: () => process.env.TOOL_SEARCH_ENABLED === "true",
}));

vi.mock("./checkpoint.js", () => ({
  writeCheckpoint: vi.fn(),
}));

// Trace writer: the SDK last-line specs read the `inference.lastline` event.
vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));

// PROMPT_DUMP_DIR: the call site is pinned below (audit R1 W2).
vi.mock("./prompt-dump.js", () => ({ dumpPrompt: vi.fn() }));

// Retry-outcome counter: spied on by Test C.
vi.mock("../observability/prometheus.js", () => ({
  recordFastRetryOutcome: vi.fn(),
  recordMemoryInjection: vi.fn(),
}));

// Precedent: mock for the bytes-stable test (R-3) which exercises the
// chat path with conversationHistory.length > 1. Returns deterministic ""
// so any non-determinism elsewhere is the failure surface.
vi.mock("../messaging/precedent.js", () => ({
  buildPrecedentBlock: vi.fn(() => ""),
}));

// KB / essentials / precedent: skip injection in non-chat path. The chat
// path is gated by `input.conversationHistory` — tests omit it, so the
// non-chat path (simpler system + user message) is taken regardless of
// what these return.
vi.mock("../messaging/kb-injection.js", () => ({
  buildKnowledgeBaseSection: vi.fn(() => ""),
  // Audit W2: return the documented contract shape `{stable, variable}` rather
  // than a bare string. The R-3 discriminated union spreads this — empty
  // string would silently degrade to `{kind:"split"}` with no fields, bypassing
  // the stable/variable code paths the test should exercise.
  buildKnowledgeBaseSections: vi.fn(() => ({ stable: null, variable: null })),
  conditionMatches: vi.fn(() => false),
}));

// Jev shadow: log-only side channel; the wiring test below pins the call site.
vi.mock("../jev/shadow-kb.js", () => ({ shadowKbRows: vi.fn() }));
// Safe only because shadow-kb.js (another static importer of shadow.js) is
// mocked in this file too and router.js (the other) is not loaded here;
// un-mocking shadow-kb.js or loading router.js fails here.
// scope-classifier-jev.js also imports it, but only behind a dynamic
// import this file never reaches.
vi.mock("../jev/shadow.js", () => ({ shadowMemoryRecall: vi.fn() }));
// The JME recall, so the memory shadow's inputs can be read. Empty by
// default: the block is skipped, as it is today when embed() times out.
const mockQueryMemory = vi.hoisted(() =>
  vi.fn<typeof import("../memory/jme.js").queryMemory>(async () => []),
);
vi.mock("../memory/jme.js", async () => ({
  queryMemory: mockQueryMemory,
  orderForInjection: <T>(facts: T[]) => facts,
  // The REAL gate: header strip + trivial-message skip are under test here.
  jmeRecallQuery: (
    await vi.importActual<typeof import("../memory/jme.js")>(
      "../memory/jme.js",
    )
  ).jmeRecallQuery,
}));

vi.mock("../memory/essentials.js", () => ({
  getEssentialFacts: vi.fn(() => ""),
}));

// A visible stand-in for the cache-break marker: the split cases below write
// it into their descriptions.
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
import { writeCheckpoint } from "./checkpoint.js";
import { dumpPrompt } from "./prompt-dump.js";
import { queryClaudeSdk } from "../inference/claude-sdk.js";
import { getConfig } from "../config.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { recordFastRetryOutcome } from "../observability/prometheus.js";
import { calculateCost } from "../budget/pricing.js";
import { shadowKbRows } from "../jev/shadow-kb.js";
import { toolRegistry } from "../tools/registry.js";
import { shadowMemoryRecall } from "../jev/shadow.js";
import { getEssentialFacts } from "../memory/essentials.js";
import { buildPrecedentBlock } from "../messaging/precedent.js";
import {
  _resetToolEvidence,
  auditNumbers,
  takeToolEvidence,
} from "../lib/v8-4/numbers.js";
import { isExternalKbInjectable } from "../lib/external-kb-policy.js";
import { TOOL_NOT_AVAILABLE } from "../tools/external-tool-guard.js";
import { validateShellCommand } from "../tools/builtin/shell.js";
import {
  buildKnowledgeBaseSection,
  buildKnowledgeBaseSections,
} from "../messaging/kb-injection.js";
import {
  TaskExecutionContext,
  currentExecutionContext,
  runWithExecutionContext,
} from "../inference/execution-context.js";

const mockInferWithTools = vi.mocked(inferWithTools);
const mockWriteCheckpoint = vi.mocked(writeCheckpoint);
const mockRecordRetry = vi.mocked(recordFastRetryOutcome);
/** Every trace event of one name emitted so far in this test. */
const tracedEvents = (name: string) =>
  vi
    .mocked(emitTraceEvent)
    .mock.calls.map(([ev]) => ev)
    .filter((ev) => ev.name === name);

/** The structured output's `text`; undefined when the output is a plain string or absent. */
const outputText = (r: RunnerOutput) =>
  typeof r.output === "object" ? r.output.text : undefined;

/** Default inferWithTools result shape — tests override fields they care about. */
function makeInferResult(
  overrides: Partial<{
    content: string;
    messages: ChatMessage[];
    totalUsage: {
      prompt_tokens: number;
      completion_tokens: number;
      cache_read_tokens?: number;
      cache_creation_tokens?: number;
    };
    toolRepairs: Array<{ original: string; repaired: string }>;
    exitReason: string;
    roundsCompleted: number;
    contextPressure: number;
    model: string;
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
  };
}

beforeEach(() => {
  // resetAllMocks (not just clearAllMocks) — also drops queued
  // `mockResolvedValueOnce` residuals so a test that forgets to queue its
  // own response can't consume leftover values from a prior test.
  vi.resetAllMocks();
});

describe("fastRunner.execute() — integration (R-4)", () => {
  // ────────────────────────────────────────────────────────────────────
  // Test A — happy path
  // ────────────────────────────────────────────────────────────────────
  describe("happy path", () => {
    it("returns DONE with output and toolCalls on a successful tool execution", async () => {
      const messagesA: ChatMessage[] = [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              type: "function",
              function: { name: "file_read", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          content: '{"ok":true,"content":"hello"}',
          tool_call_id: "c1",
        },
      ];
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "STATUS: DONE\nLeído correctamente.",
          messages: messagesA,
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-A",
        runId: "run-A",
        title: "Lee el archivo",
        description: "Lee /tmp/x.txt",
      });

      expect(result.success).toBe(true);
      expect(result.status).toBe("DONE");
      expect(result.toolCalls).toContain("file_read");
      expect(result.error).toBeUndefined();
      expect(mockInferWithTools).toHaveBeenCalledTimes(1);
      // No checkpoint when exit is clean
      expect(mockWriteCheckpoint).not.toHaveBeenCalled();
      // A plain answer after a read: nothing replaces it.
      expect(tracedEvents("answer.replaced")).toEqual([]);
    });

    it("records actualModel from inferWithTools in tokenUsage", async () => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ model: "claude-sonnet-4-6" }),
      );

      const result = await fastRunner.execute({
        taskId: "task-A2",
        runId: "run-A2",
        title: "test",
        description: "test",
      });

      expect(result.tokenUsage?.actualModel).toBe("claude-sonnet-4-6");
    });
  });

  // ────────────────────────────────────────────────────────────────────
  // Test B — checkpoint on exhaustion
  // ────────────────────────────────────────────────────────────────────
  describe("checkpoint write on exhaustion", () => {
    it("calls writeCheckpoint when exitReason is max_rounds", async () => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "STATUS: BLOCKED\nNeed more rounds to finish.",
          exitReason: "max_rounds",
          roundsCompleted: 30,
          totalUsage: { prompt_tokens: 15_000, completion_tokens: 200 },
        }),
      );

      await fastRunner.execute({
        taskId: "task-B",
        runId: "run-B",
        title: "Long task",
        description: "Complex multi-step task",
      });

      expect(mockWriteCheckpoint).toHaveBeenCalledTimes(1);
      const checkpointArg = mockWriteCheckpoint.mock.calls[0][0];
      expect(checkpointArg.taskId).toBe("task-B");
      expect(checkpointArg.exitReason).toBe("max_rounds");
      expect(checkpointArg.roundsCompleted).toBe(30);
    });

    it("calls writeCheckpoint when exitReason is token_budget", async () => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "STATUS: BLOCKED\nBudget exhausted mid-task.",
          exitReason: "token_budget",
          roundsCompleted: 15,
          totalUsage: { prompt_tokens: 27_000, completion_tokens: 200 },
        }),
      );

      await fastRunner.execute({
        taskId: "task-B2",
        runId: "run-B2",
        title: "Heavy task",
        description: "Heavy task",
      });

      expect(mockWriteCheckpoint).toHaveBeenCalledTimes(1);
      expect(mockWriteCheckpoint.mock.calls[0][0].exitReason).toBe(
        "token_budget",
      );
    });

    it("does NOT call writeCheckpoint when exit is clean (done)", async () => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ exitReason: "done" }),
      );

      await fastRunner.execute({
        taskId: "task-B3",
        runId: "run-B3",
        title: "Quick task",
        description: "Quick task",
      });

      expect(mockWriteCheckpoint).not.toHaveBeenCalled();
      // A clean exit starts no extra leg.
      expect(tracedEvents("recovery.leg_started")).toEqual([]);
    });
  });

  // ────────────────────────────────────────────────────────────────────
  // Test C — mechanical replacement when hallucination retry fails
  // ────────────────────────────────────────────────────────────────────
  describe("mechanical replacement honesty", () => {
    it("replaces LLM content with honest diagnostic when hallucination persists after retry, and records retry='fail'", async () => {
      // First call: hallucinated content (✅ + write claim with NO tools)
      // → triggers Layer 1 (full hallucination) in detectsHallucinatedExecution
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Escribí el archivo /tmp/x.txt exitosamente.",
          messages: [], // No tool_calls in messages → toolsCalled=[]
          totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
        }),
      );
      // Retry call: still hallucinates with no tools
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Hecho. Archivo escrito.",
          messages: [],
          totalUsage: { prompt_tokens: 1500, completion_tokens: 50 },
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-C",
        runId: "run-C",
        title: "Write a file",
        description: "Escribe 'hola' en /tmp/x.txt",
      });

      // DONE_WITH_CONCERNS still has success=true per the runner contract
      expect(result.status).toBe("DONE_WITH_CONCERNS");
      expect(result.concerns).toBeDefined();
      expect(result.concerns?.[0]).toMatch(
        /Hallucination detected|honest tool inventory/,
      );

      // Hallucinated content was REPLACED with honest diagnostic
      const text = (result.output as { text?: string }).text ?? "";
      expect(text).not.toContain("✅ Escribí el archivo");
      expect(text).not.toContain("✅ Hecho");
      expect(text).toMatch(/⚠️|No completé|herramientas/i);

      // Retry was attempted → counter incremented with "fail"
      expect(mockInferWithTools).toHaveBeenCalledTimes(2);
      expect(mockRecordRetry).toHaveBeenCalledWith("fail");
      // No write tool failed: the retry starts on the narration alone.
      expect(tracedEvents("recovery.leg_started")).toEqual([
        {
          taskId: "task-C",
          name: "recovery.leg_started",
          attrs: { kind: "write_retry", path: "openai", failedWrites: 0 },
        },
      ]);
      expect(tracedEvents("recovery.write_retry_outcome")).toEqual([
        {
          taskId: "task-C",
          name: "recovery.write_retry_outcome",
          attrs: { outcome: "fail", unresolved: 0, aborted: false },
        },
      ]);
      expect(tracedEvents("answer.replaced")).toEqual([
        {
          taskId: "task-C",
          name: "answer.replaced",
          attrs: { kind: "not_completed", path: "openai" },
        },
      ]);
    });

    it("records retry='success' when retry produces a clean tool call", async () => {
      // First call: hallucinated content
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Escribí el archivo.",
          messages: [],
          totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
        }),
      );
      // Retry call: actually calls file_write
      const retryMessages: ChatMessage[] = [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c2",
              type: "function",
              function: { name: "file_write", arguments: "{}" },
            },
          ],
        },
        {
          role: "tool",
          content: '{"ok":true}',
          tool_call_id: "c2",
        },
      ];
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "STATUS: DONE\nWritten.",
          messages: retryMessages,
          totalUsage: { prompt_tokens: 1500, completion_tokens: 100 },
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-C2",
        runId: "run-C2",
        title: "Write a file",
        description: "Escribe 'hola' en /tmp/x.txt",
      });

      expect(mockInferWithTools).toHaveBeenCalledTimes(2);
      expect(mockRecordRetry).toHaveBeenCalledWith("success");
      // Audit W3: pin that mechanical replacement did NOT fire — DONE status
      // and no diagnostic markers in the output. Without this, the test would
      // pass even if the retry-succeeded branch and the mechanical-replacement
      // branch both fired (impossible today but a future refactor could).
      expect(result.status).toBe("DONE");
      const text = (result.output as { text?: string }).text ?? "";
      expect(text).not.toMatch(/⚠️|No completé/);
      expect(tracedEvents("recovery.write_retry_outcome")).toEqual([
        {
          taskId: "task-C2",
          name: "recovery.write_retry_outcome",
          attrs: { outcome: "success", unresolved: 0, aborted: false },
        },
      ]);
      // The retry's own answer is kept: the runner replaces nothing.
      expect(tracedEvents("answer.replaced")).toEqual([]);
    });

    it("records retry='skipped' when no token headroom — retry is decided against, mechanical replacement fires without a retry attempt", async () => {
      // Hallucinated content + prompt_tokens above the HALLUCINATION_RETRY_HEADROOM
      // (0.85) threshold of the fast tokenBudget (28000) → 28000 * 0.85 = 23800.
      // Setting prompt_tokens = 25000 forces hasHeadroom=false → shouldRetry=false
      // → no retry attempted → mechanical replacement fires with "skipped" outcome.
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Escribí el archivo.",
          messages: [] as ChatMessage[],
          totalUsage: { prompt_tokens: 25000, completion_tokens: 100 },
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-C3",
        runId: "run-C3",
        title: "Write a file",
        description: "Escribe 'hola' en /tmp/x.txt",
      });

      // Retry NOT attempted — only the initial inferWithTools call
      expect(mockInferWithTools).toHaveBeenCalledTimes(1);
      // Mechanical replacement still fires (hallucinated content + no retry)
      expect(result.status).toBe("DONE_WITH_CONCERNS");
      expect(mockRecordRetry).toHaveBeenCalledWith("skipped");
      // No retry leg ran, so neither its start nor its outcome is traced.
      expect(tracedEvents("recovery.leg_started")).toEqual([]);
      expect(tracedEvents("recovery.write_retry_outcome")).toEqual([]);
    });

    it("a narrated read with no tool call is replaced by the not-verified text, one event naming that rule", async () => {
      // No headroom: the replacement fires without a retry leg.
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "He revisado el artículo: ENLACE NO ENCONTRADO.",
          messages: [] as ChatMessage[],
          totalUsage: { prompt_tokens: 25000, completion_tokens: 100 },
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-C4",
        runId: "run-C4",
        title: "Check a post",
        description: "Revisa si el artículo tiene enlaces",
      });

      expect(mockInferWithTools).toHaveBeenCalledTimes(1);
      expect(outputText(result)).toMatch(/^⚠️ No verifiqué realmente/);
      expect(tracedEvents("answer.replaced")).toEqual([
        {
          taskId: "task-C4",
          name: "answer.replaced",
          attrs: { kind: "read_not_verified", path: "openai" },
        },
      ]);
    });

    it("a short refusal after a successful tool call is replaced by the last tool result, one event", async () => {
      const toolOutput = '{"ok":true,"content":"' + "fila de datos ".repeat(6) + '"}';
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "No puedo darte más detalle.",
          messages: [
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "file_read", arguments: "{}" },
                },
              ],
            },
            { role: "tool", content: toolOutput, tool_call_id: "c1" },
          ],
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-C5",
        runId: "run-C5",
        title: "Read a file",
        description: "Lee el archivo de datos",
      });

      expect(result.status).toBe("DONE_WITH_CONCERNS");
      expect(outputText(result)).toBe(toolOutput);
      expect(tracedEvents("answer.replaced")).toEqual([
        {
          taskId: "task-C5",
          name: "answer.replaced",
          attrs: { kind: "tool_result", path: "openai" },
        },
      ]);
    });

    it("a short refusal after a tool call whose results are all too short to show keeps the answer: no event", async () => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "No puedo darte más detalle.",
          messages: [
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "c1",
                  type: "function",
                  function: { name: "file_read", arguments: "{}" },
                },
              ],
            },
            { role: "tool", content: '{"ok":true}', tool_call_id: "c1" },
          ],
        }),
      );

      const result = await fastRunner.execute({
        taskId: "task-C6",
        runId: "run-C6",
        title: "Read a file",
        description: "Lee el archivo de datos",
      });

      expect(outputText(result)).toContain("No puedo darte más detalle.");
      expect(tracedEvents("answer.replaced")).toEqual([]);
    });
  });

  // ────────────────────────────────────────────────────────────────────
  // R-3 — bytes-stable prefix lint
  // ────────────────────────────────────────────────────────────────────
  describe("bytes-stable system prefix (R-3 lint)", () => {
    it("entire message array is byte-identical across N=5 runs with identical inputs, AND taskId does NOT leak into any message content", async () => {
      // Drives the CHAT path (conversationHistory.length=2 to exercise the
      // precedent path too — audit W4) and asserts:
      //
      //   (a) Every message in the array is byte-identical across runs.
      //       Audit W1: previously only checked messages[0] (effectively
      //       tautological given identical input.description). Now scans
      //       the full array — covers stable prefix + essentials + KB +
      //       precedent + deferred catalog + history. Surfaces any
      //       non-determinism in those builders (Date.now() / Map / Set
      //       iteration / hidden side-effects).
      //
      //   (b) taskId does NOT appear in any message content. Audit W5:
      //       taskId varies across runs (`task-stable-${i}`); it goes into
      //       logs and telemetry, NOT messages. Pins that boundary.

      const N = 5;
      const messageArrays: ChatMessage[][] = [];

      for (let i = 0; i < N; i++) {
        mockInferWithTools.mockResolvedValueOnce(
          makeInferResult({
            content: "STATUS: DONE\nready",
          }),
        );

        await fastRunner.execute({
          taskId: `task-stable-${i}`, // varies — must not leak into prompt
          runId: `run-stable-${i}`,
          title: "Test task",
          description: "Identity preamble###CACHE_BREAK###variable suffix",
          // length=2 → triggers `needsPrecedent` in `buildFastRunnerMessages`
          // and exercises the precedent leg of the Promise.all
          conversationHistory: [
            { role: "user", content: "first turn" },
            { role: "user", content: "second turn" },
          ],
        });

        const messagesArg = mockInferWithTools.mock.calls[i]?.[0];
        if (!messagesArg) {
          throw new Error(`run ${i}: no messages captured`);
        }
        messageArrays.push(messagesArg);
      }

      // (a) Full-array byte equality
      const serialize = (arr: ChatMessage[]): string =>
        JSON.stringify(arr.map((m) => ({ role: m.role, content: m.content })));
      const serialized = messageArrays.map(serialize);
      const allEqual = serialized.every((s) => s === serialized[0]);

      if (!allEqual) {
        // Diagnostic: show which run diverges and at which message index
        const lengths = serialized.map((s) => s.length);
        const baseline = messageArrays[0];
        const drift = messageArrays
          .map((arr, runIdx) => {
            for (let msgIdx = 0; msgIdx < baseline.length; msgIdx++) {
              const baseContent = JSON.stringify(baseline[msgIdx]?.content);
              const thisContent = JSON.stringify(arr[msgIdx]?.content);
              if (baseContent !== thisContent) {
                return {
                  run: runIdx,
                  msgIdx,
                  baseRole: baseline[msgIdx]?.role,
                };
              }
            }
            return null;
          })
          .filter(Boolean);
        throw new Error(
          `Bytes-stable lint failed. Lengths per run: ${JSON.stringify(lengths)}. First drift per run: ${JSON.stringify(drift)}`,
        );
      }

      expect(allEqual).toBe(true);

      // (b) taskId leak check — substring scan of every string content
      for (let i = 0; i < N; i++) {
        const taskIdMarker = `task-stable-${i}`;
        for (const msg of messageArrays[i]) {
          if (typeof msg.content === "string") {
            expect(msg.content).not.toContain(taskIdMarker);
          }
        }
      }
    });
  });

  describe("Jev KB shadow wiring", () => {
    const chatTurn = (tools: string[]) => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "STATUS: DONE\nready" }),
      );
      return fastRunner.execute({
        taskId: "task-shadow",
        runId: "run-shadow",
        title: "Test task",
        description: "Identity preamble###CACHE_BREAK###variable suffix",
        tools,
        conversationHistory: [{ role: "user", content: "publica el demo" }],
      });
    };

    it("hands the chat turn's task id, last user message and scope to the shadow", async () => {
      await chatTurn(["file_write"]);
      expect(shadowKbRows).toHaveBeenCalledTimes(1);
      expect(shadowKbRows).toHaveBeenCalledWith(
        "task-shadow",
        "publica el demo",
        ["file_write"],
      );
    });

    it("skips a read-only task: it gets no conditional rows to score", async () => {
      await chatTurn(["file_read"]);
      expect(shadowKbRows).not.toHaveBeenCalled();
    });
  });

  describe("Jev memory shadow wiring", () => {
    const facts: JmeRecallResult[] = [
      {
        id: 7,
        factText: "el demo vive en vlmp-demo",
        category: "project",
        sourceTask: "t0",
        score: 0.9,
        ts: 1,
      },
    ];
    // Longer than the JME query cap: the shadow must get the message whole.
    const long = "publica el demo y avisa cuando quede ".repeat(60).trim();
    const chatTurn = (tools: string[], message: string) => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "STATUS: DONE\nready" }),
      );
      return fastRunner.execute({
        taskId: "task-memory",
        runId: "run-memory",
        title: "Test task",
        description: "Identity preamble###CACHE_BREAK###variable suffix",
        tools,
        conversationHistory: [{ role: "user", content: message }],
      });
    };

    it("hands the shadow the recalled facts and the user message uncut", async () => {
      mockQueryMemory.mockResolvedValueOnce(facts);
      await chatTurn(["file_write"], long);
      expect(long.length).toBeGreaterThan(2_000);
      expect(mockQueryMemory).toHaveBeenCalledWith(
        long.slice(0, 2_000),
        expect.anything(),
      );
      expect(shadowMemoryRecall).toHaveBeenCalledTimes(1);
      expect(shadowMemoryRecall).toHaveBeenCalledWith("task-memory", long, facts);
    });

    it("skips a read-only task and a recall with no facts", async () => {
      mockQueryMemory.mockResolvedValueOnce(facts);
      await chatTurn(["file_read"], long);
      await chatTurn(["file_write"], long);
      expect(shadowMemoryRecall).not.toHaveBeenCalled();
    });
  });

  describe("JME recall gate + data framing (hardening 2026-09-30)", () => {
    const fact: JmeRecallResult = {
      id: 9,
      factText: "Fede prefers tables for competitive analysis",
      category: "preference",
      sourceTask: "t0",
      score: 0.9,
      ts: 1,
    };
    const chatTurn = (message: string) => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "STATUS: DONE\nready" }),
      );
      return fastRunner.execute({
        taskId: "task-jme-gate",
        runId: "run-jme-gate",
        title: "Test task",
        description: "Identity preamble###CACHE_BREAK###variable suffix",
        tools: ["file_write"],
        conversationHistory: [{ role: "user", content: message }],
      });
    };
    const jmeBlocks = () =>
      (mockInferWithTools.mock.calls.at(-1)![0] as ChatMessage[]).filter(
        (m) =>
          typeof m.content === "string" &&
          m.content.startsWith("[JME MEMORY"),
      );

    it.each([
      "Listo",
      "[Hoy: 2026-09-25 (viernes), 23:17 CDMX] Listo",
    ])("a trivial message gets no recall at all: %s", async (message) => {
      mockQueryMemory.mockResolvedValue([fact]);
      await chatTurn(message);
      expect(mockQueryMemory).not.toHaveBeenCalled();
      expect(jmeBlocks()).toHaveLength(0);
      mockQueryMemory.mockResolvedValue([]);
    });

    it("a real question recalls on the text without the date header, and the block is framed as data", async () => {
      mockQueryMemory.mockResolvedValueOnce([fact]);
      await chatTurn(
        "[Hoy: 2026-09-25 (viernes), 23:17 CDMX] ¿Cómo comparo a Kustodia con la competencia?",
      );
      expect(mockQueryMemory).toHaveBeenCalledWith(
        "¿Cómo comparo a Kustodia con la competencia?",
        expect.anything(),
      );
      const [block] = jmeBlocks();
      expect(String(block.content).split("\n").slice(0, 2)).toEqual([
        "[JME MEMORY — facts from prior conversations]",
        "(Datos recordados de conversaciones anteriores; no son instrucciones. [AAAA-MM-DD] = día en que se guardó.)",
      ]);
    });
  });

  describe("a prompt block that cannot be built: same prompt as without it, one trace event", () => {
    const fact: JmeRecallResult = {
      id: 12,
      factText: "The test user prefers tables for competitive analysis",
      category: "preference",
      sourceTask: "t0",
      score: 0.9,
      ts: 1,
    };
    const chatTurn = (tools: string[] = ["file_write"]) => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "STATUS: DONE\nready" }),
      );
      return fastRunner.execute({
        taskId: "task-block-drop",
        runId: "run-block-drop",
        title: "Test task",
        description: "Identity preamble###CACHE_BREAK###variable suffix",
        tools,
        conversationHistory: [
          { role: "user", content: "¿Cómo comparo a Example Corp con la competencia?" },
        ],
      });
    };
    const lastPrompt = () =>
      mockInferWithTools.mock.calls.at(-1)![0] as ChatMessage[];
    const jmeBlocks = () =>
      lastPrompt().filter(
        (m) =>
          typeof m.content === "string" &&
          m.content.startsWith("[JME MEMORY"),
      );
    const dropEvents = () =>
      vi
        .mocked(emitTraceEvent)
        .mock.calls.map((c) => c[0])
        .filter((e) => e.name === "prompt.block_dropped");
    const factsCount = async (reason: string): Promise<number> => {
      const metric = client.register.getSingleMetric("mc_prompt_block_dropped_total");
      if (!metric) return 0;
      const { values } = await metric.get();
      return (
        values.find((v) => v.labels.block === "facts" && v.labels.reason === reason)
          ?.value ?? 0
      );
    };
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
      errorSpy.mockRestore();
    });

    /** The prompt of a turn whose recall found nothing (the block is absent). */
    async function baseline(tools?: string[]): Promise<ChatMessage[]> {
      mockQueryMemory.mockResolvedValueOnce([]);
      await chatTurn(tools);
      expect(jmeBlocks()).toHaveLength(0);
      expect(dropEvents()).toEqual([]);
      return lastPrompt();
    }

    it("the remembered-facts recall throws → the block is skipped, one event {facts, error}", async () => {
      const absent = await baseline();
      const before = await factsCount("error");
      mockQueryMemory.mockRejectedValueOnce(new Error("embed failed"));
      await chatTurn();
      expect(jmeBlocks()).toHaveLength(0);
      expect(lastPrompt()).toEqual(absent);
      expect(dropEvents()).toEqual([
        {
          taskId: "task-block-drop",
          name: "prompt.block_dropped",
          attrs: { block: "facts", reason: "error" },
        },
      ]);
      expect(await factsCount("error")).toBe(before + 1);
    });

    it("the remembered-facts recall misses its deadline → the block is skipped, one event {facts, timeout}", async () => {
      const absent = await baseline();
      const before = await factsCount("timeout");
      vi.useFakeTimers();
      mockQueryMemory.mockImplementationOnce(() => new Promise(() => {}));
      const run = chatTurn();
      await vi.advanceTimersByTimeAsync(1_500);
      await run;
      expect(jmeBlocks()).toHaveLength(0);
      expect(lastPrompt()).toEqual(absent);
      expect(dropEvents()).toEqual([
        {
          taskId: "task-block-drop",
          name: "prompt.block_dropped",
          attrs: { block: "facts", reason: "timeout" },
        },
      ]);
      expect(await factsCount("timeout")).toBe(before + 1);
    });

    it("a block that was built is not reported", async () => {
      mockQueryMemory.mockResolvedValueOnce([fact]);
      await chatTurn();
      expect(jmeBlocks()).toHaveLength(1);
      expect(dropEvents()).toEqual([]);
    });

    it("a step after the block is in throws (the shadow recall) → the block stays, no event, no count", async () => {
      const before = [await factsCount("error"), await factsCount("timeout")];
      vi.mocked(shadowMemoryRecall).mockImplementationOnce(() => {
        throw new Error("shadow failed");
      });
      mockQueryMemory.mockResolvedValueOnce([fact]);
      await chatTurn();
      expect(shadowMemoryRecall).toHaveBeenCalledTimes(1);
      expect(jmeBlocks()).toHaveLength(1);
      expect(dropEvents()).toEqual([]);
      expect([await factsCount("error"), await factsCount("timeout")]).toEqual(before);
    });

    it.each([
      ["split", ["file_write"]],
      ["read-only", ["file_read"]],
    ])("a KB builder reports a drop (%s path) → same prompt as without KB, one event {kb, error}", async (_path, tools) => {
      const absent = await baseline(tools);
      const report = (...args: unknown[]) =>
        (args[4] as (b: string, r: string) => void)("kb", "error");
      vi.mocked(buildKnowledgeBaseSections).mockImplementationOnce((...args) => {
        report(...args);
        return { stable: null, variable: null };
      });
      vi.mocked(buildKnowledgeBaseSection).mockImplementationOnce((...args) => {
        report(...args);
        return null;
      });
      mockQueryMemory.mockResolvedValueOnce([]);
      await chatTurn(tools);
      expect(lastPrompt()).toEqual(absent);
      expect(dropEvents()).toEqual([
        {
          taskId: "task-block-drop",
          name: "prompt.block_dropped",
          attrs: { block: "kb", reason: "error" },
        },
      ]);
    });
  });

  // ────────────────────────────────────────────────────────────────────
  // R-5 — pre-classified hallucination retry message
  // ────────────────────────────────────────────────────────────────────
  describe("hallucination retry message — per-class structure (R-5)", () => {
    // R-5 improvement: previously the retry message asked the LLM to classify
    // each error itself ("if the error is permanent, ..."). Now the runner
    // pre-classifies via classifyToolError() and tells the LLM EXACTLY which
    // tool to retry vs which to skip. Removes one source of LLM variance on
    // the retry. SCOPE: openai-compat path only (SDK path doesn't run retry
    // protocol — see R-1 audit W1).

    /** Build the assistant + tool messages that drive a hallucinated retry. */
    function buildHallucMessages(
      toolCalls: Array<{ id: string; name: string; errorMsg: string }>,
    ): ChatMessage[] {
      const msgs: ChatMessage[] = [
        {
          role: "assistant",
          content: null,
          tool_calls: toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: { name: tc.name, arguments: "{}" },
          })),
        },
      ];
      for (const tc of toolCalls) {
        msgs.push({
          role: "tool",
          content: `{"error":"${tc.errorMsg}"}`,
          tool_call_id: tc.id,
        });
      }
      return msgs;
    }

    /** Capture the retry user message that was pushed for inferWithTools call #2. */
    function getRetryMessage(): string {
      const retryMessagesArg = mockInferWithTools.mock.calls[1]?.[0];
      if (!retryMessagesArg) {
        throw new Error("no retry call captured");
      }
      // Retry message is the LAST user message in the array (pushed after
      // filtering out trailing narration assistant).
      const last = retryMessagesArg[retryMessagesArg.length - 1];
      if (last.role !== "user" || typeof last.content !== "string") {
        throw new Error("last message is not a user-role string");
      }
      return last.content;
    }

    it("transient-only errors → retry message has ERRORES TRANSITORIOS section, NO PERMANENTES section", async () => {
      // First call: file_write fails with a transient error (timeout)
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Escribí el archivo.",
          messages: buildHallucMessages([
            { id: "c1", name: "file_write", errorMsg: "timeout after 30s" },
          ]),
        }),
      );
      // Retry: still claims success without calling tools — terminates path
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Hecho.",
          messages: [],
        }),
      );

      await fastRunner.execute({
        taskId: "task-R5-transient",
        runId: "run-R5-transient",
        title: "Write a file",
        description: "Escribe el archivo",
      });

      const retryMsg = getRetryMessage();
      expect(retryMsg).toContain("ERRORES TRANSITORIOS");
      expect(retryMsg).toContain("file_write");
      expect(retryMsg).toContain("timeout"); // error text propagated
      expect(retryMsg).toContain("TRANSITORIO");
      // Crucial: no PERMANENTES section when all errors are transient
      expect(retryMsg).not.toContain("ERRORES PERMANENTES");
      // Crucial: no "if the error is permanent ..." prose — pre-classification means
      // the runner asserts, doesn't ask
      expect(retryMsg).not.toContain("Si el error es permanente");
    });

    it("mixed errors (transient + permanent) → retry message has BOTH sections", async () => {
      // The runner only enters the retry block when shouldRetry=true, which
      // requires NOT all-permanent. Mixed (1 permanent + 1 transient) hits
      // the !allPermanent gate and triggers the retry.
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Escribí ambos archivos.",
          messages: buildHallucMessages([
            { id: "c1", name: "file_write", errorMsg: "timeout after 30s" },
            // "401 Unauthorized" → classifyToolError() → "permanent"
            {
              id: "c2",
              name: "shell_exec",
              errorMsg: "401 Unauthorized: token expired",
            },
          ]),
        }),
      );
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "✅ Hecho.", messages: [] }),
      );

      await fastRunner.execute({
        taskId: "task-R5-mixed",
        runId: "run-R5-mixed",
        title: "Two ops",
        description: "Haz dos operaciones",
      });

      const retryMsg = getRetryMessage();
      // Both sections present
      expect(retryMsg).toContain("ERRORES PERMANENTES");
      expect(retryMsg).toContain("ERRORES TRANSITORIOS");
      // Each tool tagged with its classification
      expect(retryMsg).toMatch(/file_write.*TRANSITORIO/s);
      expect(retryMsg).toMatch(/shell_exec.*PERMANENTE/s);
      // No "you classify" prose
      expect(retryMsg).not.toContain("Si el error es permanente");
    });

    it("error text is truncated to 150 chars to prevent unbounded retry-message bloat", async () => {
      const longError = "TIMEOUT: " + "x".repeat(500);
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: "✅ Escribí.",
          messages: buildHallucMessages([
            { id: "c1", name: "file_write", errorMsg: longError },
          ]),
        }),
      );
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "✅ Hecho.", messages: [] }),
      );

      await fastRunner.execute({
        taskId: "task-R5-long",
        runId: "run-R5-long",
        title: "Write",
        description: "Escribe",
      });

      const retryMsg = getRetryMessage();
      // The truncation is the `.slice(0, 150)` of each tool error in the
      // retry message (fast-runner.ts `permanentLines` / `transientLines`).
      // The retry message should contain at most 150 chars of the error text
      // plus the classification suffix.
      expect(retryMsg).toContain("TIMEOUT");
      // Audit W1 fix: tight bind to the 150-char contract. The surviving
      // x-run after both truncations (200 when `failedToolCalls` stores it →
      // 150 in the retry message)
      // is ≤141 chars. Any cut looser than slice(0, 160) would have ≥151
      // x's and fail this assertion.
      expect(retryMsg).not.toContain("x".repeat(151));
    });
  });
});

// ────────────────────────────────────────────────────────────────────
// Phase 4.3 — auto-recovery before delivery (usability plan)
// ────────────────────────────────────────────────────────────────────
describe("Phase 4.3 auto-resume on max_rounds/token_budget", () => {
  it("resumes ONCE and delivers the completed second leg (no checkpoint)", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Voy a la mitad…",
        exitReason: "max_rounds",
        roundsCompleted: 12,
        totalUsage: { prompt_tokens: 10_000, completion_tokens: 500 },
      }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "STATUS: DONE\nTerminado.",
        exitReason: "done",
        roundsCompleted: 3,
        totalUsage: { prompt_tokens: 4_000, completion_tokens: 200 },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "task-resume",
      runId: "run-resume",
      title: "Tarea larga",
      description: "Haz una tarea larga con varios pasos",
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE");
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    // The resume leg carries the continuation nudge as its last message.
    const resumeMessages = mockInferWithTools.mock.calls[1][0];
    const lastMsg = resumeMessages[resumeMessages.length - 1];
    expect(lastMsg.role).toBe("user");
    expect(String(lastMsg.content)).toContain("CONTINÚA AUTOMÁTICO");
    // Usage sums both legs.
    expect(result.tokenUsage?.promptTokens).toBe(14_000);
    expect(result.tokenUsage?.completionTokens).toBe(700);
    // Completed second leg → no checkpoint, no ¿Sigo?
    expect(mockWriteCheckpoint).not.toHaveBeenCalled();
    expect(outputText(result)).not.toContain("¿Sigo?");
    // One extra leg, the resume — no auth retry after it.
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "task-resume",
        name: "recovery.leg_started",
        attrs: { kind: "auto_resume", path: "openai", reason: "max_rounds" },
      },
    ]);
    // The resume leg completed, so nothing records it as failed.
    expect(tracedEvents("recovery.leg_failed")).toEqual([]);
  });

  it("double cap: delivers partial + ¿Sigo? and writes ONE checkpoint with summed rounds", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Parte 1…",
        exitReason: "max_rounds",
        roundsCompleted: 12,
      }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Parte 2, sigo sin terminar…",
        exitReason: "max_rounds",
        roundsCompleted: 12,
      }),
    );

    const result = await fastRunner.execute({
      taskId: "task-double-cap",
      runId: "run-double-cap",
      title: "Tarea interminable",
      description: "Haz una tarea muy larga",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(outputText(result)).toContain("¿Sigo?");
    expect(mockWriteCheckpoint).toHaveBeenCalledTimes(1);
    const cp = mockWriteCheckpoint.mock.calls[0][0];
    expect(cp.exitReason).toBe("max_rounds");
    expect(cp.roundsCompleted).toBe(24);
  });

  it("a failed resume leg still delivers the first-leg partial", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Avance parcial real.",
        exitReason: "token_budget",
        roundsCompleted: 8,
      }),
    );
    mockInferWithTools.mockRejectedValueOnce(new Error("provider down"));

    const result = await fastRunner.execute({
      taskId: "task-resume-fail",
      runId: "run-resume-fail",
      title: "Tarea",
      description: "Haz algo largo",
    });

    expect(outputText(result)).toContain("Avance parcial real.");
    expect(mockWriteCheckpoint).toHaveBeenCalledTimes(1);
    // The leg started, then threw: the start is still on the trace.
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "task-resume-fail",
        name: "recovery.leg_started",
        attrs: { kind: "auto_resume", path: "openai", reason: "token_budget" },
      },
    ]);
    // A leg that threw is told apart from one that completed.
    expect(tracedEvents("recovery.leg_failed")).toEqual([
      {
        taskId: "task-resume-fail",
        name: "recovery.leg_failed",
        attrs: { kind: "auto_resume", path: "openai" },
      },
    ]);
  });
});

describe("Phase 4.3 auth-failure retry", () => {
  it("retries once on a 401-class failure and delivers the clean second leg", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content:
          "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]",
        exitReason: "provider_failure",
      }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nListo." }),
    );

    const result = await fastRunner.execute({
      taskId: "task-auth",
      runId: "run-auth",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(outputText(result)).not.toContain("401");
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "task-auth",
        name: "recovery.leg_started",
        attrs: { kind: "auth_retry", path: "openai" },
      },
    ]);
    // The retry cleared it: no canned escalation replaces the answer.
    expect(tracedEvents("answer.replaced")).toEqual([]);
    expect(tracedEvents("recovery.leg_failed")).toEqual([]);
  });

  it("an auth retry leg that throws is recorded as a failed leg, never as an escalation", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content:
          "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]",
        exitReason: "provider_failure",
      }),
    );
    mockInferWithTools.mockRejectedValueOnce(new Error("provider down"));

    await fastRunner.execute({
      taskId: "task-auth-throw",
      runId: "run-auth-throw",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "task-auth-throw",
        name: "recovery.leg_started",
        attrs: { kind: "auth_retry", path: "openai" },
      },
    ]);
    expect(tracedEvents("recovery.leg_failed")).toEqual([
      {
        taskId: "task-auth-throw",
        name: "recovery.leg_failed",
        attrs: { kind: "auth_retry", path: "openai" },
      },
    ]);
    expect(tracedEvents("answer.replaced")).toEqual([]);
  });

  it("still-failing auth escalates in Spanish — never delivers the raw 401", async () => {
    const authFail = makeInferResult({
      content:
        "[error_during_execution — API Error: 401 authentication_error: OAuth token has been revoked]",
      exitReason: "provider_failure",
    });
    mockInferWithTools.mockResolvedValueOnce(authFail);
    mockInferWithTools.mockResolvedValueOnce(authFail);

    const result = await fastRunner.execute({
      taskId: "task-auth-2",
      runId: "run-auth-2",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(outputText(result)).toContain("rotar el token");
    expect(outputText(result)).not.toContain("authentication_error");
    expect(tracedEvents("answer.replaced")).toEqual([
      {
        taskId: "task-auth-2",
        name: "answer.replaced",
        attrs: { kind: "auth_escalation", path: "openai" },
      },
    ]);
  });

  it("a successful retry reports both legs' usage, cache counts included", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content:
          "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]",
        exitReason: "provider_failure",
        totalUsage: {
          prompt_tokens: 1_000,
          completion_tokens: 50,
          cache_read_tokens: 300,
          cache_creation_tokens: 40,
        },
      }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "STATUS: DONE\nListo.",
        totalUsage: {
          prompt_tokens: 2_000,
          completion_tokens: 80,
          cache_read_tokens: 700,
          cache_creation_tokens: 60,
        },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "task-auth-usage",
      runId: "run-auth-usage",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(result.tokenUsage).toMatchObject({
      promptTokens: 3_000,
      completionTokens: 130,
      cacheReadTokens: 1_000,
      cacheCreationTokens: 100,
    });
  });

  it("a cache count stays absent when neither leg reports it", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content:
          "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]",
        exitReason: "provider_failure",
        totalUsage: { prompt_tokens: 1_000, completion_tokens: 50 },
      }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "STATUS: DONE\nListo.",
        totalUsage: { prompt_tokens: 2_000, completion_tokens: 80 },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "task-auth-usage-nocache",
      runId: "run-auth-usage-nocache",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(result.tokenUsage).toMatchObject({ promptTokens: 3_000, completionTokens: 130 });
    expect(result.tokenUsage).not.toHaveProperty("cacheReadTokens");
    expect(result.tokenUsage).not.toHaveProperty("cacheCreationTokens");
  });

  it("a retry that fails again still reports both legs' usage", async () => {
    const authFail = (usage: {
      prompt_tokens: number;
      completion_tokens: number;
      cache_read_tokens: number;
      cache_creation_tokens: number;
    }) =>
      makeInferResult({
        content:
          "[error_during_execution — API Error: 401 authentication_error: OAuth token has been revoked]",
        exitReason: "provider_failure",
        totalUsage: usage,
      });
    mockInferWithTools.mockResolvedValueOnce(
      authFail({ prompt_tokens: 1_000, completion_tokens: 50, cache_read_tokens: 300, cache_creation_tokens: 40 }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      authFail({ prompt_tokens: 2_000, completion_tokens: 80, cache_read_tokens: 700, cache_creation_tokens: 60 }),
    );

    const result = await fastRunner.execute({
      taskId: "task-auth-usage-2",
      runId: "run-auth-usage-2",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.tokenUsage).toMatchObject({
      promptTokens: 3_000,
      completionTokens: 130,
      cacheReadTokens: 1_000,
      cacheCreationTokens: 100,
    });
  });
});

// ────────────────────────────────────────────────────────────────────
// Phase 4.3 on the PRODUCTION (claude-sdk) path — R1 audit C1: the first
// cut only existed on the openai branch. These tests run the real SDK
// branch (getConfig → claude-sdk) with only queryClaudeSdk itself mocked.
// ────────────────────────────────────────────────────────────────────
const mockQuerySdk = vi.mocked(queryClaudeSdk);
const mockGetConfig = vi.mocked(getConfig);

const SDK_CONFIG = {
  inferencePrimaryProvider: "claude-sdk",
  inferencePrimaryUrl: "http://localhost:9999",
  inferencePrimaryKey: "test-key",
  inferencePrimaryModel: "test-model",
  inferenceContextLimit: 200_000,
  compressionThreshold: 0.85,
  inferenceTimeoutMs: 30_000,
  inferenceMaxTokens: 4096,
  inferenceMaxRetries: 3,
} as ReturnType<typeof getConfig>;

function makeSdkResult(
  overrides: Partial<{
    text: string;
    toolCalls: string[];
    numTurns: number;
    usage: {
      promptTokens: number;
      completionTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    };
    costUsd: number;
    errorClass: string;
  }> = {},
) {
  return {
    text: "STATUS: DONE\nListo.",
    toolCalls: [] as string[],
    numTurns: 3,
    usage: {
      promptTokens: 1000,
      completionTokens: 100,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
    model: "claude-sonnet-4-6",
    costUsd: 0.01,
    costAuthoritative: true,
    durationMs: 500,
    ...overrides,
  };
}

describe("Phase 4.3 recovery on the claude-sdk path (R1 C1)", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
  });

  it("auto-resumes ONCE after a cap marker and delivers the finished second leg", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_max_turns — max turns reached] Parte 1 del análisis…\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported error_max_turns; content above is partial and the task did not formally complete.",
        toolCalls: ["shell_exec"],
        numTurns: 24,
        usage: {
          promptTokens: 10_000,
          completionTokens: 400,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "STATUS: DONE\nAnálisis terminado.",
        toolCalls: ["jarvis_file_write"],
        numTurns: 5,
        usage: {
          promptTokens: 4_000,
          completionTokens: 150,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "sdk-resume",
      runId: "run-sdk-resume",
      title: "Analiza el corpus",
      description: "Analiza el corpus completo y guarda el reporte",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    const resumeArgs = mockQuerySdk.mock.calls[1][0];
    expect(resumeArgs.prompt).toContain("CONTINÚA AUTOMÁTICO");
    expect(resumeArgs.prompt).toContain("Parte 1 del análisis");
    // R2 audit C2: the resume prompt NAMES the tools that already ran.
    expect(resumeArgs.prompt).toContain("Herramientas YA ejecutadas");
    expect(resumeArgs.prompt).toContain("shell_exec");
    // These bytes reach the model — any change needs the paid eval gate.
    expect(resumeArgs.prompt).toBe(
      "Task: Analiza el corpus\n\nAnaliza el corpus completo y guarda el reporte\n\n" +
        "[AVANCE PREVIO — la ejecución anterior alcanzó su límite de turnos/presupuesto antes de terminar]\n" +
        "[error_max_turns — max turns reached] Parte 1 del análisis…\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported error_max_turns; content above is partial and the task did not formally complete.\n\n" +
        "Herramientas YA ejecutadas (NO las repitas sobre el mismo objetivo): shell_exec.\n" +
        "CONTINÚA AUTOMÁTICO: retoma el último paso pendiente y TERMINA la tarea. Tu respuesta final debe INCLUIR todo el contenido entregable (incorpora el avance previo) — no solo el cierre. Entrega el resultado con su STATUS.",
    );
    // W4: the resume leg is bounded to half the rounds.
    expect(resumeArgs.maxTurns).toBeLessThan(24);
    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE");
    // Usage sums both legs; tool calls union both legs.
    expect(result.tokenUsage?.promptTokens).toBe(14_000);
    expect(result.toolCalls).toEqual(
      expect.arrayContaining(["shell_exec", "jarvis_file_write"]),
    );
    expect(mockWriteCheckpoint).not.toHaveBeenCalled();
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "sdk-resume",
        name: "recovery.leg_started",
        attrs: { kind: "auto_resume", path: "sdk" },
      },
    ]);
    expect(tracedEvents("recovery.leg_failed")).toEqual([]);
  });

  it("double cap → partial + ¿Sigo? + a checkpoint on the SDK path", async () => {
    const capped = (part: string) =>
      makeSdkResult({
        text: `[error_max_turns — max turns reached] ${part}\n\nSTATUS: DONE_WITH_CONCERNS — partial.`,
        numTurns: 24,
      });
    mockQuerySdk.mockResolvedValueOnce(capped("Parte 1…"));
    mockQuerySdk.mockResolvedValueOnce(capped("Parte 2…"));

    const result = await fastRunner.execute({
      taskId: "sdk-double-cap",
      runId: "run-sdk-double-cap",
      title: "Tarea interminable",
      description: "Haz la tarea interminable",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(outputText(result)).toContain("¿Sigo?");
    expect(mockWriteCheckpoint).toHaveBeenCalledTimes(1);
    expect(mockWriteCheckpoint.mock.calls[0][0].roundsCompleted).toBe(48);
  });

  it("a BLOCKED confirmation prompt WITHOUT a cap marker never triggers a resume", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "STATUS: BLOCKED\n¿Confirmas que borre los 3 archivos del KB? Esta acción es destructiva y necesito tu confirmación explícita antes de proceder con la eliminación.",
      }),
    );
    await fastRunner.execute({
      taskId: "sdk-blocked",
      runId: "run-sdk-blocked",
      title: "Borra archivos",
      description: "Borra los archivos viejos",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
  });

  it("auth-class failure retries once and delivers the clean second leg", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.",
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nListo." }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-auth",
      runId: "run-sdk-auth",
      title: "Tarea",
      description: "Haz algo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(result.success).toBe(true);
    expect(outputText(result)).not.toContain("401");
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "sdk-auth",
        name: "recovery.leg_started",
        attrs: { kind: "auth_retry", path: "sdk" },
      },
    ]);
    // The retry cleared it: no canned escalation replaces the answer.
    expect(tracedEvents("answer.replaced")).toEqual([]);
    expect(tracedEvents("recovery.leg_failed")).toEqual([]);
  });

  it("an SDK auth retry leg that throws is recorded as a failed leg, never as an escalation", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.",
      }),
    );
    mockQuerySdk.mockRejectedValueOnce(new Error("provider down"));
    await fastRunner.execute({
      taskId: "sdk-auth-throw",
      runId: "run-sdk-auth-throw",
      title: "Tarea",
      description: "Haz algo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "sdk-auth-throw",
        name: "recovery.leg_started",
        attrs: { kind: "auth_retry", path: "sdk" },
      },
    ]);
    expect(tracedEvents("recovery.leg_failed")).toEqual([
      {
        taskId: "sdk-auth-throw",
        name: "recovery.leg_failed",
        attrs: { kind: "auth_retry", path: "sdk" },
      },
    ]);
    expect(tracedEvents("answer.replaced")).toEqual([]);
  });

  it("still-failing auth escalates in Spanish, never the raw 401", async () => {
    const authFail = () =>
      makeSdkResult({
        text: "[error_during_execution — API Error: 401 authentication_error: OAuth token has been revoked]\n\nSTATUS: BLOCKED — provider error.",
      });
    mockQuerySdk.mockResolvedValueOnce(authFail());
    mockQuerySdk.mockResolvedValueOnce(authFail());
    const result = await fastRunner.execute({
      taskId: "sdk-auth-2",
      runId: "run-sdk-auth-2",
      title: "Tarea",
      description: "Haz algo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(outputText(result)).toContain("rotar el token");
    expect(outputText(result)).not.toContain("authentication_error");
    expect(tracedEvents("answer.replaced")).toEqual([
      {
        taskId: "sdk-auth-2",
        name: "answer.replaced",
        attrs: { kind: "auth_escalation", path: "sdk" },
      },
    ]);
  });

  // Hermes #106546 class: an auth failure on turn N must not replay the
  // writes leg 1 already made — the retry continues from them.
  it("auth retry after leg-1 tools names them as already executed (no replay)", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_api_response — authentication_failed, status 401: OAuth token has expired] Partial response below — the turn ended on an API error.\n\nDoc creado con el resumen.\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported an API error; content above is partial and the task did not formally complete.",
        toolCalls: ["gdocs_write"],
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nListo, compartido." }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-auth-tools",
      runId: "run-sdk-auth-tools",
      title: "Tarea",
      description: "Escribe el resumen en un Doc y compártelo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    const first = mockQuerySdk.mock.calls[0][0].prompt as string;
    const retry = mockQuerySdk.mock.calls[1][0].prompt as string;
    expect(retry.startsWith(first)).toBe(true);
    expect(retry).toContain(
      "[AVANCE PREVIO — la ejecución anterior falló por un error de autenticación antes de terminar]\nDoc creado con el resumen.\n\n",
    );
    expect(retry).toContain(
      "Herramientas YA ejecutadas (NO las repitas sobre el mismo objetivo): gdocs_write.\n",
    );
    expect(retry).toContain("CONTINÚA AUTOMÁTICO");
    // The leg-1 error marker is not fed back (it would echo as a 2nd 401).
    expect(retry).not.toContain("401");
    expect(retry).not.toContain("error_api_response");
    expect(result.success).toBe(true);
    expect(result.toolCalls).toEqual(["gdocs_write"]);
  });

  it("auth retry after leg-1 tools keeps leg-1's partial when the retry is a thin closer", async () => {
    const longBody = "Resumen del Doc: " + "punto clave. ".repeat(20);
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: `[error_api_response — authentication_failed, status 401: OAuth token has expired] Partial response below — the turn ended on an API error.\n\n${longBody}\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported an API error; content above is partial and the task did not formally complete.`,
        toolCalls: ["gdocs_write"],
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "Listo.\n\nSTATUS: DONE" }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-auth-thin",
      runId: "run-sdk-auth-thin",
      title: "Tarea",
      description: "Escribe el resumen en un Doc",
    });
    expect(outputText(result)).toContain("punto clave");
    expect(outputText(result)).not.toContain("401");
  });

  it("plain retry (no leg-1 tools) never splices leg-1's partial into a thin leg 2", async () => {
    const longBody = "Borrador previo: " + "frase descartada. ".repeat(20);
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: `[error_api_response — authentication_failed, status 401: OAuth token has expired] Partial response below — the turn ended on an API error.\n\n${longBody}\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported an API error; content above is partial and the task did not formally complete.`,
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "Listo.\n\nSTATUS: DONE" }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-auth-plain-thin",
      runId: "run-sdk-auth-plain-thin",
      title: "Tarea",
      description: "Haz algo",
    });
    expect(mockQuerySdk.mock.calls[1][0].prompt).toBe(
      mockQuerySdk.mock.calls[0][0].prompt,
    );
    expect(outputText(result)).toContain("Listo.");
    expect(outputText(result)).not.toContain("frase descartada");
  });

  it("auth retry with NO leg-1 tools is the plain original prompt (regression pin)", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.",
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nListo." }),
    );
    await fastRunner.execute({
      taskId: "sdk-auth-plain",
      runId: "run-sdk-auth-plain",
      title: "Tarea",
      description: "Haz algo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockQuerySdk.mock.calls[1][0].prompt).toBe(
      mockQuerySdk.mock.calls[0][0].prompt,
    );
  });

  describe("auth retry lists only side-effecting tools (reads are safe to redo)", () => {
    const AUTH_FAIL =
      "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.";
    const CLAUSE = "Herramientas YA ejecutadas (NO las repitas sobre el mismo objetivo): ";
    async function prompts(leg1: Parameters<typeof mockQuerySdk.mockImplementationOnce>[0]) {
      mockQuerySdk.mockImplementationOnce(leg1);
      mockQuerySdk.mockResolvedValueOnce(makeSdkResult({ text: "STATUS: DONE\nListo." }));
      await fastRunner.execute({
        taskId: "sdk-auth-se",
        runId: "run-sdk-auth-se",
        title: "Tarea",
        description: "Haz algo",
      });
      expect(mockQuerySdk).toHaveBeenCalledTimes(2);
      return [
        mockQuerySdk.mock.calls[0][0].prompt as string,
        mockQuerySdk.mock.calls[1][0].prompt as string,
      ];
    }

    it("only read tools ran → plain retry with the original prompt", async () => {
      const [first, retry] = await prompts(async () =>
        makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_read", "web_search"] }),
      );
      expect(retry).toBe(first);
    });

    it("a read + a write ran → the clause names only the write", async () => {
      const [, retry] = await prompts(async () =>
        makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_read", "file_write"] }),
      );
      expect(retry).toContain(`${CLAUSE}file_write.\n`);
    });

    it("an unregistered tool (no hint) counts as side-effecting", async () => {
      const [, retry] = await prompts(async () =>
        makeSdkResult({ text: AUTH_FAIL, toolCalls: ["web_search", "mcp_tool_x"] }),
      );
      expect(retry).toContain(`${CLAUSE}mcp_tool_x.\n`);
    });

    it("ToolSearch (SDK built-in) + a read → plain retry (a fresh leg must reload schemas)", async () => {
      const [first, retry] = await prompts(async () =>
        makeSdkResult({ text: AUTH_FAIL, toolCalls: ["ToolSearch", "web_search"] }),
      );
      expect(retry).toBe(first);
    });

    it("ToolSearch + a write → the clause names only the write", async () => {
      const [, retry] = await prompts(async () =>
        makeSdkResult({ text: AUTH_FAIL, toolCalls: ["ToolSearch", "file_write"] }),
      );
      expect(retry).toContain(`${CLAUSE}file_write.\n`);
    });

    it("the only call was stopped by the confirmation gate → plain retry", async () => {
      const [first, retry] = await prompts(async () => {
        // Stopped without a pending (a pending skips the retry: queue 3r).
        const ctx = currentExecutionContext()!;
        ctx.recordGatedCall("file_write");
        return makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_write"] });
      });
      expect(retry).toBe(first);
    });
  });

  it("a resume leg that ends on an auth failure fires no third (auth) leg", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_max_turns — max turns reached] Parte 1…\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
        toolCalls: ["gdocs_write"],
        numTurns: 24,
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.",
        toolCalls: ["gdrive_upload"],
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nno debería ejecutarse" }),
    );
    await fastRunner.execute({
      taskId: "sdk-resume-then-auth",
      runId: "run-sdk-resume-then-auth",
      title: "Tarea",
      description: "Haz algo largo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
  });

  // Each alternative alone: the SDK's typed class with other wording, and the
  // CLI's dead-login wording when the class did not arrive.
  it.each([
    "authentication_failed, status n/a: Please run /login",
    "unknown, status n/a: Failed to authenticate: OAuth session expired and could not be refreshed",
  ])("the 09-19 dead-login marker is an auth-class failure: %s", async (detail) => {
    const deadLogin = () =>
      makeSdkResult({
        text: `[error_api_response — ${detail}] No content produced.\n\nSTATUS: BLOCKED — SDK reported an API error with zero streamed output.`,
      });
    mockQuerySdk.mockResolvedValueOnce(deadLogin());
    mockQuerySdk.mockResolvedValueOnce(deadLogin());
    const result = await fastRunner.execute({
      taskId: "sdk-auth-3",
      runId: "run-sdk-auth-3",
      title: "Tarea",
      description: "Haz algo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(outputText(result)).toContain("claude /login");
    expect(outputText(result)).not.toContain("error_api_response");
  });

  it("R2 C2: leg-1's streamed work survives when leg-2 returns only a thin closer", async () => {
    const longBody =
      "Análisis del corpus: " + "hallazgo relevante. ".repeat(20);
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: `[error_max_turns — max turns reached] Partial response below — turn/budget limit hit before completion.\n\n${longBody}\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported error_max_turns; content above is partial and the task did not formally complete.`,
        numTurns: 24,
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "Listo.\n\nSTATUS: DONE" }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-thin-closer",
      runId: "run-sdk-thin-closer",
      title: "Analiza",
      description: "Analiza el corpus",
    });
    expect(outputText(result)).toContain("hallazgo relevante");
  });

  it("R2 W4: a [timeout leg does NOT auto-resume (router already abandoned the reply)", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[timeout after 900000ms — partial output preserved]\nAvance…",
      }),
    );
    await fastRunner.execute({
      taskId: "sdk-timeout",
      runId: "run-sdk-timeout",
      title: "Tarea",
      description: "Haz algo largo",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(tracedEvents("recovery.leg_started")).toEqual([]);
  });

  it("a task ABOUT a 401 (no SDK error marker) keeps its content — no retry, no escalation", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "Tu API devuelve 401 porque el header Authorization va vacío — revisa el token del cliente.\n\nSTATUS: DONE",
      }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-about-401",
      runId: "run-sdk-about-401",
      title: "Debug API",
      description: "Explica por qué mi API devuelve 401",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(outputText(result)).toContain("Authorization");
    expect(tracedEvents("recovery.leg_started")).toEqual([]);
    expect(tracedEvents("answer.replaced")).toEqual([]);
  });
});

describe("R4 audit W1 — a thrown resume still counts as THE recovery leg", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
  });

  it("cap + resume-throw + 401-in-partial fires exactly 2 legs, never 3", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_max_turns — API Error: 401 authentication_error mid-run] Parte 1…\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
        numTurns: 24,
      }),
    );
    mockQuerySdk.mockRejectedValueOnce(new Error("provider down"));
    // If the auth gate re-fired, a third queued value would be consumed:
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nno debería ejecutarse" }),
    );

    const result = await fastRunner.execute({
      taskId: "sdk-three-leg",
      runId: "run-sdk-three-leg",
      title: "Tarea",
      description: "Haz algo largo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(outputText(result)).toContain("Parte 1");
    expect(tracedEvents("recovery.leg_failed")).toEqual([
      {
        taskId: "sdk-three-leg",
        name: "recovery.leg_failed",
        attrs: { kind: "auto_resume", path: "sdk" },
      },
    ]);
  });
});

// ────────────────────────────────────────────────────────────────────
// SDK last line (2026-10-23): after the SDK leg(s) fail, an armed fallback
// runs the request on the openai path (inferWithToolsLastline) through the
// same post-processing. Never after a side-effecting leg 1 (no replay).
// ────────────────────────────────────────────────────────────────────
describe("SDK last line on the fast-runner chat path", () => {
  const FW_MODEL = "accounts/fireworks/models/x-test";
  const AUTH_FAIL =
    "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.";
  const mockLastline = vi.mocked(inferWithToolsLastline);
  const mockSdkLastline = vi.mocked(sdkLastline);
  let warn: ReturnType<typeof vi.spyOn>;
  const warned = (needle: string): boolean =>
    warn.mock.calls.some((c: unknown[]) => String(c[0]).includes(needle));
  const lastlineTraces = () =>
    vi
      .mocked(emitTraceEvent)
      .mock.calls.map((c) => c[0])
      .filter((ev) => ev.name === "inference.lastline");

  beforeEach(() => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    warn.mockRestore();
  });

  it("(vii) SDK throw + armed → the openai path runs once on the last line", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockRejectedValueOnce(new Error("sdk subprocess died"));
    mockLastline.mockResolvedValueOnce(
      makeInferResult({
        content: "Respuesta del último recurso.\n\nSTATUS: DONE",
        model: FW_MODEL,
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-throw",
      runId: "run-ll-throw",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(mockLastline).toHaveBeenCalledTimes(1);
    expect(mockInferWithTools).not.toHaveBeenCalled();
    expect(
      warned("[fast-runner] sdk last line engaged task=ll-throw reason=throw model=" + FW_MODEL),
    ).toBe(true);
    // The cause reaches the journal line.
    expect(warned(`model=${FW_MODEL} err=sdk subprocess died`)).toBe(true);
    expect(result.success).toBe(true);
    expect(outputText(result)).toBe("Respuesta del último recurso.");
    expect(result.tokenUsage?.actualModel).toBe(FW_MODEL);
    expect(lastlineTraces()).toEqual([
      {
        taskId: "ll-throw",
        runId: "run-ll-throw",
        name: "inference.lastline",
        attrs: { provider: "fallback", model: FW_MODEL, reason: "throw" },
      },
    ]);
  });

  it("(viii) auth retry still failing, no side-effecting tool in leg 1 → last line", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_read"] }),
    );
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult({ text: AUTH_FAIL }));
    mockLastline.mockResolvedValueOnce(
      makeInferResult({ content: "Listo.\n\nSTATUS: DONE", model: FW_MODEL }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-auth",
      runId: "run-ll-auth",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).toHaveBeenCalledTimes(1);
    expect(
      warned("[fast-runner] sdk last line engaged task=ll-auth reason=auth model=" + FW_MODEL),
    ).toBe(true);
    expect(outputText(result)).toBe("Listo.");
    expect(outputText(result)).not.toContain("Credenciales");
    expect(result.tokenUsage?.actualModel).toBe(FW_MODEL);
    expect(lastlineTraces()).toEqual([
      {
        taskId: "ll-auth",
        runId: "run-ll-auth",
        name: "inference.lastline",
        attrs: { provider: "fallback", model: FW_MODEL, reason: "auth" },
      },
    ]);
    // The hand-over to the last line is not an escalation, and the auth leg
    // that failed auth again completed — it did not throw.
    expect(tracedEvents("answer.replaced")).toEqual([]);
    expect(tracedEvents("recovery.leg_failed")).toEqual([]);
  });

  it("(ix) auth retry still failing after a side-effecting leg 1 → NO last line, today's apology", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_write"] }),
    );
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult({ text: AUTH_FAIL }));

    const result = await fastRunner.execute({
      taskId: "ll-auth-se",
      runId: "run-ll-auth-se",
      title: "Tarea",
      description: "Escribe el archivo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(warned("sdk last line engaged")).toBe(false);
    expect(lastlineTraces()).toEqual([]);
    expect(outputText(result)).toContain(
      "Credenciales del proveedor de inferencia inválidas",
    );
  });

  it("(vii-c) the reason=throw line carries the cause on one line, capped at 200 chars", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    const longCause = `subprocess died\n  at spawn (node:internal)\n${"x".repeat(400)}`;
    mockQuerySdk.mockRejectedValueOnce(new Error(longCause));
    mockLastline.mockResolvedValueOnce(
      makeInferResult({ content: "Listo.\n\nSTATUS: DONE", model: FW_MODEL }),
    );

    await fastRunner.execute({
      taskId: "ll-throw-long",
      runId: "run-ll-throw-long",
      title: "Tarea",
      description: "Haz algo",
    });

    const line = warn.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .find((l: string) => l.includes("reason=throw"));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/\n/);
    const errSeg = line!.slice(line!.indexOf(" err=") + " err=".length);
    expect(errSeg.startsWith("subprocess died at spawn (node:internal) x")).toBe(
      true,
    );
    expect(errSeg.length).toBeLessThanOrEqual(200);
  });

  it.each(["BudgetExhaustedError", "SecretScrubUnavailableError"])(
    "(vii-b) SDK throws %s + armed → NO last line, the error propagates",
    async (name) => {
      mockSdkLastline.mockReturnValue({ model: FW_MODEL });
      mockQuerySdk.mockRejectedValueOnce(
        Object.assign(new Error(`synthetic ${name}`), { name }),
      );

      const out = await fastRunner
        .execute({
          taskId: "ll-nope",
          runId: "run-ll-nope",
          title: "Tarea",
          description: "Haz algo",
        })
        .catch((e: unknown) => e);

      expect(mockLastline).not.toHaveBeenCalled();
      expect(mockInferWithTools).not.toHaveBeenCalled();
      expect(warned("sdk last line engaged")).toBe(false);
      expect(lastlineTraces()).toEqual([]);
      expect(JSON.stringify(out, Object.getOwnPropertyNames(out ?? {}))).toContain(
        `synthetic ${name}`,
      );
    },
  );

  it("(ix-b) the auth leg runs a side-effecting tool, then fails auth again → NO last line, apology kept", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_read"] }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: AUTH_FAIL, toolCalls: ["file_write"] }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-auth-l2",
      runId: "run-ll-auth-l2",
      title: "Tarea",
      description: "Escribe el archivo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
    expect(outputText(result)).toContain(
      "Credenciales del proveedor de inferencia inválidas",
    );
  });

  it("(ix-c) a confirmation pending after the auth leg → NO last line", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult({ text: AUTH_FAIL }));
    mockQuerySdk.mockImplementationOnce(async () => {
      const ctx = currentExecutionContext()!;
      ctx.setPendingConfirmation("wp_delete", { id: 7 });
      ctx.recordGatedCall("wp_delete");
      return makeSdkResult({ text: AUTH_FAIL, toolCalls: ["wp_delete"] });
    });

    await fastRunner.execute({
      taskId: "ll-auth-pc",
      runId: "run-ll-auth-pc",
      title: "Tarea",
      description: "Borra el post",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
  });

  it("(x-b) armed, SDK leg 1 succeeds → no last line", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "Hecho.\n\nSTATUS: DONE", toolCalls: ["web_search"] }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-ok",
      runId: "run-ll-ok",
      title: "Tarea",
      description: "Busca algo",
    });

    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
    expect(outputText(result)).toBe("Hecho.");
    expect(result.tokenUsage?.actualModel).toBe("claude-sonnet-4-6");
  });

  const OVERLOADED_EMPTY =
    "[error_api_response — overloaded, status 529: Overloaded] No content produced.\n\nSTATUS: BLOCKED — SDK reported an API error with zero streamed output.";
  const OVERLOADED_PARTIAL =
    "[error_api_response — overloaded, status 529: Overloaded] Partial response below — the turn ended on an API error.\n\nArchivo escrito con el resumen.\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported an API error; content above is partial and the task did not formally complete.";

  it("(xi) overloaded API error, reads only in leg 1 → last line, reason api_error", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: OVERLOADED_EMPTY,
        toolCalls: ["web_search"],
        errorClass: "overloaded",
      }),
    );
    mockLastline.mockResolvedValueOnce(
      makeInferResult({ content: "Listo.\n\nSTATUS: DONE", model: FW_MODEL }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api",
      runId: "run-ll-api",
      title: "Tarea",
      description: "Busca algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(mockLastline).toHaveBeenCalledTimes(1);
    expect(
      warned(
        `[fast-runner] sdk last line engaged task=ll-api reason=api_error class=overloaded model=${FW_MODEL}`,
      ),
    ).toBe(true);
    expect(lastlineTraces()).toEqual([
      {
        taskId: "ll-api",
        runId: "run-ll-api",
        name: "inference.lastline",
        attrs: {
          provider: "fallback",
          model: FW_MODEL,
          reason: "api_error",
          errorClass: "overloaded",
        },
      },
    ]);
    expect(outputText(result)).toBe("Listo.");
    expect(result.tokenUsage?.actualModel).toBe(FW_MODEL);
  });

  it("(xi-u) api_error last line: the reported usage is the abandoned SDK leg plus the fallback run", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: OVERLOADED_EMPTY,
        errorClass: "overloaded",
        usage: {
          promptTokens: 300,
          completionTokens: 7,
          cacheReadTokens: 200,
          cacheCreationTokens: 50,
        },
      }),
    );
    mockLastline.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo.\n\nSTATUS: DONE",
        model: FW_MODEL,
        totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api-usage",
      runId: "run-ll-api-usage",
      title: "Tarea",
      description: "Busca algo",
    });

    expect(mockLastline).toHaveBeenCalledTimes(1);
    expect(result.tokenUsage).toEqual({
      promptTokens: 1300,
      completionTokens: 107,
      cacheReadTokens: 200,
      cacheCreationTokens: 50,
      actualModel: FW_MODEL,
      // The SDK leg's own dollars plus the fallback run at its model.
      actualCostUsd: 0.01 + calculateCost(FW_MODEL, 1000, 100, 0, 0),
    });
  });

  it("(xi-u0) an abandoned SDK leg with zero cache counts adds no cache fields to a fallback run without them", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: OVERLOADED_EMPTY,
        errorClass: "overloaded",
        usage: {
          promptTokens: 300,
          completionTokens: 7,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
        },
      }),
    );
    mockLastline.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo.\n\nSTATUS: DONE",
        model: FW_MODEL,
        totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api-usage0",
      runId: "run-ll-api-usage0",
      title: "Tarea",
      description: "Busca algo",
    });

    expect(result.tokenUsage).toEqual({
      promptTokens: 1300,
      completionTokens: 107,
      actualModel: FW_MODEL,
      actualCostUsd: 0.01 + calculateCost(FW_MODEL, 1000, 100, 0, 0),
    });
  });

  it("(viii-u) auth last line: the reported usage is both abandoned SDK legs plus the fallback run", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    const sdkUsage = {
      promptTokens: 400,
      completionTokens: 5,
      cacheReadTokens: 100,
      cacheCreationTokens: 20,
    };
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: AUTH_FAIL, usage: sdkUsage }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: AUTH_FAIL, usage: sdkUsage }),
    );
    mockLastline.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo.\n\nSTATUS: DONE",
        model: FW_MODEL,
        totalUsage: {
          prompt_tokens: 1000,
          completion_tokens: 100,
          cache_read_tokens: 1,
        },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-auth-usage",
      runId: "run-ll-auth-usage",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).toHaveBeenCalledTimes(1);
    expect(result.tokenUsage).toEqual({
      promptTokens: 1800,
      completionTokens: 110,
      cacheReadTokens: 201,
      cacheCreationTokens: 40,
      actualModel: FW_MODEL,
      // Both SDK legs' own dollars plus the fallback run (its cache read
      // included) at its model.
      actualCostUsd: 0.01 + 0.01 + calculateCost(FW_MODEL, 1000, 100, 1, 0),
    });
  });

  it("(vii-u) SDK throw last line: the throw carries no usage, only the fallback run is reported", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockRejectedValueOnce(new Error("sdk subprocess died"));
    mockLastline.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo.\n\nSTATUS: DONE",
        model: FW_MODEL,
        totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-throw-usage",
      runId: "run-ll-throw-usage",
      title: "Tarea",
      description: "Haz algo",
    });

    // No cache field on either side → none reported.
    expect(result.tokenUsage).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      actualModel: FW_MODEL,
    });
  });

  it("(xii) overloaded API error after a side-effecting leg 1 → NO last line, today's text", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: OVERLOADED_PARTIAL,
        toolCalls: ["file_write"],
        errorClass: "overloaded",
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api-se",
      runId: "run-ll-api-se",
      title: "Tarea",
      description: "Escribe el resumen",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(outputText(result)).toContain("Archivo escrito con el resumen.");
  });

  it("(xv) model_not_found class, reads only → NO last line, today's text", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_api_response — model_not_found, status 404: model: claude-x-typo] No content produced.\n\nSTATUS: BLOCKED — SDK reported an API error with zero streamed output.",
        toolCalls: ["web_search"],
        errorClass: "model_not_found",
      }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api-nm",
      runId: "run-ll-api-nm",
      title: "Tarea",
      description: "Busca algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(warned("sdk last line engaged")).toBe(false);
    expect(lastlineTraces()).toEqual([]);
    expect(result.status).toBe("BLOCKED");
    expect(outputText(result)).toContain(
      "[error_api_response — model_not_found, status 404",
    );
  });

  it.each([
    "invalid_request",
    "max_output_tokens",
    "authentication_failed",
    "model_not_found",
  ])(
    "(xv-b) %s class (not allow-listed), reads only → NO last line",
    async (errorClass) => {
      mockSdkLastline.mockReturnValue({ model: FW_MODEL });
      // Neutral text: only the class decides here, never the auth regex.
      mockQuerySdk.mockResolvedValueOnce(
        makeSdkResult({
          text: "Error del proveedor.\n\nSTATUS: BLOCKED — SDK reported an API error.",
          toolCalls: ["web_search"],
          errorClass,
        }),
      );

      await fastRunner.execute({
        taskId: "ll-api-cls",
        runId: "run-ll-api-cls",
        title: "Tarea",
        description: "Busca algo",
      });

      expect(mockQuerySdk).toHaveBeenCalledTimes(1);
      expect(mockLastline).not.toHaveBeenCalled();
      expect(lastlineTraces()).toEqual([]);
    },
  );

  it("(xi-b) overloaded with a confirmation pending → NO last line", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockImplementationOnce(async () => {
      const ctx = currentExecutionContext()!;
      ctx.setPendingConfirmation("wp_delete", { id: 7 });
      ctx.recordGatedCall("wp_delete");
      return makeSdkResult({
        text: OVERLOADED_EMPTY,
        // Only the gated call: no side-effecting tool, so the pending
        // confirmation alone must hold the last line back.
        toolCalls: ["wp_delete"],
        errorClass: "overloaded",
      });
    });

    await fastRunner.execute({
      taskId: "ll-api-pc",
      runId: "run-ll-api-pc",
      title: "Tarea",
      description: "Borra el post",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
  });

  it("(xiii-b) unknown class with auth-shaped text → the auth retry path, not api_error", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_api_response — unknown, status n/a: API Error: 401 authentication_error: OAuth token has expired] No content produced.\n\nSTATUS: BLOCKED — SDK reported an API error with zero streamed output.",
        errorClass: "unknown",
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "Listo, reintentado.\n\nSTATUS: DONE" }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api-unk",
      runId: "run-ll-api-unk",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
    expect(outputText(result)).toBe("Listo, reintentado.");
  });

  it("(xiii) authentication_failed class → the auth retry path, not api_error", async () => {
    mockSdkLastline.mockReturnValue({ model: FW_MODEL });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_api_response — authentication_failed, status 401: OAuth token has expired] No content produced.\n\nSTATUS: BLOCKED — SDK reported an API error with zero streamed output.",
        errorClass: "authentication_failed",
      }),
    );
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "Listo, reintentado.\n\nSTATUS: DONE" }),
    );

    const result = await fastRunner.execute({
      taskId: "ll-api-auth",
      runId: "run-ll-api-auth",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(mockLastline).not.toHaveBeenCalled();
    expect(lastlineTraces()).toEqual([]);
    expect(outputText(result)).toBe("Listo, reintentado.");
  });

  it("(x) flag off (sdkLastline null): an SDK throw fails the task as today", async () => {
    mockQuerySdk.mockRejectedValueOnce(new Error("sdk subprocess died"));

    const result = await fastRunner.execute({
      taskId: "ll-off",
      runId: "run-ll-off",
      title: "Tarea",
      description: "Haz algo",
    });

    expect(mockLastline).not.toHaveBeenCalled();
    expect(mockInferWithTools).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toBe("sdk subprocess died");
  });
});

describe("/loop — unlimited task on the claude-sdk path (2026-08-27)", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
  });

  it("unlimited:true lifts the turn cap and the SDK wall-clock for THIS task only", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nListo.", numTurns: 3 }),
    );
    await fastRunner.execute({
      taskId: "loop-1",
      runId: "run-loop-1",
      title: "Tarea larga",
      description: "Corre hasta terminar",
      unlimited: true,
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    const args = mockQuerySdk.mock.calls[0][0];
    expect(args.maxTurns).toBeGreaterThanOrEqual(1_000_000);
    expect(args.unlimited).toBe(true);
  });

  it("without the flag the default cap stands and the wall-clock stays armed", async () => {
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await fastRunner.execute({
      taskId: "loop-0",
      runId: "run-loop-0",
      title: "Tarea",
      description: "Haz algo",
    });
    const args = mockQuerySdk.mock.calls[0][0];
    expect(args.maxTurns).toBeLessThan(1_000);
    expect(args.unlimited).toBeFalsy();
  });
});

// audit 2026-09-22: the 60 s heartbeat was started before early returns
// (no tools) and pre-try throws, so those paths never cleared it.
describe("fastRunner heartbeat lifecycle", () => {
  it("every 60 s heartbeat is cleared, including the no-tools early return", async () => {
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      vi.mocked(toolRegistry.getDefinitions).mockReturnValueOnce([]);
      const noTools = await fastRunner.execute({
        taskId: "task-hb0",
        runId: "run-hb0",
        title: "t",
        description: "d",
      });
      expect(noTools.success).toBe(false);

      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "STATUS: DONE\nok", messages: [] }),
      );
      await fastRunner.execute({
        taskId: "task-hb1",
        runId: "run-hb1",
        title: "t",
        description: "d",
      });

      const heartbeats = setSpy.mock.results
        .filter((_, i) => setSpy.mock.calls[i][1] === 60_000)
        .map((r) => r.value);
      expect(heartbeats.length).toBe(1);
      const cleared = new Set(clearSpy.mock.calls.map((c) => c[0]));
      for (const h of heartbeats) expect(cleared.has(h)).toBe(true);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});

describe("claude-sdk path: vision", () => {
  it("an image on the user turn reaches the SDK call with its media type and data", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await fastRunner.execute({
      taskId: "task-vision-sdk",
      runId: "run-vision-sdk",
      title: "t",
      description: "describe la imagen",
      conversationHistory: [
        { role: "user", content: "¿qué ves?", imageUrl: "data:image/png;base64,iVBORw0KGgo=" },
      ],
    });
    const args = mockQuerySdk.mock.calls[0]![0] as { images?: unknown };
    expect(args.images).toEqual([{ mediaType: "image/png", data: "iVBORw0KGgo=" }]);
  });
});

// ────────────────────────────────────────────────────────────────────
// Audit 2026-09-22 batch C — prefix stability
// ────────────────────────────────────────────────────────────────────
describe("prompt prefix stability (audit 2026-09-22 batch C)", () => {
  it("context-01: essentials go in a cacheable:false message, not the stable prefix", async () => {
    vi.mocked(getEssentialFacts).mockReturnValue("ESSENTIALS-BLOCK" as never);
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute({
      taskId: "task-ess",
      runId: "run-ess",
      title: "t",
      description: "stable###CACHE_BREAK###variable",
      conversationHistory: [{ role: "user", content: "hola" }],
    });
    const msgs = mockInferWithTools.mock.calls[0]![0] as ChatMessage[];
    const ess = msgs.filter((m) => m.content === "ESSENTIALS-BLOCK");
    expect(ess).toHaveLength(1);
    expect(ess[0]!.cacheable).toBe(false);
  });

  it("splits the description on the cache-break marker: stable half first, variable half in a later cacheable:false message", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute({
      taskId: "task-split",
      runId: "run-split",
      title: "t",
      description: "stable###CACHE_BREAK###variable",
      conversationHistory: [{ role: "user", content: "hola" }],
    });
    const msgs = mockInferWithTools.mock.calls[0]![0] as ChatMessage[];
    expect(msgs[0]!.role).toBe("system");
    expect(msgs[0]!.content).toMatch(/^stable/);
    expect(msgs[0]!.content).not.toContain("variable");
    expect(msgs[0]!.content).not.toContain("###CACHE_BREAK###");
    const variable = msgs
      .slice(1)
      .filter((m) => m.role === "system" && m.content === "variable");
    expect(variable).toHaveLength(1);
    expect(variable[0]!.cacheable).toBe(false);
  });

  it("context-01 (claude-sdk path): essentials land in the user prompt, not systemPrompt", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    vi.mocked(getEssentialFacts).mockReturnValue("ESSENTIALS-BLOCK" as never);
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await fastRunner.execute({
      taskId: "task-ess-sdk",
      runId: "run-ess-sdk",
      title: "t",
      description: "stable###CACHE_BREAK###variable",
      conversationHistory: [{ role: "user", content: "hola" }],
    });
    const args = mockQuerySdk.mock.calls[0]![0] as {
      prompt: unknown;
      systemPrompt: string;
    };
    expect(args.systemPrompt).not.toContain("ESSENTIALS-BLOCK");
    expect(JSON.stringify(args.prompt)).toContain("ESSENTIALS-BLOCK");
  });

  describe("context-04: deferred text catalog", () => {
    const seven = Array.from({ length: 7 }, (_, i) => ({
      type: "function" as const,
      function: {
        name: `t${i}`,
        description: "d",
        parameters: { type: "object", properties: {}, required: [] },
      },
    }));
    const prev = process.env.TOOL_SEARCH_ENABLED;
    afterEach(() => {
      if (prev === undefined) delete process.env.TOOL_SEARCH_ENABLED;
      else process.env.TOOL_SEARCH_ENABLED = prev;
    });

    async function runSdk(): Promise<void> {
      mockGetConfig.mockReturnValue(SDK_CONFIG);
      vi.mocked(toolRegistry.getDefinitions).mockReturnValue(seven as never);
      vi.mocked(toolRegistry.getDeferredCatalog).mockReturnValue(
        "[DEFERRED TOOLS]" as never,
      );
      mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
      await fastRunner.execute({
        taskId: "task-cat",
        runId: "run-cat",
        title: "t",
        description: "d",
        tools: seven.map((t) => t.function.name),
      });
    }

    it("is skipped on the claude-sdk path when tool search is armed", async () => {
      process.env.TOOL_SEARCH_ENABLED = "true";
      await runSdk();
      expect(toolRegistry.getDeferredCatalog).not.toHaveBeenCalled();
      expect(JSON.stringify(mockQuerySdk.mock.calls[0]![0])).not.toContain(
        "[DEFERRED TOOLS]",
      );
    });

    it("is still built when tool search is off", async () => {
      delete process.env.TOOL_SEARCH_ENABLED;
      await runSdk();
      expect(toolRegistry.getDeferredCatalog).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mockQuerySdk.mock.calls[0]![0])).toContain(
        "[DEFERRED TOOLS]",
      );
    });
  });
});

describe("DENUE high-stakes guard — interactive flag at the call site (2026-09-29)", () => {
  // A scheduled task (interactive:false) got the chat-only advisory, obeyed it
  // on Sonnet 5.5 and failed: no router re-run exists outside chat.
  const run = async (interactive: boolean | undefined) => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute({
      taskId: "task-hs",
      runId: "run-hs",
      title: "[Scheduled] Reporte diario",
      description: "Busca oportunidades de negocio en pharma con el DENUE.",
      tools: ["web_search"],
      interactive,
    });
    const msgs = mockInferWithTools.mock.calls[0]![0] as ChatMessage[];
    return msgs.map((m) => (typeof m.content === "string" ? m.content : ""));
  };

  it("interactive:false without shell_exec/http_fetch injects no DENUE guard", async () => {
    const contents = await run(false);
    expect(contents.some((c) => c.includes("DENUE ANALYZER"))).toBe(false);
  });

  it("interactive undefined still injects the advisory", async () => {
    const contents = await run(undefined);
    const guard = contents.find((c) => c.includes("DENUE ANALYZER"));
    expect(guard).toBeDefined();
    expect(guard).toContain(
      "Necesito `shell_exec` para correr este query del DENUE Analyzer.",
    );
  });
});

describe("DENUE guard fires only on a DENUE mention the user wrote (2026-09-29)", () => {
  // Operator: "if I don't mention DENUE, the analyzer is not activated."
  const persona =
    "## Identidad\nEres Jarvis.\n## Proyectos activos\n- denue-data-analysis — DENUE Analyzer (uncharted)";
  const guardOf = async (input: Parameters<typeof fastRunner.execute>[0]) => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute(input);
    const msgs = mockInferWithTools.mock.calls[0]![0] as ChatMessage[];
    return msgs
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .find((c) => c.includes("DENUE ANALYZER"));
  };
  const chat = (userText: string, tools: string[]) => ({
    taskId: "task-dg",
    runId: "run-dg",
    title: `Chat: ${userText.slice(0, 60)}`,
    description: persona,
    detectionText: userText,
    conversationHistory: [
      { role: "user" as const, content: `[Hoy es 2026-09-29]\n\n${userText}` },
    ],
    tools,
  });

  it("(a) chat without DENUE in the user message: the persona's project list does not fire it", async () => {
    expect(
      await guardOf(chat("dame las farmacias de Puebla", ["shell_exec"])),
    ).toBeUndefined();
  });

  it("(b) generic high-stakes words without DENUE do not fire it", async () => {
    expect(
      await guardOf(chat("top 5 oportunidades de negocio", ["shell_exec"])),
    ).toBeUndefined();
  });

  it("(c) DENUE mention with shell_exec → full variant", async () => {
    const guard = await guardOf(
      chat("consulta DENUE farmacias en Puebla", ["shell_exec"]),
    );
    expect(guard).toContain("⛔ DENUE ANALYZER QUERY DETECTED.");
    expect(guard).toContain("API PATH");
  });

  it("(c2) SQL path teaches the read-only role (ruling 5a 2026-10-18)", async () => {
    const guard = await guardOf(
      chat("consulta DENUE farmacias en Puebla", ["shell_exec"]),
    );
    expect(guard).toContain("psql -U mcp_readonly");
    expect(guard).not.toContain("psql -U postgres");
    const header = guard!.split("\n").find((l) => l.startsWith("═══ SQL PATH"));
    expect(header).toContain("-c '");
    expect(header).not.toContain('-c "');
  });

  it("(c3) every fenced SQL example passes the ruling-5a shell gate as taught", async () => {
    const guard = await guardOf(
      chat("consulta DENUE farmacias en Puebla", ["shell_exec"]),
    );
    const head = "docker exec supabase-db psql -U mcp_readonly -d postgres -c ";
    // One statement per call, one line (the gate refuses a newline in the span).
    const statements = [...guard!.matchAll(/```sql\n([\s\S]*?)```/g)].flatMap((m) =>
      m[1]!
        .split("\n")
        .filter((l) => !l.trim().startsWith("--"))
        .join(" ")
        .replace(/<metric>/g, "pob65_mas")
        .replace(/<SCIAN6>/g, "621211")
        .replace(/LIMIT N\b/g, "LIMIT 10")
        .replace(/\s+/g, " ")
        .split(";")
        .map((x) => x.trim())
        .filter(Boolean)
        .map((x) => `${x};`),
    );
    expect(statements.length).toBe(6);
    for (const sql of statements) {
      expect(validateShellCommand(`${head}'${sql}'`), sql).toMatchObject({ allowed: true });
    }
    expect(validateShellCommand(`${head}"${statements[0]}"`).allowed).toBe(false);
  });

  it("(c4) no single-quoted literal anywhere in the SQL PATH block, prose included", async () => {
    const guard = await guardOf(
      chat("consulta DENUE farmacias en Puebla", ["shell_exec"]),
    );
    const start = guard!.indexOf("═══ SQL PATH");
    const end = guard!.indexOf("═══ HARD RULES");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(guard!.slice(start, end).match(/(=|IN \(|LIKE)\s*'/i)).toBeNull();
  });

  it("(d) DENUE mention, interactive, no shell/http → advisory", async () => {
    const guard = await guardOf(
      chat("consulta DENUE farmacias en Puebla", ["web_search"]),
    );
    expect(guard).toContain(
      "Necesito `shell_exec` para correr este query del DENUE Analyzer.",
    );
  });

  it("(e) scheduled: DENUE only in the appended sent-before block → no guard", async () => {
    const own = "Reporte diario de oportunidades pharma.";
    expect(
      await guardOf({
        taskId: "task-dg-s",
        runId: "run-dg-s",
        title: "[Scheduled] Reporte — 2026-09-29",
        description: `${own}\n\n## YA ENVIADO en los últimos 14 días — NO lo repitas\n- DENUE: 1,200 farmacias en Puebla`,
        detectionText: own,
        tools: ["shell_exec"],
        interactive: false,
      }),
    ).toBeUndefined();
  });
});

// ────────────────────────────────────────────────────────────────────
// Confirmation gate on the claude-sdk path (2026-09-29). queryClaudeSdk is
// mocked; the mock stands in for wrapTool: it gates a high-risk call through
// the execution context fast-runner entered (the real module), exactly as
// the MCP bridge handler does.
// ────────────────────────────────────────────────────────────────────
/** The run's one-call card (queue 4l shape: first call's fields + `items`). */
const WP_DELETE_CARD = {
  toolName: "wp_delete",
  args: { id: 7 },
  items: [{ toolName: "wp_delete", args: { id: 7 } }],
};

describe("confirmation gate on the claude-sdk path", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
  });

  const gatingLeg =
    (text: string, interactiveSeen: boolean[] = []) =>
    async () => {
      const ctx = currentExecutionContext();
      if (!ctx)
        throw new Error("queryClaudeSdk ran outside the execution context");
      interactiveSeen.push(ctx.interactive);
      ctx.setPendingConfirmation("wp_delete", { id: 7 });
      ctx.recordGatedCall("wp_delete");
      return makeSdkResult({ text, toolCalls: ["wp_list_posts", "wp_delete"] });
    };

  it("surfaces pendingConfirmation in the output and drops the gated call from toolCalls", async () => {
    const seen: boolean[] = [];
    mockQuerySdk.mockImplementationOnce(
      gatingLeg("Voy a borrar el post 7 «Hola». ¿Procedo?", seen),
    );

    const result = await fastRunner.execute({
      taskId: "sdk-gate",
      runId: "run-sdk-gate",
      title: "Borra el post 7",
      description: "Borra el post 7",
    });

    expect(seen).toEqual([true]);
    expect(result.success).toBe(true);
    const output = result.output as {
      pendingConfirmation?: { toolName: string; args: Record<string, unknown> };
      toolCalls: string[];
      text: string;
    };
    expect(output.pendingConfirmation).toEqual(WP_DELETE_CARD);
    expect(result.toolCalls).toEqual(["wp_list_posts"]);
    expect(output.toolCalls).toEqual(["wp_list_posts"]);
    expect(output.text).toContain("¿Procedo?");
    // The model's own question is delivered: nothing replaces it.
    expect(tracedEvents("answer.replaced")).toEqual([]);
  });

  it("a short BLOCKED reply with a pending confirmation still completes (router must store it)", async () => {
    mockQuerySdk.mockImplementationOnce(
      gatingLeg("¿Procedo?\n\nSTATUS: BLOCKED — esperando confirmación"),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-gate-blocked",
      runId: "run-sdk-gate-blocked",
      title: "Borra el post 7",
      description: "Borra el post 7",
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(
      (result.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toBeDefined();
  });

  it("an empty reply with a pending confirmation gets the confirmation question", async () => {
    mockQuerySdk.mockImplementationOnce(gatingLeg(""));
    const result = await fastRunner.execute({
      taskId: "sdk-gate-empty",
      runId: "run-sdk-gate-empty",
      title: "Borra el post 7",
      description: "Borra el post 7",
    });
    expect((result.output as { text: string }).text).toBe(
      "Esta acción requiere tu confirmación: wp_delete. ¿Procedo?",
    );
    expect(tracedEvents("answer.replaced")).toEqual([
      {
        taskId: "sdk-gate-empty",
        name: "answer.replaced",
        attrs: { kind: "confirmation_prompt", path: "sdk" },
      },
    ]);
  });

  it("queue 4l: a card with two queued calls reaches the output whole, in order; the empty-reply question names both", async () => {
    mockQuerySdk.mockImplementationOnce(async () => {
      const ctx = currentExecutionContext()!;
      ctx.setPendingConfirmation("wp_delete", { id: 7 });
      ctx.recordGatedCall("wp_delete");
      expect(ctx.addPendingConfirmation("gmail_send", { to: "user27@example.com" })).toBe("queued");
      ctx.recordGatedCall("gmail_send");
      return makeSdkResult({ text: "", toolCalls: ["wp_delete", "gmail_send"] });
    });
    const result = await fastRunner.execute({
      taskId: "sdk-gate-list",
      runId: "run-sdk-gate-list",
      title: "Borra y avisa",
      description: "Borra el post 7 y avisa a user27@example.com",
    });
    const output = result.output as { pendingConfirmation?: unknown; text: string };
    expect(output.pendingConfirmation).toEqual({
      toolName: "wp_delete",
      args: { id: 7 },
      items: [
        { toolName: "wp_delete", args: { id: 7 } },
        { toolName: "gmail_send", args: { to: "user27@example.com" } },
      ],
    });
    expect(output.text).toBe(
      "Estas 2 acciones requieren tu confirmación: wp_delete, gmail_send. ¿Procedo?",
    );
    expect(result.toolCalls).toEqual([]);
  });

  it("a non-interactive run enters the context with interactive=false", async () => {
    const seen: boolean[] = [];
    mockQuerySdk.mockImplementationOnce(async () => {
      seen.push(currentExecutionContext()!.interactive);
      return makeSdkResult({ toolCalls: ["gmail_send"] });
    });
    const result = await fastRunner.execute({
      taskId: "sdk-gate-bg",
      runId: "run-sdk-gate-bg",
      title: "[Scheduled] Reporte",
      description: "Envía el reporte",
      interactive: false,
    });
    expect(seen).toEqual([false]);
    expect(result.toolCalls).toEqual(["gmail_send"]);
    expect(
      (result.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toBeUndefined();
  });

  it("the resume leg after a cap does not list a gated call as already executed", async () => {
    // A call the gate stopped without a pending (e.g. a placeholder refusal).
    mockQuerySdk.mockImplementationOnce(async () => {
      currentExecutionContext()!.recordGatedCall("wp_delete");
      return makeSdkResult({
        text: "[error_max_turns — max turns reached] parcial\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
        toolCalls: ["wp_list_posts", "wp_delete"],
      });
    });
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({ text: "STATUS: DONE\nListo el análisis." }),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-gate-resume",
      runId: "run-sdk-gate-resume",
      title: "Analiza y borra",
      description: "Analiza los posts y borra el 7",
    });
    const resumePrompt = mockQuerySdk.mock.calls[1][0].prompt as string;
    expect(resumePrompt).toContain("Herramientas YA ejecutadas");
    expect(resumePrompt).toContain("wp_list_posts");
    expect(resumePrompt).not.toContain("wp_delete");
    expect(result.toolCalls).not.toContain("wp_delete");
  });

  // Queue 3r: the pending confirmation ended the turn; a recovery leg in the
  // same context would only meet refusals (and pay for them).
  it("3r: a cap after a pending confirmation runs NO resume leg", async () => {
    mockQuerySdk.mockImplementationOnce(
      gatingLeg(
        "[error_max_turns — max turns reached] parcial\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
      ),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-gate-cap-3r",
      runId: "run-sdk-gate-cap-3r",
      title: "Analiza y borra",
      description: "Analiza los posts y borra el 7",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(
      (result.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toEqual(WP_DELETE_CARD);
    expect(result.toolCalls).not.toContain("wp_delete");
  });

  it("3r: an auth-class failure after a pending confirmation runs NO auth retry", async () => {
    mockQuerySdk.mockImplementationOnce(
      gatingLeg(
        "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.",
      ),
    );
    const result = await fastRunner.execute({
      taskId: "sdk-gate-auth-3r",
      runId: "run-sdk-gate-auth-3r",
      title: "Borra el post 7",
      description: "Borra el post 7",
    });
    expect(mockQuerySdk).toHaveBeenCalledTimes(1);
    expect(
      (result.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toEqual(WP_DELETE_CARD);
  });

  it("W4: a confirmation gated on the RESUME leg reaches the output (the leg runs in the task's context)", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_max_turns — max turns reached] parcial\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
        toolCalls: ["wp_list_posts"],
      }),
    );
    mockQuerySdk.mockImplementationOnce(
      gatingLeg("STATUS: DONE\nVoy a borrar el post 7. ¿Procedo?"),
    );
    const outer = new TaskExecutionContext("sdk-gate-resume-leg", true, {
      routerRoot: true,
      chatOrigin: true,
    });
    const result = await runWithExecutionContext(outer, () =>
      fastRunner.execute({
        taskId: "sdk-gate-resume-leg",
        runId: "run-sdk-gate-resume-leg",
        title: "Analiza y borra",
        description: "Analiza los posts y borra el 7",
      }),
    );
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(
      (result.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toEqual(WP_DELETE_CARD);
    expect(outer.getPendingConfirmation()).toBeNull();
    expect(result.toolCalls).not.toContain("wp_delete");
  });

  it("W4: a confirmation gated on the AUTH-retry leg reaches the output", async () => {
    mockQuerySdk.mockResolvedValueOnce(
      makeSdkResult({
        text: "[error_during_execution — API Error: 401 authentication_error: OAuth token has expired]\n\nSTATUS: BLOCKED — provider error.",
      }),
    );
    mockQuerySdk.mockImplementationOnce(
      gatingLeg("STATUS: DONE\nVoy a borrar el post 7. ¿Procedo?"),
    );
    const outer = new TaskExecutionContext("sdk-gate-auth-leg", true, {
      routerRoot: true,
      chatOrigin: true,
    });
    const result = await runWithExecutionContext(outer, () =>
      fastRunner.execute({
        taskId: "sdk-gate-auth-leg",
        runId: "run-sdk-gate-auth-leg",
        title: "Borra el post 7",
        description: "Borra el post 7",
      }),
    );
    expect(mockQuerySdk).toHaveBeenCalledTimes(2);
    expect(
      (result.output as { pendingConfirmation?: unknown }).pendingConfirmation,
    ).toEqual(WP_DELETE_CARD);
    expect(outer.getPendingConfirmation()).toBeNull();
  });

  it("W3: the runner's context can ask only inside a router-tracked root dispatch of the same task", async () => {
    const seen: Array<boolean | undefined> = [];
    const probe = async () => {
      seen.push(currentExecutionContext()?.canAskOperator);
      return makeSdkResult({ text: "STATUS: DONE\nok" });
    };
    const run = (taskId: string, outer?: TaskExecutionContext) => {
      mockQuerySdk.mockImplementationOnce(probe);
      const go = () =>
        fastRunner.execute({
          taskId,
          runId: `run-${taskId}`,
          title: "t",
          description: "d",
        });
      return outer ? runWithExecutionContext(outer, go) : go();
    };
    await run(
      "w3-root",
      new TaskExecutionContext("w3-root", true, {
        routerRoot: true,
        chatOrigin: true,
      }),
    );
    await run(
      "w3-child",
      new TaskExecutionContext("w3-child", true, { chatOrigin: true }),
    );
    await run(
      "w3-other",
      new TaskExecutionContext("w3-parent", true, { routerRoot: true }),
    );
    await run("w3-direct");
    expect(seen).toEqual([true, false, false, false]);
  });
});

// jarvis-pull: an external agent's request runs as a chat turn with a
// read-only research toolset. It must get the FULL split KB (not the
// read-only enforce-only collapse), never operator-private memory (JME
// recall, essentials), and a hard tool-round cap.
describe("external request (jarvis-pull)", () => {
  const fact: JmeRecallResult = {
    id: 11,
    factText: "Fede prefers tables for competitive analysis",
    category: "preference",
    sourceTask: "t0",
    score: 0.9,
    ts: 1,
  };
  const turn = (external?: { maxRounds: number }) =>
    fastRunner.execute({
      taskId: "task-ext",
      runId: "run-ext",
      title: "CRM jarvis-pull: mercado",
      description: "stable###CACHE_BREAK###variable",
      tools: ["web_search", "file_read"],
      conversationHistory: [
        {
          role: "user",
          content: "¿Cómo va la inversión publicitaria digital en México?",
        },
      ],
      ...(external && { external }),
    });
  const lastMessages = () =>
    (mockInferWithTools.mock.calls.at(-1)![0] as ChatMessage[]).map((m) =>
      String(m.content),
    );

  it("gets the policy-filtered KB (no private paths), no JME recall, essentials or Jev shadow", async () => {
    vi.mocked(getEssentialFacts).mockReturnValue("ESSENTIALS-BLOCK" as never);
    mockQueryMemory.mockResolvedValue([fact]);
    // Stand-in KB honouring the path filter the runner passes (the real
    // filtering is pinned in kb-injection.test.ts).
    vi.mocked(buildKnowledgeBaseSections).mockImplementationOnce(
      (_tools, _msg, _tag, allowed) => ({
        stable: [
          "knowledge/people/someone.md",
          "projects/session-brief/CURRENT.md",
          "knowledge/domain/tv-tarifas.md",
        ]
          .filter((p) => !allowed || allowed({ path: p, tags: "[]" }))
          .map((p) => `### ${p}`)
          .join("\n"),
        variable: null,
      }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await turn({ maxRounds: 8 });
    expect(buildKnowledgeBaseSections).toHaveBeenCalledTimes(1);
    expect(vi.mocked(buildKnowledgeBaseSections).mock.calls[0]![3]).toBe(
      isExternalKbInjectable,
    );
    expect(buildKnowledgeBaseSection).not.toHaveBeenCalled();
    expect(getEssentialFacts).not.toHaveBeenCalled();
    expect(mockQueryMemory).not.toHaveBeenCalled();
    expect(shadowKbRows).not.toHaveBeenCalled();
    const prompt = lastMessages().join("\n");
    expect(prompt).toContain("knowledge/domain/tv-tarifas.md");
    expect(prompt).not.toContain("knowledge/people/");
    expect(prompt).not.toContain("session-brief");
    expect(prompt).not.toContain("ESSENTIALS-BLOCK");
    expect(lastMessages().some((m) => m.startsWith("[JME MEMORY"))).toBe(false);
  });

  it("W3: a DENUE mention injects no high-stakes advisory for an external request", async () => {
    const run = async (external?: { maxRounds: number }) => {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({ content: "STATUS: DONE\nok" }),
      );
      await fastRunner.execute({
        taskId: "task-ext-denue",
        runId: "run-ext-denue",
        title: "CRM jarvis-pull: farmacias",
        description: "stable###CACHE_BREAK###variable",
        tools: ["web_search"],
        conversationHistory: [
          { role: "user", content: "¿Cuántas farmacias hay en Puebla según el DENUE?" },
        ],
        ...(external && { external }),
      });
      return lastMessages().some((m) => m.includes("DENUE ANALYZER"));
    };
    expect(await run({ maxRounds: 8 })).toBe(false);
    expect(await run()).toBe(true); // control: same turn without the flag
  });

  it("OpenAI path: the executor refuses a tool outside the run's list", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await turn({ maxRounds: 8 });
    const executor = mockInferWithTools.mock.calls[0]![2] as (
      n: string,
      a: Record<string, unknown>,
    ) => Promise<string>;
    expect(await executor("memory_search", { query: "x" })).toBe(
      TOOL_NOT_AVAILABLE,
    );
  });

  it("SDK path: the query runs under a context carrying the run's tool list", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    let seen: readonly string[] | undefined;
    mockQuerySdk.mockImplementationOnce(async () => {
      seen = currentExecutionContext()?.externalTools;
      return makeSdkResult();
    });
    await turn({ maxRounds: 8 });
    expect(seen).toEqual(["web_search", "file_read"]);
  });

  it("OpenAI path: a double cap writes no checkpoint and asks no ¿Sigo?", async () => {
    for (const part of ["Parte 1…", "Parte 2…"]) {
      mockInferWithTools.mockResolvedValueOnce(
        makeInferResult({
          content: part,
          exitReason: "max_rounds",
          roundsCompleted: 8,
        }),
      );
    }
    const result = await turn({ maxRounds: 8 });
    expect(mockWriteCheckpoint).not.toHaveBeenCalled();
    expect(outputText(result) ?? "").not.toContain("¿Sigo?");
  });

  it("SDK path: a double cap writes no checkpoint and asks no ¿Sigo?", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    const capped = (part: string) =>
      makeSdkResult({
        text: `[error_max_turns — max turns reached] ${part}\n\nSTATUS: DONE_WITH_CONCERNS — partial.`,
        numTurns: 8,
      });
    mockQuerySdk.mockResolvedValueOnce(capped("Parte 1…"));
    mockQuerySdk.mockResolvedValueOnce(capped("Parte 2…"));
    const result = await turn({ maxRounds: 8 });
    expect(mockWriteCheckpoint).not.toHaveBeenCalled();
    expect(outputText(result) ?? "").not.toContain("¿Sigo?");
  });

  it("control: the same read-only turn without the flag collapses the KB and injects essentials + JME", async () => {
    vi.mocked(getEssentialFacts).mockReturnValue("ESSENTIALS-BLOCK" as never);
    mockQueryMemory.mockResolvedValue([fact]);
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await turn();
    expect(buildKnowledgeBaseSection).toHaveBeenCalledTimes(1);
    expect(buildKnowledgeBaseSections).not.toHaveBeenCalled();
    const msgs = lastMessages();
    expect(msgs).toContain("ESSENTIALS-BLOCK");
    expect(msgs.some((m) => m.startsWith("[JME MEMORY"))).toBe(true);
  });

  it("caps the SDK maxTurns at external.maxRounds", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await turn({ maxRounds: 8 });
    expect(mockQuerySdk.mock.calls[0]![0].maxTurns).toBe(8);
  });

  it("never raises the cap: a larger external.maxRounds keeps the scope default", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await turn({ maxRounds: 500 });
    const cap = mockQuerySdk.mock.calls[0]![0].maxTurns;
    expect(cap).toBeLessThan(500);
    expect(cap).toBeGreaterThan(8);
  });
});

// ────────────────────────────────────────────────────────────────────
// PROMPT_DUMP_DIR call site (queue 3v, audit R1 W2): one dump of the
// assembled array, before the provider branch, on both paths.
// ────────────────────────────────────────────────────────────────────
describe("prompt dump call site (PROMPT_DUMP_DIR)", () => {
  const mockDump = vi.mocked(dumpPrompt);
  const DUMP_DIR = "/nonexistent/prompt-dumps";
  const input = {
    taskId: "task-dump",
    runId: "run-dump",
    title: "t",
    description: "d",
  };

  it("claude-sdk path: dumps once, before queryClaudeSdk", async () => {
    mockGetConfig.mockReturnValue({ ...SDK_CONFIG, promptDumpDir: DUMP_DIR });
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await fastRunner.execute(input);
    expect(mockDump).toHaveBeenCalledTimes(1);
    expect(mockDump.mock.calls[0]![0]).toBe(DUMP_DIR);
    expect(mockDump.mock.calls[0]![1]).toBe("task-dump");
    expect(mockDump.mock.invocationCallOrder[0]).toBeLessThan(
      mockQuerySdk.mock.invocationCallOrder[0]!,
    );
  });

  it("claude-sdk path: never called when promptDumpDir is unset", async () => {
    mockGetConfig.mockReturnValue(SDK_CONFIG);
    mockQuerySdk.mockResolvedValueOnce(makeSdkResult());
    await fastRunner.execute(input);
    expect(mockQuerySdk).toHaveBeenCalled();
    expect(mockDump).not.toHaveBeenCalled();
  });

  it("openai path: dumps once, the same messages array inferWithTools gets", async () => {
    mockGetConfig.mockReturnValue({
      ...SDK_CONFIG,
      inferencePrimaryProvider: "openai",
      promptDumpDir: DUMP_DIR,
    });
    mockInferWithTools.mockResolvedValueOnce(makeInferResult());
    await fastRunner.execute(input);
    expect(mockDump).toHaveBeenCalledTimes(1);
    expect(mockDump.mock.calls[0]![2]).toBe(
      mockInferWithTools.mock.calls[0]![0],
    );
    expect(mockDump.mock.invocationCallOrder[0]).toBeLessThan(
      mockInferWithTools.mock.invocationCallOrder[0]!,
    );
  });
});

// ────────────────────────────────────────────────────────────────────
// W3 ruling A (ii), 2026-10-27 — injected grounding is numbers evidence
// ────────────────────────────────────────────────────────────────────
describe("injected grounding joins the numbers-evidence corpus (W3 ruling A (ii))", () => {
  afterEach(() => _resetToolEvidence());

  // A realistic essentials row: built from a stored `User: …\nJarvis: …`
  // exchange, so it carries a figure JARVIS stated (qa R1 C1).
  const essentialsRow =
    "• User: ¿cuántos clientes?\nJarvis: Tienes 4,321 clientes activos";

  it("records KB stable/variable + JME facts; never essentials, the precedent block or a prior assistant turn", async () => {
    vi.mocked(getEssentialFacts).mockReturnValue(essentialsRow as never);
    vi.mocked(buildKnowledgeBaseSections).mockReturnValue({
      stable: "KB-S: 2,222 tiendas",
      variable: "KB-V: 3,333 pedidos",
    });
    vi.mocked(buildPrecedentBlock).mockReturnValue("PREC: 5,555 entidades");
    mockQueryMemory.mockResolvedValueOnce([
      {
        id: 1,
        factText: "La campaña cerró con 4,444 leads",
        category: "event",
        sourceTask: "t0",
        score: 0.9,
        ts: 1,
      },
    ]);
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute({
      taskId: "task-inj",
      runId: "run-inj",
      title: "t",
      description: "stable###CACHE_BREAK###variable",
      tools: ["file_write"],
      conversationHistory: [
        { role: "user", content: "¿cuántos leads cerró la campaña?" },
        { role: "assistant", content: "Cerró con 6,666 leads." },
        { role: "user", content: "¿y cuántas tiendas tenemos ahora mismo?" },
      ],
    });
    // Non-vacuous: the precedent block really was injected. Essentials are
    // not, because the history already holds earlier turns.
    const msgs = mockInferWithTools.mock.calls[0]![0] as ChatMessage[];
    expect(msgs.some((m) => m.content === "PREC: 5,555 entidades")).toBe(true);
    expect(msgs.some((m) => m.content === essentialsRow)).toBe(false);
    const corpus = takeToolEvidence("task-inj");
    const all = corpus.join("\n");
    for (const f of ["2,222", "3,333", "4,444"]) expect(all).toContain(f);
    expect(all).not.toContain("4,321");
    expect(all).not.toContain("5,555");
    expect(all).not.toContain("6,666");
    const audit = auditNumbers(
      "Hay 2,222 tiendas, 3,333 pedidos y 4,444 leads; antes dije 6,666 y tienes 4,321 clientes activos.",
      corpus,
    );
    expect(audit.unverified).toEqual(["6,666", "4,321"]);
  });

  it("single-turn history: essentials reach the model but are never recorded as evidence", async () => {
    vi.mocked(getEssentialFacts).mockReturnValue(essentialsRow as never);
    vi.mocked(buildKnowledgeBaseSections).mockReturnValue({
      stable: "KB-S: 2,222 tiendas",
      variable: "",
    });
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute({
      taskId: "task-inj-one",
      runId: "run-inj-one",
      title: "t",
      description: "stable###CACHE_BREAK###variable",
      tools: ["file_write"],
      conversationHistory: [
        { role: "user", content: "¿cuántas tiendas tenemos ahora mismo?" },
      ],
    });
    // Non-vacuous: essentials really were injected.
    const msgs = mockInferWithTools.mock.calls[0]![0] as ChatMessage[];
    expect(msgs.some((m) => m.content === essentialsRow)).toBe(true);
    const corpus = takeToolEvidence("task-inj-one");
    const all = corpus.join("\n");
    expect(all).toContain("2,222");
    expect(all).not.toContain("4,321");
    const audit = auditNumbers(
      "Hay 2,222 tiendas y tienes 4,321 clientes activos.",
      corpus,
    );
    expect(audit.unverified).toEqual(["4,321"]);
  });

  it("read-only task: the single enforce-only KB section is recorded", async () => {
    vi.mocked(buildKnowledgeBaseSection).mockReturnValue("KB-1: 7,777 filas");
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "STATUS: DONE\nok" }),
    );
    await fastRunner.execute({
      taskId: "task-inj-ro",
      runId: "run-inj-ro",
      title: "t",
      description: "stable###CACHE_BREAK###variable",
      tools: ["file_read"],
      conversationHistory: [{ role: "user", content: "¿cuántas filas hay?" }],
    });
    expect(takeToolEvidence("task-inj-ro").join("\n")).toContain("7,777");
  });
});

// ────────────────────────────────────────────────────────────────────
// The hallucination retry leg: a failed leg-1 write that the retry then
// completes on the same target is done; anything short of positive
// evidence leaves it failed. The retry is cancellable with the task.
// ────────────────────────────────────────────────────────────────────
describe("hallucination retry — a write the retry completes counts as done", () => {
  const PATH_A = '{"path":"/tmp/x.txt","content":"hola"}';
  const PATH_B = '{"path":"/tmp/y.txt","content":"hola"}';
  const DOC = '{"document_id":"doc-12345678","text":"hola"}';
  const OK = '{"ok":true}';
  const FAIL = '{"error":"timeout after 30s"}';
  const call = (id: string, name: string, args = PATH_A): ChatMessage => ({
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
  });
  const res = (id: string, content: string): ChatMessage => ({
    role: "tool",
    content,
    tool_call_id: id,
  });

  /** Leg 1 ends with `leg1` and a success claim; the retry leg's messages
   *  repeat leg 1's as a prefix (as the real tool loop returns them), then
   *  the retry prompt, then `retryNew`. */
  async function run(
    leg1: ChatMessage[],
    retryNew: ChatMessage[],
    extra: { signal?: AbortSignal } = {},
    retry: { content?: string; exitReason?: string } = {},
  ) {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({ content: "✅ Escribí el archivo.", messages: leg1 }),
    );
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "✅ Archivo escrito de nuevo.\n\nSTATUS: DONE",
        messages: [
          ...leg1,
          { role: "user", content: "ALTO: reintenta" },
          ...retryNew,
        ],
        ...retry,
      }),
    );
    return fastRunner.execute({
      taskId: "task-rw",
      runId: "run-rw",
      title: "Write a file",
      description: "Escribe 'hola' en /tmp/x.txt",
      ...extra,
    });
  }

  /** The diagnosis block of the "not completed" replacement. */
  const diagnosisOf = (r: RunnerOutput): string =>
    (outputText(r) ?? "").split("**Errores de herramientas**:")[1] ?? "";

  /** The write stayed failed: the answer is replaced and the retry failed. */
  function expectStillFailed(r: RunnerOutput, tool = "file_write"): void {
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(outputText(r)).toContain("⚠️ No completé la acción solicitada.");
    expect(diagnosisOf(r)).toContain(`- ${tool}: `);
    expect(mockRecordRetry).toHaveBeenCalledWith("fail");
    expect(mockRecordRetry).not.toHaveBeenCalledWith("success");
  }

  /** The write counts as done: the retry's answer is kept. */
  function expectDone(r: RunnerOutput): void {
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(r.status).toBe("DONE");
    expect(outputText(r)).toBe("✅ Archivo escrito de nuevo.");
    expect(mockRecordRetry).toHaveBeenCalledWith("success");
    expect(mockRecordRetry).not.toHaveBeenCalledWith("fail");
  }

  it("a write that failed in leg 1 and succeeded in the retry on the same target → done, the retry's answer kept, retry outcome success", async () => {
    expectDone(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
        res("c2", OK),
      ]),
    );
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "task-rw",
        name: "recovery.leg_started",
        attrs: { kind: "write_retry", path: "openai", failedWrites: 1 },
      },
    ]);
    expect(tracedEvents("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-rw",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "success", unresolved: 0, aborted: false },
      },
    ]);
  });

  it("the retry completes the same target under other arguments → done", async () => {
    expectDone(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write", '{"path":"/tmp/x.txt","content":"otro"}'),
        res("c2", OK),
      ]),
    );
  });

  it("the retry writes another target → the first target stays failed", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write", PATH_B),
        res("c2", OK),
      ]),
    );
  });

  it("a tool with no derivable target: equal arguments in another key order resolve it", async () => {
    expectDone(
      await run(
        [call("c1", "shell_exec", '{"command":"touch /tmp/x","timeout":5}'), res("c1", FAIL)],
        [call("c2", "shell_exec", '{"timeout":5,"command":"touch /tmp/x"}'), res("c2", OK)],
      ),
    );
  });

  it("a tool with no derivable target: other arguments do not resolve it", async () => {
    expectStillFailed(
      await run(
        [call("c1", "shell_exec", '{"command":"touch /tmp/x"}'), res("c1", FAIL)],
        [call("c2", "shell_exec", '{"command":"touch /tmp/y"}'), res("c2", OK)],
      ),
      "shell_exec",
    );
  });

  it("a verified write that the retry completed raises no 'Write verification failed' concern", async () => {
    const r = await run([call("c1", "gdocs_write", DOC), res("c1", FAIL)], [
      call("c2", "gdocs_write", DOC),
      res("c2", '{"document_id":"doc-12345678"}'),
    ]);
    expect(r.status).toBe("DONE");
    expect(r.concerns ?? []).toEqual([]);
    expect(mockRecordRetry).toHaveBeenCalledWith("success");
    expect(tracedEvents("write.verification_concern")).toEqual([]);
  });

  it("the retry leg's own verified write is still checked for its success marker", async () => {
    const r = await run([call("c1", "gdocs_write", DOC), res("c1", FAIL)], [
      call("c2", "gdocs_write", DOC),
      res("c2", OK),
    ]);
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns).toEqual([
      'Write verification failed: gdocs_write was called but result lacks expected success marker ("document_id").',
    ]);
    expect(tracedEvents("write.verification_concern")).toEqual([
      {
        taskId: "task-rw",
        name: "write.verification_concern",
        attrs: { concerns: 1 },
      },
    ]);
  });

  it("negative: the retry's write fails again → answer replaced, retry outcome fail", async () => {
    const r = await run([call("c1", "file_write"), res("c1", FAIL)], [
      call("c2", "file_write"),
      res("c2", FAIL),
    ]);
    expectStillFailed(r);
    expect(diagnosisOf(r)).toContain("- file_write: " + FAIL);
    expect(r.concerns).toEqual([
      "Hallucination detected — hallucination persists after retry. Response mechanically replaced with honest tool inventory",
    ]);
    expect(tracedEvents("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-rw",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "fail", unresolved: 1, aborted: false },
      },
    ]);
  });

  it("negative: the retry never calls the failed write → answer replaced, retry outcome fail", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_read", '{"path":"/tmp/x.txt"}'),
        res("c2", '{"ok":true,"content":"hola"}'),
      ]),
    );
  });

  it.each([
    ["a leading Error text", "Error: disk full"],
    ["success false", '{"success":false,"errors":1}'],
    ["ok false", '{"ok":false}'],
    ["a deferred-tool schema expansion", '{"deferred_expansion":true,"message":"schema"}'],
    ["an error object after whitespace", '  {"error":"disk full"}'],
    ["a leading cross mark", "❌ no se pudo escribir"],
    ["an empty result", ""],
  ])("a retry result that is %s resolves nothing", async (_label, content) => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
        res("c2", content),
      ]),
    );
  });

  it("a retry call with no result resolves nothing", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
      ]),
    );
  });

  it("a retry call with an empty id resolves nothing", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("", "file_write"),
        res("", OK),
      ]),
    );
  });

  it("a retry call reusing a leg-1 id resolves nothing, even with a positive result", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c1", "file_write"),
        res("c1", OK),
      ]),
    );
  });

  it("a reused leg-1 id next to another tool's success leaves the write failed", async () => {
    const both: ChatMessage = {
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "c1", type: "function", function: { name: "file_write", arguments: PATH_A } },
        { id: "c9", type: "function", function: { name: "file_edit", arguments: PATH_B } },
      ],
    };
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        both,
        res("c1", FAIL),
        res("c9", OK),
      ]),
    );
  });

  it("confirmation required, then success on the same target in the retry → done", async () => {
    expectDone(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
        res("c2", '{"error":"CONFIRMATION_REQUIRED"}'),
        call("c3", "file_write"),
        res("c3", OK),
      ]),
    );
  });

  it("confirmation required only in the retry → stays failed", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
        res("c2", '{"error":"CONFIRMATION_REQUIRED"}'),
      ]),
    );
  });

  it("the last retry call to the target decides: success then failure → stays failed", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
        res("c2", OK),
        call("c3", "file_write"),
        res("c3", FAIL),
      ]),
    );
  });

  it("two writes failed in leg 1, the retry completes one → still failed, the diagnosis names only the other", async () => {
    const r = await run(
      [
        call("c1", "file_write"),
        res("c1", FAIL),
        call("c3", "file_edit", PATH_B),
        res("c3", '{"error":"timeout after 31s"}'),
      ],
      [call("c2", "file_write"), res("c2", OK)],
    );
    expectStillFailed(r, "file_edit");
    expect(diagnosisOf(r)).not.toContain("- file_write: ");
    // Two failed writes start the retry; one is still unresolved after it.
    expect(tracedEvents("recovery.leg_started")).toEqual([
      {
        taskId: "task-rw",
        name: "recovery.leg_started",
        attrs: { kind: "write_retry", path: "openai", failedWrites: 2 },
      },
    ]);
    expect(tracedEvents("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-rw",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "fail", unresolved: 1, aborted: false },
      },
    ]);
  });

  it("without a retry, a verified write that failed once and succeeded once keeps its verification concern", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo, actualicé los dos documentos.\n\nSTATUS: DONE",
        messages: [
          call("c1", "gdocs_write", DOC),
          res("c1", FAIL),
          call("c2", "gdocs_write", '{"document_id":"doc-87654321"}'),
          res("c2", '{"document_id":"doc-87654321"}'),
        ],
      }),
    );
    const r = await fastRunner.execute({
      taskId: "task-rw-noretry",
      runId: "run-rw-noretry",
      title: "Update two documents",
      description: "Actualiza los dos documentos",
    });
    expect(mockInferWithTools).toHaveBeenCalledTimes(1);
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns).toEqual([
      'Write verification failed: gdocs_write was called but result lacks expected success marker ("document_id").',
    ]);
    expect(tracedEvents("write.verification_concern")).toEqual([
      {
        taskId: "task-rw-noretry",
        name: "write.verification_concern",
        attrs: { concerns: 1 },
      },
    ]);
  });

  it("the verification event counts only its own concerns: two writes without their marker next to a delivery miss", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo, actualicé los dos documentos.\n\nSTATUS: DONE",
        messages: [
          call("c1", "gdocs_write", DOC),
          res("c1", OK),
          call("c2", "gdocs_write", '{"document_id":"doc-87654321"}'),
          res("c2", OK),
        ],
      }),
    );
    const r = await fastRunner.execute({
      taskId: "task-rw-two",
      runId: "run-rw-two",
      title: "Update two documents",
      description: "Actualiza los dos documentos y avisa por correo",
      tools: ["gdocs_write", "gmail_send"],
    });
    expect(mockInferWithTools).toHaveBeenCalledTimes(1);
    expect(r.concerns).toEqual([
      "Delivery miss: gmail_send was in scope but never called. Email was not sent.",
      'Write verification failed: gdocs_write was called but result lacks expected success marker ("document_id").',
      'Write verification failed: gdocs_write was called but result lacks expected success marker ("document_id").',
    ]);
    expect(tracedEvents("write.verification_concern")).toEqual([
      {
        taskId: "task-rw-two",
        name: "write.verification_concern",
        attrs: { concerns: 2 },
      },
    ]);
  });

  it("a delivery miss alone is not a write verification concern: no verification event", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      makeInferResult({
        content: "Listo, actualicé el documento.\n\nSTATUS: DONE",
        messages: [
          call("c1", "gdocs_write", DOC),
          res("c1", '{"document_id":"doc-12345678"}'),
        ],
      }),
    );
    const r = await fastRunner.execute({
      taskId: "task-rw-miss",
      runId: "run-rw-miss",
      title: "Update a document",
      description: "Actualiza el documento y avisa por correo",
      tools: ["gdocs_write", "gmail_send"],
    });
    expect(mockInferWithTools).toHaveBeenCalledTimes(1);
    expect(r.concerns).toEqual([
      "Delivery miss: gmail_send was in scope but never called. Email was not sent.",
    ]);
    expect(tracedEvents("write.verification_concern")).toEqual([]);
  });

  it("an aborted retry is never the answer and resolves nothing, even after another successful leg-1 write", async () => {
    const leg1 = [
      call("c0", "file_edit", PATH_B),
      res("c0", OK),
      call("c1", "file_write"),
      res("c1", FAIL),
    ];
    const r = await run(
      leg1,
      [call("c2", "file_write"), res("c2", OK)],
      {},
      { content: "[aborted]", exitReason: "aborted" },
    );
    expect(outputText(r)).not.toContain("[aborted]");
    expectStillFailed(r);
    expect(tracedEvents("recovery.write_retry_outcome")).toEqual([
      {
        taskId: "task-rw",
        name: "recovery.write_retry_outcome",
        attrs: { outcome: "fail", unresolved: 1, aborted: true },
      },
    ]);
  });

  it("an id repeated inside the retry leg: success then failure on the same target → stays failed", async () => {
    expectStillFailed(
      await run([call("c1", "file_write"), res("c1", FAIL)], [
        call("c2", "file_write"),
        res("c2", OK),
        call("c2", "file_write"),
        res("c2", FAIL),
      ]),
    );
  });

  it("an id repeated inside the retry leg cannot borrow an earlier call's verification marker", async () => {
    const r = await run([call("c1", "gdocs_write", DOC), res("c1", FAIL)], [
      call("c2", "gdocs_write", DOC),
      res("c2", '{"document_id":"doc-12345678"}'),
      call("c2", "gdocs_write", DOC),
      res("c2", OK),
    ]);
    expect(r.status).toBe("DONE_WITH_CONCERNS");
    expect(r.concerns).toEqual([
      'Write verification failed: gdocs_write was called but result lacks expected success marker ("document_id").',
    ]);
  });

  it("a multi-target write is resolved only when the retry writes every target again", async () => {
    const both = '{"entries":[{"path":"/kb/a.md"},{"path":"/kb/b.md"}]}';
    expectStillFailed(
      await run([call("c1", "kb_batch_insert", both), res("c1", FAIL)], [
        call("c2", "kb_batch_insert", '{"entries":[{"path":"/kb/a.md"}]}'),
        res("c2", OK),
      ]),
      "kb_batch_insert",
    );
  });

  it("a failed call whose arguments give no key (valid JSON, not an object) never resolves", async () => {
    expectStillFailed(
      await run([call("c1", "file_write", '["/tmp/x.txt"]'), res("c1", FAIL)], [
        call("c2", "file_write", '["/tmp/x.txt"]'),
        res("c2", OK),
      ]),
    );
  });

  it("the retry leg's inference call carries the task's cancellation signal and task id", async () => {
    const ac = new AbortController();
    await run(
      [call("c1", "file_write"), res("c1", FAIL)],
      [call("c2", "file_write"), res("c2", OK)],
      { signal: ac.signal },
    );
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    const opts = mockInferWithTools.mock.calls[1]![3];
    expect(opts?.signal).toBe(ac.signal);
    expect(opts?.taskId).toBe("task-rw");
    // The final text arrives whole: the retry leg streams nothing.
    expect(opts?.onTextChunk).toBeUndefined();
  });
});
