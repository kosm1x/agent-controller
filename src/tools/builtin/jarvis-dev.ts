/**
 * jarvis_dev — Jarvis's self-improvement tool.
 *
 * Enables Jarvis to create branches on his own repo, run tests,
 * and open PRs for human review. NEVER pushes to main.
 */

import { execFile } from "child_process";
import { createHash } from "crypto";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { rename, rm } from "fs/promises";
import { join } from "path";
import { promisify } from "util";
import type { Tool } from "../types.js";
import {
  FULL_SUITE_CI,
  relatedScopeSummary,
  relatedTestArgv,
  resolveTestScope,
} from "./changed-tests.js";
import { SUITE_RUN_BUSY, withSuiteRunLock } from "./jarvis-self-repair.js";
import { buildChildEnv } from "../../mcp/env-deny.js";
import {
  agentCommitIdentityEnv,
  githubAccessRefusal,
  githubAuthority,
  redactAgentToken,
} from "../../lib/github-authority.js";
import { withCwdLock } from "./cwd-lock.js";
import { MC_WORKTREE_ROOT } from "./immutable-core.js";
import { mcProtectedPathsRefusal } from "./protected-push.js";

// The test gate MUST run async: a synchronous exec blocks mission-control's
// event loop for the whole run (the full suite took ~2 min before ruling 4
// scoped it to related tests), /health stops answering, the
// external watchdog's double-probe fails, and its `systemctl restart` SIGTERMs
// the entire cgroup — vitest included. Both 2026-07-13 action=pr "timeouts"
// (18:30, 21:30) were this exact loop: the gate froze the service, the
// watchdog killed the gate. execFileSync here = self-killing gate.
const execFileAsync = promisify(execFile);

// jarvis_dev works only in its own clone (MC_DIR), which keeps its own git
// store; the primary checkout stays operator-only. This tool reads the
// primary (clone source, origin address, node_modules) and never writes there.
const PRIMARY_DIR = "/root/claude/mission-control";
const MC_DIR = MC_WORKTREE_ROOT.replace(/\/$/, "");
// The first-use copy is built here, a sibling of MC_DIR on the same disk.
const BOOTSTRAP_DIR = `${MC_WORKTREE_ROOT.replace(/\/+$/, "")}.bootstrap`;
const JARVIS_BRANCH_RE = /^jarvis\/(feat|fix|refactor)\/.+$/;

/**
 * Bootstrap the worktree on first use: create it detached from the primary
 * repo and share the primary's node_modules via symlink (the test/typecheck
 * actions need binaries; Jarvis never npm-installs under a live service, so
 * the shared install is read-only in practice).
 */
export function ensureJarvisWorktree(): Promise<void> {
  // Concurrent callers share one bootstrap: a second `worktree add` would race
  // the first, and a caller arriving mid-checkout would see MC_DIR exist and
  // run on a half-populated tree. Cleared when it settles.
  bootstrap ??= bootstrapJarvisWorktree().finally(() => {
    bootstrap = null;
  });
  return bootstrap;
}
let bootstrap: Promise<void> | null = null;

async function bootstrapJarvisWorktree(): Promise<void> {
  if (!existsSync(MC_DIR)) {
    // A one-time bootstrap (runs only while MC_DIR is missing), async all the
    // same: checking out the tree takes seconds on the service's event loop.
    const git = async (args: string[], timeout = 60_000): Promise<string> => {
      const p = execFileAsync("git", args, {
        timeout,
        encoding: "utf-8",
        env: buildChildEnv(),
      });
      p.child.stdin?.end();
      return (await p).stdout.trim();
    };
    // The copy is built in BOOTSTRAP_DIR and becomes MC_DIR by one rename, so
    // MC_DIR exists only once every step succeeded. Errors are fixed
    // sentences: the origin address never reaches one.
    let step = "clearing an earlier attempt";
    try {
      await rm(BOOTSTRAP_DIR, { recursive: true, force: true });
      step = "cloning the primary";
      // Full store copy, loaded machine.
      await git(
        ["clone", "--no-hardlinks", PRIMARY_DIR, BOOTSTRAP_DIR],
        300_000,
      );
      // The clone's origin is the primary's path; point it where the
      // primary's origin points.
      step = "setting the clone's origin";
      const origin = await git([
        "-C",
        PRIMARY_DIR,
        "remote",
        "get-url",
        "origin",
      ]);
      await git(["-C", BOOTSTRAP_DIR, "remote", "set-url", "origin", origin]);
      // Start detached, as the actions below expect (never on a branch they
      // did not create).
      step = "detaching the clone";
      await git(["-C", BOOTSTRAP_DIR, "checkout", "--detach"]);
      step = "moving the clone into place";
      await rename(BOOTSTRAP_DIR, MC_DIR);
    } catch {
      throw new Error(`could not build the work copy (${step})`);
    }
  }
  const nm = join(MC_DIR, "node_modules");
  if (!existsSync(nm)) {
    symlinkSync(join(PRIMARY_DIR, "node_modules"), nm, "dir");
  }
}
// Sized for the full suite (~105s idle) the gate ran before ruling 4; 120s
// left <15% headroom, so any concurrent inference/swap pressure pushed it over
// and ETIMEDOUT was then misparsed as "tests failed" by the catch-branch regex.
// Kept at 300s for the related run, whose size is unbounded (a hub file
// selects most of the suite).
const TIMEOUT_MS = 300_000;
// execFileSync's default maxBuffer is 1 MiB per stream and a breach SIGTERMs
// the child — indistinguishable from a timeout in the catch. The full suite's
// (pre-ruling-4) routine dot-reporter stdout measured 774 KB (2026-07-13), so
// one flaky failure dump tipped it over and killed Jarvis's action=pr at ~107s while
// reporting "exceeded 300s". 32 MiB gives ~40x headroom.
const EXEC_MAX_BUFFER = 32 * 1024 * 1024;
// Git ops (status/add/commit/push) can take longer than 10s on a loaded box.
// `push` in particular hits the network and does pre-commit hooks.
const GIT_TIMEOUT_MS = 60_000;

// OOM containment (2026-08-02): both gate children previously ran inside
// mission-control.service's cgroup. Jarvis's action=pr full suite drove the
// box into GLOBAL OOM; the kernel picked the fattest process (a 3.5GB vitest
// worker) and systemd's default OOMPolicy turned that single kill into unit
// failure — the gate OOM-killed its own host service mid-run (19:23 outage).
// Every gate child now runs in a transient systemd scope:
//   - OUT of the service cgroup — an OOM kill can only hit the test run,
//     which surfaces as a failed gate, never as a service outage (an
//     OOMPolicy=continue drop-in covers the remaining in-cgroup children);
//   - memory-capped via the SHARED /etc/systemd/system/jarvis-gate.slice
//     (MemoryMax=8G) — on the slice, not per scope, so concurrent gate runs
//     share ONE budget and a stacked retry cannot re-create the global OOM
//     (audit W3). Measured 2026-08-02: a green full suite (6,975 tests)
//     peaks at 684M in the slice, so 8G is ~12x headroom — a breach means
//     runaway tests (the incident's 3.5G worker came from a broken tree),
//     and it costs a red gate, never the box;
//   - RuntimeMaxSec kills the WHOLE process group at the deadline — Node's
//     `timeout` option only SIGTERMs the npx wrapper and orphans the vitest
//     fork workers.
//
// The slice unit must exist on the host (daemon-reloaded); if it is missing,
// systemd-run fails fast with a stderr message that execFailureText surfaces
// — a visible FAIL, never a silent PASS.
export const GATE_SLICE = "jarvis-gate";
export const GATE_SCOPE_PROPERTIES = [
  `RuntimeMaxSec=${TIMEOUT_MS / 1000}`,
] as const;

/** systemd-run argv for one gate child. Pure so tests can pin the contract. */
export function buildGateScopeArgs(cmd: readonly string[]): string[] {
  return [
    "--scope",
    "--collect",
    "--quiet",
    `--slice=${GATE_SLICE}`,
    ...GATE_SCOPE_PROPERTIES.flatMap((p) => ["--property", p]),
    "--",
    ...cmd,
  ];
}

// The scope's RuntimeMaxSec is the real deadline (cgroup-wide kill); Node's
// timeout is only a backstop for a hung systemd-run itself, so it gets slack.
const EXEC_TIMEOUT_MS = TIMEOUT_MS + 30_000;

/** Error shape promisify(execFile) rejects with. Streams are `""`, never
 * undefined, so `??` chains silently swallow them — combine instead. */
export interface ExecFailure {
  code?: string | number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  message?: string;
}

/** Both streams joined — tsc writes diagnostics to STDOUT, vitest writes its
 * failed-test block to STDERR, and systemd-run's own failures (bad property,
 * dbus refusal) are stderr-only. Reading a single stream loses one of them
 * (audit C1/C2 2026-08-02: every tsc FAIL had reported an empty message). */
export function execFailureText(e: ExecFailure): string {
  return (
    [e.stdout, e.stderr].filter(Boolean).join("\n") ||
    e.message ||
    "(no output)"
  );
}

/**
 * Classify a failed vitest child into the gate's `tests` result string.
 * Pure and exported so the kill/maxbuffer/parse branches are testable
 * (audit W4 2026-08-02 — previously only the argv builder was pinned).
 */
export function describeTestRunFailure(e: ExecFailure): string {
  // ETIMEDOUT + SIGTERM = Node's own timeout. SIGKILL = external kill
  // (OOM-killer, resource cap) — also a "killed before finishing" signal,
  // so report it as timeout rather than parsing partial stdout as failures.
  // systemd-run --scope EXECS the command (measured, audit W1 2026-08-02),
  // so a RuntimeMaxSec or cgroup-OOM kill reaches Node as a plain signal —
  // no numeric exit-code translation happens.
  const timedOut =
    e.code === "ETIMEDOUT" || e.signal === "SIGTERM" || e.signal === "SIGKILL";
  if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return `KILLED: vitest output exceeded maxBuffer (${EXEC_MAX_BUFFER / (1024 * 1024)} MiB) — a huge failure dump usually means many tests failed. Run a scoped vitest on the touched files to see the real failures.`;
  }
  if (timedOut) {
    return `TIMEOUT/KILLED (code=${e.code ?? "?"} signal=${e.signal ?? "?"}): vitest died before finishing (scope limits: ${TIMEOUT_MS / 1000}s, shared MemoryMax on jarvis-gate.slice). Re-run a scoped vitest on the touched files; if those pass, the gate was killed by load or the memory cap.`;
  }
  const msg = execFailureText(e);
  const summaryMatch = msg.match(
    /Tests\s+(\d+)\s+failed(?:\s+\|\s+(\d+)\s+passed)?/,
  );
  // Name the failures (up to 10) — a bare count forced blind re-debugging
  // on 2026-07-13 ("17 failed" with no way to know which; the load-flake
  // vs real-failure call needed the names).
  const failedNames = [...msg.matchAll(/^\s*(?:FAIL|×|✗)\s+(.+)$/gm)]
    .map((m) => m[1].trim())
    .slice(0, 10);
  const namesSuffix = failedNames.length
    ? ` — failing: ${failedNames.join("; ")}`
    : "";
  return summaryMatch
    ? `FAIL: ${summaryMatch[1]} failed, ${summaryMatch[2] ?? "?"} passed${namesSuffix}`
    : `FAIL: ${msg.slice(0, 500)}`;
}

// action=test caches its result so action=pr can skip re-running the gate
// when nothing has changed since. The gate's related run can still take
// minutes (a hub file selects most of the suite), which can exceed the
// caller's per-query budget.
const TEST_CACHE_FILE = join(MC_DIR, ".git", "jarvis-test-cache.json");
export const TEST_CACHE_TTL_MS = 15 * 60 * 1000;

export interface TestCacheEntry {
  branch: string;
  head_sha: string;
  dirty_hash: string;
  tested_at_ms: number;
  typecheck: string;
  tests: string;
  ready_for_pr: boolean;
}

export interface WorkingTreeState {
  branch: string;
  head_sha: string;
  dirty_hash: string;
  now_ms: number;
}

// Async on purpose: execFileSync blocks mission-control's event loop for the
// whole child (`push` is network-bound, seconds) — a 6.05 s block fired
// MCEventLoopBlock (> 5 s max lag) on 2026-10-26.
// Unlike execFileSync, execFile leaves the child's stdin open: a child that
// reads it (a git hook, a gh prompt) would hang to the timeout. Every
// git/gh child here closes stdin before the await so it fails fast.
async function run(
  args: string[],
  opts?: { timeout?: number },
): Promise<string> {
  const p = execFileAsync("git", args, {
    cwd: MC_DIR,
    timeout: opts?.timeout ?? GIT_TIMEOUT_MS,
    encoding: "utf-8",
    env: gitEnv(args),
  });
  p.child.stdin?.end();
  return (await p).stdout.trim();
}

/** git subcommands that talk to the remote. */
const GIT_NETWORK_VERBS = new Set(["fetch", "push", "pull", "ls-remote"]);

/**
 * Env of a git child (base allow-list, queue 3h). A child that talks to
 * GitHub runs under the agent's own account (src/lib/github-authority.ts);
 * nothing falls back to a login stored on the host, so without the agent's
 * token it is refused (thrown) before it spawns. A local child carries the
 * agent's commit identity (author AND committer) and no token.
 */
function gitEnv(args: string[]): Record<string, string> {
  if (!GIT_NETWORK_VERBS.has(args[0])) {
    return buildChildEnv(agentCommitIdentityEnv());
  }
  const github = githubAuthority();
  if ("refusal" in github) throw new Error(github.refusal);
  return github.env;
}

/** An error's message with the agent's token masked. */
function safeMsg(err: unknown): string {
  return redactAgentToken(err instanceof Error ? err.message : String(err));
}

/** GitHub's "no write access" wording in a child's stderr, as one sentence. */
function accessRefusal(err: unknown): string | null {
  return githubAccessRefusal(
    (err as { stderr?: string } | null)?.stderr,
    "the mission-control repository",
  );
}

async function currentBranch(): Promise<string> {
  try {
    return await run(["branch", "--show-current"]);
  } catch {
    return "HEAD";
  }
}

/**
 * Pure hash over the inputs that describe a working tree's state.
 * `git diff` does NOT include untracked-file content, so we hash untracked
 * files separately — otherwise an untracked file edited in-place would be
 * invisible to the cache key. Exported for unit testing.
 */
export function computeDirtyHash(inputs: {
  porcelain: string;
  diffUnstaged: string;
  diffStaged: string;
  untracked: Array<{ path: string; bytes: Buffer }>;
}): string {
  const hasher = createHash("sha256");
  hasher.update(inputs.porcelain);
  hasher.update("\0");
  hasher.update(inputs.diffUnstaged);
  hasher.update("\0");
  hasher.update(inputs.diffStaged);
  hasher.update("\0");
  // Sort by path so directory-listing order doesn't perturb the hash.
  const sorted = [...inputs.untracked].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
  for (const { path, bytes } of sorted) {
    hasher.update(path);
    hasher.update("\0");
    hasher.update(bytes);
    hasher.update("\0");
  }
  return hasher.digest("hex").slice(0, 16);
}

async function readUntrackedContents(): Promise<
  Array<{ path: string; bytes: Buffer }>
> {
  const list = (await run(["ls-files", "--others", "--exclude-standard"]))
    .split("\n")
    .filter(Boolean);
  const out: Array<{ path: string; bytes: Buffer }> = [];
  for (const path of list) {
    try {
      out.push({ path, bytes: readFileSync(join(MC_DIR, path)) });
    } catch {
      // File may have vanished between `ls-files` and read — include the
      // path with empty bytes so absence is still part of the signature.
      out.push({ path, bytes: Buffer.alloc(0) });
    }
  }
  return out;
}

async function computeWorkingTreeState(): Promise<Omit<
  WorkingTreeState,
  "now_ms"
> | null> {
  try {
    const branch = await currentBranch();
    const head_sha = await run(["rev-parse", "HEAD"]);
    const porcelain = await run(["status", "--porcelain"]);
    const diffUnstaged = await run(["diff"]);
    const diffStaged = await run(["diff", "--staged"]);
    const untracked = await readUntrackedContents();
    const dirty_hash = computeDirtyHash({
      porcelain,
      diffUnstaged,
      diffStaged,
      untracked,
    });
    return { branch, head_sha, dirty_hash };
  } catch {
    return null;
  }
}

/**
 * Pure check: did the working tree change between two snapshots taken
 * around the test run? If so, tests ran on code different from what
 * ended up on disk and the result must not be trusted. Null snapshots
 * mean we couldn't measure — treat as mutated, the safe default.
 * Exported for unit testing.
 */
export function detectRunMutation(
  pre: Omit<WorkingTreeState, "now_ms"> | null,
  post: Omit<WorkingTreeState, "now_ms"> | null,
): boolean {
  if (!pre || !post) return true;
  if (pre.branch !== post.branch) return true;
  if (pre.head_sha !== post.head_sha) return true;
  if (pre.dirty_hash !== post.dirty_hash) return true;
  return false;
}

function readTestCache(): TestCacheEntry | null {
  try {
    return JSON.parse(readFileSync(TEST_CACHE_FILE, "utf-8")) as TestCacheEntry;
  } catch {
    return null;
  }
}

function writeTestCache(entry: TestCacheEntry): void {
  try {
    writeFileSync(TEST_CACHE_FILE, JSON.stringify(entry, null, 2));
  } catch {
    // Best-effort cache write; never fail the action because of cache IO.
  }
}

/**
 * Pure check: is this cache entry still trustworthy for the current state?
 * Exported for unit testing — real callers go through getFreshPassingCache.
 */
export function isCacheFresh(
  cache: TestCacheEntry | null,
  state: WorkingTreeState,
): boolean {
  if (!cache) return false;
  if (!cache.ready_for_pr) return false;
  if (cache.branch !== state.branch) return false;
  if (state.now_ms - cache.tested_at_ms > TEST_CACHE_TTL_MS) return false;
  if (cache.head_sha !== state.head_sha) return false;
  if (cache.dirty_hash !== state.dirty_hash) return false;
  return true;
}

async function getFreshPassingCache(
  branch: string,
): Promise<TestCacheEntry | null> {
  const wt = await computeWorkingTreeState();
  if (!wt || wt.branch !== branch) return null;
  const cache = readTestCache();
  return isCacheFresh(cache, { ...wt, now_ms: Date.now() }) ? cache : null;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** @internal exported for tests — `git` runs in MC_DIR in production. */
export async function actionBranch(
  type: string,
  slug: string,
  git: (args: string[]) => string | Promise<string> = run,
): Promise<string> {
  const branchName = `jarvis/${type}/${slug}`;
  if (!["feat", "fix", "refactor"].includes(type)) {
    return JSON.stringify({
      error: `Invalid type "${type}". Use: feat, fix, refactor`,
    });
  }
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
    return JSON.stringify({
      error: `Invalid slug "${slug}". Use lowercase alphanumeric + hyphens.`,
    });
  }

  const failure = (what: string, err: unknown) =>
    JSON.stringify({ error: `${what}: ${safeMsg(err)}` });

  // A new branch is cut from a FRESH origin/main — never from local `main`,
  // which this linked worktree can't check out (the primary holds it). The
  // old `checkout main && pull` always threw here and the catch swallowed it,
  // so every new branch stacked on whatever HEAD was: PRs #33/#37
  // (2026-09-24) shipped stale commits from earlier jarvis/* branches.
  // Every git failure below is returned, never swallowed.
  let dirty: string;
  try {
    dirty = await git(["status", "--porcelain"]);
  } catch (err) {
    return failure("git status failed", err);
  }
  if (dirty) {
    // `pr` stages every changed file, so leftovers would ride into the new PR.
    return JSON.stringify({
      error:
        `Uncommitted changes in ${MC_DIR} would carry over into ${branchName}. ` +
        `Finish them on their own branch (jarvis_dev action="pr") or discard them first.`,
      changed: dirty.split("\n").slice(0, 20),
    });
  }

  try {
    await git(["fetch", "origin", "main"]);
  } catch (err) {
    return failure(
      "git fetch origin main failed — not branching from a stale base",
      err,
    );
  }

  let exists = true;
  try {
    await git([
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${branchName}`,
    ]);
  } catch {
    exists = false;
  }
  try {
    if (exists) await git(["checkout", branchName]);
    else
      await git(["checkout", "--no-track", "-b", branchName, "origin/main"]);
  } catch (err) {
    return failure(
      `Failed to ${exists ? "check out" : "create"} ${branchName}`,
      err,
    );
  }

  // A resumed branch keeps its old base — if it was cut from a stale HEAD or
  // already merged, those commits re-ship in the next PR. Show them.
  let resumed: { commits_not_on_origin_main: string[]; note: string } | null =
    null;
  if (exists) {
    try {
      const log = await git(["log", "--format=%h %s", "origin/main..HEAD"]);
      resumed = {
        commits_not_on_origin_main: log ? log.split("\n").slice(0, 20) : [],
        note: "Every commit listed here ships in this branch's PR. If any is not this task's work, start a new branch with a different slug.",
      };
    } catch (err) {
      return failure("git log origin/main..HEAD failed", err);
    }
  }

  return JSON.stringify({
    success: true,
    branch: branchName,
    base: exists ? "existing branch (resumed)" : "origin/main",
    ...resumed,
    cwd: MC_DIR,
    next_steps: [
      `Use file_edit/file_write to make changes in ${MC_DIR}/`,
      `Use shell_exec to run builds/tests in ${MC_DIR}/`,
      'When done: jarvis_dev action="test" to verify',
      'Then: jarvis_dev action="pr" to open a pull request',
    ],
  });
}

/** A gate `tests` result that lets a PR through: green, or skipped by
 * ruling 4 (no changed source files / over the cap — typecheck only). */
function testsGreen(tests: string): boolean {
  return tests.startsWith("PASS") || tests.startsWith("SKIPPED");
}

async function actionTest(): Promise<string> {
  // Same one-at-a-time lock as jarvis_test_run (ruling 4).
  // actionPr reaches the gate only through here and holds no lock itself.
  // The branch is read AFTER the lock is taken (queue 4ao (g)), so the
  // reported branch and the cache key (preState.branch) describe one tree.
  const run = await withSuiteRunLock(async () => {
    const branch = await currentBranch();
    if (!JARVIS_BRANCH_RE.test(branch)) {
      return JSON.stringify({
        error: `Not on a jarvis/* branch (current: "${branch}"). Create one first with action="branch".`,
      });
    }
    return runTestGate(branch);
  });
  return (
    run ??
    JSON.stringify({
      branch: await currentBranch(),
      typecheck: "NOT RUN",
      tests: `FAIL: ${SUITE_RUN_BUSY}`,
      ready_for_pr: false,
    })
  );
}

async function runTestGate(branch: string): Promise<string> {
  const results: { typecheck: string; tests: string } = {
    typecheck: "pending",
    tests: "pending",
  };

  // Snapshot the working tree BEFORE tests run so we can detect any
  // concurrent mutation (another turn's file_write, a background process,
  // etc.) and refuse to cache a result bound to code that's no longer
  // on disk.
  const preState = await computeWorkingTreeState();

  // Typecheck
  try {
    const tsc = execFileAsync(
      "systemd-run",
      buildGateScopeArgs(["npx", "tsc", "--noEmit"]),
      {
        cwd: MC_DIR,
        timeout: EXEC_TIMEOUT_MS,
        encoding: "utf-8",
        maxBuffer: EXEC_MAX_BUFFER,
        // systemd-run --scope execs the command with this env: the base
        // allow-list, never the service env (queue 3h).
        env: buildChildEnv(),
      },
    );
    // Closed like every other child here (queue 4ao (h)): a gate child that
    // reads stdin fails fast instead of waiting to RuntimeMaxSec.
    tsc.child.stdin?.end();
    await tsc;
    results.typecheck = "PASS";
  } catch (err) {
    // tsc writes ALL diagnostics to stdout (audit C2 2026-08-02 — the old
    // stderr-only read reported `FAIL: ` with zero text on every failure).
    const msg =
      err instanceof Error ? execFailureText(err as ExecFailure) : String(err);
    results.typecheck = `FAIL: ${msg.slice(0, 500)}`;
  }

  // Tests related to the changed files only (operator ruling 4) — the full
  // suite runs in CI (action=pr commits with --no-verify: no pre-commit hook).
  const scope = await resolveTestScope(MC_DIR, undefined, FULL_SUITE_CI);
  if (scope.kind === "skip") {
    results.tests = `SKIPPED (${scope.reason})`;
  } else if (scope.kind === "error") {
    results.tests = `FAIL: ${scope.reason}`;
  } else {
    try {
      const related = execFileAsync(
        "systemd-run",
        buildGateScopeArgs(relatedTestArgv(scope.files)),
        {
          cwd: MC_DIR,
          timeout: EXEC_TIMEOUT_MS,
          encoding: "utf-8",
          maxBuffer: EXEC_MAX_BUFFER,
          env: buildChildEnv(),
        },
      );
      related.child.stdin?.end();
      const { stdout } = await related;
      const summaryMatch = stdout.match(/Tests\s+(\d+)\s+passed/);
      results.tests = `PASS (${summaryMatch ? `${summaryMatch[1]} tests; ` : ""}${relatedScopeSummary(scope, stdout)})`;
    } catch (err) {
      // Distinguish timeout (ETIMEDOUT or signal=SIGTERM) from test-failure.
      // A timed-out vitest has partial stdout that can match the "N failed" regex
      // even when the ONLY failure was the kill signal — don't trust that as a
      // real failure count.
      results.tests = `${describeTestRunFailure(err as ExecFailure)} [${relatedScopeSummary(scope)}]`;
    }
  }

  // Re-snapshot AFTER tests ran. If the working tree changed during the
  // suite, `tests: PASS` describes code that is no longer on disk — we
  // must not cache a green result for a state that wasn't actually tested.
  const postState = await computeWorkingTreeState();
  const mutatedDuringRun = detectRunMutation(preState, postState);
  if (mutatedDuringRun && testsGreen(results.tests)) {
    results.tests =
      "STALE: working tree changed during test run — tested code differs from current disk state. Re-run action=test.";
  }

  const ready_for_pr =
    !mutatedDuringRun &&
    results.typecheck === "PASS" &&
    testsGreen(results.tests);

  // Cache the result so action=pr can skip re-running the suite if nothing
  // has changed. Both pass and fail are cached; only passing entries are
  // honored by getFreshPassingCache. Key the cache on `preState` — the
  // state the tests actually ran on — so cache lookup at action=pr time
  // matches only if the tree is still what was tested.
  if (preState) {
    writeTestCache({
      branch: preState.branch,
      head_sha: preState.head_sha,
      dirty_hash: preState.dirty_hash,
      tested_at_ms: Date.now(),
      typecheck: results.typecheck,
      tests: results.tests,
      ready_for_pr,
    });
  }

  // head_sha + dirty_hash of the tested tree let action=pr re-check under
  // the worktree lock that nothing moved since (qa R1 W3).
  return JSON.stringify({
    branch,
    ...results,
    ready_for_pr,
    ...(preState && {
      head_sha: preState.head_sha,
      dirty_hash: preState.dirty_hash,
    }),
  });
}

/** Every untracked FILE is listed (not a collapsed "dir/"), so the
 * SENSITIVE filter sees `newdir/.env` instead of staging it via `newdir/`.
 * @internal exported for tests */
export const PR_STATUS_ARGS = [
  "status",
  "--porcelain",
  "-z",
  "--untracked-files=all",
];

/** Paths are literal (no globs, no "-name" read as an option).
 * @internal exported for tests */
export function prAddArgs(paths: string[]): string[] {
  return ["--literal-pathspecs", "add", "--", ...paths];
}

/**
 * Paths to stage from `git status --porcelain -z` output. Each entry is
 * "XY <path>"; a rename/copy (X or Y = R|C) is followed by its ORIGINAL path
 * as a separate entry. An index rename/copy (X) or a worktree copy already
 * accounts for it — skipped. A worktree rename (Y = R, intent-to-add) leaves
 * it as a worktree-only deletion — staged too, or the commit keeps the old
 * file. The old parser sliced trimmed text: the first entry " M src/x.ts"
 * lost its leading space and became "rc/x.ts".
 * @internal exported for tests
 */
export function changedPathsFromPorcelainZ(out: string): string[] {
  const entries = out.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if ("RC".includes(entry[0]) || entry[1] === "C") i++;
    else if (entry[1] === "R") paths.push(entries[++i]);
  }
  return paths;
}

async function actionPr(title: string, body: string): Promise<string> {
  const branch = await currentBranch();
  console.log(`[jarvis_dev] action=pr branch=${branch} title="${title}"`);
  if (!JARVIS_BRANCH_RE.test(branch)) {
    console.log(
      `[jarvis_dev] action=pr REJECTED — not on jarvis/* branch (current: "${branch}")`,
    );
    return JSON.stringify({
      error: `Not on a jarvis/* branch (current: "${branch}"). Create one first.`,
    });
  }

  // Trust a fresh green action=test cache if branch + HEAD + working tree
  // all match, so action=pr doesn't re-spend the caller's budget on a gate
  // that was just run. Cache-miss path runs tests inline as before.
  const cached = await getFreshPassingCache(branch);
  const testResult: TestedResult & {
    typecheck: string;
    ready_for_pr: boolean;
  } = cached
    ? {
        typecheck: cached.typecheck,
        tests: `${cached.tests} (cached ${Math.round((Date.now() - cached.tested_at_ms) / 1000)}s ago)`,
        ready_for_pr: true,
        branch: cached.branch,
        head_sha: cached.head_sha,
        dirty_hash: cached.dirty_hash,
      }
    : JSON.parse(await actionTest());
  console.log(
    `[jarvis_dev] action=pr tests: ${testResult.ready_for_pr ? "PASS" : "FAIL"} (${cached ? "cached" : "fresh run"})`,
  );
  if (!testResult.ready_for_pr) {
    console.log(
      `[jarvis_dev] action=pr ABORTED — tests not ready_for_pr: typecheck=${testResult.typecheck} tests=${testResult.tests}`,
    );
    return JSON.stringify({
      error: "Tests must pass before opening a PR.",
      typecheck: testResult.typecheck,
      tests: testResult.tests,
    });
  }

  // Stage → commit → push → PR under the worktree's cwd lock (queue 4ao
  // (f)), shared with git_* on the same cwd. The gate above stays outside it:
  // it can run 330 s and only reads the tree (mutation is detected).
  return withCwdLock(MC_DIR, () =>
    commitPushOpenPr(branch, title, body, testResult),
  );
}

/** The gate result plus the tree it tested (absent when the gate never ran). */
interface TestedResult {
  tests: string;
  branch?: string;
  head_sha?: string;
  dirty_hash?: string;
}

async function commitPushOpenPr(
  branch: string,
  title: string,
  body: string,
  testResult: TestedResult,
): Promise<string> {
  // The gate ran outside this lock, so re-check under it that the tree is
  // still the one that was tested (qa R1 W3): a commit or edit that landed
  // in between would otherwise ship untested.
  const { head_sha, dirty_hash } = testResult;
  const nowState = await computeWorkingTreeState();
  if (
    !head_sha ||
    !dirty_hash ||
    detectRunMutation(
      { branch: testResult.branch ?? branch, head_sha, dirty_hash },
      nowState,
    )
  ) {
    console.log(
      `[jarvis_dev] action=pr ABORTED — working tree changed since the tests ran on ${branch}`,
    );
    return JSON.stringify({
      error:
        'Working tree changed since the tests ran (HEAD or uncommitted changes differ) — nothing was committed. Re-run jarvis_dev action="test", then action="pr".',
    });
  }

  // The push and the pull request run under the agent's own account: without
  // its token nothing is committed, pushed or opened.
  const github = githubAuthority();
  if ("refusal" in github) {
    console.log(
      `[jarvis_dev] action=pr REFUSED — the agent's GitHub token is not configured; nothing was committed on ${branch}`,
    );
    return JSON.stringify({
      error: `${github.refusal} Nothing was committed.`,
    });
  }

  // Stage, commit, push — filter sensitive files
  // Sec8 round-1 fix: widened filter covers private-key filenames (id_rsa,
  // id_ed25519), auth dotfiles (.npmrc, .netrc, .gitconfig, .git-credentials,
  // .pgpass), cloud-credential convention files (.aws/credentials is already
  // caught by "credentials"), and PEM/PKCS key extensions.
  const SENSITIVE = [
    ".env",
    "credentials",
    "secret",
    ".key",
    ".pem",
    ".p12",
    ".pfx",
    ".crt",
    "token",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    ".npmrc",
    ".netrc",
    ".pgpass",
    ".gitconfig",
    ".git-credentials",
  ];
  try {
    // Get changed files, exclude sensitive ones
    // Not run(): its trim() eats the first entry's leading status space.
    const porcelainRun = execFileAsync("git", PR_STATUS_ARGS, {
      cwd: MC_DIR,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf-8",
      maxBuffer: EXEC_MAX_BUFFER,
      env: gitEnv(PR_STATUS_ARGS),
    });
    porcelainRun.child.stdin?.end();
    const { stdout: porcelain } = await porcelainRun;
    const changed = changedPathsFromPorcelainZ(porcelain).filter(
      (f) => !SENSITIVE.some((s) => f.toLowerCase().includes(s)),
    );
    if (changed.length === 0) {
      console.log(
        `[jarvis_dev] action=pr ABORTED — nothing to commit on ${branch} (or only sensitive files)`,
      );
      return JSON.stringify({
        error: "Nothing to commit (or only sensitive files changed).",
      });
    }
    console.log(
      `[jarvis_dev] action=pr staging ${changed.length} file(s): ${changed.slice(0, 5).join(", ")}${changed.length > 5 ? ` (+${changed.length - 5} more)` : ""}`,
    );
    await run(prAddArgs(changed));
    // --no-verify: the test gate for this commit already ran above (fresh
    // actionTest or trusted cache) — the pre-commit hook would run the FULL
    // suite inside GIT_TIMEOUT_MS (60s) and ETIMEDOUT every time (task
    // 7489/7491, 2026-07-13). CI on push/PR runs the full suite and gates.
    await run(["commit", "--no-verify", "-m", title]);
    console.log(`[jarvis_dev] action=pr committed on ${branch}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(`[jarvis_dev] action=pr COMMIT FAILED on ${branch}: ${msg}`);
    return JSON.stringify({
      error: `Commit failed: ${msg}`,
    });
  }

  // Protected files hold at the push too: the committed branch is checked
  // before anything is sent (this push is also what the PR below carries).
  const protectedRefusal = await mcProtectedPathsRefusal(MC_DIR);
  if (protectedRefusal) {
    console.log(
      `[jarvis_dev] action=pr REFUSED — ${branch} changes protected files or could not be checked`,
    );
    return JSON.stringify({ error: protectedRefusal });
  }

  try {
    await run(["push", "origin", branch]);
    console.log(`[jarvis_dev] action=pr pushed ${branch} to origin`);
  } catch (err) {
    const msg = safeMsg(err);
    console.log(`[jarvis_dev] action=pr PUSH FAILED on ${branch}: ${msg}`);
    const refusal = accessRefusal(err);
    return JSON.stringify({
      error: refusal ?? `Push failed: ${msg}`,
    });
  }

  // Create PR via gh CLI. Try with --label first; if the label doesn't
  // exist yet, retry without it so a missing repo label never blocks a
  // code-ready PR. (Run `gh label create jarvis-authored` once per repo.)
  const prBody = `${body}\n\n---\n🤖 Jarvis-authored PR\nBranch: \`${branch}\`\nTests: ${testResult.tests}`;
  const baseArgs = [
    "pr",
    "create",
    "--base",
    "main",
    "--head",
    branch,
    "--title",
    title,
    "--body",
    prBody,
  ];
  const createPr = async (args: string[]): Promise<string> => {
    const p = execFileAsync("gh", args, {
      cwd: MC_DIR,
      timeout: GIT_TIMEOUT_MS,
      encoding: "utf-8",
      // Base allow-list + the agent's own token (queue 3h); both attempts,
      // the label retry included.
      env: github.env,
    });
    p.child.stdin?.end();
    return (await p).stdout.trim();
  };

  let prUrl: string;
  let labelApplied = true;
  try {
    prUrl = await createPr([...baseArgs, "--label", "jarvis-authored"]);
    console.log(`[jarvis_dev] action=pr opened with label: ${prUrl}`);
  } catch (err) {
    const msg = safeMsg(err);
    const refusal = accessRefusal(err);
    const labelMissing = !refusal && /not found|could not add label/i.test(msg);
    if (!labelMissing) {
      console.log(
        `[jarvis_dev] action=pr GH-CREATE FAILED on ${branch}: ${msg}`,
      );
      return JSON.stringify({
        error:
          refusal ?? `PR creation failed (code is pushed to ${branch}): ${msg}`,
        branch,
        pushed: true,
      });
    }
    console.log(`[jarvis_dev] action=pr label missing, retrying without label`);
    try {
      prUrl = await createPr(baseArgs);
      labelApplied = false;
      console.log(`[jarvis_dev] action=pr opened without label: ${prUrl}`);
    } catch (err2) {
      const msg2 = safeMsg(err2);
      console.log(
        `[jarvis_dev] action=pr GH-CREATE FAILED (no label retry) on ${branch}: ${msg2}`,
      );
      return JSON.stringify({
        error:
          accessRefusal(err2) ??
          `PR creation failed (code is pushed to ${branch}): ${msg2}`,
        branch,
        pushed: true,
      });
    }
  }

  return JSON.stringify({
    success: true,
    pr_url: prUrl,
    branch,
    tests: testResult.tests,
    ...(labelApplied
      ? {}
      : {
          label_warning:
            "jarvis-authored label not found in repo; PR opened without label. Run: gh label create jarvis-authored",
        }),
  });
}

/** @internal exported for tests — `git` runs in MC_DIR in production. */
export async function actionStatus(): Promise<string> {
  const branch = await currentBranch();
  let status = "";
  let diff = "";
  try {
    status = await run(["status", "--porcelain"]);
    diff = await run(["diff", "--stat"]);
  } catch {
    // ignore
  }

  return JSON.stringify({
    branch,
    is_jarvis_branch: JARVIS_BRANCH_RE.test(branch),
    uncommitted_changes: status.split("\n").filter(Boolean).length,
    diff_summary: diff.slice(0, 500),
    cwd: MC_DIR,
  });
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const jarvisDevTool: Tool = {
  name: "jarvis_dev",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_dev",
      description: `Jarvis's self-improvement tool — create branches, run tests, and open PRs on your own codebase (mission-control).

DO NOT USE WHEN: the repo is not mission-control (shell_exec / file_edit) or the cause is unknown (jarvis_diagnose first).

USE WHEN:
- User asks you to fix a bug in your own code ("fix your scope regex")
- User asks for a new tool or feature
- Overnight tuning finds a regression
- Changing adapters, scope patterns or tool descriptions in unprotected files

WORKFLOW:
1. jarvis_dev action="branch" type="feat" slug="oilprice-adapter" → creates jarvis/feat/oilprice-adapter
2. Edit /root/claude/mission-control-jarvis/src/... via file_edit/file_write; protected files are operator-only, refused even on your branch
3. jarvis_dev action="test" → runs typecheck + tests of changed files only
4. jarvis_dev action="pr" title="feat: add OilPrice adapter" body="..." → commits, pushes, opens PR
5. User reviews and merges the PR

PERFORMANCE TIP:
action="pr" trusts a recent green action="test" result if branch + HEAD + working tree still match (15-min TTL). Run action="test" in its own turn first so action="pr" can skip the suite and fit within the per-query budget.

SAFETY:
- You can ONLY work on jarvis/* branches, NEVER on main
- Tests MUST pass before a PR can be opened
- User must merge the PR — you cannot self-merge
- Edit only your worktree mission-control-jarvis/, never the operator's checkout

AFTER USING: Report the branch name, action taken, and next step.`,
      parameters: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["branch", "test", "pr", "status"],
            description:
              '"branch" to create a new branch, "test" to run typecheck+tests, "pr" to open a pull request, "status" to check current state',
          },
          type: {
            type: "string",
            enum: ["feat", "fix", "refactor"],
            description:
              'Branch type (required for action="branch"): feat, fix, or refactor',
          },
          slug: {
            type: "string",
            description:
              'Branch slug (required for action="branch"): lowercase-with-hyphens, e.g. "oilprice-adapter"',
          },
          title: {
            type: "string",
            description:
              'PR title (required for action="pr"): e.g. "feat: add OilPrice intel adapter"',
          },
          body: {
            type: "string",
            description:
              'PR body/description (required for action="pr"): what changed and why',
          },
        },
        required: ["action"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const action = args.action as string;

    try {
      await ensureJarvisWorktree();
    } catch (err) {
      return JSON.stringify({
        error: `jarvis worktree bootstrap failed: ${err instanceof Error ? err.message : String(err)}`,
      });
    }

    switch (action) {
      case "branch":
        return withCwdLock(MC_DIR, () =>
          actionBranch(
            (args.type as string) ?? "",
            (args.slug as string) ?? "",
          ),
        );
      case "test":
        return actionTest();
      case "pr":
        return actionPr(
          (args.title as string) ?? "Jarvis improvement",
          (args.body as string) ?? "",
        );
      case "status":
        return withCwdLock(MC_DIR, () => actionStatus());
      default:
        return JSON.stringify({
          error: `Unknown action "${action}". Use: branch, test, pr, status`,
        });
    }
  },
};
