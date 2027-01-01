/**
 * NanoClaw Runner — Docker container-based coding task execution.
 *
 * Spawns a container with the nanoclaw-worker entrypoint, which runs
 * the Prometheus orchestrator with all coding tools (jarvis_dev,
 * code_search, file_edit, etc.) inside Docker isolation.
 *
 * The container uses the mission-control:latest image (same as heavy-runner)
 * with the mission-control repo volume-mounted for git/test operations.
 */

import { getConfig } from "../config.js";
import { registerRunner } from "../dispatch/dispatcher.js";
import { getEventBus } from "../lib/event-bus.js";
import { CACHE_BREAK_MARKER } from "../messaging/cache-marker.js";
import type { Runner, RunnerInput, RunnerOutput } from "./types.js";
import {
  IMAGE_LOCK_LABEL,
  RUNTIME_CODE_MOUNTS,
  SANDBOX_NEUTRALIZED_ENV,
  generateContainerName,
  imageExistsLocally,
  imageLockDrift,
  missingHostDistAssets,
} from "./container.js";
import { spawnSandbox, type SandboxHandle } from "./sandbox-backend.js";
import {
  recordNanoclawImageDrift,
  recordNanoclawImageMissing,
} from "../observability/prometheus.js";
import { errMsg } from "../lib/err-msg.js";
import { AGENT_GITHUB_ENV_NAMES } from "../lib/github-authority.js";
import { renderConversationContext } from "./conversation-context.js";

/**
 * One line saying why a run judged itself unsuccessful. It becomes the task's
 * error, and the retry rules decide by the words of an error, so its own words
 * are none they match and it carries no model-written summary; goal ids are
 * passed on as they are.
 */
function failureNoteOf(
  targetMissing: boolean | undefined,
  exitReason: "timeout" | "budget_exhausted" | "aborted" | undefined,
  unfinishedGoals: string[] | undefined,
  score: number | undefined,
): string {
  if (targetMissing) return "Sandbox stop: the task's target is not in this sandbox";
  if (!exitReason) {
    return `Reflection below success gate (score ${typeof score === "number" ? score.toFixed(2) : "?"})`;
  }
  const why =
    exitReason === "timeout"
      ? "Orchestrator ran out of time"
      : exitReason === "budget_exhausted"
        ? "Orchestrator iteration budget exhausted"
        : "Orchestrator stopped early";
  return `${why} before every goal finished — unfinished: ${unfinishedGoals?.join(", ") || "unknown"}`;
}

export const nanoclawRunner: Runner = {
  type: "nanoclaw",

  async execute(input: RunnerInput): Promise<RunnerOutput> {
    const start = Date.now();
    const config = getConfig();
    let handle: SandboxHandle | null = null;

    try {
      // Pre-flight: confirm the runner image actually exists locally.
      // The /etc/cron.d/docker-image-prune cron fires daily at 00:47 UTC and
      // removes images with no running container references — and mc API
      // runs in-process via systemd, so `mission-control:latest` has no live
      // reference. Without this guard, a pruned image surfaces only as the
      // opaque `Container exited with code 125: Unable to find image ...
      // docker: Error response from daemon: pull access denied for ...`
      // chain mid-task. Failing loud here gives the operator a rebuild
      // instruction. A race window exists between this check and
      // spawnContainer (~ms); if the cron fires mid-task, the resulting
      // exit-125 propagates and the circuit-breaker in
      // autonomous-improvement.ts catches the pattern on the next run.
      // Recurrence cause + fix: feedback_nanoclaw_image_recurrence_2026_05_23.md.
      if (!(await imageExistsLocally(config.heavyRunnerImage))) {
        recordNanoclawImageMissing();
        const errMsg =
          `Docker image '${config.heavyRunnerImage}' not found locally. ` +
          `Pre-flight failed before container spawn. ` +
          `Rebuild: bash /root/claude/mission-control/scripts/build-mc-image.sh`;
        console.error(`[nanoclaw-runner] FATAL: ${errMsg}`);
        return {
          success: false,
          error: errMsg,
          durationMs: Date.now() - start,
        };
      }

      // Pre-flight 2 (2026-09-01): the sandbox executes the HOST dist/ on the
      // IMAGE's node_modules (RUNTIME_CODE_MOUNTS) — refuse when the image was
      // built from a different package-lock.json. deploy.sh rebuilds on drift,
      // so this fires only when a deploy bypassed it.
      const drift = await imageLockDrift(config.heavyRunnerImage);
      if (drift) {
        recordNanoclawImageDrift();
        const driftMsg =
          `Docker image '${config.heavyRunnerImage}' was built from a different package-lock.json ` +
          `(image label ${IMAGE_LOCK_LABEL}=${drift.image ?? "<absent>"}, host sha256 ${drift.host.slice(0, 12)}…). ` +
          `Pre-flight failed before container spawn. ` +
          `Rebuild: bash /root/claude/mission-control/scripts/build-mc-image.sh`;
        console.error(`[nanoclaw-runner] FATAL: ${driftMsg}`);
        return {
          success: false,
          error: driftMsg,
          durationMs: Date.now() - start,
        };
      }

      // Pre-flight 3 (qa R2 W-C): the mounted host dist/ must carry the assets
      // `npm run build` copies beside tsc's output; a bare `tsc` leaves them
      // out and every container task would ENOENT at initDatabase.
      const missingAssets = missingHostDistAssets();
      if (missingAssets.length > 0) {
        const assetsMsg =
          `Host dist/ is missing build assets (${missingAssets.join(", ")}) — the sandbox ` +
          `executes the host dist/, so it must come from \`npm run build\`, not bare tsc. ` +
          `Pre-flight failed before container spawn. Fix: npm run build`;
        console.error(`[nanoclaw-runner] FATAL: ${assetsMsg}`);
        return {
          success: false,
          error: assetsMsg,
          durationMs: Date.now() - start,
        };
      }

      // Build container input — `tools` carries the run's declared tool list,
      // if it declared one, into the worker (the worker registers its own
      // fixed set)
      // v8 S1: strip cache-break marker (nanoclaw uses description as a single
      // prompt blob; only fast-runner chat splits for cache-friendly emission).
      // 2026-07-12 (task 7416): chat tasks carry the CURRENT user message as
      // the last conversationHistory turn — without appending it, the agent
      // sees only the 60-char truncated title as its instruction.
      const containerInput = {
        prompt: `${input.title}\n\n${input.description.replace(CACHE_BREAK_MARKER, "\n")}${renderConversationContext(input.conversationHistory)}`,
        taskId: input.taskId,
        tools: input.tools,
      };

      const isClaudeSdk = config.inferencePrimaryProvider === "claude-sdk";
      const envVars: Record<string, string> = {
        INFERENCE_PRIMARY_URL: config.inferencePrimaryUrl,
        INFERENCE_PRIMARY_KEY: config.inferencePrimaryKey,
        INFERENCE_PRIMARY_MODEL: config.inferencePrimaryModel,
        INFERENCE_PRIMARY_PROVIDER: config.inferencePrimaryProvider,
        // Never the real key: the container reaches host-gateway:8080, and a
        // backend that forgot the neutralization map would inherit it (SEC-16).
        MC_API_KEY: SANDBOX_NEUTRALIZED_ENV.get("MC_API_KEY")!,
        MC_DB_PATH: "/tmp/mc.db",
        // Operator orchestrator knobs (drop-in goal-timeout.conf) — the worker
        // ran on compiled defaults (120 s goal / 600 s total) without these.
        GOAL_TIMEOUT_MS: String(config.goalTimeoutMs),
        ORCHESTRATOR_TIMEOUT_MS: String(config.orchestratorTimeoutMs),
        ORCHESTRATOR_MAX_ITERATIONS: String(config.orchestratorMaxIterations),
      };
      if (isClaudeSdk) {
        // Claude Agent SDK reads ~/.claude/.credentials.json via os.homedir() → HOME.
        envVars.HOME = "/root";
      }
      // GitHub children run under the agent's own account; nothing falls back
      // to a login stored on the host. The agent's token is the ONLY GitHub
      // credential the sandbox gets (no gh login is mounted); the worker's
      // tools read it from these names, as on the host (github-authority.ts).
      // Without it the workspace is still set up and pushes are refused.
      for (const name of AGENT_GITHUB_ENV_NAMES) {
        const value = process.env[name];
        if (value) envVars[name] = value;
      }

      // Sec3 round-1 fix: mission-control is mounted read-only. 2026-09-10
      // (security audit SEC-02): ONLY the git history — the worker clones it
      // into /workspace, so the sandbox sees committed content and nothing
      // else. The former whole-checkout mount put `.env`, every `.env.bak-*`
      // and `data/mc.db` inside a container that runs as root by design.
      // DB writes go to /tmp/mc.db.
      const volumes = [
        // Deployed dist/ + prompt_modules/ over the image's baked copies — the
        // sandbox must execute what the host runs (2026-09-01, see container.ts).
        ...RUNTIME_CODE_MOUNTS,
        "/root/claude/mission-control/.git:/root/claude/mission-control/.git:ro",
        // Host channels (telegram.ts, gdrive_download) save attachments here;
        // without this mount an attachment-bearing task is unwinnable in the
        // sandbox (task 8251, 2026-08-08: 8 min of fs sweeps + mc.db WAL
        // forensics before the fast-runner fallback rescued it).
        "/tmp/jarvis-downloads:/tmp/jarvis-downloads:ro",
      ];
      if (isClaudeSdk) {
        volumes.push(
          "/root/.claude/.credentials.json:/root/.claude/.credentials.json:ro",
        );
      }

      // Spawn container with worker entrypoint, credentials, and repo mount
      handle = spawnSandbox({
        image: config.heavyRunnerImage, // mission-control:latest — node + node_modules; dist/ is mounted from the host (RUNTIME_CODE_MOUNTS)
        name: generateContainerName(`nanoclaw-${input.taskId.slice(0, 8)}`),
        command: ["node", "dist/runners/nanoclaw-worker.js"],
        input: containerInput,
        envVars,
        volumes,
        // 2026-05-23 fix: was hardcoded 300_000 (5min), undersized vs the
        // orchestrate() workload nanoclaw-worker.ts runs — heavy on the
        // same workload uses 900s and routinely completes at 400-870s.
        // Now config-driven (NANOCLAW_TIMEOUT_MS, default 900_000).
        // Worker emits 60s heartbeat sentinels so this acts as inactivity
        // guard, not wall-clock cap.
        // Host ceiling stays ABOVE the in-container orchestrator budget so the
        // worker can time out gracefully and write a partial result (qa W7).
        timeoutMs: Math.max(
          config.nanoclawTimeoutMs,
          config.orchestratorTimeoutMs + 60_000,
        ),
      });

      // Emit progress
      try {
        getEventBus().emitEvent("task.progress", {
          task_id: input.taskId,
          agent_id: "nanoclaw",
          progress: 20,
          phase: "execute",
          message: `Container ${handle.name} spawned`,
        });
      } catch {
        // Best-effort
      }

      // Cancellation: cancelTask() aborts the signal; kill the container so
      // the slot and the LLM spend end with the task, not 15 min later.
      const spawned = handle;
      const onAbort = (): void => spawned.kill();
      input.signal?.addEventListener("abort", onAbort, { once: true });

      // Wait for result
      let containerOutput: Awaited<typeof spawned.result>;
      try {
        containerOutput = await spawned.result;
      } finally {
        input.signal?.removeEventListener("abort", onAbort);
      }
      const durationMs = Date.now() - start;

      if (containerOutput.status === "error") {
        return {
          success: false,
          error: containerOutput.error ?? "Container execution failed",
          durationMs,
        };
      }

      // Parse structured output from the worker (mirrors `executeInContainer` in heavy-runner.ts)
      const parsed = JSON.parse(containerOutput.result ?? "{}") as {
        success?: boolean;
        exitReason?: "timeout" | "budget_exhausted" | "aborted";
        unfinishedGoals?: string[];
        targetMissing?: boolean;
        content?: string;
        score?: number;
        learnings?: string[];
        finalAnswer?: string | null;
        toolCalls?: string[];
        tokenUsage?: {
          promptTokens: number;
          completionTokens: number;
          cacheReadTokens?: number;
          cacheCreationTokens?: number;
        };
        goalGraph?: unknown;
        trace?: unknown[];
        error?: string;
        durationMs?: number;
      };

      if (parsed.error) {
        return {
          success: false,
          error: parsed.error,
          durationMs,
        };
      }

      // V8.4 (2026-08-16): a worker blob with NO `success` field is a
      // protocol gap, not a success. It still delivers (the content exists)
      // but lands as completed_with_concerns — never a clean `completed`.
      const selfAttested = typeof parsed.success === "boolean";
      return {
        success: selfAttested ? parsed.success === true : true,
        ...(!selfAttested && {
          status: "DONE_WITH_CONCERNS" as const,
          concerns: [
            "container worker returned no `success` field — completion not self-attested",
          ],
          concernOrigin: { forced: true as const },
        }),
        // `error` stays unset: the dispatcher's chat fallback needs it empty.
        ...(parsed.success === false && {
          failureNote: failureNoteOf(
            parsed.targetMissing,
            parsed.exitReason,
            parsed.unfinishedGoals,
            parsed.score,
          ),
        }),
        output: {
          content: parsed.content,
          score: parsed.score,
          learnings: parsed.learnings,
          // Agent's actual report — the router prefers this over `content`
          // (the reflector meta-summary) for operator delivery. Without the
          // passthrough the worker's field is dropped and the operator gets
          // the English third-person verdict (07-11 heavy fix, nanoclaw
          // sibling swept 2026-07-12).
          finalAnswer: parsed.finalAnswer,
        },
        toolCalls: parsed.toolCalls,
        tokenUsage: parsed.tokenUsage,
        durationMs,
        goalGraph: parsed.goalGraph,
        trace: parsed.trace,
      };
    } catch (err) {
      // Kill container on unexpected error
      if (handle) {
        try {
          handle.kill();
        } catch {
          // Ignore cleanup errors
        }
      }

      return {
        success: false,
        error: errMsg(err),
        durationMs: Date.now() - start,
      };
    }
  },
};

// Auto-register on import
registerRunner(nanoclawRunner);
