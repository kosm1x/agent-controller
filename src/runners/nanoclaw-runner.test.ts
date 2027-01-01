/**
 * NanoClaw runner tests — mock container infra to verify
 * command, envVars, volumes, tools forwarding, and structured output parsing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ContainerOutput, ContainerHandle } from "./container.js";

vi.mock("../dispatch/dispatcher.js", () => ({
  registerRunner: vi.fn(),
}));

vi.mock("../config.js", () => ({
  getConfig: vi.fn(),
}));

vi.mock("./container.js", () => ({
  spawnContainer: vi.fn(),
  killContainer: vi.fn(),
  generateContainerName: vi.fn(() => "mc-nanoclaw-test-123"),
  // Default to TRUE so existing tests continue to exercise the spawn path.
  // Individual pre-flight tests override with mockResolvedValueOnce(false).
  imageExistsLocally: vi.fn(async () => true),
  // Default to NO lockfile drift so existing tests exercise the spawn path;
  // the drift pre-flight test overrides with mockReturnValueOnce({...}).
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

vi.mock("../lib/event-bus.js", () => ({
  getEventBus: vi.fn(() => ({
    emitEvent: vi.fn(),
  })),
}));

vi.mock("../observability/prometheus.js", () => ({
  recordNanoclawImageMissing: vi.fn(),
  recordNanoclawImageDrift: vi.fn(),
}));

// The swarm retry policy reads the registry only for tool names; none is given here.
vi.mock("../tools/registry.js", () => ({
  toolRegistry: { get: () => undefined },
}));

import { nanoclawRunner } from "./nanoclaw-runner.js";
import { classifyRetry } from "./swarm-retry-policy.js";
import { DEFAULT_RULES, evaluateRules } from "../reactions/rules.js";
import type { ReactionContext } from "../reactions/types.js";
import { getConfig } from "../config.js";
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

const mockGetConfig = vi.mocked(getConfig);
const mockSpawnContainer = vi.mocked(spawnContainer);
const mockImageExistsLocally = vi.mocked(imageExistsLocally);
const mockImageLockDrift = vi.mocked(imageLockDrift);
const mockMissingHostDistAssets = vi.mocked(missingHostDistAssets);
const mockRecordNanoclawImageMissing = vi.mocked(recordNanoclawImageMissing);
const mockRecordNanoclawImageDrift = vi.mocked(recordNanoclawImageDrift);

function makeConfig() {
  return {
    apiKey: "test-key",
    inferencePrimaryProvider: "openai",
    inferencePrimaryUrl: "http://localhost:4000",
    inferencePrimaryKey: "sk-test",
    inferencePrimaryModel: "qwen-test",
    heavyRunnerImage: "mission-control:latest",
    nanoclawTimeoutMs: 900_000,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetConfig.mockReturnValue(makeConfig() as ReturnType<typeof getConfig>);
  // Default: pre-flight passes (image exists). Override in specific tests.
  mockImageExistsLocally.mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("nanoclawRunner", () => {
  it("has type nanoclaw", () => {
    expect(nanoclawRunner.type).toBe("nanoclaw");
  });

  it("spawns container with correct image, command, envVars, and volumes", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        success: true,
        content: "Fixed the bug",
        score: 0.9,
        toolCalls: ["code_search", "jarvis_dev"],
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-123",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    await nanoclawRunner.execute({
      taskId: "task-1",
      runId: "run-1",
      title: "Fix scope bug",
      description: "Fix the scope-miss pattern",
      tools: ["jarvis_dev", "code_search"],
    });

    expect(mockSpawnContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        image: "mission-control:latest",
        command: ["node", "dist/runners/nanoclaw-worker.js"],
        envVars: expect.objectContaining({
          INFERENCE_PRIMARY_URL: "http://localhost:4000",
          INFERENCE_PRIMARY_KEY: "sk-test",
          INFERENCE_PRIMARY_MODEL: "qwen-test",
          INFERENCE_PRIMARY_PROVIDER: "openai",
          // Never the real key — the placeholder is built at the call site (SEC-16).
          MC_API_KEY: "sandbox-no-control-plane-access",
          MC_DB_PATH: "/tmp/mc.db",
        }),
        volumes: [
          // Deployed code first (2026-09-01): the sandbox executes the host
          // dist/, never the image's baked copy.
          "/root/claude/mission-control/dist:/app/dist:ro",
          "/root/claude/mission-control/prompt_modules:/app/prompt_modules:ro",
          "/root/claude/mission-control/.git:/root/claude/mission-control/.git:ro",
          "/tmp/jarvis-downloads:/tmp/jarvis-downloads:ro",
        ],
      }),
    );

    // Under openai provider, HOME env + credentials mount must NOT be added.
    const openaiCall = mockSpawnContainer.mock.calls[0][0];
    expect(openaiCall.envVars).not.toHaveProperty("HOME");
    expect(openaiCall.volumes).not.toContain(
      "/root/.claude/.credentials.json:/root/.claude/.credentials.json:ro",
    );
  });

  // Regression (2026-07-12, task 7416): chat tasks carry the CURRENT user
  // message as the last conversationHistory turn; the container prompt used
  // to be title+description only, so the agent's instruction was just the
  // 60-char truncated title ("unactionable prompt").
  it("appends conversationHistory to the container prompt so the full instruction reaches the agent", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({ success: true, content: "ok" }),
    };
    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-convo",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    await nanoclawRunner.execute({
      taskId: "task-convo",
      runId: "run-convo",
      title: "Chat: Primero establece el protocolo como debe ser, después...",
      description: "PERSONA BLOB (no user message here)",
      conversationHistory: [
        { role: "assistant", content: "El mirror ya existe." },
        {
          role: "user",
          content:
            "Primero establece el protocolo como debe ser, después haz un pase completo del KB agregando wikilinks",
        },
      ],
    });

    const call = mockSpawnContainer.mock.calls[0][0];
    expect(call.input.prompt).toContain("Conversación del hilo");
    expect(call.input.prompt).toContain(
      "después haz un pase completo del KB agregando wikilinks",
    );
  });

  it("mounts credentials + HOME + provider env when provider is claude-sdk", async () => {
    mockGetConfig.mockReturnValue({
      ...makeConfig(),
      inferencePrimaryProvider: "claude-sdk",
    } as ReturnType<typeof getConfig>);

    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({ success: true, content: "Fixed" }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-123",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    await nanoclawRunner.execute({
      taskId: "task-sdk",
      runId: "run-sdk",
      title: "Test",
      description: "Desc",
      tools: [],
    });

    expect(mockSpawnContainer).toHaveBeenCalledWith(
      expect.objectContaining({
        envVars: expect.objectContaining({
          INFERENCE_PRIMARY_PROVIDER: "claude-sdk",
          HOME: "/root",
        }),
        volumes: expect.arrayContaining([
          "/root/.claude/.credentials.json:/root/.claude/.credentials.json:ro",
          "/root/claude/mission-control/.git:/root/claude/mission-control/.git:ro",
        ]),
      }),
    );
  });

  // GitHub children run under the agent's own account; nothing falls back to a
  // login stored on the host. The sandbox's one GitHub credential is the
  // agent's token in the runner's env.
  describe("GitHub in the sandbox runs as the agent's own account", () => {
    const run = async () => {
      mockSpawnContainer.mockReturnValue({
        name: "mc-nanoclaw-test-gh",
        process: {} as ContainerHandle["process"],
        result: Promise.resolve({
          status: "success",
          result: JSON.stringify({ success: true, content: "ok" }),
        } as ContainerOutput),
        kill: vi.fn(),
      });
      await nanoclawRunner.execute({
        taskId: "task-gh",
        runId: "run-gh",
        title: "T",
        description: "D",
        tools: [],
      });
      return mockSpawnContainer.mock.calls[0][0];
    };
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each(["openai", "claude-sdk"])(
      "provider %s: the agent's token is the ONLY GitHub credential passed — env names only, no gh login mount",
      async (provider) => {
        mockGetConfig.mockReturnValue({
          ...makeConfig(),
          inferencePrimaryProvider: provider,
        } as ReturnType<typeof getConfig>);
        vi.stubEnv("JARVIS_GH_TOKEN", "canary-gh-token");
        vi.stubEnv("JARVIS_GH_USER", "agent-bot");
        vi.stubEnv("JARVIS_GH_EMAIL", "agent@example.invalid");
        vi.stubEnv("GH_TOKEN", "synthetic-token");
        vi.stubEnv("GITHUB_TOKEN", "synthetic-token");
        const call = await run();
        expect(call.envVars).toMatchObject({
          JARVIS_GH_TOKEN: "canary-gh-token",
          JARVIS_GH_USER: "agent-bot",
          JARVIS_GH_EMAIL: "agent@example.invalid",
        });
        const githubNames = Object.keys(call.envVars ?? {}).filter((k) =>
          /GH|GITHUB|GIT_/i.test(k),
        );
        expect(githubNames.sort()).toEqual([
          "JARVIS_GH_EMAIL",
          "JARVIS_GH_TOKEN",
          "JARVIS_GH_USER",
        ]);
        const values = Object.values(call.envVars ?? {});
        expect(values.filter((v) => v === "canary-gh-token")).toHaveLength(1);
        expect(values).not.toContain("synthetic-token");
        for (const v of call.volumes ?? []) {
          expect(v).not.toMatch(/\.config\/gh|hosts\.yml|\.git-credentials|\.gitconfig/);
        }
        expect(JSON.stringify(call.input)).not.toContain("canary-gh-token");
      },
    );

    it("without the agent's token: no GitHub credential at all, and the sandbox still spawns", async () => {
      vi.stubEnv("JARVIS_GH_TOKEN", "");
      vi.stubEnv("JARVIS_GH_USER", "");
      vi.stubEnv("JARVIS_GH_EMAIL", "");
      const call = await run();
      expect(
        Object.keys(call.envVars ?? {}).filter((k) => /GH|GITHUB/i.test(k)),
      ).toEqual([]);
    });
  });

  it("forwards tools in container input", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({ success: true, content: "Done" }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-123",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    await nanoclawRunner.execute({
      taskId: "task-2",
      runId: "run-2",
      title: "Test",
      description: "Desc",
      tools: ["jarvis_dev", "code_search", "file_edit"],
    });

    const callArgs = mockSpawnContainer.mock.calls[0][0];
    const input = callArgs.input as { tools?: string[] };
    expect(input.tools).toEqual(["jarvis_dev", "code_search", "file_edit"]);
  });

  it("extracts toolCalls from structured output", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        success: true,
        content: "PR created",
        score: 0.95,
        learnings: ["Scope patterns need anchoring"],
        toolCalls: ["code_search", "file_edit", "jarvis_dev"],
        tokenUsage: { promptTokens: 500, completionTokens: 200 },
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-123",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await nanoclawRunner.execute({
      taskId: "task-3",
      runId: "run-3",
      title: "Auto-fix",
      description: "Fix scope-miss",
    });

    expect(result.success).toBe(true);
    expect(result.toolCalls).toEqual([
      "code_search",
      "file_edit",
      "jarvis_dev",
    ]);
    expect(result.output).toEqual({
      content: "PR created",
      score: 0.95,
      learnings: ["Scope patterns need anchoring"],
    });
    expect(result.tokenUsage).toEqual({
      promptTokens: 500,
      completionTokens: 200,
    });
  });

  // V8.4 (2026-08-16): silence ≠ success. A worker blob with NO `success`
  // field still delivers, but as completed_with_concerns — never a clean
  // `completed`. Pin both directions.
  it("a worker blob with no `success` field lands as DONE_WITH_CONCERNS (not silently completed)", async () => {
    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-124",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve({
        status: "success",
        result: JSON.stringify({ content: "did things", finalAnswer: "Listo." }),
      } as ContainerOutput),
      kill: vi.fn(),
    });
    const result = await nanoclawRunner.execute({
      taskId: "task-3b",
      runId: "run-3b",
      title: "Silent",
      description: "worker forgot success",
    });
    expect(result.success).toBe(true);
    expect(result.status).toBe("DONE_WITH_CONCERNS");
    expect(result.concerns?.[0]).toMatch(/no `success` field/);
    // An explicit success:true stays a clean completion (no status override).
    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-125",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve({
        status: "success",
        result: JSON.stringify({ success: true, content: "did things" }),
      } as ContainerOutput),
      kill: vi.fn(),
    });
    const clean = await nanoclawRunner.execute({
      taskId: "task-3c",
      runId: "run-3c",
      title: "Explicit",
      description: "worker set success",
    });
    expect(clean.status).toBeUndefined();
    // qa I2: a non-boolean `success` (null) is NOT self-attestation either.
    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-126",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve({
        status: "success",
        result: JSON.stringify({ success: null, content: "did things" }),
      } as ContainerOutput),
      kill: vi.fn(),
    });
    const nul = await nanoclawRunner.execute({
      taskId: "task-3d",
      runId: "run-3d",
      title: "Null",
      description: "worker sent null",
    });
    expect(nul.success).toBe(true);
    expect(nul.status).toBe("DONE_WITH_CONCERNS");
    expect(nul.concernOrigin).toEqual({ forced: true });
  });

  // Regression (2026-07-12, tasks 7413/7416): the worker's `content` is the
  // reflector's third-person meta-summary; the agent's actual answer travels
  // in `finalAnswer`, which the router prefers for operator delivery. The
  // runner used to DROP the field, so the operator received English audit
  // verdicts instead of answers. Pin the passthrough.
  it("passes finalAnswer through so delivery prefers the agent's answer over the reflector verdict", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        success: true,
        content: "Correctly scoped the task and delivered a concrete response.",
        score: 0.9,
        learnings: [],
        finalAnswer:
          "El mirror funciona así: jarvis_files es la fuente de verdad y /root/claude/jarvis-kb/ es el espejo FS.",
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-fa",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await nanoclawRunner.execute({
      taskId: "task-fa",
      runId: "run-fa",
      title: "Chat",
      description: "Explica el mirror",
    });

    expect(result.success).toBe(true);
    expect((result.output as { finalAnswer?: string }).finalAnswer).toContain(
      "fuente de verdad",
    );
  });

  it("returns error on container failure", async () => {
    const containerOutput: ContainerOutput = {
      status: "error",
      result: null,
      error: "Container OOMKilled",
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-456",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await nanoclawRunner.execute({
      taskId: "task-4",
      runId: "run-4",
      title: "OOM",
      description: "Will OOM",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Container OOMKilled");
  });

  it("returns error when container output has error field", async () => {
    const containerOutput: ContainerOutput = {
      status: "success",
      result: JSON.stringify({
        error: "Orchestration crashed",
        durationMs: 1000,
      }),
    };

    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-789",
      process: {} as ContainerHandle["process"],
      result: Promise.resolve(containerOutput),
      kill: vi.fn(),
    });

    const result = await nanoclawRunner.execute({
      taskId: "task-5",
      runId: "run-5",
      title: "Crash",
      description: "Will crash",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Orchestration crashed");
  });

  describe("failureNote: why a run judged itself unsuccessful", () => {
    const CONTENT = "timeout 429 ".repeat(25); // 300 characters, full of words the retry rules match

    const runBlob = (blob: Record<string, unknown>) => {
      mockSpawnContainer.mockReturnValue({
        name: "mc-nanoclaw-test-note",
        process: {} as ContainerHandle["process"],
        result: Promise.resolve({ status: "success", result: JSON.stringify(blob) } as ContainerOutput),
        kill: vi.fn(),
      });
      return nanoclawRunner.execute({ taskId: "task-note", runId: "run-note", title: "T", description: "D" });
    };

    it.each([
      [
        "timeout",
        { exitReason: "timeout", unfinishedGoals: ["g1", "goal-2"] },
        "Orchestrator ran out of time before every goal finished — unfinished: g1, goal-2",
      ],
      [
        "budget_exhausted",
        { exitReason: "budget_exhausted", unfinishedGoals: ["g1", "goal-2"] },
        "Orchestrator iteration budget exhausted before every goal finished — unfinished: g1, goal-2",
      ],
      [
        "budget_exhausted without goals",
        { exitReason: "budget_exhausted" },
        "Orchestrator iteration budget exhausted before every goal finished — unfinished: unknown",
      ],
      [
        "aborted without goals",
        { exitReason: "aborted" },
        "Orchestrator stopped early before every goal finished — unfinished: unknown",
      ],
    ])("exit reason %s: the note names it and the unfinished goals; error stays unset", async (_name, exit, note) => {
      const result = await runBlob({ success: false, content: CONTENT, score: 0.4, ...exit });
      expect(result.success).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.failureNote).toBe(note);
    });

    it("without an exit reason the note gives the score to two decimals and none of the content", async () => {
      expect(CONTENT).toHaveLength(300);
      const result = await runBlob({ success: false, content: CONTENT, score: 0.314 });
      expect(result.success).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.failureNote).toBe("Reflection below success gate (score 0.31)");
      expect(result.output).toMatchObject({ content: CONTENT, score: 0.314 });
    });

    it("without a score and without content the note shows a question mark", async () => {
      const result = await runBlob({ success: false });
      expect(result.success).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.failureNote).toBe("Reflection below success gate (score ?)");
    });

    it("a missing target without an exit reason: the note names the sandbox stop", async () => {
      const result = await runBlob({ success: false, content: CONTENT, score: 0.95, targetMissing: true });
      expect(result.success).toBe(false);
      expect(result.error).toBeUndefined();
      expect(result.failureNote).toBe("Sandbox stop: the task's target is not in this sandbox");
    });

    it("a missing target with an exit reason and unfinished goals: the note still names only the sandbox stop", async () => {
      const result = await runBlob({
        success: false,
        exitReason: "timeout",
        unfinishedGoals: ["g1", "goal-2"],
        targetMissing: true,
      });
      expect(result.failureNote).toBe("Sandbox stop: the task's target is not in this sandbox");
    });

    it("a target that is not missing leaves the note as it is without the key", async () => {
      const result = await runBlob({ success: false, score: 0.314, targetMissing: false });
      expect(result.failureNote).toBe("Reflection below success gate (score 0.31)");
    });

    it("the whole result of an unsuccessful blob: every field passed on, the note set, no error key", async () => {
      const tokenUsage = { promptTokens: 10, completionTokens: 5 };
      const goalGraph = { goals: [{ id: "g1" }] };
      const trace = [{ phase: "plan" }];
      const result = await runBlob({
        success: false,
        exitReason: "timeout",
        unfinishedGoals: ["g1"],
        content: "summary",
        score: 0.4,
        learnings: ["l1"],
        finalAnswer: "partial answer",
        toolCalls: ["file_read", "shell_exec"],
        tokenUsage,
        goalGraph,
        trace,
        durationMs: 5,
      });
      expect(result).toEqual({
        success: false,
        failureNote: "Orchestrator ran out of time before every goal finished — unfinished: g1",
        output: { content: "summary", score: 0.4, learnings: ["l1"], finalAnswer: "partial answer" },
        toolCalls: ["file_read", "shell_exec"],
        tokenUsage,
        durationMs: expect.any(Number),
        goalGraph,
        trace,
      });
      expect(result).not.toHaveProperty("error");
    });

    it("a successful blob, a blob with an error and a blob without `success` carry no note", async () => {
      const ok = await runBlob({ success: true, content: "done", exitReason: "timeout" });
      expect(ok.success).toBe(true);
      expect(ok).not.toHaveProperty("failureNote");

      const failed = await runBlob({ success: false, error: "Orchestration crashed", exitReason: "timeout" });
      expect(failed.error).toBe("Orchestration crashed");
      expect(failed).not.toHaveProperty("failureNote");

      const silent = await runBlob({ content: "did things" });
      expect(silent.status).toBe("DONE_WITH_CONCERNS");
      expect(silent).not.toHaveProperty("failureNote");
    });

    it("no note changes a retry decision: each is judged as an empty error is", async () => {
      // One decision per number of earlier attempts, first failure to exhausted.
      const reactionsTo = (error: string) =>
        [0, 1, 2].map((previousAttempts) => {
          const ctx: ReactionContext = {
            task: {} as ReactionContext["task"],
            error,
            previousAttempts,
            classificationFailures24h: 0,
            goalsTotal: null,
            goalsFailed: null,
          };
          const match = evaluateRules(DEFAULT_RULES, ctx);
          return { rule: match?.rule.name, decision: match?.decision };
        });
      const swarmRetryOf = (error: string | undefined) => classifyRetry({ error, toolCalls: [], retryCount: 0 });
      // The failed event's text for an empty error.
      const today = reactionsTo("Unknown error");

      const unfinishedGoals = ["g1", "goal-2"];
      const blobs = [
        { exitReason: "timeout", unfinishedGoals },
        { exitReason: "budget_exhausted", unfinishedGoals },
        { exitReason: "aborted", unfinishedGoals },
        { score: 0.314 },
        { targetMissing: true },
      ];
      for (const blob of blobs) {
        const { failureNote } = await runBlob({ success: false, content: CONTENT, ...blob });
        expect(failureNote).toBeTruthy();
        expect(reactionsTo(failureNote!), failureNote).toEqual(today);
        expect(swarmRetryOf(failureNote), failureNote).toEqual(swarmRetryOf(undefined));
      }

      // The comparison sees a difference: this wording is retried as transient.
      const transient = "Orchestrator global timeout before every goal finished — unfinished: g1";
      expect(reactionsTo(transient)).not.toEqual(today);
      expect(swarmRetryOf(transient)).not.toEqual(swarmRetryOf(undefined));
    });
  });

  // -----------------------------------------------------------------------
  // Pre-flight image check (2026-05-23 — fix for recurring image-pruned blocker)
  // -----------------------------------------------------------------------

  describe("pre-flight image check", () => {
    it("returns clear error + records metric when image missing, never spawns", async () => {
      mockImageExistsLocally.mockResolvedValueOnce(false);

      const result = await nanoclawRunner.execute({
        taskId: "task-missing-image",
        runId: "run-missing-image",
        title: "Skill evolution — 2026-05-23",
        description: "Routine auto-improvement task",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "Docker image 'mission-control:latest' not found locally",
      );
      // Rebuild instruction must be in the error for operator clarity.
      expect(result.error).toContain("scripts/build-mc-image.sh");
      expect(mockRecordNanoclawImageMissing).toHaveBeenCalledTimes(1);
      // Critical: must NOT have attempted container spawn.
      expect(mockSpawnContainer).not.toHaveBeenCalled();
      // durationMs is computed and non-negative even on early return.
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    // 2026-09-01 (nanoclaw upstream review): the sandbox runs the HOST dist/
    // on the IMAGE's node_modules, so an image built from another lockfile
    // must refuse before spawn — same contract as the missing-image guard.
    it("refuses to spawn on package-lock drift — names the label, the host sha and the rebuild line", async () => {
      mockImageLockDrift.mockResolvedValueOnce({
        host: "a".repeat(64),
        image: null,
      });

      const result = await nanoclawRunner.execute({
        taskId: "task-lock-drift",
        runId: "run-lock-drift",
        title: "Drift",
        description: "Image built from another package-lock.json",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain(
        "was built from a different package-lock.json",
      );
      expect(result.error).toContain("mc.lock-sha256=<absent>");
      expect(result.error).toContain(`host sha256 ${"a".repeat(12)}`);
      expect(result.error).toContain("scripts/build-mc-image.sh");
      expect(mockImageLockDrift).toHaveBeenCalledWith("mission-control:latest");
      expect(mockRecordNanoclawImageDrift).toHaveBeenCalledTimes(1);
      expect(mockRecordNanoclawImageMissing).not.toHaveBeenCalled();
      expect(mockSpawnContainer).not.toHaveBeenCalled();
    });

    it("refuses to spawn when the host dist/ lacks the `npm run build` assets (qa R2 W-C)", async () => {
      mockMissingHostDistAssets.mockReturnValueOnce(["dist/db/schema.sql"]);

      const result = await nanoclawRunner.execute({
        taskId: "task-tsc-only",
        runId: "run-tsc-only",
        title: "Bare tsc",
        description: "Host dist built without npm run build",
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain("missing build assets (dist/db/schema.sql)");
      expect(result.error).toContain("npm run build");
      expect(mockSpawnContainer).not.toHaveBeenCalled();
    });

    it("proceeds to container spawn when pre-flight passes", async () => {
      mockImageExistsLocally.mockResolvedValueOnce(true);

      const containerOutput: ContainerOutput = {
        status: "success",
        result: JSON.stringify({ success: true, content: "ok" }),
      };
      mockSpawnContainer.mockReturnValue({
        name: "mc-nanoclaw-test-123",
        process: {} as ContainerHandle["process"],
        result: Promise.resolve(containerOutput),
        kill: vi.fn(),
      });

      await nanoclawRunner.execute({
        taskId: "task-image-present",
        runId: "run-image-present",
        title: "Happy path",
        description: "Image present, should spawn",
      });

      expect(mockImageExistsLocally).toHaveBeenCalledWith(
        "mission-control:latest",
      );
      expect(mockSpawnContainer).toHaveBeenCalledTimes(1);
      expect(mockRecordNanoclawImageMissing).not.toHaveBeenCalled();
    });
  });

  it("kills container on unexpected exception", async () => {
    const killFn = vi.fn();
    mockSpawnContainer.mockReturnValue({
      name: "mc-nanoclaw-test-err",
      process: {} as ContainerHandle["process"],
      result: Promise.reject(new Error("Docker daemon down")),
      kill: killFn,
    });

    const result = await nanoclawRunner.execute({
      taskId: "task-6",
      runId: "run-6",
      title: "Docker down",
      description: "Daemon dead",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("Docker daemon down");
    expect(killFn).toHaveBeenCalled(); // seam: runners call handle.kill()
  });
});
