/**
 * Executor tests — mock inferWithTools() and toolRegistry.
 * Tests single goal execution, dependency ordering, concurrent execution,
 * retry logic, and error strategies.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { GoalStatus } from "./types.js";
import type { Goal } from "./types.js";
import { GoalGraph } from "./goal-graph.js";
import { CB_COOLDOWN_MS } from "../config/constants.js";

// Mock inference adapter
vi.mock("../inference/adapter.js", () => ({
  infer: vi.fn(),
  inferWithTools: vi.fn(),
}));

// Force openai path — SDK path covered by claude-sdk.test.ts. The trace
// describe (queue 3p readout 2026-10-23) flips it to claude-sdk for its tests.
const provider = vi.hoisted(() => ({ value: "openai" }));
vi.mock("../config.js", () => ({
  getConfig: () => ({ inferencePrimaryProvider: provider.value }),
}));

// SDK seam for the trace describe: the tier wrapper runs its callback once.
const sdk = vi.hoisted(() => ({
  asInferWithTools: vi.fn(),
  asInfer: vi.fn(),
}));
vi.mock("../inference/claude-sdk.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/claude-sdk.js")>()),
  queryClaudeSdkTiered: <T,>(_useOpus: boolean, fn: (m: string) => Promise<T>) =>
    fn("model-test"),
  queryClaudeSdkAsInferWithTools: sdk.asInferWithTools,
  queryClaudeSdkAsInfer: sdk.asInfer,
}));

// Mock jarvis_files DB so the kb-injection helper has deterministic input
vi.mock("../db/jarvis-fs.js", () => ({
  getFilesByQualifier: vi.fn(() => []),
  getFile: vi.fn(() => null),
}));

// Trace writer: a dropped KB block is traced on the goal's task.
const traceMock = vi.hoisted(() => ({ emitTraceEvent: vi.fn() }));
vi.mock("../observability/task-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/task-trace.js")>()),
  emitTraceEvent: traceMock.emitTraceEvent,
}));

// Pass-through spy: the redaction-cap case reads how much text reached the shared redactor.
vi.mock("../lib/redact-secrets.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/redact-secrets.js")>();
  return { ...actual, redactSecretText: vi.fn(actual.redactSecretText) };
});

// Mock tool registry
vi.mock("../tools/registry.js", () => ({
  toolRegistry: {
    getDefinitions: vi.fn(() => [
      {
        type: "function",
        function: {
          name: "test_tool",
          description: "test",
          parameters: {},
        },
      },
    ]),
    execute: vi.fn(async () => "tool result"),
    // Read by the confirmation gate on the tool-loop legs.
    has: vi.fn(() => true),
    getEffectiveRiskTier: vi.fn(() => "low"),
    annotationsOf: vi.fn(() => undefined),
  },
}));

import { executeGoal, executeGraph, selfAssess, classifyError } from "./executor.js";
import { redactSecretText } from "../lib/redact-secrets.js";
import { toolRegistry } from "../tools/registry.js";
import { ErrorStrategy } from "./types.js";

describe("classifyError (logic audit F8)", () => {
  it("a goal that hit its own goalTimeoutMs escalates immediately — re-running it whole times out again", () => {
    expect(classifyError("Goal g-1 timed out after 120000ms", 0, 3)).toBe(ErrorStrategy.ESCALATE);
    // A fetch-level abort ("The operation was aborted") is transient — retries.
    expect(classifyError("The operation was aborted", 0, 3)).toBe(ErrorStrategy.RETRY);
  });
  it("other errors still retry until the attempt budget is spent", () => {
    expect(classifyError("connection reset", 0, 3)).toBe(ErrorStrategy.RETRY);
    expect(classifyError("some parse error", 1, 3)).toBe(ErrorStrategy.RETRY);
    expect(classifyError("some parse error", 2, 3)).toBe(ErrorStrategy.ESCALATE);
  });
});
import { IterationBudget } from "./budget.js";
import { SpendMeter } from "./spend.js";
import { infer, inferWithTools } from "../inference/adapter.js";
import { getMemoryService } from "../memory/index.js";

const mockInfer = vi.mocked(infer);
const mockInferWithTools = vi.mocked(inferWithTools);

function makeGoal(overrides: Partial<Goal> = {}): Goal {
  return {
    id: "g-1",
    description: "Test goal",
    status: GoalStatus.PENDING,
    completionCriteria: ["criterion 1"],
    parentId: null,
    dependsOn: [],
    children: [],
    metadata: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * Run `start()` under fake timers and advance simulated time by `ms`, so the
 * executor's retry back-off (2 s, then 4 s) elapses without a real wait.
 * Real timers come back even when the run throws.
 */
async function withFakeTime<T>(ms: number, start: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const pending = start();
    await vi.advanceTimersByTimeAsync(ms);
    return await pending;
  } finally {
    vi.useRealTimers();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  // Default: self-assessment says criteria are met (existing tests pass unmodified)
  mockInfer.mockResolvedValue({
    content: JSON.stringify({
      met: true,
      unmetCriteria: [],
      reasoning: "All criteria satisfied",
    }),
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
    provider: "mock",
    latency_ms: 0,
  });
});

describe("executeGoal", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("2026-09-06: the goal prompt fixes the reply language to Spanish (heavy chat replies were English)", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Listo",
      messages: [
        { role: "system", content: "..." },
        { role: "user", content: "..." },
        { role: "assistant", content: "Listo" },
      ],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 10, completion_tokens: 5 },
    });

    await executeGoal(makeGoal(), "");

    const messages = mockInferWithTools.mock.calls[0][0] as Array<{
      role: string;
      content: string;
    }>;
    expect(messages[0].role).toBe("system");
    expect(messages[0].content).toContain(
      "write the summary in Spanish (Mexico)",
    );
    expect(messages[0].content).toContain("verbatim quotes unchanged");
  });

  it("the learnings recall is named executor", async () => {
    const recall = vi.spyOn(getMemoryService(), "recall").mockResolvedValue([]);
    mockInferWithTools.mockResolvedValueOnce({
      content: "Listo",
      messages: [{ role: "assistant", content: "Listo" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 10, completion_tokens: 5 },
    });

    await executeGoal(makeGoal(), "");

    expect(recall).toHaveBeenCalledTimes(1);
    expect(recall).toHaveBeenCalledWith(
      "Test goal",
      expect.objectContaining({ bank: "mc-operational", caller: "executor" }),
    );
  });

  it("should return success with result from LLM", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Goal achieved successfully",
      messages: [
        { role: "system", content: "..." },
        { role: "user", content: "..." },
        { role: "assistant", content: "Goal achieved successfully" },
      ],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 100, completion_tokens: 50 },
    });

    const result = await executeGoal(makeGoal(), "");
    expect(result.ok).toBe(true);
    expect(result.result).toBe("Goal achieved successfully");
    expect(result.goalId).toBe("g-1");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    // 100 from inferWithTools + 20 from selfAssess = 120
    expect(result.tokenUsage.promptTokens).toBe(120);
    // 50 from inferWithTools + 10 from selfAssess = 60
    expect(result.tokenUsage.completionTokens).toBe(60);
  });

  it("should count tool calls and extract names from messages", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Done with tools",
      messages: [
        { role: "system", content: "..." },
        { role: "user", content: "..." },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "tc-1",
              type: "function",
              function: { name: "web_search", arguments: "{}" },
            },
            {
              id: "tc-2",
              type: "function",
              function: { name: "gmail_send", arguments: "{}" },
            },
          ],
        },
        { role: "tool", content: "result 1", tool_call_id: "tc-1" },
        { role: "tool", content: "result 2", tool_call_id: "tc-2" },
        { role: "assistant", content: "Done with tools" },
      ],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 200, completion_tokens: 100 },
    });

    const result = await executeGoal(makeGoal(), "");
    expect(result.ok).toBe(true);
    expect(result.toolCalls).toBe(2);
    expect(result.toolNames).toEqual(["web_search", "gmail_send"]);
  });

  it("should retry on transient errors then succeed", async () => {
    mockInferWithTools
      .mockRejectedValueOnce(new Error("HTTP 429: rate limit"))
      .mockResolvedValueOnce({
        content: "Succeeded on retry",
        messages: [
          { role: "system", content: "..." },
          { role: "assistant", content: "Succeeded on retry" },
        ],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 100, completion_tokens: 50 },
      });

    const result = await withFakeTime(2_000, () => executeGoal(makeGoal(), ""));
    expect(result.ok).toBe(true);
    expect(result.result).toBe("Succeeded on retry");
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
  });

  it("should fail after max retries", async () => {
    mockInferWithTools
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new Error("timeout"));

    const result = await withFakeTime(2_000 + 4_000, () =>
      executeGoal(makeGoal(), ""),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain("timeout");
    expect(result.toolFailures).toBe(1);
    expect(mockInferWithTools).toHaveBeenCalledTimes(3);
  });

  it("Dim-4 round-2 C-RES-4: classifies Circuit breaker OPEN as transient and retries", async () => {
    // Breaker OPEN throw used to fall through TRANSIENT_PATTERNS and escalate
    // immediately. Now the "circuit breaker" pattern + cooldown-sized backoff
    // means fan-out goals recover instead of permanently failing during a
    // single incident window.
    mockInferWithTools
      .mockRejectedValueOnce(
        new Error(
          "[claude-sdk] Circuit breaker OPEN — refusing call until cooldown elapses",
        ),
      )
      .mockResolvedValueOnce({
        content: "Succeeded after breaker recovered",
        messages: [
          { role: "assistant", content: "Succeeded after breaker recovered" },
        ],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 20, completion_tokens: 10 },
      });

    // The breaker retry waits CB_COOLDOWN_MS + up to 5 s of jitter, in
    // simulated time: no retry before the cool-down, one after it.
    vi.useFakeTimers();
    try {
      const pending = executeGoal(makeGoal(), "");
      await vi.advanceTimersByTimeAsync(CB_COOLDOWN_MS - 1);
      expect(mockInferWithTools).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_001);
      const result = await pending;
      expect(result.ok).toBe(true);
      expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("injects [JARVIS KNOWLEDGE BASE] into system prompt when enforce file present", async () => {
    const { getFilesByQualifier } = await import("../db/jarvis-fs.js");
    vi.mocked(getFilesByQualifier).mockReturnValueOnce([
      {
        path: "directives/repo-authorization.md",
        title: "Repo Authorization",
        content: "Only EurekaMD repos.",
        qualifier: "enforce",
        condition: null,
        priority: 0,
      },
    ]);
    let capturedSystem = "";
    let capturedVariable = "";
    let capturedCacheable: boolean | undefined;
    mockInferWithTools.mockImplementationOnce(async (messages) => {
      capturedSystem = (messages[0]?.content as string) ?? "";
      capturedVariable = (messages[1]?.content as string) ?? "";
      capturedCacheable = messages[1]?.cacheable;
      return {
        content: "ok",
        messages: [{ role: "assistant", content: "ok" }],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 50, completion_tokens: 10 },
      };
    });

    await executeGoal(makeGoal(), "", ["shell_exec"]);
    expect(capturedSystem).toContain("[JARVIS KNOWLEDGE BASE]");
    expect(capturedSystem).toContain("MANDATORY: Repo Authorization");
    expect(capturedSystem).toContain("Only EurekaMD repos.");
    // context-05: the goal is in the cacheable:false part, never the cached one.
    expect(capturedSystem).not.toContain("## Goal");
    expect(capturedVariable).toContain("## Goal");
    expect(capturedVariable).toContain("## Completion Criteria");
    expect(capturedCacheable).toBe(false);
  });
});

describe("executeGraph", () => {
  it("a goal starved of iteration budget stays IN_PROGRESS (unfinished), never FAILED (task c4c6ae63, 2026-09-03)", async () => {
    mockInferWithTools.mockImplementation(async () => ({
      content: "Done",
      messages: [{ role: "assistant", content: "Done" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
    }));
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal A" });
    graph.addGoal({ id: "g-2", description: "Goal B" });

    // One iteration for two parallel goals: the second is refused before it
    // runs — that is not a verdict on its work.
    const result = await executeGraph(graph, undefined, new IterationBudget(1));

    const statuses = [graph.getGoal("g-1").status, graph.getGoal("g-2").status];
    expect(statuses).toContain(GoalStatus.COMPLETED);
    expect(statuses).toContain(GoalStatus.IN_PROGRESS); // the resume path resets this to PENDING
    expect(statuses).not.toContain(GoalStatus.FAILED);
    const starved = Object.values(result.goalResults).find((r) => !r.ok);
    expect(starved?.error).toBe("Iteration budget exhausted");
  });

  it("a goal cut by the global abort signal stays IN_PROGRESS (unfinished), never FAILED", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      mockInferWithTools.mockImplementation(async () => {
        // The global timeout fires while the goal is in flight; the SDK
        // throws, the executor schedules a retry, and the retry sees the
        // aborted signal.
        controller.abort();
        throw new Error("Operation aborted");
      });
      const graph = new GoalGraph();
      graph.addGoal({ id: "g-1", description: "Slow goal" });

      const pending = executeGraph(
        graph,
        undefined,
        undefined,
        undefined,
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(60_000); // drain the retry back-off
      const result = await pending;

      expect(graph.getGoal("g-1").status).toBe(GoalStatus.IN_PROGRESS);
      expect(result.goalResults["g-1"]?.ok).toBe(false);
      expect(result.goalResults["g-1"]?.error).toMatch(/abort/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should execute goals in dependency order", async () => {
    const callOrder: string[] = [];

    mockInferWithTools.mockImplementation(async (messages) => {
      // Extract goal ID from the system prompt
      const sys = messages[1]?.content as string;
      if (sys.includes("First")) callOrder.push("g-1");
      if (sys.includes("Second")) callOrder.push("g-2");

      return {
        content: "Done",
        messages: [{ role: "assistant", content: "Done" }],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
      };
    });

    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "First goal" });
    graph.addGoal({
      id: "g-2",
      description: "Second goal",
      dependsOn: ["g-1"],
    });

    const result = await executeGraph(graph);

    expect(result.totalToolCalls).toBeGreaterThanOrEqual(0);
    expect(callOrder).toEqual(["g-1", "g-2"]); // g-1 before g-2
    expect(graph.getGoal("g-1").status).toBe(GoalStatus.COMPLETED);
    expect(graph.getGoal("g-2").status).toBe(GoalStatus.COMPLETED);
  });

  it("should execute independent goals concurrently", async () => {
    const startTimes: Record<string, number> = {};

    mockInferWithTools.mockImplementation(async (messages) => {
      const sys = messages[1]?.content as string;
      const id = sys.includes("Goal A") ? "a" : "b";
      startTimes[id] = Date.now();

      return {
        content: "Done",
        messages: [{ role: "assistant", content: "Done" }],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
      };
    });

    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal A" });
    graph.addGoal({ id: "g-2", description: "Goal B" });
    // No dependency — both should be ready

    await executeGraph(graph);

    expect(graph.getGoal("g-1").status).toBe(GoalStatus.COMPLETED);
    expect(graph.getGoal("g-2").status).toBe(GoalStatus.COMPLETED);
    // Both started in the same iteration
    expect(Object.keys(startTimes).sort()).toEqual(["a", "b"]);
  });

  it("should mark dependent goals as blocked when dep fails", async () => {
    mockInferWithTools.mockRejectedValue(new Error("fatal error"));

    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Will fail" });
    graph.addGoal({
      id: "g-2",
      description: "Depends on g-1",
      dependsOn: ["g-1"],
    });

    const result = await withFakeTime(2_000 + 4_000, () => executeGraph(graph));

    expect(graph.getGoal("g-1").status).toBe(GoalStatus.FAILED);
    expect(graph.getGoal("g-2").status).toBe(GoalStatus.BLOCKED);
    expect(result.totalToolFailures).toBeGreaterThan(0);
  });

  it("should return empty results for empty graph", async () => {
    const graph = new GoalGraph();
    const result = await executeGraph(graph);

    expect(Object.keys(result.goalResults)).toHaveLength(0);
    expect(result.totalToolCalls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Self-assessment tests
// ---------------------------------------------------------------------------

describe("selfAssess", () => {
  it("should return null assessment for goals with no criteria", async () => {
    const goal = makeGoal({ completionCriteria: [] });
    const { assessment, usage } = await selfAssess(goal, "some output");
    expect(assessment).toBeNull();
    expect(usage.promptTokens).toBe(0);
  });

  it("should return met=true when criteria satisfied", async () => {
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({
        met: true,
        unmetCriteria: [],
        reasoning: "All criteria satisfied",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
    });

    const goal = makeGoal({ completionCriteria: ["must return a number"] });
    const { assessment, usage } = await selfAssess(goal, "The answer is 42");
    expect(assessment).not.toBeNull();
    expect(assessment!.met).toBe(true);
    expect(assessment!.unmetCriteria).toEqual([]);
    expect(usage.promptTokens).toBe(20);
  });

  it("should return met=false with unmet criteria list", async () => {
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({
        met: false,
        unmetCriteria: ["must include a chart"],
        reasoning: "No chart was generated",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
    });

    const goal = makeGoal({
      completionCriteria: ["must return a number", "must include a chart"],
    });
    const { assessment } = await selfAssess(goal, "The answer is 42");
    expect(assessment!.met).toBe(false);
    expect(assessment!.unmetCriteria).toEqual(["must include a chart"]);
  });

  it("should return met=true when infer throws (graceful fallback)", async () => {
    mockInfer.mockRejectedValueOnce(new Error("LLM unavailable"));

    const goal = makeGoal({ completionCriteria: ["some criterion"] });
    const { assessment } = await selfAssess(goal, "output");
    expect(assessment!.met).toBe(true); // Assumes met on failure
  });

  it("a paid reply that does not parse: assumed met, and the reply's usage is returned", async () => {
    mockInfer.mockResolvedValueOnce({
      content: "no verdict here zz",
      usage: {
        prompt_tokens: 333,
        completion_tokens: 33,
        total_tokens: 366,
        cache_creation_tokens: 9,
        cost_usd: 0.03,
      },
      provider: "mock",
      latency_ms: 0,
      model: "model-zz-assess",
    });

    const goal = makeGoal({ completionCriteria: ["some criterion"] });
    const { assessment, usage } = await selfAssess(goal, "output");
    expect(assessment!.met).toBe(true);
    expect(usage).toEqual({
      promptTokens: 333,
      completionTokens: 33,
      cacheCreationTokens: 9,
      actualModel: "model-zz-assess",
      actualCostUsd: 0.03,
    });
  });

  it("the call itself throws: zero usage", async () => {
    mockInfer.mockRejectedValueOnce(new Error("LLM unavailable"));
    const goal = makeGoal({ completionCriteria: ["some criterion"] });
    const { usage } = await selfAssess(goal, "output");
    expect(usage).toEqual({ promptTokens: 0, completionTokens: 0 });
  });

  it("an unparseable assessment reply's usage reaches the goal's totals", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Goal output zz",
      messages: [{ role: "assistant", content: "Goal output zz" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
    });
    mockInfer.mockResolvedValueOnce({
      content: "no verdict here zz",
      usage: { prompt_tokens: 333, completion_tokens: 33, total_tokens: 366 },
      provider: "mock",
      latency_ms: 0,
    });

    const result = await executeGoal(makeGoal(), "");
    expect(result.ok).toBe(true);
    expect(result.tokenUsage.promptTokens).toBe(1333);
    expect(result.tokenUsage.completionTokens).toBe(133);
  });

  it("should parse CoT-prefixed JSON responses (autoreason)", async () => {
    // With chain-of-thought judges, the model emits reasoning prose first,
    // then the JSON verdict. The parser must tolerate the leading prose.
    mockInfer.mockResolvedValueOnce({
      content:
        `Let me think step by step:\n` +
        `1. The output provides a numeric answer (42).\n` +
        `2. This is direct and verifiable.\n` +
        `3. A strict reviewer would accept this as "met".\n\n` +
        `{"met": true, "unmetCriteria": [], "reasoning": "numeric answer present"}`,
      usage: { prompt_tokens: 80, completion_tokens: 50, total_tokens: 130 },
      provider: "mock",
      latency_ms: 0,
    });

    const goal = makeGoal({ completionCriteria: ["must return a number"] });
    const { assessment } = await selfAssess(goal, "42");
    expect(assessment!.met).toBe(true);
    expect(assessment!.reasoning).toBe("numeric answer present");
  });

  it("should handle malformed LLM JSON with safe defaults", async () => {
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({ met: false }), // missing unmetCriteria and reasoning
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
    });

    const goal = makeGoal({ completionCriteria: ["criterion"] });
    const { assessment } = await selfAssess(goal, "output");
    expect(assessment!.met).toBe(false);
    expect(assessment!.unmetCriteria).toEqual([]); // safe default
    expect(assessment!.reasoning).toBe(""); // safe default
  });

  it("R3-1: surfaces response.model into usage.actualModel for cost attribution", async () => {
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({
        met: true,
        unmetCriteria: [],
        reasoning: "ok",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
      model: "claude-sonnet-4-6",
    });

    const goal = makeGoal({ completionCriteria: ["criterion"] });
    const { usage } = await selfAssess(goal, "output");
    expect(usage.actualModel).toBe("claude-sonnet-4-6");
  });

  it("R3-1: omits actualModel when response.model is undefined (OpenAI path)", async () => {
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({
        met: true,
        unmetCriteria: [],
        reasoning: "ok",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
      // no `model` field — OpenAI HTTP path does not populate it
    });

    const goal = makeGoal({ completionCriteria: ["criterion"] });
    const { usage } = await selfAssess(goal, "output");
    expect(usage.actualModel).toBeUndefined();
  });

  it("R3-1 W2: selfAssess actualModel rolls up into goal-level tokenUsage", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Goal output",
      messages: [
        { role: "system", content: "..." },
        { role: "assistant", content: "Goal output" },
      ],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 100, completion_tokens: 50 },
      // no `model` from the main call (mock doesn't surface it)
    });
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({
        met: true,
        unmetCriteria: [],
        reasoning: "ok",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
      model: "claude-sonnet-4-6",
    });

    const result = await executeGoal(makeGoal(), "");
    expect(result.ok).toBe(true);
    expect(result.tokenUsage.actualModel).toBe("claude-sonnet-4-6");
  });
});

describe("executeGoal self-assessment integration", () => {
  it("should re-run with reflection when criteria not met", async () => {
    // First inferWithTools: produces initial output
    mockInferWithTools
      .mockResolvedValueOnce({
        content: "Partial result without chart",
        messages: [
          { role: "system", content: "..." },
          { role: "assistant", content: "Partial result without chart" },
        ],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 100, completion_tokens: 50 },
      })
      // Second inferWithTools: after reflection, produces complete output
      .mockResolvedValueOnce({
        content: "Complete result with chart included",
        messages: [
          { role: "system", content: "..." },
          { role: "assistant", content: "Complete result with chart included" },
        ],
        toolRepairs: [],
        exitReason: "natural",
        roundsCompleted: 1,
        contextPressure: 0,
        totalUsage: { prompt_tokens: 150, completion_tokens: 60 },
      });

    // Self-assessment: first call says not met, second says met
    mockInfer
      .mockResolvedValueOnce({
        content: JSON.stringify({
          met: false,
          unmetCriteria: ["must include a chart"],
          reasoning: "No chart found in output",
        }),
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        provider: "mock",
        latency_ms: 0,
      })
      .mockResolvedValueOnce({
        content: JSON.stringify({
          met: true,
          unmetCriteria: [],
          reasoning: "All criteria satisfied",
        }),
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        provider: "mock",
        latency_ms: 0,
      });

    const goal = makeGoal({
      completionCriteria: ["must include a chart"],
    });

    const result = await executeGoal(goal, "");
    expect(result.ok).toBe(true);
    expect(result.result).toBe("Complete result with chart included");
    expect(result.selfAssessRounds).toBe(1);
    // Token usage: inferWithTools(100+150) + selfAssess(20+20) = 290 prompt
    expect(result.tokenUsage.promptTokens).toBe(290);
    // Token usage: inferWithTools(50+60) + selfAssess(10+10) = 130 completion
    expect(result.tokenUsage.completionTokens).toBe(130);
    // inferWithTools called twice (initial + retry)
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
  });

  it("should skip self-assessment for goals without criteria", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Done",
      messages: [{ role: "assistant", content: "Done" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
    });

    const goal = makeGoal({ completionCriteria: [] });
    const result = await executeGoal(goal, "");
    expect(result.ok).toBe(true);
    expect(result.selfAssessRounds).toBe(0);
    // infer (selfAssess) should NOT be called
    expect(mockInfer).not.toHaveBeenCalled();
  });

  it("should cap at MAX_SELF_ASSESS rounds and return best-effort", async () => {
    // Initial inferWithTools
    mockInferWithTools.mockResolvedValue({
      content: "Still incomplete",
      messages: [{ role: "assistant", content: "Still incomplete" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
    });

    // Self-assessment always says not met
    mockInfer.mockResolvedValue({
      content: JSON.stringify({
        met: false,
        unmetCriteria: ["must be complete"],
        reasoning: "Output is still incomplete",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
    });

    const goal = makeGoal({ completionCriteria: ["must be complete"] });
    const result = await executeGoal(goal, "");

    expect(result.ok).toBe(true); // Still returns ok — best effort
    // MAX_SELF_ASSESS=2: round 0 assess → retry; round 1 assess → not met →
    // STOP. The old loop ran a second retry whose output nobody assessed
    // (logic audit F11), so rounds was 2 and inferWithTools 3.
    expect(result.selfAssessRounds).toBe(1);
    // 1 initial + 2 retry rounds = 3 inferWithTools calls
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    // 2026-05-26 fix: best-effort goals now carry criteriaMet=false so the
    // reflector can discount their contribution to the score. Pre-fix they
    // were indistinguishable from criteria-verified goals.
    expect(result.criteriaMet).toBe(false);
  });

  it("propagates criteriaMet=true when selfAssess accepts the first try", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Done",
      messages: [{ role: "assistant", content: "Done" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
    });
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({
        met: true,
        unmetCriteria: [],
        reasoning: "Criterion satisfied",
      }),
      usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      provider: "mock",
      latency_ms: 0,
    });
    const goal = makeGoal({ completionCriteria: ["must do X"] });
    const result = await executeGoal(goal, "");
    expect(result.ok).toBe(true);
    expect(result.selfAssessRounds).toBe(0);
    expect(result.criteriaMet).toBe(true);
  });

  it("omits criteriaMet when the goal has no completionCriteria", async () => {
    mockInferWithTools.mockResolvedValueOnce({
      content: "Done",
      messages: [{ role: "assistant", content: "Done" }],
      toolRepairs: [],
      exitReason: "natural",
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
    });
    const goal = makeGoal({ completionCriteria: [] });
    const result = await executeGoal(goal, "");
    expect(result.ok).toBe(true);
    // No criteria → nothing to assess → criteriaMet stays undefined.
    expect(result.criteriaMet).toBeUndefined();
  });
});

describe("executeGoal books every paid reply of the goal once, across attempts", () => {
  function paidRun(prompt: number, completion: number) {
    return {
      content: "Output zz",
      messages: [{ role: "assistant" as const, content: "Output zz" }],
      toolRepairs: [],
      exitReason: "natural" as const,
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: prompt, completion_tokens: completion },
    };
  }
  function verdict(met: boolean, prompt: number, completion: number) {
    return {
      content: JSON.stringify({
        met,
        unmetCriteria: met ? [] : ["criterion 1"],
        reasoning: "zz",
      }),
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
      },
      provider: "mock",
      latency_ms: 0,
    };
  }

  it("main reply and self-assessment paid, then the retry leg throws: the failure carries both", async () => {
    mockInferWithTools
      .mockResolvedValueOnce(paidRun(1000, 100))
      .mockRejectedValueOnce(new Error("zz retry leg down"))
      .mockRejectedValueOnce(new Error("zz down"))
      .mockRejectedValueOnce(new Error("zz down"));
    mockInfer.mockResolvedValueOnce(verdict(false, 333, 33));

    const result = await withFakeTime(2_000 + 4_000, () =>
      executeGoal(makeGoal(), ""),
    );
    expect(mockInferWithTools).toHaveBeenCalledTimes(4);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("zz down");
    expect(result.tokenUsage).toEqual({
      promptTokens: 1333,
      completionTokens: 133,
    });
  });

  it("a paid first attempt that throws, then a good second attempt: the sum of both, once", async () => {
    function fullRun(
      prompt: number,
      completion: number,
      cacheRead: number,
      cacheCreation: number,
      costUsd: number,
      model: string,
    ) {
      const run = paidRun(prompt, completion);
      return {
        ...run,
        totalUsage: {
          ...run.totalUsage,
          cache_read_tokens: cacheRead,
          cache_creation_tokens: cacheCreation,
        },
        costUsd,
        model,
      };
    }
    function fullVerdict(
      met: boolean,
      prompt: number,
      completion: number,
      cacheRead: number,
      cacheCreation: number,
      costUsd: number,
      model: string,
    ) {
      const v = verdict(met, prompt, completion);
      return {
        ...v,
        usage: {
          ...v.usage,
          cache_read_tokens: cacheRead,
          cache_creation_tokens: cacheCreation,
          cost_usd: costUsd,
        },
        model,
      };
    }
    mockInferWithTools
      .mockResolvedValueOnce(fullRun(1000, 100, 10, 1, 0.5, "model-zz-main1"))
      .mockRejectedValueOnce(new Error("zz transient"))
      .mockResolvedValueOnce(
        fullRun(50000, 5000, 400, 4, 0.125, "model-zz-main2"),
      );
    mockInfer
      .mockResolvedValueOnce(
        fullVerdict(false, 333, 33, 20, 2, 0.25, "model-zz-assess1"),
      )
      .mockResolvedValueOnce(
        fullVerdict(true, 7, 1, 8000, 80, 0.0625, "model-zz-assess2"),
      );

    const result = await withFakeTime(2_000, () => executeGoal(makeGoal(), ""));
    expect(mockInferWithTools).toHaveBeenCalledTimes(3);
    expect(result.ok).toBe(true);
    expect(result.tokenUsage).toEqual({
      promptTokens: 51340,
      completionTokens: 5134,
      cacheReadTokens: 8430,
      cacheCreationTokens: 87,
      actualModel: "model-zz-assess2",
      actualCostUsd: 0.9375,
    });
  });

  it("the goal timeout fires after earlier paid replies returned: their usage is returned", async () => {
    mockInferWithTools
      .mockResolvedValueOnce(paidRun(4000, 400))
      .mockRejectedValueOnce(new Error("zz transient"))
      .mockReturnValueOnce(new Promise(() => {}));
    mockInfer.mockResolvedValueOnce(verdict(false, 44, 4));

    const result = await withFakeTime(2_000 + 200, () =>
      executeGoal(makeGoal(), "", undefined, undefined, 100),
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBe("Goal g-1 timed out after 100ms");
    expect(result.tokenUsage).toEqual({
      promptTokens: 4044,
      completionTokens: 404,
    });
  });

  it("main reply, self-assessment and retry paid, then the goal rejects: the run meter holds P+R+S+T", async () => {
    // The retry leg's reply comes back without its repairs list, so the
    // attempt throws just after it was paid; the next attempt's budget check
    // throws, and executeGoal rejects instead of returning a result.
    mockInferWithTools
      .mockResolvedValueOnce(paidRun(1000, 100))
      .mockResolvedValueOnce({ ...paidRun(50000, 5000), toolRepairs: undefined } as unknown as ReturnType<typeof paidRun>);
    mockInfer.mockResolvedValueOnce(verdict(false, 333, 33));
    const budget = {
      consume: vi
        .fn()
        .mockReturnValueOnce(true)
        .mockImplementationOnce(() => {
          throw new Error("budget store down zz");
        }),
    } as unknown as IterationBudget;
    const meter = new SpendMeter();
    meter.add({ promptTokens: 7, completionTokens: 3 });

    const outcome = await withFakeTime(2_000, () =>
      executeGoal(makeGoal(), "", undefined, budget, undefined, undefined, true, undefined, meter).then(
        () => "resolved",
        (err: unknown) => (err as Error).message,
      ),
    );
    expect(outcome).toBe("budget store down zz");
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(meter.read()).toEqual({ promptTokens: 51340, completionTokens: 5136 });
  });

  it("the condensing call over three searches is paid into the run meter, which equals the goal's tokenUsage", async () => {
    const searches = ["zz one", "zz two", "zz three"];
    const history = searches.flatMap((query, i) => [
      {
        role: "assistant" as const,
        content: "",
        tool_calls: [
          {
            id: `call-zz-${i}`,
            type: "function" as const,
            function: { name: "web_search", arguments: JSON.stringify({ query }) },
          },
        ],
      },
      {
        role: "tool" as const,
        tool_call_id: `call-zz-${i}`,
        content: JSON.stringify({
          results: [{ url: `https://zz.example/${i}`, description: `found ${i}` }],
        }),
      },
    ]);
    mockInferWithTools.mockResolvedValueOnce({
      ...paidRun(1000, 100),
      messages: [...history, { role: "assistant" as const, content: "Output zz" }],
    } as unknown as ReturnType<typeof paidRun>);
    // No criteria, so the only infer call is the condensing one: usage U.
    mockInfer.mockResolvedValueOnce({
      content: "condensed zz",
      usage: {
        prompt_tokens: 600,
        completion_tokens: 60,
        total_tokens: 660,
        cache_read_tokens: 6,
        cost_usd: 0.03125,
      },
      provider: "mock",
      latency_ms: 0,
    });
    const meter = new SpendMeter();

    const result = await executeGoal(
      makeGoal({ completionCriteria: [] }),
      "",
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      meter,
    );

    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(result.provenanceSummary).toBe("condensed zz");
    const expected = {
      promptTokens: 1600,
      completionTokens: 160,
      cacheReadTokens: 6,
      actualCostUsd: 0.03125,
    };
    expect(result.tokenUsage).toEqual(expected);
    expect(meter.read()).toEqual(expected);
  });
});

describe("executeGraph feeds the run meter once per paid reply", () => {
  function fullRun(prompt: number, completion: number) {
    return {
      content: "Output zz",
      messages: [{ role: "assistant" as const, content: "Output zz" }],
      toolRepairs: [],
      exitReason: "natural" as const,
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        cache_read_tokens: 10,
        cache_creation_tokens: 1,
      },
      costUsd: 0.5,
      model: "model-zz-x",
    };
  }
  function twoGoals(dependent: boolean): GoalGraph {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal A" });
    graph.addGoal({
      id: "g-2",
      description: "Goal B",
      ...(dependent && { dependsOn: ["g-1"] }),
    });
    return graph;
  }

  it("with and without a meter the pass returns the same exact figures; the meter holds them once", async () => {
    mockInferWithTools.mockImplementation(async () => fullRun(1000, 100));
    const expected = {
      promptTokens: 2000,
      completionTokens: 200,
      cacheReadTokens: 20,
      cacheCreationTokens: 2,
      actualModel: "model-zz-x",
      actualCostUsd: 1,
    };

    const without = await executeGraph(twoGoals(false));
    const meter = new SpendMeter();
    const withMeter = await executeGraph(
      twoGoals(false),
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      undefined,
      meter,
    );

    expect(without.tokenUsage).toEqual(expected);
    expect(withMeter.tokenUsage).toEqual(expected);
    expect(meter.read()).toEqual(expected);
  });

  it("a pass that throws after g-1 was paid: the meter holds exactly g-1's reply", async () => {
    mockInferWithTools.mockImplementation(async () => fullRun(1000, 100));
    const graph = twoGoals(true);
    const updateStatus = graph.updateStatus.bind(graph);
    vi.spyOn(graph, "updateStatus").mockImplementation((id, status) => {
      if (id === "g-2" && status === GoalStatus.IN_PROGRESS) {
        throw new Error("graph store down zz");
      }
      return updateStatus(id, status);
    });
    const meter = new SpendMeter();

    await expect(
      executeGraph(graph, undefined, undefined, undefined, undefined, true, undefined, meter),
    ).rejects.toThrow("graph store down zz");
    expect(meter.read()).toEqual({
      promptTokens: 1000,
      completionTokens: 100,
      cacheReadTokens: 10,
      cacheCreationTokens: 1,
      actualModel: "model-zz-x",
      actualCostUsd: 0.5,
    });
  });

  it("g-1 paid R and then rejected while g-2 paid S: the meter holds R+S, the pass roll-up S only", async () => {
    // g-1's reply comes back without its repairs list, so its attempt throws
    // just after R was paid; its next attempt's budget check throws, and its
    // promise rejects. g-2 runs beside it and succeeds.
    mockInferWithTools.mockImplementation(async (messages) =>
      JSON.stringify(messages).includes("Goal A")
        ? ({
            ...fullRun(1000, 100),
            toolRepairs: undefined,
            model: "model-zz-r",
          } as unknown as ReturnType<typeof fullRun>)
        : { ...fullRun(50000, 5000), model: "model-zz-s" },
    );
    const budget = {
      consume: vi
        .fn()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true)
        .mockImplementationOnce(() => {
          throw new Error("budget store down zz");
        }),
    } as unknown as IterationBudget;
    const meter = new SpendMeter();

    const pass = await withFakeTime(2_000, () =>
      executeGraph(twoGoals(false), undefined, budget, undefined, undefined, true, undefined, meter),
    );

    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(pass.goalResults["g-1"].ok).toBe(false);
    expect(pass.goalResults["g-1"].error).toContain("budget store down zz");
    expect(pass.goalResults["g-2"].ok).toBe(true);
    expect(meter.read()).toEqual({
      promptTokens: 51000,
      completionTokens: 5100,
      cacheReadTokens: 20,
      cacheCreationTokens: 2,
      actualModel: "model-zz-s",
      actualCostUsd: 1,
    });
    expect(pass.tokenUsage).toEqual({
      promptTokens: 50000,
      completionTokens: 5000,
      cacheReadTokens: 10,
      cacheCreationTokens: 1,
      actualModel: "model-zz-s",
      actualCostUsd: 0.5,
    });
  });
});

describe("selfAssess — tool-call audit + truncation window (2026-05-26)", () => {
  it("includes a ## Tool calls made section with names + args in the user prompt", async () => {
    let capturedUserContent = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      // Grab the user message so we can assert on its shape.
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      capturedUserContent = user.content;
      return {
        content: JSON.stringify({
          met: true,
          unmetCriteria: [],
          reasoning: "",
        }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    const goal = makeGoal({
      completionCriteria: [
        "memory_store called with bank='operational' and tags ⊃ {'evolution'}",
      ],
    });
    const { assessment } = await selfAssess(goal, "Final output", [
      {
        name: "memory_store",
        args: JSON.stringify({
          bank: "operational",
          tags: ["evolution", "ritual"],
        }),
      },
    ]);
    expect(assessment).not.toBeNull();
    expect(capturedUserContent).toContain("## Tool calls made");
    expect(capturedUserContent).toContain("memory_store");
    expect(capturedUserContent).toContain("operational");
    expect(capturedUserContent).toContain("evolution");
  });

  it("omits the Tool calls section when no calls were made", async () => {
    let capturedUserContent = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      capturedUserContent = user.content;
      return {
        content: JSON.stringify({
          met: true,
          unmetCriteria: [],
          reasoning: "",
        }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    const goal = makeGoal({ completionCriteria: ["c1"] });
    await selfAssess(goal, "output", []);
    expect(capturedUserContent).not.toContain("## Tool calls made");
  });

  it("uses head+tail elision for outputs over 5000 chars and preserves the tail", async () => {
    let capturedUserContent = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      capturedUserContent = user.content;
      return {
        content: JSON.stringify({
          met: true,
          unmetCriteria: [],
          reasoning: "",
        }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    // 8000-char output with a distinctive marker near the END that the
    // pre-fix 2000-char prefix-only truncation would have dropped.
    const head = "HEAD-MARKER" + "a".repeat(2989); // 3000 chars
    const middle = "m".repeat(2989); // squeezed by elision
    const tail = "x".repeat(1989) + "TAIL-MARKER"; // 2000 chars
    const longOutput = head + middle + tail;
    expect(longOutput.length).toBeGreaterThan(5000);
    const goal = makeGoal({ completionCriteria: ["c1"] });
    await selfAssess(goal, longOutput, []);
    expect(capturedUserContent).toContain("HEAD-MARKER");
    expect(capturedUserContent).toContain("TAIL-MARKER");
    expect(capturedUserContent).toMatch(/\[…\d+ chars elided…\]/);
  });

  it("redacts secret-looking keys in tool-call args before they reach the judge prompt (W4 fold)", async () => {
    let capturedUserContent = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      capturedUserContent = user.content;
      return {
        content: JSON.stringify({
          met: true,
          unmetCriteria: [],
          reasoning: "",
        }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    const goal = makeGoal({ completionCriteria: ["c1"] });
    await selfAssess(goal, "output", [
      {
        name: "http_request",
        args: JSON.stringify({
          url: "https://api.example.com",
          api_key: "sk-thisismysecret123",
          headers: { Authorization: "Bearer abc.def.ghi" },
        }),
      },
    ]);
    expect(capturedUserContent).toContain("http_request");
    expect(capturedUserContent).toContain("example.com");
    // Secrets must not appear in the prompt.
    expect(capturedUserContent).not.toContain("sk-thisismysecret123");
    expect(capturedUserContent).not.toContain("abc.def.ghi");
    expect(capturedUserContent).toContain("<redacted>");
  });

  it("bounds the redaction work on a huge tool argument: only a prefix is redacted, the displayed cut is unchanged", async () => {
    let capturedUserContent = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      capturedUserContent = user.content;
      return {
        content: JSON.stringify({ met: true, unmetCriteria: [], reasoning: "" }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    // ~1 MB of header-like text inside one literal: the key-name pass is
    // quadratic on it when it sees the whole argument.
    const huge = JSON.stringify({ h: "Authorization: Bearer token ".repeat(40_000) });
    expect(huge.length).toBeGreaterThan(1_000_000);
    const goal = makeGoal({ completionCriteria: ["c1"] });
    // Work done, not elapsed time (a fixed bound in ms fails on a busy machine): the shared
    // redactor only ever sees the capped prefix, never the 1 MB argument.
    const redactor = vi.mocked(redactSecretText);
    redactor.mockClear();
    await selfAssess(goal, "output", [{ name: "http_request", args: huge }]);
    expect(redactor).toHaveBeenCalled();
    for (const [text] of redactor.mock.calls) expect(text.length).toBeLessThan(10_000);
    const line = capturedUserContent.split("\n").find((l) => l.startsWith("1. http_request("))!;
    // 400 displayed chars + "…" + ")" after the name.
    expect(line.length).toBe("1. http_request(".length + 400 + 2);
  });

  /** The audit line selfAssess shows the judge for one http_request call. */
  async function renderedAuditLine(args: string): Promise<string> {
    let captured = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      captured = user.content;
      return {
        content: JSON.stringify({ met: true, unmetCriteria: [], reasoning: "" }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    await selfAssess(makeGoal({ completionCriteria: ["c1"] }), "output", [
      { name: "http_request", args },
    ]);
    return captured.split("\n").find((l) => l.startsWith("1. http_request("))!;
  }

  // Opaque: no shape rule knows it, and it is not one run of token characters.
  const opaqueLong = "Ab3+x/9Qz~".repeat(500);

  it("a secret-named value cut open by the redaction cap shows none of its characters", async () => {
    const line = await renderedAuditLine(JSON.stringify({ password: opaqueLong }));
    // The cut text is not JSON, so the plain-text pass then rewrites the
    // key-name placeholder under the JSON password-field rule.
    expect(line).toBe('1. http_request({"password":"[REDACTED]")');
    expect(line).not.toContain("Ab3");
    expect(line).not.toContain("9Qz");
  });

  it("a nested secret-named value cut open by the redaction cap shows none of its characters", async () => {
    const line = await renderedAuditLine(JSON.stringify({ auth: { token: opaqueLong } }));
    expect(line).toBe('1. http_request({"auth":{"token":"<redacted>")');
    expect(line).not.toContain("Ab3");
  });

  it("a fixed-length key cut by the redaction cap leaves no fragment once an earlier value shrinks", async () => {
    const key = "AI" + "za" + "Sy" + "Ab3".repeat(11);
    const head = '{"password":"';
    const mid = '","note":"see ';
    // The key starts 10 characters before the cap, so the cap cuts its body.
    const value = opaqueLong.slice(0, 4_000 - 10 - head.length - mid.length);
    const args = head + value + mid + key + '"}';
    expect(args.indexOf(key)).toBe(4_000 - 10);
    const line = await renderedAuditLine(args);
    expect(line).toContain('"note":"see ');
    expect(line).not.toContain("AIza");
  });

  it("a secret-named value cut by the redaction cap right after an escape's backslash shows none of its characters", async () => {
    const head = '{"password":"';
    const value = opaqueLong.slice(0, 4_000 - 1 - head.length) + "\n" + "tail";
    const args = JSON.stringify({ password: value });
    // The escape's backslash is the last character the cap keeps.
    expect(args.indexOf("\\n")).toBe(4_000 - 1);
    const line = await renderedAuditLine(args);
    expect(line).toBe('1. http_request({"password":"[REDACTED]")');
    expect(line).not.toContain("Ab3");
  });

  it("a three-segment token cut inside its last segment by the cap leaves no fragment once an earlier value shrinks", async () => {
    const jwt = "ey" + "J" + "hbGciOiJIUzI1NiJ9" + "." + "eyJzdWIiOiIxMjM0In0" + "." + "abc_DEF-ghi123XYZ";
    const lastDot = jwt.lastIndexOf(".");
    const head = '{"password":"';
    const mid = '","note":"see ';
    // The cap keeps 5 characters of the last segment: too short for the
    // token rule, so only the trailing-run strip can remove the fragment.
    const keep = lastDot + 1 + 5;
    const value = opaqueLong.slice(0, 4_000 - keep - head.length - mid.length);
    const args = head + value + mid + jwt + '"}';
    expect(args.indexOf(jwt) + keep).toBe(4_000);
    const line = await renderedAuditLine(args);
    expect(line).toContain('"note":"see ');
    expect(line).not.toContain("ey" + "J");
    expect(line).not.toContain("In0");
  });

  it("a secret wholly inside the displayed part is removed when the JSON is cut later", async () => {
    const pat = "gh" + "p_" + "Ab3".repeat(12);
    const line = await renderedAuditLine(JSON.stringify({ note: "see " + pat, pad: "x ".repeat(3_000) }));
    expect(line).toContain('"note":"see ');
    expect(line).not.toContain("gh" + "p_");
  });

  it("a value that is not secret-named and is cut by the cap is displayed as before", async () => {
    const args = JSON.stringify({ note: "hello world ".repeat(500) });
    const line = await renderedAuditLine(args);
    expect(line).toBe("1. http_request(" + args.slice(0, 400) + "…)");
  });

  it("does not truncate outputs at or below 5000 chars", async () => {
    let capturedUserContent = "";
    mockInfer.mockImplementationOnce(async ({ messages }) => {
      const user = messages.find(
        (m: { role: string }) => m.role === "user",
      ) as { content: string };
      capturedUserContent = user.content;
      return {
        content: JSON.stringify({
          met: true,
          unmetCriteria: [],
          reasoning: "",
        }),
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        provider: "mock",
        latency_ms: 0,
      };
    });
    const fullOutput = "z".repeat(4500);
    const goal = makeGoal({ completionCriteria: ["c1"] });
    await selfAssess(goal, fullOutput, []);
    expect(capturedUserContent).toContain(fullOutput);
    expect(capturedUserContent).not.toContain("elided");
  });
});

// Queue 3p readout 2026-10-23: Prometheus goal legs emitted no tool.called
// rows because the executor never passed `trace` to the SDK.
describe("executeGoal / executeGraph — SDK trace pass-through", () => {
  const TRACE = { taskId: "t-1", runId: "r-1" };
  const sdkResult = (content: string) => ({
    content,
    messages: [{ role: "assistant", content }],
    totalUsage: { prompt_tokens: 1, completion_tokens: 1 },
    toolRepairs: [],
    exitReason: "natural",
    roundsCompleted: 1,
    contextPressure: 0,
  });
  const verdict = (met: boolean) => ({
    content: JSON.stringify({
      met,
      unmetCriteria: met ? [] : ["criterion 1"],
      reasoning: "r",
    }),
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
  const optionsOf = (i: number) =>
    sdk.asInferWithTools.mock.calls[i][3] as Record<string, unknown>;

  beforeEach(() => {
    provider.value = "claude-sdk";
    sdk.asInferWithTools.mockReset();
    sdk.asInfer.mockReset();
    sdk.asInferWithTools.mockResolvedValue(sdkResult("Listo"));
    sdk.asInfer.mockResolvedValue(verdict(true));
  });
  afterEach(() => {
    provider.value = "openai";
  });

  it("with trace: the goal leg's SDK options carry it", async () => {
    const r = await executeGoal(
      makeGoal(),
      "",
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      TRACE,
    );
    expect(r.ok).toBe(true);
    expect(sdk.asInferWithTools).toHaveBeenCalledTimes(1);
    expect(optionsOf(0).trace).toStrictEqual(TRACE);
  });

  it("without trace: the options carry no trace key (today's shape)", async () => {
    await executeGoal(makeGoal(), "");
    expect(sdk.asInferWithTools).toHaveBeenCalledTimes(1);
    expect(optionsOf(0)).not.toHaveProperty("trace");
  });

  it("the self-assessment retry leg carries the trace too", async () => {
    sdk.asInfer
      .mockResolvedValueOnce(verdict(false))
      .mockResolvedValueOnce(verdict(true));
    await executeGoal(
      makeGoal(),
      "",
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      TRACE,
    );
    expect(sdk.asInferWithTools).toHaveBeenCalledTimes(2);
    expect(optionsOf(1).trace).toStrictEqual(TRACE);
  });

  it("executeGraph hands its trace to every goal", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-a", description: "A", completionCriteria: [] });
    graph.addGoal({ id: "g-b", description: "B", completionCriteria: [] });
    await executeGraph(
      graph,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      TRACE,
    );
    expect(sdk.asInferWithTools).toHaveBeenCalledTimes(2);
    expect(optionsOf(0).trace).toStrictEqual(TRACE);
    expect(optionsOf(1).trace).toStrictEqual(TRACE);
  });
});

describe("executeGoal — a KB block that cannot be built", () => {
  const TRACE = { taskId: "t-kb", runId: "r-kb" };
  const okResult = {
    content: "ok",
    messages: [{ role: "assistant" as const, content: "ok" }],
    toolRepairs: [],
    exitReason: "natural",
    roundsCompleted: 1,
    contextPressure: 0,
    totalUsage: { prompt_tokens: 5, completion_tokens: 5 },
  };
  const drops = () =>
    traceMock.emitTraceEvent.mock.calls
      .map((c) => c[0])
      .filter((e) => e.name === "prompt.block_dropped");

  it("the KB read throws → the goal prompt is the prompt of a goal with no KB rows, and one prompt.block_dropped {kb, error}", async () => {
    const { getFilesByQualifier } = await import("../db/jarvis-fs.js");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockInferWithTools.mockResolvedValueOnce(okResult);
      await executeGoal(makeGoal(), "", ["shell_exec"], undefined, undefined, undefined, true, TRACE);
      const absent = mockInferWithTools.mock.calls.at(-1)![0];
      expect(String(absent[0]?.content)).not.toContain("[JARVIS KNOWLEDGE BASE]");
      expect(drops()).toEqual([]);

      vi.mocked(getFilesByQualifier).mockImplementationOnce(() => {
        throw new Error("DB closed");
      });
      mockInferWithTools.mockResolvedValueOnce(okResult);
      await executeGoal(makeGoal(), "", ["shell_exec"], undefined, undefined, undefined, true, TRACE);
      expect(mockInferWithTools.mock.calls.at(-1)![0]).toEqual(absent);
      expect(drops()).toEqual([
        { taskId: "t-kb", name: "prompt.block_dropped", attrs: { block: "kb", reason: "error" } },
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("without a task to trace on, the drop is counted only", async () => {
    const { getFilesByQualifier } = await import("../db/jarvis-fs.js");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.mocked(getFilesByQualifier).mockImplementationOnce(() => {
        throw new Error("DB closed");
      });
      mockInferWithTools.mockResolvedValueOnce(okResult);
      await executeGoal(makeGoal(), "", ["shell_exec"]);
      expect(drops()).toEqual([]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("executeGoal — the run's declared tool list", () => {
  const okResult = {
    content: "ok",
    messages: [{ role: "assistant" as const, content: "ok" }],
    toolRepairs: [],
    exitReason: "natural",
    roundsCompleted: 1,
    contextPressure: 0,
    totalUsage: { prompt_tokens: 5, completion_tokens: 5 },
  };
  const verdictJson = (met: boolean) =>
    JSON.stringify({
      met,
      unmetCriteria: met ? [] : ["criterion 1"],
      reasoning: "r",
    });
  const TEST_TOOL = {
    type: "function",
    function: { name: "test_tool", description: "test", parameters: {} },
  };
  const getDefinitions = vi.mocked(toolRegistry.getDefinitions);

  it("tool-loop path: a run that declares an empty list sends no tool definitions, on the self-assessment retry too", async () => {
    mockInfer.mockResolvedValueOnce({
      content: verdictJson(false),
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      provider: "mock",
      latency_ms: 0,
    });
    mockInferWithTools
      .mockResolvedValueOnce(okResult)
      .mockResolvedValueOnce(okResult);
    const r = await executeGoal(makeGoal(), "", []);
    expect(r.ok).toBe(true);
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(mockInferWithTools.mock.calls[0][1]).toEqual([]);
    expect(mockInferWithTools.mock.calls[1][1]).toEqual([]);
    expect(getDefinitions).not.toHaveBeenCalled();
  });

  it("claude-sdk path: a run that declares an empty list is handed no tool definitions, on the self-assessment retry too", async () => {
    provider.value = "claude-sdk";
    try {
      sdk.asInferWithTools.mockReset();
      sdk.asInfer.mockReset();
      sdk.asInferWithTools.mockResolvedValue(okResult);
      sdk.asInfer
        .mockResolvedValueOnce({
          content: verdictJson(false),
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })
        .mockResolvedValueOnce({
          content: verdictJson(true),
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        });
      const r = await executeGoal(makeGoal(), "", []);
      expect(r.ok).toBe(true);
      expect(sdk.asInferWithTools).toHaveBeenCalledTimes(2);
      expect(sdk.asInferWithTools.mock.calls[0][1]).toEqual([]);
      expect(sdk.asInferWithTools.mock.calls[1][1]).toEqual([]);
      expect(getDefinitions).not.toHaveBeenCalled();
    } finally {
      provider.value = "openai";
    }
  });

  it("a run with no declared list keeps every registered tool", async () => {
    mockInferWithTools.mockResolvedValueOnce(okResult);
    await executeGoal(makeGoal(), "");
    expect(mockInferWithTools.mock.calls[0][1]).toEqual([TEST_TOOL]);
    expect(getDefinitions).toHaveBeenCalledWith(undefined);
  });

  it("a declared non-empty list is resolved by the registry and reaches the model", async () => {
    mockInferWithTools.mockResolvedValueOnce(okResult);
    await executeGoal(makeGoal(), "", ["test_tool"]);
    expect(mockInferWithTools.mock.calls[0][1]).toEqual([TEST_TOOL]);
    expect(getDefinitions).toHaveBeenCalledWith(["test_tool"]);
  });

  // The goal text and the self-check retry message a goal with tools
  // received before the no-tools wording was added, copied verbatim.
  const GOAL_TEXT_WITH_TOOLS =
    "You are executing a single goal as part of a larger plan. Use the available tools to achieve the goal.\n\n" +
    "## Instructions\n" +
    "- Use tools to accomplish the goal. Never create or modify anything the goal does not ask you to change, not even to meet a criterion.\n" +
    "- When all completion criteria are met, respond with a summary of what you achieved between <deliverable> and </deliverable>: only that text is delivered, verbatim, to the operator's chat, with no preamble about evidence, tools, retries or criteria; everything outside the markers is discarded.\n" +
    "- Language: write the summary in Spanish (Mexico). Keep code, commands, file paths, tool names, URLs and verbatim quotes unchanged; switch language only if the goal itself asks for another one.\n" +
    "- If you cannot complete the goal, explain what went wrong.";
  const RETRY_WITH_TOOLS =
    "Your output did not satisfy these completion criteria:\n1. criterion 1\n\nAssessment: r\n\n" +
    "Reflect on what went wrong and try again. Use tools if needed. " +
    "If a criterion can only be met by modifying something the goal does not ask you to change, do not modify it; report the gap as this goal's result.";

  /** Runs one goal whose first self-check fails; returns the goal text and the retry message. */
  const goalTexts = async (toolNames?: string[]) => {
    mockInfer.mockResolvedValueOnce({
      content: verdictJson(false),
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      provider: "mock",
      latency_ms: 0,
    });
    mockInferWithTools
      .mockResolvedValueOnce(okResult)
      .mockResolvedValueOnce(okResult);
    await executeGoal(makeGoal(), "", toolNames);
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    const first = mockInferWithTools.mock.calls[0][0] as Array<{ content: string }>;
    const retry = mockInferWithTools.mock.calls[1][0] as Array<{ content: string }>;
    return { goalText: first[0].content, retryMsg: retry[retry.length - 1].content };
  };

  it("a goal that declares an empty list is not told to use tools, in its goal text or its self-check retry", async () => {
    const { goalText, retryMsg } = await goalTexts([]);
    expect(goalText).not.toContain("Use the available tools");
    expect(goalText).not.toContain("Use tools");
    expect(goalText).toContain(
      "- Never create or modify anything the goal does not ask you to change, not even to meet a criterion.",
    );
    expect(retryMsg).not.toContain("Use tools");
    expect(retryMsg).toContain(
      "If a criterion can only be met by modifying something the goal does not ask you to change, do not modify it; report the gap as this goal's result.",
    );
  });

  it("a goal with a declared list, and an undeclared one, receive the goal text and the retry message unchanged", async () => {
    for (const toolNames of [["test_tool"], undefined]) {
      mockInferWithTools.mockReset();
      const { goalText, retryMsg } = await goalTexts(toolNames);
      expect(goalText).toBe(GOAL_TEXT_WITH_TOOLS);
      expect(retryMsg).toBe(RETRY_WITH_TOOLS);
    }
  });
});

import {
  runWithExecutionContext,
  TaskExecutionContext,
} from "../inference/execution-context.js";
import {
  NO_CONFIRM_CHANNEL_ERROR,
  NO_CONFIRM_IN_CHAT_ERROR,
  undeclaredToolError,
} from "../tools/task-executor.js";
import {
  currentRunOrigin,
  enterRunToolContext,
  recordRunTool,
} from "../tools/rule-of-two.js";

describe("executeGoal — the tool-loop legs pass the confirmation gate", () => {
  const okResult = {
    content: "ok",
    messages: [{ role: "assistant" as const, content: "ok" }],
    toolRepairs: [],
    exitReason: "natural",
    roundsCompleted: 1,
    contextPressure: 0,
    totalUsage: { prompt_tokens: 5, completion_tokens: 5 },
  };
  const tier = vi.mocked(toolRegistry.getEffectiveRiskTier);
  const execute = vi.mocked(toolRegistry.execute);
  /** Results the tool loop got back for its calls, in order. */
  let seen: string[];
  /** The next tool-loop call makes one call of `risky_tool` through its executor. */
  const callOnce = () =>
    mockInferWithTools.mockImplementationOnce(async (_m, _d, exec) => {
      seen.push(await exec("risky_tool", {}));
      return okResult;
    });
  const gatedRows = () =>
    traceMock.emitTraceEvent.mock.calls
      .map(([e]) => e as { name: string; taskId: string; tool?: string; attrs?: unknown })
      .filter((e) => e.name === "tool.gated");
  const inChatRefusal = JSON.stringify({ error: NO_CONFIRM_IN_CHAT_ERROR });

  beforeEach(() => {
    seen = [];
    tier.mockImplementation(() => "high");
  });
  afterEach(() => {
    tier.mockImplementation(() => "low");
  });

  it("a chat run's high-risk call is refused unexecuted, with the in-chat refusal and a tool.gated row", async () => {
    callOnce();
    const ctx = new TaskExecutionContext("t-chat", true, { chatOrigin: true });
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect({ refusedInChat: seen[0] === inChatRefusal }).toEqual({ refusedInChat: true });
    expect(execute).not.toHaveBeenCalled();
    expect(gatedRows()).toEqual([
      {
        taskId: "t-chat",
        name: "tool.gated",
        tool: "risky_tool",
        attrs: { decision: "refused_cannot_ask", origin: currentRunOrigin().source },
      },
    ]);
  });

  it("a non-interactive run's high-risk call is executed, with no tool.gated row", async () => {
    callOnce();
    const ctx = new TaskExecutionContext("t-sched", false);
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect(seen).toEqual(["tool result"]);
    expect(execute).toHaveBeenCalledWith("risky_tool", {});
    expect(gatedRows()).toEqual([]);
  });

  it("a background sub-task's undeclared high-risk call is refused unexecuted, noted in the run's refusal sink, with a refused_undeclared row", async () => {
    callOnce();
    const ctx = new TaskExecutionContext("t-sub", false, { inheritedDeclaredTools: [] });
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect({
      undeclaredRefusal: seen[0] === JSON.stringify({ error: undeclaredToolError("risky_tool") }),
    }).toEqual({ undeclaredRefusal: true });
    expect(execute).not.toHaveBeenCalled();
    expect(ctx.undeclaredRefusalSink).toEqual(["risky_tool"]);
    expect(gatedRows()).toEqual([
      {
        taskId: "t-sub",
        name: "tool.gated",
        tool: "risky_tool",
        attrs: { decision: "refused_undeclared", origin: currentRunOrigin().source },
      },
    ]);
  });

  it("with no execution context the call is passed to the registry unchanged", async () => {
    callOnce();
    await executeGoal(makeGoal(), "");
    expect(seen).toEqual(["tool result"]);
    expect(execute).toHaveBeenCalledWith("risky_tool", {});
    expect(gatedRows()).toEqual([]);
  });

  it("the self-assessment retry leg is gated too", async () => {
    mockInfer.mockResolvedValueOnce({
      content: JSON.stringify({ met: false, unmetCriteria: ["criterion 1"], reasoning: "r" }),
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      provider: "mock",
      latency_ms: 0,
    });
    mockInferWithTools.mockResolvedValueOnce(okResult);
    callOnce();
    const ctx = new TaskExecutionContext("t-retry", true, { chatOrigin: true });
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect({ refusedInChat: seen[0] === inChatRefusal }).toEqual({ refusedInChat: true });
    expect(execute).not.toHaveBeenCalled();
  });

  it("an interactive run with no chat origin gets the channel refusal, unexecuted, with a refused_cannot_ask row", async () => {
    callOnce();
    const ctx = new TaskExecutionContext("t-chan", true);
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect({
      channelRefusal: seen[0] === JSON.stringify({ error: NO_CONFIRM_CHANNEL_ERROR }),
    }).toEqual({ channelRefusal: true });
    expect(execute).not.toHaveBeenCalled();
    expect(gatedRows()).toEqual([
      {
        taskId: "t-chan",
        name: "tool.gated",
        tool: "risky_tool",
        attrs: { decision: "refused_cannot_ask", origin: "background" },
      },
    ]);
  });

  it("the refused call's row carries the origin of the run it is made in", async () => {
    callOnce();
    const ctx = new TaskExecutionContext("t-op", true, { chatOrigin: true });
    const operator = { source: "operator", threadId: "thread-1" } as const;
    await enterRunToolContext(
      "t-op",
      () => runWithExecutionContext(ctx, () => executeGoal(makeGoal(), "")),
      operator,
    );
    expect(gatedRows().map((r) => r.attrs)).toEqual([
      { decision: "refused_cannot_ask", origin: "operator" },
    ]);
  });

  it("a chat run's low-risk call runs", async () => {
    tier.mockImplementation(() => "low");
    callOnce();
    const ctx = new TaskExecutionContext("t-low", true, { chatOrigin: true });
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect(seen).toEqual(["tool result"]);
    expect(execute).toHaveBeenCalledWith("risky_tool", {});
    expect(gatedRows()).toEqual([]);
  });

  it("a chat run's not-high outward call after an outside read runs, with no tool.gated row", async () => {
    tier.mockImplementation(() => "low");
    const annotations = vi.mocked(toolRegistry.annotationsOf);
    annotations.mockImplementation(
      (n) =>
        (n === "web_read"
          ? { untrustedInputHint: true }
          : undefined) as unknown as ReturnType<typeof toolRegistry.annotationsOf>,
    );
    try {
      mockInferWithTools.mockImplementationOnce(async (_m, _d, exec) => {
        seen.push(await exec("gdocs_replace", { document_id: "doc-1" }));
        return okResult;
      });
      const ctx = new TaskExecutionContext("t-out", true, { chatOrigin: true });
      await enterRunToolContext("t-out", () => {
        recordRunTool("web_read");
        return runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
      });
      expect(seen).toEqual(["tool result"]);
      expect(execute).toHaveBeenCalledWith("gdocs_replace", { document_id: "doc-1" });
      expect(gatedRows()).toEqual([]);
    } finally {
      annotations.mockImplementation(() => undefined);
    }
  });

  it("a push after an outside read is refused unexecuted with the reason on its row, whether the gate refuses or would ask", async () => {
    tier.mockImplementation(() => "low");
    const annotations = vi.mocked(toolRegistry.annotationsOf);
    annotations.mockImplementation(
      (n) =>
        (n === "web_read"
          ? { untrustedInputHint: true }
          : undefined) as unknown as ReturnType<typeof toolRegistry.annotationsOf>,
    );
    try {
      for (const canAskOperator of [false, true]) {
        mockInferWithTools.mockImplementationOnce(async (_m, _d, exec) => {
          seen.push(await exec("git_push", { remote: "origin" }));
          return okResult;
        });
        const ctx = new TaskExecutionContext("t-push", true, { chatOrigin: true, canAskOperator });
        await enterRunToolContext("t-push", () => {
          recordRunTool("web_read");
          return runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
        });
      }
      expect(seen.map((s) => s === inChatRefusal)).toEqual([true, true]);
      expect(execute).not.toHaveBeenCalled();
      expect(gatedRows().map((r) => r.attrs)).toEqual(
        Array(2).fill({
          decision: "refused_cannot_ask",
          origin: "background",
          reason: "outside_read",
        }),
      );
    } finally {
      annotations.mockImplementation(() => undefined);
    }
  });

  it("the row of a refusal the gate gives no reason for has no reason key", async () => {
    callOnce();
    const ctx = new TaskExecutionContext("t-plain", true, { chatOrigin: true });
    await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
    expect(gatedRows().map((r) => Object.keys(r.attrs as object))).toEqual([
      ["decision", "origin"],
    ]);
  });

  it("a chat run's call of a marked medium tool and of the unmarked upload tool each run, with no tool.gated row", async () => {
    tier.mockImplementation((n) => (n === "video_create" ? "medium" : "low"));
    const annotations = vi.mocked(toolRegistry.annotationsOf);
    annotations.mockImplementation(
      (n) =>
        (n === "video_create"
          ? { requiresConfirmation: true, riskTier: "medium" }
          : undefined) as unknown as ReturnType<typeof toolRegistry.annotationsOf>,
    );
    try {
      mockInferWithTools.mockImplementationOnce(async (_m, _d, exec) => {
        seen.push(await exec("video_create", { topic: "t" }));
        seen.push(await exec("gemini_upload", { source: "doc-1.pdf" }));
        return okResult;
      });
      const ctx = new TaskExecutionContext("t-mark", true, { chatOrigin: true });
      await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
      expect(seen).toEqual(["tool result", "tool result"]);
      expect(execute).toHaveBeenCalledWith("video_create", { topic: "t" });
      expect(execute).toHaveBeenCalledWith("gemini_upload", { source: "doc-1.pdf" });
      expect(gatedRows()).toEqual([]);
    } finally {
      annotations.mockImplementation(() => undefined);
    }
  });

  it("in a context that can ask and is not unattended, the wrapper's call of a marked medium tool is not executed and gets the in-chat refusal", async () => {
    tier.mockImplementation((n) => (n === "video_create" ? "medium" : "low"));
    const annotations = vi.mocked(toolRegistry.annotationsOf);
    annotations.mockImplementation(
      (n) =>
        (n === "video_create"
          ? { requiresConfirmation: true, riskTier: "medium" }
          : undefined) as unknown as ReturnType<typeof toolRegistry.annotationsOf>,
    );
    try {
      mockInferWithTools.mockImplementationOnce(async (_m, _d, exec) => {
        seen.push(await exec("video_create", { topic: "t" }));
        return okResult;
      });
      const ctx = new TaskExecutionContext("t-mark-ask", true, {
        routerRoot: true,
        canAskOperator: true,
        chatOrigin: true,
      });
      await runWithExecutionContext(ctx, () => executeGoal(makeGoal(), ""));
      expect({
        executed: execute.mock.calls.length,
        refusedInChat: seen.length === 1 && seen[0] === inChatRefusal,
      }).toEqual({ executed: 0, refusedInChat: true });
    } finally {
      annotations.mockImplementation(() => undefined);
    }
  });
});

describe.each(["openai", "claude-sdk"])("executeGoal — the goal's time limit ends its tool loop (%s)", (branch) => {
  type Mock = ReturnType<typeof vi.fn>;
  const loop = (branch === "openai" ? mockInferWithTools : sdk.asInferWithTools) as unknown as Mock;
  const assess = (branch === "openai" ? mockInfer : sdk.asInfer) as unknown as Mock;
  const NO_SPEND = { promptTokens: 0, completionTokens: 0 };

  /** The signal the i-th started tool loop received. */
  const signalOf = (i: number) => (loop.mock.calls[i][3] as { signal?: AbortSignal }).signal;
  const reply = (prompt: number, completion: number) => ({
    content: "Output zz",
    messages: [{ role: "assistant", content: "Output zz" }],
    toolRepairs: [],
    exitReason: "natural",
    roundsCompleted: 1,
    contextPressure: 0,
    totalUsage: { prompt_tokens: prompt, completion_tokens: completion },
  });
  const verdict = (met: boolean, prompt: number, completion: number) => ({
    content: JSON.stringify({ met, unmetCriteria: met ? [] : ["criterion 1"], reasoning: "zz" }),
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    provider: "mock",
    latency_ms: 0,
  });
  const pendingForever = () => new Promise(() => {});
  const timedOut = (id: string, limitMs: number, tokenUsage: object) => ({
    goalId: id,
    ok: false,
    error: `Goal ${id} timed out after ${limitMs}ms`,
    durationMs: expect.any(Number),
    toolCalls: 0,
    toolNames: [],
    toolFailures: 1,
    tokenUsage,
  });
  const run = (
    limitMs: number | undefined,
    { goal = makeGoal(), signal, meter }: { goal?: Goal; signal?: AbortSignal; meter?: SpendMeter } = {},
  ) => executeGoal(goal, "", undefined, undefined, limitMs, signal, true, undefined, meter);

  beforeEach(() => {
    provider.value = branch;
    loop.mockReset();
    assess.mockReset();
    assess.mockResolvedValue(verdict(true, 0, 0));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    provider.value = "openai";
  });

  it.each([
    ["without a run signal", undefined],
    ["with a run signal", new AbortController().signal],
  ])("the limit fires while the loop is pending: the timed-out failure, and the loop's signal is aborted (%s)", async (_name, signal) => {
    loop.mockImplementation(pendingForever);
    const pending = run(100, { signal });
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toEqual(timedOut("g-1", 100, NO_SPEND));
    expect(loop).toHaveBeenCalledTimes(1);
    expect(signalOf(0)?.aborted).toBe(true);
    expect(signal?.aborted ?? false).toBe(false);
  });

  it.each(["rejects", "replies"])("a loop that %s inside its abort listener does not change the timed-out failure", async (how) => {
    loop.mockImplementation(
      (_m: unknown, _d: unknown, _e: unknown, { signal }: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () =>
            how === "rejects" ? reject(new Error("zz cut")) : resolve(reply(10, 5)),
          );
        }),
    );
    const pending = run(100);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toEqual(timedOut("g-1", 100, NO_SPEND));
  });

  it("a goal that finishes in time: the loop's signal is not aborted, at return or after the limit has passed", async () => {
    loop.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(reply(10, 5)), 40)),
    );
    const pending = run(100);
    await vi.advanceTimersByTimeAsync(60);
    expect((await pending).ok).toBe(true);
    expect(signalOf(0)?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signalOf(0)?.aborted).toBe(false);
  });

  it.each([undefined, 0])("no limit configured (%s): the loop still receives a signal, not aborted", async (limitMs) => {
    loop.mockResolvedValue(reply(10, 5));
    expect((await run(limitMs)).ok).toBe(true);
    expect(signalOf(0)).toBeInstanceOf(AbortSignal);
    expect(signalOf(0)?.aborted).toBe(false);
  });

  it("the run's signal fires while the loop is pending: the loop's signal follows it, and the goal ends as aborted", async () => {
    const runAbort = new AbortController();
    loop.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          runAbort.signal.addEventListener("abort", () => reject(new Error("Operation aborted")));
        }),
    );
    const pending = run(1_000, { signal: runAbort.signal });
    await vi.advanceTimersByTimeAsync(50);
    expect(signalOf(0)?.aborted).toBe(false);
    runAbort.abort();
    expect(signalOf(0)?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000); // the retry back-off
    expect(await pending).toEqual({
      goalId: "g-1",
      ok: false,
      error: "Aborted",
      durationMs: expect.any(Number),
      toolCalls: 0,
      toolNames: [],
      toolFailures: 0,
      tokenUsage: NO_SPEND,
    });
    expect(loop).toHaveBeenCalledTimes(1);
  });

  it("two goals side by side, one hits its limit: the other's loop signal is not aborted", async () => {
    loop
      .mockImplementationOnce(pendingForever)
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve(reply(10, 5)), 300)),
      );
    const first = run(100, { goal: makeGoal({ id: "g-1" }) });
    const second = run(1_000, { goal: makeGoal({ id: "g-2" }) });
    await vi.advanceTimersByTimeAsync(200);
    expect(await first).toEqual(timedOut("g-1", 100, NO_SPEND));
    expect(signalOf(0)?.aborted).toBe(true);
    expect(signalOf(1)?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(await second).toMatchObject({ goalId: "g-2", ok: true });
    expect(signalOf(1)?.aborted).toBe(false);
  });

  it("a retried attempt's loop receives its own signal, not aborted", async () => {
    loop.mockRejectedValueOnce(new Error("zz transient")).mockResolvedValueOnce(reply(10, 5));
    const pending = run(100);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).ok).toBe(true);
    expect(loop).toHaveBeenCalledTimes(2);
    expect(signalOf(1)).not.toBe(signalOf(0));
    expect(signalOf(1)?.aborted).toBe(false);
  });

  it.each([
    ["the run's signal itself", new AbortController().signal],
    ["no signal when the run has none", undefined],
  ])("the reflection retry receives %s", async (_name, signal) => {
    loop.mockResolvedValue(reply(10, 5));
    assess.mockResolvedValueOnce(verdict(false, 3, 1));
    expect((await run(100, { signal })).selfAssessRounds).toBe(1);
    expect(loop).toHaveBeenCalledTimes(2);
    expect(signalOf(1)).toBe(signal);
  });

  it.each(["rejection", "reply"])("a late %s of the cut loop changes neither the result nor the spend, and is not unhandled", async (kind) => {
    let settle = () => {};
    let calls = 0;
    // A plain function, not a vi.fn: through a vi.fn this case cannot see a rejection left without a handler.
    const plainLoop = () => {
      calls++;
      return new Promise((resolve, reject) => {
        settle = () => (kind === "rejection" ? reject(new Error("zz late")) : resolve(reply(700, 70)));
      });
    };
    const name = branch === "openai" ? "inferWithTools" : "queryClaudeSdkAsInferWithTools";
    const exported = (branch === "openai"
      ? await import("../inference/adapter.js")
      : await import("../inference/claude-sdk.js")) as unknown as Record<string, unknown>;
    const original = exported[name];
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      exported[name] = plainLoop;
      const meter = new SpendMeter();
      const pending = run(100, { meter });
      await vi.advanceTimersByTimeAsync(200);
      const result = await pending;
      settle();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(result).toEqual(timedOut("g-1", 100, NO_SPEND));
      expect(meter.read()).toEqual(NO_SPEND);
      expect(calls).toBe(1);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      exported[name] = original;
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a timed-out goal returns the spend of its earlier paid replies", async () => {
    loop
      .mockResolvedValueOnce(reply(4000, 400))
      .mockRejectedValueOnce(new Error("zz transient"))
      .mockImplementationOnce(pendingForever);
    assess.mockResolvedValueOnce(verdict(false, 44, 4));
    const meter = new SpendMeter();
    const pending = run(100, { meter });
    await vi.advanceTimersByTimeAsync(2_000 + 200);
    const spend = { promptTokens: 4044, completionTokens: 404 };
    expect(await pending).toEqual(timedOut("g-1", 100, spend));
    expect(meter.read()).toEqual(spend);
  });
});

describe.each(["openai", "claude-sdk"])("a stop ordered from outside ends a goal at its next check (%s)", (branch) => {
  type Mock = ReturnType<typeof vi.fn>;
  type Opts = { signal?: AbortSignal };
  const loop = (branch === "openai" ? mockInferWithTools : sdk.asInferWithTools) as unknown as Mock;
  const assess = (branch === "openai" ? mockInfer : sdk.asInfer) as unknown as Mock;
  // The condensing call has one leg, whatever the branch.
  const condense = mockInfer as unknown as Mock;
  let stop: AbortController;

  const spend = (promptTokens: number, completionTokens: number) => ({ promptTokens, completionTokens });
  const loopSignal = (i: number) => (loop.mock.calls[i][3] as Opts).signal;
  const assessSignal = (i: number) => (assess.mock.calls[i][1] as Opts | undefined)?.signal;
  const reply = (prompt: number, completion: number, messages?: unknown[]) => ({
    content: "Output zz",
    messages: [...(messages ?? []), { role: "assistant", content: "Output zz" }],
    toolRepairs: [],
    exitReason: "natural",
    roundsCompleted: 1,
    contextPressure: 0,
    totalUsage: { prompt_tokens: prompt, completion_tokens: completion },
  });
  const infers = (content: string, prompt: number, completion: number) => ({
    content,
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    provider: "mock",
    latency_ms: 0,
  });
  const verdict = (met: boolean, prompt: number, completion: number) =>
    infers(
      JSON.stringify({ met, unmetCriteria: met ? [] : ["criterion 1"], reasoning: "zz" }),
      prompt,
      completion,
    );
  /** Three searches, enough for the condensing call. */
  const searches = () =>
    ["zz one", "zz two", "zz three"].flatMap((query, i) => [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: `call-zz-${i}`, type: "function", function: { name: "web_search", arguments: JSON.stringify({ query }) } },
        ],
      },
      {
        role: "tool",
        tool_call_id: `call-zz-${i}`,
        content: JSON.stringify({ results: [{ url: `https://zz.example/${i}`, description: `found ${i}` }] }),
      },
    ]);
  const aborted = (tokenUsage: object) => ({
    goalId: "g-1",
    ok: false,
    error: "Aborted",
    durationMs: expect.any(Number),
    toolCalls: 0,
    toolNames: [],
    toolFailures: 0,
    tokenUsage,
  });
  const run = (over: { goal?: Goal; signal?: AbortSignal; stop?: AbortSignal }) =>
    executeGoal(over.goal ?? makeGoal(), "", undefined, undefined, undefined, over.signal, true, undefined, undefined, over.stop);
  const runGraph = (graph: GoalGraph, signal: AbortSignal) =>
    executeGraph(graph, undefined, undefined, undefined, undefined, true, undefined, undefined, signal);
  /** What the run has returned while the fake clock stands still; undefined when it is still waiting. */
  const settledNow = async (pending: Promise<unknown>): Promise<unknown> => {
    let out: unknown;
    void pending.then((value) => {
      out = value;
    });
    await vi.advanceTimersByTimeAsync(0);
    return out;
  };

  beforeEach(() => {
    provider.value = branch;
    stop = new AbortController();
    loop.mockReset();
    assess.mockReset();
    condense.mockReset();
    loop.mockResolvedValue(reply(100, 10));
    assess.mockResolvedValue(verdict(true, 30, 3));
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    provider.value = "openai";
  });

  it("a stop that fired before the goal starts: aborted, nothing spent, no tool loop", async () => {
    stop.abort();
    expect(await run({ stop: stop.signal })).toEqual(aborted(spend(0, 0)));
    expect(loop).not.toHaveBeenCalled();
  });

  it("a stop that fired before the goal starts consumes no budget iteration and prepares no messages", async () => {
    const getDefinitions = vi.mocked(toolRegistry.getDefinitions);
    getDefinitions.mockClear();
    const budget = new IterationBudget(5);
    stop.abort();
    const result = await executeGoal(
      makeGoal(), "", undefined, budget, undefined, undefined, true, undefined, undefined, stop.signal,
    );
    expect(result).toEqual(aborted(spend(0, 0)));
    expect(budget.remaining).toBe(5);
    expect(getDefinitions).not.toHaveBeenCalled();
    expect(loop).not.toHaveBeenCalled();
  });

  it("a stop while the messages are being prepared: aborted, nothing spent, no tool loop", async () => {
    const getDefinitions = vi.mocked(toolRegistry.getDefinitions);
    getDefinitions.mockImplementationOnce(() => {
      stop.abort();
      return [];
    });
    expect(await run({ stop: stop.signal })).toEqual(aborted(spend(0, 0)));
    expect(stop.signal.aborted).toBe(true);
    expect(loop).not.toHaveBeenCalled();
  });

  it.each([
    ["replies", spend(100, 10)],
    ["rejects", spend(0, 0)],
  ])("a stop while the first tool loop is pending cuts the loop, which then %s", async (how, paid) => {
    loop.mockImplementation(
      (_m: unknown, _d: unknown, _e: unknown, { signal }: Opts) =>
        new Promise((resolve, reject) => {
          signal?.addEventListener("abort", () =>
            how === "rejects" ? reject(new Error("zz cut")) : resolve(reply(100, 10)),
          );
        }),
    );
    const pending = run({ stop: stop.signal });
    await vi.advanceTimersByTimeAsync(50);
    expect(loopSignal(0)?.aborted).toBe(false);
    stop.abort();
    expect(loopSignal(0)?.aborted).toBe(true);
    expect(await settledNow(pending)).toEqual(aborted(paid));
    expect(loop).toHaveBeenCalledTimes(1);
    expect(assess).not.toHaveBeenCalled();
  });

  it("a first tool loop that returns a normal reply after the stop: aborted with that reply's usage, not assessed", async () => {
    loop.mockImplementation(async () => {
      stop.abort();
      return reply(100, 10);
    });
    expect(await run({ stop: stop.signal })).toEqual(aborted(spend(100, 10)));
    expect(assess).not.toHaveBeenCalled();
  });

  it.each([
    ["returns met", spend(130, 13)],
    ["returns not met", spend(130, 13)],
    ["throws", spend(100, 10)],
  ])("a stop inside the self-assessment, which then %s: aborted, no reflection retry", async (how, paid) => {
    assess.mockImplementation(async () => {
      stop.abort();
      if (how === "throws") throw new Error("zz cut");
      return verdict(how === "returns met", 30, 3);
    });
    expect(await run({ stop: stop.signal })).toEqual(aborted(paid));
    expect(assess).toHaveBeenCalledTimes(1);
    expect(loop).toHaveBeenCalledTimes(1);
  });

  it("a stop inside the reflection retry, which returns normally: aborted with all three replies' usage, not assessed again", async () => {
    loop.mockResolvedValueOnce(reply(100, 10)).mockImplementationOnce(async () => {
      stop.abort();
      return reply(200, 20);
    });
    assess.mockResolvedValueOnce(verdict(false, 30, 3));
    expect(await run({ stop: stop.signal })).toEqual(aborted(spend(330, 33)));
    expect(loop).toHaveBeenCalledTimes(2);
    expect(assess).toHaveBeenCalledTimes(1);
  });

  it("a stop inside the condensing call: aborted with the call's usage booked", async () => {
    loop.mockResolvedValue(reply(100, 10, searches()));
    condense.mockImplementationOnce(async () => {
      stop.abort();
      return infers("condensed zz", 60, 6);
    });
    const goal = makeGoal({ completionCriteria: [] });
    expect(await run({ goal, stop: stop.signal })).toEqual(aborted(spend(160, 16)));
    expect(condense).toHaveBeenCalledTimes(1);
  });

  it("the condensing call receives the stop itself", async () => {
    loop.mockResolvedValue(reply(100, 10, searches()));
    condense.mockResolvedValueOnce(infers("condensed zz", 60, 6));
    const goal = makeGoal({ completionCriteria: [] });
    const result = await run({ goal, stop: stop.signal });
    expect(result).toMatchObject({ ok: true, provenanceSummary: "condensed zz", tokenUsage: spend(160, 16) });
    expect(condense).toHaveBeenCalledTimes(1);
    expect((condense.mock.calls[0][1] as Opts | undefined)?.signal).toBe(stop.signal);
  });

  it.each(["throws", "returns null"])("a stop inside the condensing call, which then %s: aborted with the spend paid so far", async (how) => {
    loop.mockResolvedValue(reply(100, 10, searches()));
    condense.mockImplementationOnce(async () => {
      stop.abort();
      if (how === "throws") throw new Error("zz cut");
      return null;
    });
    const goal = makeGoal({ completionCriteria: [] });
    expect(await run({ goal, stop: stop.signal })).toEqual(aborted(spend(100, 10)));
    expect(condense).toHaveBeenCalledTimes(1);
  });

  it("a stop inside the self-assessment, which returns met: the condensing call never starts", async () => {
    loop.mockResolvedValue(reply(100, 10, searches()));
    assess.mockImplementationOnce(async () => {
      stop.abort();
      return verdict(true, 30, 3);
    });
    expect(await run({ stop: stop.signal })).toEqual(aborted(spend(130, 13)));
    // On the openai branch both calls share one stand-in: its one call is the assessment itself.
    expect(condense).toHaveBeenCalledTimes(condense === assess ? 1 : 0);
  });

  it("a stop during the back-off ends the wait at once: aborted, no second attempt, no timer left", async () => {
    loop.mockRejectedValueOnce(new Error("zz transient"));
    const pending = run({ stop: stop.signal });
    await vi.advanceTimersByTimeAsync(50);
    expect(loop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    stop.abort();
    expect(await settledNow(pending)).toEqual(aborted(spend(0, 0)));
    expect(vi.getTimerCount()).toBe(0);
    expect(loop).toHaveBeenCalledTimes(1);
  });

  it("a back-off that runs its course leaves no listener on the stop", async () => {
    const added = vi.spyOn(stop.signal, "addEventListener");
    const removed = vi.spyOn(stop.signal, "removeEventListener");
    loop.mockRejectedValueOnce(new Error("zz transient"));
    const pending = run({ stop: stop.signal });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await pending).toMatchObject({ ok: true });
    expect(loop).toHaveBeenCalledTimes(2);
    expect(added).toHaveBeenCalledTimes(1);
    expect(removed.mock.calls.map((call) => call[1])).toEqual(added.mock.calls.map((call) => call[1]));
  });

  it.each([
    ["a retryable error", "zz transient"],
    ["an error that is not retried", "Goal g-1 timed out after 100ms"],
  ])("a tool loop that throws %s after the stop: aborted, no back-off announced or waited", async (_name, message) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    loop.mockImplementation(async () => {
      stop.abort();
      throw new Error(message);
    });
    expect(await settledNow(run({ stop: stop.signal }))).toEqual(aborted(spend(0, 0)));
    expect(vi.getTimerCount()).toBe(0);
    expect(loop).toHaveBeenCalledTimes(1);
    // Only the back-off's own line counts: the memory recall warns here too.
    expect(warn.mock.calls.filter(([text]) => String(text).includes("retry 1/3"))).toEqual([]);
  });

  it.each(["the stop", "the run's signal"])("both tool loops follow the stop and the run's signal: %s fires", async (which) => {
    const runAbort = new AbortController();
    assess.mockResolvedValueOnce(verdict(false, 30, 3));
    expect((await run({ signal: runAbort.signal, stop: stop.signal })).selfAssessRounds).toBe(1);
    expect([loopSignal(0)?.aborted, loopSignal(1)?.aborted]).toEqual([false, false]);
    (which === "the stop" ? stop : runAbort).abort();
    expect([loopSignal(0)?.aborted, loopSignal(1)?.aborted]).toEqual([true, true]);
  });

  it("the self-assessment receives the stop itself, not the run's signal", async () => {
    await run({ signal: new AbortController().signal, stop: stop.signal });
    expect(assess).toHaveBeenCalledTimes(1);
    expect(assessSignal(0)).toBe(stop.signal);
  });

  it("without a stop and a run signal the calls carry no signal beyond the goal's own limit", async () => {
    assess.mockResolvedValueOnce(verdict(false, 30, 3));
    expect((await run({})).selfAssessRounds).toBe(1);
    expect(loopSignal(0)?.aborted).toBe(false);
    expect(loopSignal(1)).toBeUndefined();
    expect(assess.mock.calls[0][1]).toStrictEqual(
      branch === "openai" ? undefined : { model: "model-test", costLedger: false },
    );
  });

  it("a graph whose stop has already fired starts no goal", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal zz" });
    stop.abort();
    expect((await runGraph(graph, stop.signal)).goalResults).toEqual({});
    expect(loop).not.toHaveBeenCalled();
  });

  it("a stop during a graph's first batch: the second batch never starts", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-done", description: "Quick goal zz" });
    graph.addGoal({ id: "g-1", description: "Slow goal zz" });
    graph.addGoal({ id: "g-next", description: "Next goal zz", dependsOn: ["g-done"] });
    loop.mockImplementation(async (messages: Array<{ content: string }>) => {
      if (messages.at(-1)?.content.includes("Slow goal zz")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stop.abort();
      }
      return reply(100, 10);
    });
    const pending = runGraph(graph, stop.signal);
    await vi.advanceTimersByTimeAsync(200);
    expect((await pending).goalResults).toEqual({
      "g-done": expect.objectContaining({ ok: true }),
      "g-1": aborted(spend(100, 10)),
    });
    expect(loop).toHaveBeenCalledTimes(2);
  });

  it("the run's own signal during a graph's first batch, without a stop: the second batch never starts", async () => {
    const runAbort = new AbortController();
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "First goal zz" });
    graph.addGoal({ id: "g-2", description: "Second goal zz", dependsOn: ["g-1"] });
    loop.mockImplementation(async () => {
      runAbort.abort();
      return reply(100, 10);
    });
    const { goalResults } = await executeGraph(graph, undefined, undefined, undefined, runAbort.signal, true);
    expect(goalResults).toEqual({ "g-1": expect.objectContaining({ ok: true }) });
    expect(loop).toHaveBeenCalledTimes(1);
  });

  it("a graph hands its stop to its goals", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal zz", completionCriteria: ["criterion 1"] });
    assess.mockResolvedValueOnce(verdict(false, 30, 3));
    expect((await runGraph(graph, stop.signal)).goalResults["g-1"]?.selfAssessRounds).toBe(1);
    expect(assessSignal(0)).toBe(stop.signal);
    expect(loopSignal(1)).toBe(stop.signal);
  });

  it("without a stop the flow is unchanged when the run signal has fired", async () => {
    const runAbort = new AbortController();
    loop.mockImplementation(async () => {
      runAbort.abort();
      return reply(100, 10);
    });
    expect(await run({ signal: runAbort.signal })).toEqual({
      goalId: "g-1",
      ok: true,
      result: "Output zz",
      durationMs: expect.any(Number),
      toolCalls: 0,
      toolNames: [],
      toolFailures: 0,
      selfAssessRounds: 0,
      criteriaMet: true,
      toolRepairs: [],
      tokenUsage: spend(130, 13),
    });
    expect(assess).toHaveBeenCalledTimes(1);
    expect(assessSignal(0)).toBeUndefined();
  });

  it("a stop that never fires leaves the result as it is without one", async () => {
    const outcome = async (signal?: AbortSignal) => {
      loop.mockResolvedValueOnce(reply(100, 10)).mockResolvedValueOnce(reply(200, 20));
      assess.mockResolvedValueOnce(verdict(false, 30, 3));
      return { ...(await run({ stop: signal })), durationMs: 0 };
    };
    const without = await outcome();
    expect(without).toMatchObject({ ok: true, selfAssessRounds: 1, tokenUsage: spend(360, 36) });
    expect(await outcome(stop.signal)).toEqual(without);
  });
});

describe("executeGraph reports each goal as it ends", () => {
  const reporter = vi.fn<() => void>();

  beforeEach(() => {
    reporter.mockReset();
    mockInferWithTools.mockReset();
    mockInferWithTools.mockImplementation(async () => fullReply());
  });

  function fullReply() {
    return {
      content: "Output zz",
      messages: [{ role: "assistant" as const, content: "Output zz" }],
      toolRepairs: [],
      exitReason: "natural" as const,
      roundsCompleted: 1,
      contextPressure: 0,
      totalUsage: { prompt_tokens: 50, completion_tokens: 25 },
    };
  }

  function chain(): GoalGraph {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Alpha zz" });
    graph.addGoal({ id: "g-2", description: "Beta zz", dependsOn: ["g-1"] });
    return graph;
  }

  function pass(graph: GoalGraph, onGoalSettled?: () => void, budget?: IterationBudget) {
    return executeGraph(
      graph,
      undefined,
      budget,
      undefined,
      undefined,
      true,
      undefined,
      undefined,
      undefined,
      onGoalSettled,
    );
  }

  it("three goals in one batch: the reporter is called once per goal, the first time while another goal is still running", async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockInferWithTools.mockImplementation(async (messages) => {
      if (!(messages[1]?.content as string).includes("Alpha zz")) await held;
      return fullReply();
    });
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Alpha zz" });
    graph.addGoal({ id: "g-2", description: "Beta zz" });
    graph.addGoal({ id: "g-3", description: "Gamma zz" });
    let over = false;

    const pending = pass(graph, reporter).then((result) => {
      over = true;
      return result;
    });
    await vi.waitFor(() => expect(reporter).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockInferWithTools).toHaveBeenCalledTimes(3);
    expect(reporter).toHaveBeenCalledTimes(1);
    expect(over).toBe(false);

    release();
    const result = await pending;
    expect(reporter).toHaveBeenCalledTimes(3);
    expect(Object.values(result.goalResults).map((r) => r.ok)).toEqual([true, true, true]);
  });

  it("a goal whose work rejects is reported too", async () => {
    const broken = {
      remaining: 3,
      consume: () => {
        throw new Error("zz budget broken");
      },
    } as unknown as IterationBudget;
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Alpha zz" });

    const result = await pass(graph, reporter, broken);

    expect(result.goalResults["g-1"]?.error).toBe("Error: zz budget broken");
    expect(reporter).toHaveBeenCalledTimes(1);
  });

  it("two goals in a chain: one call per executed goal; a goal that never starts is not reported", async () => {
    await pass(chain(), reporter);
    expect(reporter).toHaveBeenCalledTimes(2);

    reporter.mockClear();
    mockInferWithTools.mockRejectedValue(new Error("fatal error"));
    const graph = chain();
    const result = await withFakeTime(2_000 + 4_000, () => pass(graph, reporter));
    expect(graph.getGoal("g-2").status).toBe(GoalStatus.BLOCKED);
    expect(Object.keys(result.goalResults)).toEqual(["g-1"]);
    expect(reporter).toHaveBeenCalledTimes(1);
  });

  it("no batch starts (budget used up before the pass): the reporter is never called", async () => {
    const budget = new IterationBudget(1);
    budget.consume();
    expect(budget.remaining).toBe(0);

    const result = await pass(chain(), reporter, budget);

    expect(result.goalResults).toEqual({});
    expect(mockInferWithTools).not.toHaveBeenCalled();
    expect(reporter).not.toHaveBeenCalled();
  });

  it("without a reporter the pass returns the same result", async () => {
    const timeless = async (onGoalSettled?: () => void) => {
      const graph = chain();
      graph.addGoal({ id: "g-3", description: "Gamma zz" });
      const result = await pass(graph, onGoalSettled);
      for (const goalResult of Object.values(result.goalResults)) goalResult.durationMs = 0;
      return result;
    };

    const without = await timeless();

    expect(Object.keys(without.goalResults).sort()).toEqual(["g-1", "g-2", "g-3"]);
    expect(without.summary.completed).toBe(3);
    expect(await timeless(reporter)).toEqual(without);
  });

  it("a goal that a stop ends while its batch runs is still reported", async () => {
    const stop = new AbortController();
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-done", description: "Quick goal zz" });
    graph.addGoal({ id: "g-1", description: "Slow goal zz" });
    graph.addGoal({ id: "g-next", description: "Next goal zz", dependsOn: ["g-done"] });
    mockInferWithTools.mockImplementation(async (messages) => {
      if ((messages.at(-1)?.content as string).includes("Slow goal zz")) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        stop.abort();
      }
      return fullReply();
    });

    const { goalResults } = await withFakeTime(200, () =>
      executeGraph(
        graph,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        stop.signal,
        reporter,
      ),
    );

    expect(goalResults).toEqual({
      "g-done": expect.objectContaining({ ok: true }),
      "g-1": {
        goalId: "g-1",
        ok: false,
        error: "Aborted",
        durationMs: expect.any(Number),
        toolCalls: 0,
        toolNames: [],
        toolFailures: 0,
        tokenUsage: { promptTokens: 50, completionTokens: 25 },
      },
    });
    expect(mockInferWithTools).toHaveBeenCalledTimes(2);
    expect(reporter).toHaveBeenCalledTimes(2);
  });
});
