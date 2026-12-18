/**
 * Pins for executeGoal / executeGraph paths the main executor tests do not
 * reach: tool calls made on a self-check retry, research-tool provenance with
 * a condensed summary (and its paid usage), the goal id on graph-level
 * provenance, and a goal whose run rejects inside a graph batch.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { GoalStatus } from "./types.js";
import type { Goal } from "./types.js";
import { GoalGraph } from "./goal-graph.js";

vi.mock("../inference/adapter.js", () => ({
  infer: vi.fn(),
  inferWithTools: vi.fn(),
}));

const provider = vi.hoisted(() => ({ value: "openai" }));
vi.mock("../config.js", () => ({
  getConfig: () => ({ inferencePrimaryProvider: provider.value }),
}));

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

vi.mock("../db/jarvis-fs.js", () => ({
  getFilesByQualifier: vi.fn(() => []),
  getFile: vi.fn(() => null),
}));

const traceMock = vi.hoisted(() => ({ emitTraceEvent: vi.fn() }));
vi.mock("../observability/task-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/task-trace.js")>()),
  emitTraceEvent: traceMock.emitTraceEvent,
}));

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
    has: vi.fn(() => true),
    getEffectiveRiskTier: vi.fn(() => "low"),
    annotationsOf: vi.fn(() => undefined),
  },
}));

import { executeGoal, executeGraph } from "./executor.js";
import { IterationBudget } from "./budget.js";
import { infer, inferWithTools } from "../inference/adapter.js";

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

type Msg = Parameters<typeof inferWithTools>[0][number];

function run(content: string, messages: Msg[], prompt: number, completion: number) {
  return {
    content,
    messages,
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

function userContentOf(call: unknown[]): string {
  const req = call[0] as { messages: Array<{ role: string; content: string }> };
  return req.messages.find((m) => m.role === "user")?.content ?? "";
}

/** Three searches (three queries), one fetch of the first hit, and an untraced URL in the reply. */
function researchMessages(): Msg[] {
  const search = (id: string, q: string) => ({
    id,
    type: "function" as const,
    function: { name: "web_search", arguments: JSON.stringify({ query: q }) },
  });
  const hits = (url: string, d: string) =>
    JSON.stringify({ results: [{ url, description: d }] });
  return [
    {
      role: "assistant",
      content: null,
      tool_calls: [
        search("tc-zz-s1", "zz q1"),
        search("tc-zz-s2", "zz q2"),
        search("tc-zz-s3", "zz q3"),
        {
          id: "tc-zz-r1",
          type: "function",
          function: {
            name: "web_read",
            arguments: JSON.stringify({ url: "https://zz-a.example/1" }),
          },
        },
      ],
    },
    { role: "tool", tool_call_id: "tc-zz-s1", content: hits("https://zz-a.example/1", "zz d1") },
    { role: "tool", tool_call_id: "tc-zz-s2", content: hits("https://zz-b.example/2", "zz d2") },
    { role: "tool", tool_call_id: "tc-zz-s3", content: hits("https://zz-c.example/3", "zz d3") },
    { role: "tool", tool_call_id: "tc-zz-r1", content: "zz page" },
    { role: "assistant", content: "zz done https://zz-untraced.example/p" },
  ];
}

const RESEARCH_RECORDS = [
  { tool_name: "web_search", url: "https://zz-a.example/1", query: "zz q1", status: "verified", snippet: "zz d1" },
  { tool_name: "web_search", url: "https://zz-b.example/2", query: "zz q2", status: "inferred", snippet: "zz d2" },
  { tool_name: "web_search", url: "https://zz-c.example/3", query: "zz q3", status: "inferred", snippet: "zz d3" },
  { tool_name: "web_read", url: "https://zz-a.example/1", query: null, status: "verified", snippet: "zz page" },
  { tool_name: "output_citation", url: "https://zz-untraced.example/p", query: null, status: "unverified", snippet: null },
];

function mockResearchRun(): void {
  mockInferWithTools.mockResolvedValueOnce(
    run("zz done https://zz-untraced.example/p", researchMessages(), 100, 50),
  );
  mockInfer
    .mockResolvedValueOnce(verdict(true, 5, 2))
    .mockResolvedValueOnce({
      content: "zz condensed",
      usage: {
        prompt_tokens: 7,
        completion_tokens: 3,
        total_tokens: 10,
        cache_read_tokens: 2,
        cache_creation_tokens: 1,
        cost_usd: 0.25,
      },
      provider: "mock",
      latency_ms: 0,
    });
}

const RESEARCH_USAGE = {
  promptTokens: 112,
  completionTokens: 55,
  cacheReadTokens: 2,
  cacheCreationTokens: 1,
  actualCostUsd: 0.25,
};

beforeEach(() => {
  vi.clearAllMocks();
  provider.value = "openai";
});

describe("executeGoal — stop before an attempt", () => {
  it("an aborted goal ends with the abort error and spends no iteration", async () => {
    const controller = new AbortController();
    controller.abort();
    const budget = new IterationBudget(1);

    const result = await executeGoal(
      makeGoal(),
      "",
      undefined,
      budget,
      undefined,
      controller.signal,
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe("Aborted");
    expect(budget.consumed).toBe(0);
    expect(mockInferWithTools).not.toHaveBeenCalled();
  });
});

describe("executeGoal — tool calls made on a self-check retry", () => {
  it("are counted, and the next self-check sees them after a round marker entry", async () => {
    mockInferWithTools
      .mockResolvedValueOnce(
        run("zz first", [{ role: "assistant", content: "zz first" }], 10, 5),
      )
      .mockResolvedValueOnce(
        run(
          "zz second",
          [
            {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tc-zz-1",
                  type: "function",
                  function: { name: "zz_tool_a", arguments: '{"k":"zz-v"}' },
                },
              ],
            },
            { role: "tool", tool_call_id: "tc-zz-1", content: "zz out" },
            { role: "assistant", content: "zz second" },
          ],
          20,
          6,
        ),
      );
    mockInfer
      .mockResolvedValueOnce(verdict(false, 3, 1))
      .mockResolvedValueOnce(verdict(true, 4, 2));

    const result = await executeGoal(makeGoal(), "");

    expect(result.ok).toBe(true);
    expect(result.result).toBe("zz second");
    expect(result.criteriaMet).toBe(true);
    expect(result.selfAssessRounds).toBe(1);
    expect(result.toolCalls).toBe(1);
    expect(result.toolNames).toEqual(["zz_tool_a"]);
    expect(result.tokenUsage).toEqual({ promptTokens: 37, completionTokens: 14 });
    // First self-check: no calls yet, so the content ends with the output.
    expect(userContentOf(mockInfer.mock.calls[0]).endsWith("zz first")).toBe(true);
    // Second self-check: entry 1 is the round marker, entry 2 the retry's call.
    const second = userContentOf(mockInfer.mock.calls[1]);
    expect(second.endsWith('\n2. zz_tool_a({"k":"zz-v"})')).toBe(true);
    expect(second).not.toContain("\n3. ");
  });

  it("a retry without tool calls adds no audit entries", async () => {
    mockInferWithTools
      .mockResolvedValueOnce(
        run("zz first", [{ role: "assistant", content: "zz first" }], 10, 5),
      )
      .mockResolvedValueOnce(
        run("zz second", [{ role: "assistant", content: "zz second" }], 20, 6),
      );
    mockInfer
      .mockResolvedValueOnce(verdict(false, 3, 1))
      .mockResolvedValueOnce(verdict(false, 4, 2));

    const result = await executeGoal(makeGoal(), "");

    expect(result.ok).toBe(true);
    expect(result.criteriaMet).toBe(false);
    expect(result.toolCalls).toBe(0);
    expect(userContentOf(mockInfer.mock.calls[1]).endsWith("zz second")).toBe(true);
  });
});

describe("executeGoal — research provenance", () => {
  it("classifies the sources, condenses the searches and books the condensation's usage", async () => {
    mockResearchRun();

    const result = await executeGoal(makeGoal(), "");

    expect(result.ok).toBe(true);
    expect(result.provenanceRecords).toEqual(RESEARCH_RECORDS);
    expect(result.provenanceSummary).toBe("zz condensed");
    expect(result.tokenUsage).toEqual(RESEARCH_USAGE);
    expect(mockInfer).toHaveBeenCalledTimes(2);
  });

  it("a run without research tools carries no provenance and no extra paid call", async () => {
    mockInferWithTools.mockResolvedValueOnce(
      run("zz plain", [{ role: "assistant", content: "zz plain" }], 10, 5),
    );
    mockInfer.mockResolvedValueOnce(verdict(true, 1, 1));

    const result = await executeGoal(makeGoal(), "");

    expect(result.provenanceRecords).toBeUndefined();
    expect(result.provenanceSummary).toBeUndefined();
    expect(result.tokenUsage).toEqual({ promptTokens: 11, completionTokens: 6 });
    expect(mockInfer).toHaveBeenCalledTimes(1);
  });
});

describe("executeGraph — per-goal merge", () => {
  it("tags each provenance record with its goal and sums the goal's usage", async () => {
    mockResearchRun();
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Goal zz",
      completionCriteria: ["criterion 1"],
    });

    const result = await executeGraph(graph);

    expect(graph.getGoal("g-1").status).toBe(GoalStatus.COMPLETED);
    expect(result.provenanceRecords).toEqual(
      RESEARCH_RECORDS.map((r) => ({ goalId: "g-1", ...r })),
    );
    expect(result.tokenUsage).toEqual(RESEARCH_USAGE);
    expect(result.totalToolCalls).toBe(4);
  });

  it("a goal whose run rejects becomes a failed result with zero usage", async () => {
    const budget = {
      remaining: 3,
      consume: () => {
        throw new Error("zz budget broken");
      },
    } as unknown as IterationBudget;
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Goal zz" });

    const result = await executeGraph(graph, undefined, budget);

    expect(result.goalResults["g-1"]).toEqual({
      goalId: "g-1",
      ok: false,
      error: "Error: zz budget broken",
      durationMs: 0,
      toolCalls: 0,
      toolNames: [],
      toolFailures: 1,
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
    });
    expect(graph.getGoal("g-1").status).toBe(GoalStatus.FAILED);
    expect(result.totalToolFailures).toBe(1);
    expect(mockInferWithTools).not.toHaveBeenCalled();
  });
});
