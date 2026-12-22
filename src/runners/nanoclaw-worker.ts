/**
 * Container entrypoint for NanoClaw coding tasks.
 *
 * Reads JSON from stdin, initializes an ephemeral environment,
 * registers all coding tools, runs orchestrate(), and writes
 * sentinel-delimited JSON to stdout (including toolCalls for
 * requiredTools validation in the dispatcher).
 *
 * Modeled on heavy-worker.ts but registers the full coding toolset
 * needed by autonomous improvement (jarvis_dev, code_search, etc.).
 */

import { execFileSync } from "node:child_process";
import { loadConfig } from "../config.js";
import { initDatabase } from "../db/index.js";
import { seedDirectives } from "../db/jarvis-fs.js";
import { initEventBus } from "../lib/event-bus.js";
import { toolRegistry } from "../tools/registry.js";

// Coding tools — all 11 from autonomous-improvement.ts
import { shellTool } from "../tools/builtin/shell.js";
import { fileReadTool, fileWriteTool } from "../tools/builtin/file.js";
import { fileEditTool } from "../tools/builtin/code-editing.js";
import { MC_CONTAINER_ROOT } from "../tools/builtin/immutable-core.js";
import {
  grepTool,
  globTool,
  listDirTool,
  codeSearchTool,
} from "../tools/builtin/code-search.js";
import { jarvisDevTool } from "../tools/builtin/jarvis-dev.js";
import {
  jarvisDiagnoseTool,
  jarvisTestRunTool,
} from "../tools/builtin/jarvis-self-repair.js";
import { rebuildIndex } from "../tools/builtin/code-index.js";

import { orchestrate } from "../prometheus/orchestrator.js";
import { collectFinalAnswer } from "../prometheus/final-answer.js";
import { OUTPUT_START_MARKER, OUTPUT_END_MARKER } from "./container.js";

import {
  RO_REPO,
  buildEnvironmentNote,
  sandboxStopEmitted,
} from "./nanoclaw-env-note.js";
import { errMsg } from "../lib/err-msg.js";
import {
  AGENT_CREDENTIAL_HELPER,
  AGENT_CREDENTIAL_HELPER_KEY,
  agentCommitIdentity,
  agentGithubConfigured,
} from "../lib/github-authority.js";

/** Writable working copy the coding agent edits/commits/pushes from. */
const WORKSPACE = MC_CONTAINER_ROOT.replace(/\/$/, "");

/**
 * Set up a WRITABLE clone of the read-only repo mount so coding tasks can edit,
 * test, commit and push. nanoclaw mounts the host repo `:ro` (deliberate — the
 * container must never write the host tree), so without this the agent dies on
 * `git commit` ("Read-only file system"). The clone gets the host's current
 * HEAD; the image's installed deps are symlinked in so tests run; push auth is
 * the agent's own token from the env. Returns the workspace path, or null on
 * failure (read-only/analysis tasks still work from the `:ro` mount).
 */
function setupCodingWorkspace(): string | null {
  const run = (cmd: string, args: string[]): string =>
    execFileSync(cmd, args, { stdio: "pipe", encoding: "utf8" });
  try {
    // Writable clone of the current host repo (local path → fast, no network).
    // Only `.git` is mounted (SEC-02) — a gitdir is a valid clone source.
    run("git", ["clone", "--no-hardlinks", "--quiet", `${RO_REPO}/.git`, WORKSPACE]);
    // Symlink the image's installed node_modules so `npx vitest`/tsc work.
    run("ln", ["-sfn", "/app/node_modules", `${WORKSPACE}/node_modules`]);
    // Repoint origin from the local clone path to the real GitHub remote.
    const ghUrl = run("git", [
      "-C",
      RO_REPO,
      "remote",
      "get-url",
      "origin",
    ]).trim();
    run("git", ["-C", WORKSPACE, "remote", "set-url", "origin", ghUrl]);
    // GitHub children run under the agent's own account; nothing falls back to
    // a login stored on the host. The clone's config resets every credential
    // helper and answers github.com from the agent's token in the env (the
    // helper text names env variables, never a value); commits carry the
    // agent's identity. Without the token the workspace is still created and
    // pushes are refused (the note below says so).
    const { name, email } = agentCommitIdentity();
    const config = (key: string, value: string): string =>
      run("git", ["-C", WORKSPACE, "config", key, value]);
    config("credential.helper", "");
    config(AGENT_CREDENTIAL_HELPER_KEY, AGENT_CREDENTIAL_HELPER);
    config("user.email", email);
    config("user.name", name);
    process.chdir(WORKSPACE);
    // The image sets NODE_ENV=production; if the agent runs `npm install` it
    // would strip devDependencies (vitest, tsc) and clobber the symlink. Unset
    // it so any install the agent does still pulls dev tools. (Deps are already
    // present via the symlink — the prompt tells the agent not to install.)
    delete process.env.NODE_ENV;
    return WORKSPACE;
  } catch (err) {
    console.error(
      "[nanoclaw-worker] workspace setup failed (read-only tasks unaffected):",
      errMsg(err),
    );
    return null;
  }
}

async function main(): Promise<void> {
  // Read stdin
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString()) as {
    prompt: string;
    taskId?: string;
    tools?: string[];
  };

  // Minimal init (mirrors heavy-worker.ts)
  const config = loadConfig();
  const db = initDatabase(process.env.MC_DB_PATH ?? "/tmp/mc.db");
  seedDirectives(); // fresh database: the task prompt reads these directive rows
  initEventBus(db);

  // Register all coding tools
  toolRegistry.register(shellTool);
  toolRegistry.register(fileReadTool);
  toolRegistry.register(fileWriteTool);
  toolRegistry.register(fileEditTool);
  toolRegistry.register(grepTool);
  toolRegistry.register(globTool);
  toolRegistry.register(listDirTool);
  toolRegistry.register(codeSearchTool);
  toolRegistry.register(jarvisDevTool);
  toolRegistry.register(jarvisDiagnoseTool);
  toolRegistry.register(jarvisTestRunTool);

  // Coding tasks need a WRITABLE workspace — the repo is mounted read-only.
  // Clone it into one the agent can edit/commit/push from. Returns null for the
  // rare read-only task (still works against the :ro mount).
  const workspace = setupCodingWorkspace();
  const envNote = buildEnvironmentNote(workspace, agentGithubConfigured());

  // Build code index so code_search has data (from the workspace if cloned).
  try {
    rebuildIndex();
  } catch {
    // Non-fatal — code_search falls back to grep
  }

  const start = Date.now();

  // Activity-heartbeat: emit a sentinel-wrapped progress payload every 60s
  // so the host-side parsePayload() in container.ts resets the activity
  // timer mid-task. Without this, the "activity-aware timeout" comment in
  // container.ts is misleading — the timer only resets on a COMPLETE
  // sentinel pair, and we used to only emit one of those at the end.
  // 2026-05-14 incident: 5 nanoclaw tasks timed out at 300s because
  // orchestrate() was making real progress but emitting no interim signal.
  // heartbeat.unref() so the interval doesn't keep the worker alive after
  // main() returns.
  const heartbeat = setInterval(() => {
    process.stdout.write(
      `${OUTPUT_START_MARKER}\n${JSON.stringify({
        type: "progress",
        elapsedMs: Date.now() - start,
      })}\n${OUTPUT_END_MARKER}\n`,
    );
  }, 60_000);
  heartbeat.unref();

  try {
    const result = await orchestrate(
      input.taskId ?? "container-task",
      input.prompt + envNote,
      // Same operator knobs as heavy-worker.ts — `undefined` ran the
      // compiled defaults (120 s goal) under a 900 s host timeout.
      {
        goalTimeoutMs: config.goalTimeoutMs,
        timeoutMs: config.orchestratorTimeoutMs,
        maxIterations: config.orchestratorMaxIterations,
      },
      input.tools,
    );

    clearInterval(heartbeat);

    // Layer-B enforcement (2026-06-24): the `[SANDBOX SCOPE]` env-note guard tells
    // the agent to emit `TARGET_NOT_IN_SANDBOX` when the task targets a repo/site
    // that isn't in this mission-control-only sandbox. Make that a STRUCTURAL
    // failure here — never report success on a wrong-workspace task — so the
    // dispatcher/operator sees the miss instead of a confabulated "done". The
    // advisory prompt alone is the defense class that failed in the incident.
    const summary = result.reflection.summary ?? "";
    // Agent's actual report (joined per-goal answers), distinct from the
    // reflector meta-summary in `content`. Missing here since the 07-11
    // heavy-worker fix (b0fa5c4) — the unswept sibling: without it the
    // router's finalAnswer-preference falls back to `content` and delivers
    // the third-person English verdict to the operator instead of the
    // agent's answer (tasks 7413/7416, 2026-07-12).
    const finalAnswer = collectFinalAnswer(result.executionResults);
    // Check the reflector summary AND the goals' RAW answers for the sandbox
    // sentinel — never the extracted deliverable, which can drop it.
    const targetMissing = sandboxStopEmitted(summary, result.executionResults);

    const output = {
      type: "result",
      success: targetMissing ? false : result.success,
      exitReason: result.exitReason,
      unfinishedGoals: result.unfinishedGoals,
      targetMissing,
      content: summary,
      score: result.reflection.score,
      learnings: result.reflection.learnings,
      finalAnswer,
      toolCalls: result.executionResults.totalToolNames,
      tokenUsage: result.tokenUsage,
      goalGraph: result.goalGraph,
      trace: result.trace,
      durationMs: Date.now() - start,
    };

    process.stdout.write(
      `${OUTPUT_START_MARKER}\n${JSON.stringify(output)}\n${OUTPUT_END_MARKER}\n`,
    );
  } catch (err) {
    clearInterval(heartbeat);
    const output = {
      type: "result",
      error: errMsg(err),
      durationMs: Date.now() - start,
    };
    process.stdout.write(
      `${OUTPUT_START_MARKER}\n${JSON.stringify(output)}\n${OUTPUT_END_MARKER}\n`,
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[nanoclaw-worker] Fatal:", err);
  process.exit(1);
});
