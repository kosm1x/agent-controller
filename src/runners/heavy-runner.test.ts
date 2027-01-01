/**
 * Heavy runner tests — mock orchestrate() and container infra to verify
 * both in-process and containerized execution paths.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { OrchestratorResult } from "../prometheus/types.js";
import type { ContainerOutput, ContainerHandle } from "./container.js";
import type { RunnerOutput } from "./types.js";
import { enterRunToolContext, recordRunTool } from "../tools/rule-of-two.js";

vi.mock("../dispatch/dispatcher.js", () => ({
  registerRunner: vi.fn(),
}));

vi.mock("../prometheus/orchestrator.js", () => ({
  orchestrate: vi.fn(),
}));

vi.mock("../config.js", () => ({
  getConfig: vi.fn(),
}));

vi.mock("./container.js", () => ({
  spawnContainer: vi.fn(),
  killContainer: vi.fn(),
  generateContainerName: vi.fn(() => "mc-heavy-test-123"),
  // Default to TRUE so existing tests continue to exercise the spawn path.
  // Pre-flight tests override with mockResolvedValueOnce(false).
  imageExistsLocally: vi.fn(async () => true),
  // Default to NO lockfile drift so existing tests exercise the spawn path.
  imageLockDrift: vi.fn(async () => null),
  // Default: host dist/ complete; the assets pre-flight test overrides once.
  missingHostDistAssets: vi.fn((): string[] => []),
  IMAGE_LOCK_LABEL: "mc.lock-sha256",
  SANDBOX_NEUTRALIZED_ENV: new Map([
    ["MC_API_KEY", "sandbox-no-control-plane-access"],
  ]),
  RUNTIME_CODE_MOUNTS: [
    "/root/claude/mission-control/dist:/app/dist:ro",
    "/root/claude/mission-control/prompt_modules:/app/prompt_modules:ro",
  ],
  OUTPUT_START_MARKER: "---NANOCLAW_OUTPUT_START---",
  OUTPUT_END_MARKER: "---NANOCLAW_OUTPUT_END---",
}));

vi.mock("../observability/prometheus.js", () => ({
  recordNanoclawImageMissing: vi.fn(),
  recordNanoclawImageDrift: vi.fn(),
}));

import { heavyRunner } from "./heavy-runner.js";
import { orchestrate } from "../prometheus/orchestrator.js";
import { getConfig, type Config } from "../config.js";
import {
  spawnContainer,
  imageExistsLocally,
  imageLockDrift,
  missingHostDistAssets,
} from "./container.js";
import {
  recordNanoclawImageDrift,
  recordNanoclawImageMissing,
} from "../observability/prometheus.js";

const mockOrchestrate = vi.mocked(orchestrate);
const mockGetConfig = vi.mocked(getConfig);
const mockSpawnContainer = vi.mocked(spawnContainer);
const mockImageExistsLocally = vi.mocked(imageExistsLocally);
const mockImageLockDrift = vi.mocked(imageLockDrift);
const mockMissingHostDistAssets = vi.mocked(missingHostDistAssets);
const mockRecordNanoclawImageMissing = vi.mocked(recordNanoclawImageMissing);
const mockRecordNanoclawImageDrift = vi.mocked(recordNanoclawImageDrift);

/** The Config fields the heavy runner reads; the rest stay unset. */
function makeConfig(containerized = false): Config {
  return {
    apiKey: "test-key",
    port: 8080,
    dbPath: "./data/mc.db",
    inferencePrimaryProvider: "openai",
    inferencePrimaryUrl: "http://localhost:4000",
    inferencePrimaryKey: "sk-test",
    inferencePrimaryModel: "gpt-4",
    inferenceFallbackUrl: undefined,
    inferenceFallbackKey: undefined,
    inferenceFallbackModel: undefined,
    inferenceTimeoutMs: 30000,
    inferenceMaxTokens: 4096,
    inferenceMaxRetries: 3,
    orchestratorTimeoutMs: 600_000,
    orchestratorMaxIterations: 90,
    goalTimeoutMs: 120_000,
    inferenceContextLimit: 128_000,
    compressionThreshold: 0.85,
    maxConcurrentContainers: 5,
    heavyRunnerContainerized: containerized,
    heavyRunnerImage: "mission-control:latest",
    heavyRunnerTimeoutMs: 900_000,
  } as Config;
}

function makeOrchestratorResult(
  overrides: Partial<OrchestratorResult> = {},
): OrchestratorResult {
  return {
    success: true,
    goalGraph: { goals: {} },
    executionResults: {
      goalResults: {
        "g-1": {
          goalId: "g-1",
          ok: true,
          result: "the agent report",
          durationMs: 0,
          toolCalls: 0,
          toolNames: [],
          toolFailures: 0,
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        },
      },
      summary: { completed: 1, total: 1 },
      totalToolCalls: 2,
      totalToolNames: [],
      totalToolFailures: 0,
      toolRepairs: [],
      tokenUsage: { promptTokens: 0, completionTokens: 0 },
    },
    reflection: {
      success: true,
      score: 0.9,
      learnings: ["Learned something"],
      summary: "Task completed",
    },
    trace: [{ type: "phase_start", timestamp: Date.now() }],
    traceId: "trace-1",
    durationMs: 5000,
    tokenUsage: {
      promptTokens: 1000,
      completionTokens: 500,
    },
    iterationsUsed: 5,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetConfig.mockReturnValue(makeConfig(false));
});

describe("heavyRunner", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("should have type heavy", () => {
    expect(heavyRunner.type).toBe("heavy");
  });

  it("should return success from orchestrate result", async () => {
    mockOrchestrate.mockResolvedValueOnce(makeOrchestratorResult());

    const result = await heavyRunner.execute({
      taskId: "task-1",
      runId: "run-1",
      title: "Test",
      description: "Test description",
    });

    expect(result.success).toBe(true);
    expect(result.output).toEqual({
      content: "Task completed",
      score: 0.9,
      learnings: ["Learned something"],
      // The agent's report (joined goal answers), surfaced for ritual
      // persistResult — distinct from `content` (the reflector summary).
      finalAnswer: "the agent report",
    });
    expect(result.tokenUsage).toEqual({
      promptTokens: 1000,
      completionTokens: 500,
    });
    expect(result.goalGraph).toBeDefined();
    expect(result.trace).toBeDefined();
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("propagates actualModel from orchestrator tokenUsage so cost_ledger attributes Opus correctly (round-2 C1)", async () => {
    // Without this propagation, every Opus task would land in cost_ledger
    // with model='claude-sonnet-4-6' via dispatcher.getModelFromTask() —
    // the exact mislabeling round-2 caught.
    mockOrchestrate.mockResolvedValueOnce(
      makeOrchestratorResult({
        tokenUsage: {
          promptTokens: 1000,
          completionTokens: 500,
          cacheReadTokens: 200,
          actualModel: "claude-opus-4-7",
        },
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-opus",
      runId: "run-1",
      title: "Test",
      description: "Test description",
    });

    expect(result.success).toBe(true);
    expect(result.tokenUsage?.actualModel).toBe("claude-opus-4-7");
  });

  it("should return failure from orchestrate result", async () => {
    mockOrchestrate.mockResolvedValueOnce(
      makeOrchestratorResult({
        success: false,
        reflection: {
          success: false,
          score: 0.3,
          learnings: ["Failed"],
          summary: "Task failed",
        },
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-2",
      runId: "run-2",
      title: "Failing",
      description: "Will fail",
    });

    expect(result.success).toBe(false);
    expect((result.output as { content: string }).content).toBe("Task failed");
    expect(result.status).toBeUndefined();
  });

  it("promotes graded-down completions to DONE_WITH_CONCERNS (task e6f3dfa0 class)", async () => {
    // All goals completed but reflection scored below the success gate
    // (best-effort discount). The answer exists — it must be delivered as
    // completed_with_concerns, not discarded as "failed".
    mockOrchestrate.mockResolvedValueOnce(
      makeOrchestratorResult({
        success: false,
        completedWithConcerns: true,
        executionResults: {
          goalResults: {
            "g-1": {
              goalId: "g-1",
              ok: true,
              result: "verified figures report",
              durationMs: 0,
              toolCalls: 0,
              toolNames: [],
              toolFailures: 0,
              tokenUsage: { promptTokens: 0, completionTokens: 0 },
            },
            "g-2": {
              goalId: "g-2",
              ok: true,
              result: "partial verification",
              criteriaMet: false,
              durationMs: 0,
              toolCalls: 0,
              toolNames: [],
              toolFailures: 0,
              tokenUsage: { promptTokens: 0, completionTokens: 0 },
            },
          },
          summary: { completed: 2, total: 2 },
          totalToolCalls: 40,
          totalToolNames: [],
          totalToolFailures: 0,
          toolRepairs: [],
          tokenUsage: { promptTokens: 0, completionTokens: 0 },
        },
        reflection: {
          success: false,
          score: 0.63,
          learnings: [],
          summary: "Best-effort on g-2",
        },
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-promote",
      runId: "run-promote",
      title: "Graded down",
      description: "All goals done, low score",
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.concerns).toEqual([
      "Goal g-2: success criteria not verified (best-effort)",
    ]);
    expect(result.concernOrigin).toEqual({ check: true });
    // The deliverable survives — finalAnswer joins the per-goal answers.
    expect((result.output as { finalAnswer: string }).finalAnswer).toContain(
      "verified figures report",
    );
  });

  it("does NOT promote when goals actually failed (completedWithConcerns=false)", async () => {
    mockOrchestrate.mockResolvedValueOnce(
      makeOrchestratorResult({
        success: false,
        completedWithConcerns: false,
        reflection: {
          success: false,
          score: 0.3,
          learnings: [],
          summary: "Goal g-1 failed",
        },
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-no-promote",
      runId: "run-no-promote",
      title: "Real failure",
      description: "A goal failed",
    });

    expect(result.success).toBe(false);
    expect(result.status).toBeUndefined();
    expect(result.concerns).toBeUndefined();
    // The failure channel is never empty: no exit reason ⇒ the reflection
    // verdict is the error (qa R2 #8), not "Unknown error" downstream.
    expect(result.error).toBe(
      "Reflection below success gate (score 0.30): Goal g-1 failed",
    );
  });

  it('an early exit that is NOT promoted carries the exit reason as the error — never "Unknown error" (task cbc9e3fa, 2026-09-03)', async () => {
    mockOrchestrate.mockResolvedValueOnce(
      makeOrchestratorResult({
        success: false,
        completedWithConcerns: false,
        exitReason: "timeout",
        unfinishedGoals: ["g-3"],
        reflection: { success: false, score: 0.0, learnings: [], summary: "x" },
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-timeout",
      runId: "run-timeout",
      title: "Timed out",
      description: "Global timeout with a failed goal",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "Orchestrator global timeout before every goal finished — unfinished: g-3",
    );
  });

  it("a promoted early exit names the unfinished goals as the first concern", async () => {
    mockOrchestrate.mockResolvedValueOnce(
      makeOrchestratorResult({
        success: false,
        completedWithConcerns: true,
        exitReason: "budget_exhausted",
        unfinishedGoals: ["g-3"],
        reflection: { success: false, score: 0.0, learnings: [], summary: "x" },
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-timeout-promoted",
      runId: "run-timeout-promoted",
      title: "Partial",
      description: "2/3 done, budget exhausted",
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.error).toBeUndefined();
    expect(result.concerns).toEqual([
      "Orchestrator iteration budget exhausted before every goal finished — unfinished: g-3",
    ]);
    expect(result.concernOrigin).toEqual({ forced: true });
  });

  it("should catch thrown errors and return failure", async () => {
    mockOrchestrate.mockRejectedValueOnce(new Error("Orchestration crashed"));

    const result = await heavyRunner.execute({
      taskId: "task-3",
      runId: "run-3",
      title: "Crash",
      description: "Will crash",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Orchestration crashed");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("a planning failure that carries the planner's spend reports it as the run's tokenUsage", async () => {
    const spend = {
      promptTokens: 2121,
      completionTokens: 231,
      cacheReadTokens: 3,
      actualModel: "model-zz-2",
      actualCostUsd: 0.21,
    };
    mockOrchestrate.mockRejectedValueOnce(
      Object.assign(new Error("Planning failed: LLM returned unparseable JSON"), {
        planningUsage: spend,
      }),
    );

    const result = await heavyRunner.execute({
      taskId: "task-zz-plan",
      runId: "run-zz-plan",
      title: "Plan fails",
      description: "Two bad parses",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Planning failed: LLM returned unparseable JSON");
    expect(result.tokenUsage).toEqual(spend);
  });

  it("a thrown error without a spend reports no tokenUsage", async () => {
    mockOrchestrate.mockRejectedValueOnce(new Error("Orchestration crashed"));
    const result = await heavyRunner.execute({
      taskId: "task-zz-crash",
      runId: "run-zz-crash",
      title: "Crash",
      description: "Will crash",
    });
    expect(result.success).toBe(false);
    expect("tokenUsage" in result).toBe(false);
  });

  it("a throw after planning that carries the counted spend (plan + executed goals) books exactly that, with the original text", async () => {
    const counted = {
      promptTokens: 21000,
      completionTokens: 2100,
      cacheReadTokens: 10,
      cacheCreationTokens: 7,
      actualModel: "model-zz-g",
      actualCostUsd: 0.75,
    };
    mockOrchestrate.mockRejectedValueOnce(
      Object.assign(new Error("executor exploded zz"), {
        planningUsage: counted,
      }),
    );
    const result = await heavyRunner.execute({
      taskId: "task-zz-loop",
      runId: "run-zz-loop",
      title: "Loop throws",
      description: "Throws after a pass",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("executor exploded zz");
    expect(result.tokenUsage).toEqual(counted);
  });

  it("a non-object throw keeps its text and books nothing", async () => {
    mockOrchestrate.mockRejectedValueOnce("zz plain string failure");
    const result = await heavyRunner.execute({
      taskId: "task-zz-str",
      runId: "run-zz-str",
      title: "String throw",
      description: "Throws a string",
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe("zz plain string failure");
    expect("tokenUsage" in result).toBe(false);
  });

  describe("failure paths return the tools the run already called (2026-09-29)", () => {
    // The dispatcher runs every runner inside a run-tool context; the
    // registry records each call there. Simulated with recordRunTool.
    const run = (fn: () => Promise<RunnerOutput>) =>
      enterRunToolContext("task-rt", fn);
    const input = {
      taskId: "task-rt",
      runId: "run-rt",
      title: "Send",
      description: "Send the report",
    };

    it("orchestrate() threw after a send → toolCalls names it", async () => {
      mockOrchestrate.mockImplementationOnce(async () => {
        recordRunTool("gmail_send");
        throw new Error("reflect crashed");
      });
      const result = await run(() => heavyRunner.execute(input));
      expect(result.success).toBe(false);
      expect(result.toolCalls).toEqual(["gmail_send"]);
    });

    it("a failed goal's send (absent from totalToolNames) is still returned", async () => {
      mockOrchestrate.mockImplementationOnce(async () => {
        recordRunTool("web_search");
        recordRunTool("gmail_send"); // goal then timed out: toolNames []
        return makeOrchestratorResult({
          success: false,
          executionResults: {
            ...makeOrchestratorResult().executionResults,
            totalToolNames: ["web_search"],
          },
        });
      });
      const result = await run(() => heavyRunner.execute(input));
      expect(result.success).toBe(false);
      expect(result.toolCalls).toEqual(["web_search", "gmail_send"]);
    });

    it("a swarm sub-task's failure lists only its own calls, never a sibling's", async () => {
      mockOrchestrate.mockImplementationOnce(async () => {
        recordRunTool("web_search");
        throw new Error("child crashed");
      });
      const result = await enterRunToolContext("swarm-parent", async () => {
        // A concurrent sibling sub-task sent mail in the shared session.
        await enterRunToolContext("sibling", async () =>
          recordRunTool("gmail_send"),
        );
        return enterRunToolContext("child", () => heavyRunner.execute(input));
      });
      expect(result.toolCalls).toEqual(["web_search"]);
    });

    it("a root heavy task's failure keeps its nested dispatches' calls", async () => {
      mockOrchestrate.mockImplementationOnce(async () => {
        await enterRunToolContext("nested", async () =>
          recordRunTool("gmail_send"),
        );
        throw new Error("root crashed");
      });
      const result = await run(() => heavyRunner.execute(input));
      expect(result.toolCalls).toEqual(["gmail_send"]);
    });

    it("success keeps the orchestrator's own list", async () => {
      mockOrchestrate.mockImplementationOnce(async () => {
        recordRunTool("gmail_send");
        return makeOrchestratorResult({
          executionResults: {
            ...makeOrchestratorResult().executionResults,
            totalToolNames: ["web_search"],
          },
        });
      });
      const result = await run(() => heavyRunner.execute(input));
      expect(result.success).toBe(true);
      expect(result.toolCalls).toEqual(["web_search"]);
    });
  });

  it("should pass tools to orchestrate", async () => {
    mockOrchestrate.mockResolvedValueOnce(makeOrchestratorResult());

    await heavyRunner.execute({
      taskId: "task-4",
      runId: "run-4",
      title: "With tools",
      description: "Needs shell",
      tools: ["shell", "file"],
    });

    expect(mockOrchestrate).toHaveBeenCalledWith(
      "task-4",
      "With tools\n\nNeeds shell",
      {
        goalTimeoutMs: 120_000,
        timeoutMs: 600_000,
        maxIterations: 90,
        // Queue 3p readout 2026-10-23: the run reaches the goal legs' trace.
        runId: "run-4",
      },
      ["shell", "file"],
      undefined,
      undefined,
    );
  });

  describe("a stop on the in-process path", () => {
    const spend = { promptTokens: 4100, completionTokens: 410 };
    const inputWith = (signal: AbortSignal) => ({
      taskId: "task-zz-stop",
      runId: "run-zz-stop",
      title: "Stop zz",
      description: "In-process stop",
      signal,
    });

    it("hands the caller's signal to the run as its sixth argument", async () => {
      const { signal } = new AbortController();
      mockOrchestrate.mockResolvedValueOnce(makeOrchestratorResult());
      await heavyRunner.execute(inputWith(signal));
      expect(mockOrchestrate.mock.calls.at(-1)![5]).toBe(signal);
    });

    it("a run that rejects after the stop fired is cancelled and keeps its spend", async () => {
      const controller = new AbortController();
      mockOrchestrate.mockImplementationOnce(async () => {
        controller.abort();
        throw Object.assign(new Error("run ended zz"), { planningUsage: spend });
      });
      expect(await heavyRunner.execute(inputWith(controller.signal))).toEqual({
        success: false,
        error: "cancelled",
        toolCalls: [],
        tokenUsage: spend,
        terminationReason: "aborted",
        durationMs: expect.any(Number),
      });
    });

    it("a run that rejects under a quiet signal keeps its own error", async () => {
      const { signal } = new AbortController();
      mockOrchestrate.mockRejectedValueOnce(
        Object.assign(new Error("run broke zz"), { planningUsage: spend }),
      );
      expect(await heavyRunner.execute(inputWith(signal))).toEqual({
        success: false,
        error: "run broke zz",
        toolCalls: [],
        tokenUsage: spend,
        terminationReason: "error",
        durationMs: expect.any(Number),
      });
    });
  });

  it("passes the operator's GOAL_TIMEOUT_MS / ORCHESTRATOR_TIMEOUT_MS to orchestrate — the knobs were dead with `undefined` (task 2b170ca6, 2026-09-03)", async () => {
    mockGetConfig.mockReturnValue({
      ...makeConfig(),
      goalTimeoutMs: 300_000,
      orchestratorTimeoutMs: 900_000,
      orchestratorMaxIterations: 120,
    } as ReturnType<typeof getConfig>);
    mockOrchestrate.mockResolvedValueOnce(makeOrchestratorResult());

    await heavyRunner.execute({
      taskId: "task-knobs",
      runId: "run-knobs",
      title: "Knobs",
      description: "Operator-tuned caps",
    });

    expect(mockOrchestrate.mock.calls[0]![2]).toEqual({
      goalTimeoutMs: 300_000,
      timeoutMs: 900_000,
      // ORCHESTRATOR_MAX_ITERATIONS was parsed by config.ts but consumed by
      // nothing (reliability audit R7) — it now reaches the IterationBudget.
      maxIterations: 120,
      runId: "run-knobs",
    });
  });

  it("should NOT call spawnContainer when not containerized", async () => {
    mockOrchestrate.mockResolvedValueOnce(makeOrchestratorResult());

    await heavyRunner.execute({
      taskId: "task-5",
      runId: "run-5",
      title: "In-process",
      description: "Default mode",
    });

    expect(mockSpawnContainer).not.toHaveBeenCalled();
    expect(mockOrchestrate).toHaveBeenCalled();
  });
});

describe("heavyRunner container mode", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue(makeConfig(true));
  });

  // V8.4 (2026-08-16): silence ≠ success (sibling of the nanoclaw fix).
  it("a container blob with no `success` field lands as DONE_WITH_CONCERNS", async () => {
    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-test-silent",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve({
        status: "success",
        result: JSON.stringify({ content: "Container result", score: 0.9 }),
      } as ContainerOutput),
      kill: vi.fn(),
    });
    const result = await heavyRunner.execute({
      taskId: "task-c0",
      runId: "run-c0",
      title: "Silent container",
      description: "worker forgot success",
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.concerns?.[0]).toMatch(/no `success` field/);
    // qa I2: `success: null` is not self-attestation either.
    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-test-null",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve({
        status: "success",
        result: JSON.stringify({ success: null, content: "Container result" }),
      } as ContainerOutput),
      kill: vi.fn(),
    });
    const nul = await heavyRunner.execute({
      taskId: "task-c0b",
      runId: "run-c0b",
      title: "Null container",
      description: "worker sent null",
    });
    expect(nul.status).toBe("DONE_WITH_CONCERNS");
    expect(nul.concernOrigin).toEqual({ forced: true });
  });

  describe("a stop on the container path", () => {
    const inputWith = (signal: AbortSignal) => ({
      taskId: "task-zz-cstop",
      runId: "run-zz-cstop",
      title: "Stop zz",
      description: "Container stop",
      signal,
    });

    beforeEach(() => {
      mockSpawnContainer.mockClear();
      mockSpawnContainer.mockReturnValue({
        name: "mc-heavy-test-stop",
        process: {} as ContainerHandle["process"],
        result: Promise.resolve({
          status: "success",
          result: JSON.stringify({ success: true, content: "Container zz" }),
        } as ContainerOutput),
        kill: vi.fn(),
      });
    });

    it("already fired: no container is started and the task is cancelled", async () => {
      const controller = new AbortController();
      controller.abort();
      const result = await heavyRunner.execute(inputWith(controller.signal));
      expect(mockSpawnContainer).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: false,
        error: "cancelled",
        terminationReason: "aborted",
        durationMs: expect.any(Number),
      });
    });

    it("quiet: the container is started and its result returned", async () => {
      const { signal } = new AbortController();
      const result = await heavyRunner.execute(inputWith(signal));
      expect(mockSpawnContainer).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
    });
  });

  it("should call spawnContainer when containerized", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        success: true,
        content: "Container result",
        score: 0.85,
        learnings: ["Containerized learning"],
        tokenUsage: { promptTokens: 200, completionTokens: 100 },
        goalGraph: { goals: {} },
        trace: [],
        durationMs: 3000,
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-test-123",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await heavyRunner.execute({
      taskId: "task-c1",
      runId: "run-c1",
      title: "Container task",
      description: "Run in container",
    });

    expect(mockSpawnContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "mission-control:latest",
        command: ["node", "dist/runners/heavy-worker.js"],
        envVars: expect.objectContaining({
          INFERENCE_PRIMARY_URL: "http://localhost:4000",
          INFERENCE_PRIMARY_KEY: "sk-test",
          INFERENCE_PRIMARY_MODEL: "gpt-4",
          INFERENCE_PRIMARY_PROVIDER: "openai",
          // Never the real key — the placeholder is built at the call site (SEC-16).
          MC_API_KEY: "sandbox-no-control-plane-access",
          MC_DB_PATH: "/tmp/mc.db",
        }),
        timeoutMs: 900_000,
      }),
    );
    // Under openai provider, HOME env + credentials mount must NOT be added.
    const openaiCall = mockSpawnContainer.mock.calls[0][0];
    expect(openaiCall.envVars).not.toHaveProperty("HOME");
    expect(openaiCall.volumes ?? []).not.toContain(
      "/root/.claude/.credentials.json:/root/.claude/.credentials.json:ro",
    );
    expect(mockOrchestrate).not.toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(result.output).toEqual({
      content: "Container result",
      score: 0.85,
      learnings: ["Containerized learning"],
    });
    expect(result.tokenUsage).toEqual({
      promptTokens: 200,
      completionTokens: 100,
    });
  });

  it("promotes graded-down container results to DONE_WITH_CONCERNS", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        success: false,
        completedWithConcerns: true,
        content: "Reflector summary",
        finalAnswer: "the container report",
        score: 0.6,
        learnings: [],
        tokenUsage: { promptTokens: 10, completionTokens: 5 },
        goalGraph: { goals: {} },
        trace: [],
        durationMs: 100,
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-promote",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await heavyRunner.execute({
      taskId: "task-c-promote",
      runId: "run-c-promote",
      title: "Container graded down",
      description: "All goals done, low score",
    });

    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.concerns).toEqual([
      "Success criteria not fully verified (best-effort goals)",
    ]);
    expect(result.concernOrigin).toEqual({ check: true });
    expect((result.output as { finalAnswer: string }).finalAnswer).toBe(
      "the container report",
    );
  });

  it("should mount credentials + HOME + provider env when provider is claude-sdk", async () => {
    mockGetConfig.mockReturnValue({
      ...makeConfig(true),
      inferencePrimaryProvider: "claude-sdk",
    } as ReturnType<typeof getConfig>);

    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        success: true,
        content: "ok",
        score: 0.9,
        learnings: [],
        tokenUsage: { promptTokens: 10, completionTokens: 5 },
        goalGraph: { goals: {} },
        trace: [],
        durationMs: 100,
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-sdk",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    await heavyRunner.execute({
      taskId: "task-sdk",
      runId: "run-sdk",
      title: "Container under SDK",
      description: "Should mount credentials",
    });

    expect(mockSpawnContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        envVars: expect.objectContaining({
          INFERENCE_PRIMARY_PROVIDER: "claude-sdk",
          HOME: "/root",
        }),
        volumes: [
          // Deployed code first (2026-09-01), then the SDK credentials.
          "/root/claude/mission-control/dist:/app/dist:ro",
          "/root/claude/mission-control/prompt_modules:/app/prompt_modules:ro",
          "/root/.claude/.credentials.json:/root/.claude/.credentials.json:ro",
        ],
      }),
    );
  });

  it("should return error on container failure", async () => {
    const containerOutput: ContainerOutput = {
      status: "error",
      result: null,
      error: "Container OOMKilled",
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-test-456",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await heavyRunner.execute({
      taskId: "task-c2",
      runId: "run-c2",
      title: "OOM task",
      description: "Will OOM",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Container OOMKilled");
  });

  it("should kill container on exception and return failure", async () => {
    const killFn = vi.fn();
    mockSpawnContainer.mockReturnValue({
      name: "mc-heavy-test-789",
      process: {} as ContainerHandle["process"],
      result: Promise.reject(new Error("Docker daemon unreachable")),
      kill: killFn,
    });

    const result = await heavyRunner.execute({
      taskId: "task-c3",
      runId: "run-c3",
      title: "Docker down",
      description: "Daemon dead",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Docker daemon unreachable");
    expect(killFn).toHaveBeenCalled(); // seam: runners call handle.kill()
  });
});

// ---------------------------------------------------------------------------
// Pre-flight image check (qa-audit W2, 2026-05-23)
//
// Containerized path mirrors the nanoclaw-runner fix. Dormant under
// HEAVY_RUNNER_CONTAINERIZED=false but covered here so flipping the flag
// can't silently re-open the prune-recurrence blocker on the heavy path.
// ---------------------------------------------------------------------------

describe("heavyRunner container mode — pre-flight image check", () => {
  beforeEach(() => {
    mockGetConfig.mockReturnValue(
      makeConfig(true) as unknown as ReturnType<typeof getConfig>,
    );
    mockImageExistsLocally.mockResolvedValue(true);
  });

  it("returns clear error + records metric when image missing, never spawns", async () => {
    mockImageExistsLocally.mockResolvedValueOnce(false);

    const result = await heavyRunner.execute({
      taskId: "task-heavy-missing-image",
      runId: "run-heavy-missing-image",
      title: "Heavy under prune",
      description: "Image absent — pre-flight should catch",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain(
      "Docker image 'mission-control:latest' not found locally",
    );
    expect(result.error).toContain("heavy path");
    expect(result.error).toContain("scripts/build-mc-image.sh");
    expect(mockRecordNanoclawImageMissing).toHaveBeenCalledTimes(1);
    expect(mockSpawnContainer).not.toHaveBeenCalled();
  });

  // 2026-09-01: heavy sibling of the nanoclaw lockfile-drift pre-flight.
  it("refuses to spawn on package-lock drift (heavy path), never spawns", async () => {
    mockImageLockDrift.mockResolvedValueOnce({
      host: "c".repeat(64),
      image: "d".repeat(64),
    });

    const result = await heavyRunner.execute({
      taskId: "task-heavy-lock-drift",
      runId: "run-heavy-lock-drift",
      title: "Heavy under drift",
      description: "Image built from another lockfile",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain(
      "was built from a different package-lock.json",
    );
    expect(result.error).toContain(`mc.lock-sha256=${"d".repeat(64)}`);
    expect(result.error).toContain("heavy path");
    expect(result.error).toContain("scripts/build-mc-image.sh");
    expect(mockRecordNanoclawImageDrift).toHaveBeenCalledTimes(1);
    expect(mockSpawnContainer).not.toHaveBeenCalled();
    expect(mockOrchestrate).not.toHaveBeenCalled();
  });

  it("refuses to spawn when the host dist/ lacks the `npm run build` assets (heavy path)", async () => {
    mockMissingHostDistAssets.mockReturnValueOnce([
      "dist/db/schema.sql",
      "dist/tuning/seed-cases.json",
    ]);

    const result = await heavyRunner.execute({
      taskId: "task-heavy-tsc-only",
      runId: "run-heavy-tsc-only",
      title: "Heavy under bare tsc",
      description: "Host dist built without npm run build",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain(
      "missing build assets (dist/db/schema.sql, dist/tuning/seed-cases.json)",
    );
    expect(result.error).toContain("heavy path");
    expect(result.error).toContain("npm run build");
    expect(mockSpawnContainer).not.toHaveBeenCalled();
  });
});
