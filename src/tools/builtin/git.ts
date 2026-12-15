/**
 * Git/GitHub tools — enables Jarvis to commit, push, and create PRs.
 *
 * Operations run in the call's working directory (`DEFAULT_CWD` when none is given).
 * Uses async exec/execFile with timeouts. Refuses to stage sensitive files.
 */

import { exec, execFile, execFileSync } from "child_process";
import { resolve } from "path";
import { promisify } from "util";
import type { Tool } from "../types.js";
import { errMsg } from "../../lib/err-msg.js";
import { buildChildEnv } from "../../mcp/env-deny.js";
import {
  OWN_ACCOUNT_CREATE_REFUSAL,
  agentCommitIdentityEnv,
  githubAccessRefusal,
  githubAuthority,
  githubNoAccess,
  redactAgentToken,
} from "../../lib/github-authority.js";
import { realResolve, isOperatorConfigPath } from "./write-guard.js";
import { MC_WORKTREE_ROOT } from "./immutable-core.js";
import { repoRootOf, withCwdLock } from "./cwd-lock.js";
import { isMcRepository, mcProtectedPathsRefusal } from "./protected-push.js";

// Working directory when a call names none. Allowed: under ALLOWED_CWD_PREFIXES below
// (never the operator's config); mission-control only through Jarvis's worktree on jarvis/* branches.
const DEFAULT_CWD = "/root/claude/cuatro-flor";
const MC_DIR = "/root/claude/mission-control/";
// P1 fix (2026-07-12): Jarvis's mission-control git work happens in a
// DEDICATED linked worktree, never the primary checkout. On 07-12 his
// staging + branch checkouts on the shared tree contaminated two operator
// commits and flipped the branch under an active session. Git itself
// guarantees a branch can only be checked out in ONE worktree, so the
// split is structural, not advisory. The jarvis/* branch rule continues
// to apply inside the worktree.
export const JARVIS_MC_WORKTREE = MC_WORKTREE_ROOT;
// The /root/claude/ prefix matches a top-level repo and one under projects/
// alike. A single prefix cannot drift, which the
// old per-repo enumeration did: it silently blocked git_commit on every repo it forgot,
// reported to the caller as "no soporta este path".
// mission-control is inside this prefix, but checkMissionControlAccess below blocks its
// primary checkout and allows only Jarvis's worktree on jarvis/* branches.
// /tmp/ covers sandbox/throwaway clones.
const ALLOWED_CWD_PREFIXES = ["/root/claude/", "/tmp/"];
const SENSITIVE_PATTERNS = [
  ".env",
  "credentials",
  "secret",
  ".key",
  ".pem",
  "token",
];
const JARVIS_BRANCH_RE = /^jarvis\/(feat|fix|refactor)\/.+$/;
/** git_push `remote`: a plain GitHub HTTPS URL — no credentials, port, or path beyond owner/repo. */
const GITHUB_HTTPS_REMOTE_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/;
/** owner/repo of a GitHub remote URL (dots allowed: "example.org"), anchored at the URL end. */
const GITHUB_SLUG_RE =
  /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

// GitHub identity: every child that talks to GitHub runs under the agent's
// own account (src/lib/github-authority.ts) on every branch and repository;
// nothing falls back to a login stored on the host. Local children carry the
// agent's commit identity, so its commits name it as author and committer.

/**
 * Get the current git branch for a directory.
 * Returns the branch name or "HEAD" if detached.
 */
export function getCurrentBranch(cwd: string): string {
  // Stays sync on purpose: an ms-scale local read whose caller
  // (checkMissionControlAccess) is a sync guard.
  try {
    return execFileSync("git", ["branch", "--show-current"], {
      cwd,
      timeout: 5000,
      encoding: "utf-8",
      env: buildChildEnv(),
    }).trim();
  } catch {
    return "HEAD";
  }
}

/**
 * Check if cwd is mission-control and enforce worktree + branch safety.
 * Returns true if allowed, throws if blocked.
 */
function checkMissionControlAccess(resolved: string): boolean {
  const withSlash = resolved.endsWith("/") ? resolved : resolved + "/";

  // Jarvis's dedicated worktree: allowed, subject to the jarvis/* branch
  // rule below. (Checked FIRST — it is not under MC_DIR.)
  if (withSlash.startsWith(JARVIS_MC_WORKTREE)) {
    const branch = getCurrentBranch(resolved);
    if (!JARVIS_BRANCH_RE.test(branch)) {
      throw new Error(
        `Git operations in the jarvis worktree blocked on branch "${branch}". ` +
          `Use jarvis_dev to create a jarvis/{feat|fix|refactor}/{slug} branch first.`,
      );
    }
    return true;
  }

  if (!withSlash.startsWith(MC_DIR)) return true; // not MC, allow

  // The PRIMARY mission-control checkout is operator territory — no git
  // operations here at all (P1, 2026-07-12). Read state via shell
  // `git status`/`log` if needed; do all work in the worktree.
  throw new Error(
    `Git operations on the primary mission-control checkout are blocked — ` +
      `it is shared with operator sessions. Work in ${JARVIS_MC_WORKTREE} ` +
      `(jarvis_dev manages it; create a jarvis/{feat|fix|refactor}/{slug} branch there).`,
  );
}

function resolveWorkDir(cwd?: string): string {
  if (!cwd) return DEFAULT_CWD;
  // realpath first so a symlink can't smuggle the cwd outside the allowed domain.
  const resolved = realResolve(cwd);
  // Deny-first: the operator's own config (.claude/, .mcp.json, umbrella CLAUDE.md)
  // sits under /root/claude/ but is never a valid git working dir for Jarvis.
  if (isOperatorConfigPath(resolved)) {
    throw new Error(
      `Git operations on operator config are blocked: ${resolved}.`,
    );
  }
  const withSlash = resolved.endsWith("/") ? resolved : resolved + "/";
  if (!ALLOWED_CWD_PREFIXES.some((p) => withSlash.startsWith(p))) {
    throw new Error(
      `Working directory must be under an allowed project path. Got: ${resolved}. Allowed: ${ALLOWED_CWD_PREFIXES.join(", ")}`,
    );
  }
  // Mission-control requires jarvis/* branch
  checkMissionControlAccess(resolved);
  return resolved;
}

// Async on purpose (2026-10-26): execFileSync/execSync blocked the event loop
// for the child's whole run — chat turns on git_commit/git_push held it 3.4-4 s
// and a slow push or `gh` call crosses the 5 s MCEventLoopBlock alert.
// Promisified children keep stdin open; it is closed right after spawn so a
// child that prompts (a hook, gh) fails fast instead of hanging to the timeout.
const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

/**
 * Per-cwd lock around a git tool's execute (queue 4ao (f)(ii)): a multi-step
 * sequence (fetch→rebase→push, add→commit) on one repository runs one at a
 * time; different repositories run in parallel. Keyed on the repository root
 * of the realpath (a subdirectory cwd shares its repo's lock, qa R1 W2),
 * without the branch guard — resolveWorkDir inside execute still refuses a
 * bad cwd.
 */
function lockedByCwd(
  execute: (args: Record<string, unknown>) => Promise<string>,
): (args: Record<string, unknown>) => Promise<string> {
  return async (args) => {
    const cwd = args.cwd as string | undefined;
    let key: string;
    try {
      key = await repoRootOf(cwd ? realResolve(cwd) : DEFAULT_CWD);
    } catch {
      key = String(cwd);
    }
    return withCwdLock(key, () => execute(args));
  };
}

/**
 * Env of a local git child: the base allow-list, never the service env (queue
 * 3h), plus the agent's commit identity (author AND committer of a commit or
 * rebase). It carries no GitHub token; GitHub children pass the env from
 * githubAuthority() instead.
 */
function localEnv(): Record<string, string> {
  return buildChildEnv(agentCommitIdentityEnv());
}

/** A bare hostname line (one token with dots, no spaces), as gh starts its status output. */
const BARE_HOST_RE = /^[^\s.]+(?:\.[^\s.]+)+$/;

/**
 * The git_push result when `gh auth status` fails: the token was rejected or
 * GitHub could not be reached, plus the program's reason line (token masked)
 * so the two can be told apart. gh opens with a bare host line and gives the
 * reason after it, so the first non-empty line that is not a bare hostname is
 * reported, else the first non-empty line.
 */
function authCheckFailure(err: unknown): string {
  const e = err as { stdout?: string; stderr?: string };
  const out = [e?.stdout, e?.stderr].filter(Boolean).join("\n") || errMsg(err);
  const lines = out.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = redactAgentToken(
    lines.find((l) => !BARE_HOST_RE.test(l)) ?? lines[0] ?? "",
  ).slice(0, 200);
  return `Could not verify the agent's token with GitHub (rejected, or GitHub unreachable), so nothing was pushed; the operator can check the agent's token.${first ? ` gh said: ${first}` : ""}`;
}

/** Safe exec: uses execFile with array args to prevent shell injection. */
async function runArgs(
  cmd: string,
  args: string[],
  timeout = 30_000,
  cwd?: string,
  env: Record<string, string> = localEnv(),
): Promise<string> {
  const p = execFileAsync(cmd, args, {
    cwd: resolveWorkDir(cwd),
    encoding: "utf-8" as const,
    timeout,
    env,
  });
  p.child.stdin?.end();
  const { stdout } = await p;
  return stdout.trim();
}

/** Shell exec for simple commands with no user input (safe). */
async function run(
  cmd: string,
  timeout = 30_000,
  cwd?: string,
  env: Record<string, string> = localEnv(),
): Promise<string> {
  const p = execAsync(cmd, {
    cwd: resolveWorkDir(cwd),
    encoding: "utf-8" as const,
    timeout,
    env,
  });
  p.child.stdin?.end();
  const { stdout } = await p;
  return stdout.trim();
}

export const gitStatusTool: Tool = {
  name: "git_status",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "git_status",
      description: `Show git working tree status (modified, staged, untracked files).

USE WHEN:
- Before committing, to see what changed
- To check if there are uncommitted changes
- After making code changes, to verify what was modified

DO NOT USE WHEN:
- You want the changed lines themselves: this tool shows the branch and which files changed, not their lines — use git_diff when it is among your tools (it leaves out untracked files).
- You want the commit history, or whether the branch is behind its remote: this tool runs no log and no fetch.
- The folder is outside /root/claude/ and /tmp/, or is the primary mission-control checkout: this tool refuses it; in the agent's own mission-control worktree it runs only on a jarvis/feat/..., jarvis/fix/... or jarvis/refactor/... branch.

Returns short-format status (M=modified, A=added, D=deleted, ??=untracked).`,
      parameters: {
        type: "object",
        properties: {
          cwd: {
            type: "string",
            description:
              "Project directory (default: the agent's default project folder). Set to the repo you're working on.",
          },
        },
      },
    },
  },

  execute: lockedByCwd(async (args) => {
    try {
      const cwd = args.cwd as string | undefined;
      const status = await run("git status --short", 30_000, cwd);
      const branch = await run("git branch --show-current", 30_000, cwd);
      if (!status) return `On branch ${branch}. Working tree clean.`;
      return `Branch: ${branch}\n\n${status}`;
    } catch (err) {
      return JSON.stringify({ error: errMsg(err) });
    }
  }),
};

export const gitDiffTool: Tool = {
  name: "git_diff",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "git_diff",
      description: `Show git diff of current changes.

USE WHEN:
- To review what changed before committing
- To understand the scope of modifications

DO NOT USE WHEN:
- You want to compare two commits or branches: this tool takes no commit or branch; it compares the working tree with the index, or with staged=true the index with the last commit.
- You want files that were never added: an untracked file does not appear in this diff.
- You want a large change in one piece: the output stops at 5000 characters — pass file to see one path at a time.

Returns unified diff. Use staged=true to see staged changes.`,
      parameters: {
        type: "object",
        properties: {
          staged: {
            type: "boolean",
            description:
              "Show staged changes only (default: false, shows unstaged)",
          },
          file: {
            type: "string",
            description: "Limit diff to a specific file path (optional)",
          },
          cwd: {
            type: "string",
            description:
              "Project directory (default: the agent's default project folder)",
          },
        },
      },
    },
  },

  execute: lockedByCwd(async (args) => {
    try {
      const cwd = args.cwd as string | undefined;
      const diffArgs = ["diff"];
      if (args.staged) diffArgs.push("--cached");
      if (args.file) diffArgs.push("--", args.file as string);
      const diff = await runArgs("git", diffArgs, 15_000, cwd);
      if (!diff) return "No changes.";
      return diff.length > 5000
        ? diff.slice(0, 5000) + "\n... (truncated)"
        : diff;
    } catch (err) {
      return JSON.stringify({ error: errMsg(err) });
    }
  }),
};

export const gitCommitTool: Tool = {
  name: "git_commit",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "git_commit",
      description: `Stage files and create a git commit.

USE WHEN:
- After making and verifying code changes (typecheck + tests pass)
- To save work before moving to the next task

DO NOT USE WHEN:
- Tests are failing (fix first, then commit)
- Changes include .env or credential files (will be blocked)

Always write a descriptive commit message that explains WHY, not just WHAT.
CRITICAL: cwd MUST be set to the project directory you wrote files to. Do NOT omit it.

AFTER COMMIT: Report the commit hash, branch, files committed, and commit message.`,
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: { type: "string" },
            description:
              'File paths to stage (relative to project root). Use ["."] to stage all.',
          },
          message: {
            type: "string",
            description:
              "Commit message. Be descriptive — explain the purpose of the change.",
          },
          cwd: {
            type: "string",
            description:
              "Project directory (default: the agent's default project folder). MUST match the repo you wrote files to.",
          },
        },
        required: ["files", "message", "cwd"],
      },
    },
  },

  execute: lockedByCwd(async (args) => {
    try {
      const files = args.files as string[];
      const message = args.message as string;
      const cwd = args.cwd as string | undefined;

      if (!files?.length)
        return JSON.stringify({ error: "files array is required." });
      if (!message)
        return JSON.stringify({ error: "commit message is required." });

      // Block sensitive files
      for (const f of files) {
        const lower = f.toLowerCase();
        if (SENSITIVE_PATTERNS.some((p) => lower.includes(p))) {
          return JSON.stringify({
            error: `Refused to stage potentially sensitive file: ${f}`,
          });
        }
      }

      // Stage files (execFile — no shell injection from file paths)
      await runArgs("git", ["add", ...files], 30_000, cwd);

      // Check there's something to commit
      const staged = await run("git diff --cached --stat", 30_000, cwd);
      if (!staged)
        return "Nothing staged to commit. Did you specify the right files?";

      // --no-verify on jarvis/* branches: the pre-commit hook runs the full
      // vitest suite (~3-5 min) but this tool's timeout is 30s, so a hooked
      // commit can NEVER succeed from here (task 7489 burned its 55-turn
      // budget fighting exactly this). CI on push/PR is the enforced gate.
      // Gated on the branch alone — the hook-timeout problem is a function of
      // branch+hook, not of the push identity token.
      // Author and committer are the agent on every branch (localEnv).
      const commitArgs = ["commit", "-m", message];
      const branch = getCurrentBranch(cwd ?? DEFAULT_CWD);
      if (JARVIS_BRANCH_RE.test(branch)) commitArgs.push("--no-verify");
      const result = await runArgs("git", commitArgs, 30_000, cwd);
      return result;
    } catch (err) {
      return JSON.stringify({ error: errMsg(err) });
    }
  }),
};

export const gitPushTool: Tool = {
  name: "git_push",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "git_push",
      description: `Push commits to GitHub remote.

USE WHEN:
- After committing changes that should be shared
- After creating a PR branch

Verifies GitHub auth before pushing. Pushes current branch to origin.
If the repo has NO \`origin\` yet: for a NEW project run gh_repo_create with \`cwd\` first
(it creates the GitHub repo AND wires origin); for a repo that already exists on GitHub
pass \`remote\`.

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- Your changes are not committed yet: this tool does not commit them and pushes only commits — use git_commit first.
- You want another branch, another remote or a forced push: this tool pushes the checked-out branch to origin, without force; it renames a local master branch to main and may first rebase onto origin's copy of the branch.
- The branch is main of mission-control, or a mission-control branch changes protected files: where the guard recognises the repository, this tool refuses and pushes nothing.
- You want a pull request: this tool opens none — use gh_create_pr.

AFTER PUSH: Report the branch name and the tool's result.`,
      parameters: {
        type: "object",
        properties: {
          cwd: {
            type: "string",
            description:
              "Project directory (default: the agent's default project folder). MUST match the repo you committed to.",
          },
          remote: {
            type: "string",
            description:
              "GitHub HTTPS URL to configure as `origin` when the repo has none yet (https://github.com/<owner>/<repo>.git). Only for a repo that already exists on GitHub but was never linked locally — a NEW project gets its remote from gh_repo_create(cwd). Ignored when origin exists.",
          },
        },
      },
    },
  },

  execute: lockedByCwd(async (args) => {
    try {
      const cwd = args.cwd as string | undefined;
      // Path guard FIRST so a blocked/invalid cwd surfaces its real reason
      // instead of being swallowed by the "no origin" catch below (qa #3).
      const workDir = resolveWorkDir(cwd);

      // Every GitHub child below (auth check, repo check, fetch, push) runs
      // under the agent's own account; without its token nothing is sent.
      const github = githubAuthority();
      if ("refusal" in github) return JSON.stringify({ error: github.refusal });
      const githubEnv = github.env;

      // Verify auth. A failure here is either a rejected token or GitHub
      // being unreachable; the program's first output line tells which.
      try {
        await run("gh auth status 2>&1", 30_000, undefined, githubEnv);
      } catch (authErr) {
        return JSON.stringify({ error: authCheckFailure(authErr) });
      }

      // Read origin. When that fails, `remote` must be given and be a plain GitHub
      // HTTPS URL (else the call is refused); it is kept as the pending origin, and
      // the `git remote add` for it comes further below, after the repository check.
      let remote: string;
      let pendingRemote: string | undefined;
      try {
        remote = (
          await run("git remote get-url origin 2>&1", 30_000, cwd)
        ).trim();
      } catch {
        const remoteArg = args.remote as string | undefined;
        if (!remoteArg) {
          return JSON.stringify({
            error:
              "No remote 'origin' configured. New project: call gh_repo_create with cwd=<this repo> (creates the GitHub repo AND wires origin). Repo already on GitHub: retry git_push with remote=https://github.com/<owner>/<repo>.git.",
          });
        }
        if (!GITHUB_HTTPS_REMOTE_RE.test(remoteArg)) {
          return JSON.stringify({
            error: `remote must be a plain GitHub HTTPS URL (https://github.com/<owner>/<repo>[.git], no credentials). Got: ${remoteArg}`,
          });
        }
        remote = pendingRemote = remoteArg;
      }
      // Full owner/repo (dots allowed: "example.org"), anchored at the URL end so
      // nothing but [A-Za-z0-9_.-] ever reaches the gh shell string (qa #2/#8).
      const slug = remote.includes("github.com")
        ? remote.match(GITHUB_SLUG_RE)?.[1]
        : undefined;
      if (slug) {
        try {
          await run(
            `gh repo view ${slug} --json name 2>&1`,
            30_000,
            undefined,
            githubEnv,
          );
        } catch {
          return JSON.stringify({
            error: `The agent's GitHub account has no access to ${slug} (the operator can invite the account to it), or that repository does not exist; nothing was pushed.`,
          });
        }
      }
      // Only after the GitHub repo is confirmed to exist — never leave a dangling origin.
      if (pendingRemote) {
        await runArgs(
          "git",
          ["remote", "add", "origin", pendingRemote],
          15_000,
          cwd,
        );
      }

      // Ensure branch is named 'main' (git init defaults to 'master')
      let branch = await run("git branch --show-current", 30_000, cwd);
      if (!branch) {
        return JSON.stringify({
          error: "detached HEAD state. Checkout a branch before pushing.",
        });
      }
      if (branch === "master") {
        await run("git branch -M main", 30_000, cwd);
        branch = "main";
      }

      // Safety: block pushing main of mission-control — only jarvis/* branches
      // allowed — from any clone of this project, not only the checkout roots.
      if (branch === "main") {
        let ours: boolean;
        try {
          ours =
            resolve(cwd ?? DEFAULT_CWD).startsWith(
              "/root/claude/mission-control",
            ) || (await isMcRepository(workDir));
        } catch (err) {
          return JSON.stringify({
            error: `Nothing was pushed: could not verify whether this repository is mission-control (${errMsg(err).slice(0, 300)}).`,
          });
        }
        if (ours) {
          return JSON.stringify({
            error:
              "Pushing to main on mission-control is blocked. Use jarvis_dev to create a jarvis/* branch and push from there.",
          });
        }
      }

      // Fetch + rebase to avoid push rejection from a diverged remote. Each step
      // is handled distinctly so a REAL failure surfaces an actionable error
      // instead of being swallowed as "empty repo" and pushed into a guaranteed
      // non-fast-forward rejection — the dead-end Jarvis hit on a project repo
      // (diverged + dirty tree → silent rebase failure → rejected push → stuck).
      try {
        await runArgs("git", ["fetch", "origin"], 15_000, cwd, githubEnv);
      } catch {
        // Offline or no remote yet — let the push attempt surface the real error.
      }
      let remoteBranches = "";
      try {
        remoteBranches = await runArgs("git", ["branch", "-r"], 30_000, cwd);
      } catch {
        // Fresh repo with no refs yet — nothing to rebase onto.
      }
      if (remoteBranches.includes(`origin/${branch}`)) {
        // A dirty working tree makes `git rebase` abort immediately. Surface that
        // as an actionable error so the caller commits/discards first, rather than
        // silently pushing into a rejection with no recoverable signal.
        const dirty = await runArgs(
          "git",
          ["status", "--porcelain"],
          15_000,
          cwd,
        );
        if (dirty) {
          return JSON.stringify({
            error:
              `cannot sync with origin/${branch} — the working tree has uncommitted ` +
              `changes that block the rebase. git_commit them (or discard them) first, then push.\n\n` +
              `Uncommitted:\n${dirty}`,
          });
        }
        try {
          await runArgs("git", ["rebase", `origin/${branch}`], 30_000, cwd);
        } catch (rebaseErr) {
          // Diverged histories changed the same files — abort the half-applied
          // rebase (leave the tree usable) and report it needs a manual reconcile.
          try {
            await runArgs("git", ["rebase", "--abort"], 15_000, cwd);
          } catch {
            // Nothing to abort.
          }
          return JSON.stringify({
            error:
              `local ${branch} has diverged from origin/${branch} and the automatic ` +
              `rebase hit conflicts — this needs a manual reconcile (both sides changed the ` +
              `same files).\n\n${errMsg(rebaseErr)}`,
          });
        }
      }

      // Protected files hold at the push too: a mission-control branch that
      // changes one is refused here, after the rebase (what is pushed) and
      // before anything is sent.
      const protectedRefusal = await mcProtectedPathsRefusal(workDir);
      if (protectedRefusal) return JSON.stringify({ error: protectedRefusal });

      // Check for uncommitted changes — warn before the LLM claims success
      const status = await runArgs("git", ["status", "--short"], 30_000, cwd);
      // The push authenticates as the agent on every branch and repository:
      // the token reaches git only through the child env and the github.com
      // credential helper (src/lib/github-authority.ts), never in an argv or
      // URL, so `ps` and error text cannot carry it.
      // In the agent's own work copy of this service the push names the
      // remote and the branch and sets no upstream; every other repository
      // keeps its upstream set by the push.
      const ownWorkCopy = `${workDir.replace(/\/$/, "")}/`.startsWith(
        JARVIS_MC_WORKTREE,
      );
      let pushResult: string;
      try {
        pushResult = await runArgs(
          "git",
          ownWorkCopy
            ? ["push", "origin", branch]
            : ["push", "-u", "origin", branch],
          60_000,
          cwd,
          githubEnv,
        );
      } catch (pushErr) {
        const refusal = githubAccessRefusal(
          (pushErr as { stderr?: string }).stderr,
          slug ?? "this repository",
        );
        if (!refusal) throw pushErr;
        console.warn(
          `[git_push] ${refusal} ${redactAgentToken(errMsg(pushErr)).slice(0, 300)}`,
        );
        return JSON.stringify({ error: refusal });
      }

      // "Everything up-to-date" means nothing was pushed — distinguish from actual push
      if (pushResult.includes("Everything up-to-date")) {
        if (status) {
          return `WARNING: Nothing was pushed — there are uncommitted changes in the working directory. You must run git_commit first to stage and commit these changes before they can be pushed.\n\nUncommitted changes:\n${status}`;
        }
        return "Already up-to-date — no new commits to push.";
      }

      return pushResult || `Pushed ${branch} to origin.`;
    } catch (err) {
      // Defence in depth: the token is in no command line.
      return JSON.stringify({ error: redactAgentToken(errMsg(err)) });
    }
  }),
};

export const ghRepoCreateTool: Tool = {
  name: "gh_repo_create",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "gh_repo_create",
      description: `Create a new GitHub repository, by default under the agent's own GitHub account.
MUST be called before git_push if the remote repo doesn't exist yet.

USE WHEN:
- Starting a new project that needs a GitHub repo
- Before first git_push on a new codebase
- User asks to "create a repo" or "push to a new repo"

ALWAYS pass \`cwd\` (the local project directory, after git init): the tool then
creates the repo AND configures it as remote \`origin\` there.
Without \`cwd\` only the GitHub repo is created and the local repo has no
remote — wire it afterwards with git_push(remote=<url>).
A bare name creates the repo under the agent's own GitHub account; owner/name creates it under that owner only if the agent's account has access there. Does NOT push code — use git_push after.
The repository is created private unless private=false is passed; pass false only when the user explicitly asked for a public repo.

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The repository already exists on GitHub: this tool only creates new repositories — to link a local repo that has no origin to it, use git_push with remote set to that repository's GitHub HTTPS URL.
- cwd names a local repo that already has an origin: this tool refuses it and creates nothing.`,
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Repository name (e.g. 'my-project'), created under the agent's own GitHub account. 'owner/name' creates it under that owner only if the agent's account has access there.",
          },
          description: {
            type: "string",
            description: "Short repo description (optional).",
          },
          private: {
            type: "boolean",
            description:
              "Defaults to a private repo; pass false only when the user explicitly asks for a public repo.",
          },
          cwd: {
            type: "string",
            description:
              "Local git repository that has NO remote yet, to link as remote `origin` (e.g. /root/claude/my-project right after git init). Omitting it leaves the local repo without a remote; a repo that already has origin is refused — push it with git_push.",
          },
        },
        required: ["name"],
      },
    },
  },

  execute: lockedByCwd(async (args) => {
    try {
      const rawName = args.name as string;
      if (!rawName) return JSON.stringify({ error: "name is required." });

      // A name without an owner goes to the agent's own account (gh creates
      // it under the account it runs as); an explicit owner/name is passed
      // through and GitHub decides whether that account may create it there.
      // An owner equal to the agent's own account is the agent's own account.
      const named = rawName.includes("/") ? rawName.split("/")[0] : undefined;
      const agentUser = process.env.JARVIS_GH_USER;
      const owner =
        named && agentUser && named.toLowerCase() === agentUser.toLowerCase()
          ? undefined
          : named;

      const ghArgs = ["repo", "create", rawName];
      ghArgs.push(args.private === false ? "--public" : "--private");
      if (args.description)
        ghArgs.push("--description", args.description as string);
      ghArgs.push("--confirm");
      // With cwd, when reading origin there gives nothing (none, or the read failed),
      // the gh call also gets --source/--remote, asking gh to link that folder as `origin`.
      const cwd = args.cwd as string | undefined;
      const sourceDir = cwd ? resolveWorkDir(cwd) : undefined;
      if (sourceDir) {
        // gh 2.67 creates the GitHub repo BEFORE it touches the local remote, so
        // a cwd that already has `origin` would strand an orphan repo (qa #1).
        let existing = "";
        try {
          existing = (
            await runArgs("git", ["remote", "get-url", "origin"], 5_000, cwd)
          ).trim();
        } catch {
          // No origin — the case this tool exists for.
        }
        if (existing) {
          return JSON.stringify({
            error: `${sourceDir} already has origin=${existing}. gh_repo_create(cwd) only links a repo with NO remote — push to the existing origin with git_push instead.`,
          });
        }
        ghArgs.push("--source", sourceDir, "--remote", "origin");
      }
      const github = githubAuthority();
      if ("refusal" in github) return JSON.stringify({ error: github.refusal });
      let result: string;
      try {
        result = await runArgs("gh", ghArgs, 30_000, undefined, github.env);
      } catch (createErr) {
        const stderr = (createErr as { stderr?: string }).stderr;
        // Under the agent's own account nobody can be invited: the token may
        // lack the permission to create repositories.
        const refusal = owner
          ? githubAccessRefusal(stderr, owner)
          : githubNoAccess(stderr)
            ? OWN_ACCOUNT_CREATE_REFUSAL
            : null;
        if (!refusal) throw createErr;
        return JSON.stringify({ error: refusal });
      }
      const where = owner
        ? `under ${owner}`
        : `under the agent's own GitHub account${agentUser ? ` (${agentUser})` : ""}`;
      const created = `${result || `Created repository ${rawName}.`}\nThe repository was created ${where}.`;
      return sourceDir
        ? `${created}\nRemote 'origin' configured in ${sourceDir}. Next: git_push with cwd=${sourceDir}.`
        : created;
    } catch (err) {
      return JSON.stringify({ error: redactAgentToken(errMsg(err)) });
    }
  }),
};

export const ghCreatePrTool: Tool = {
  name: "gh_create_pr",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "gh_create_pr",
      description: `Create a GitHub pull request from the branch checked out in \`cwd\`.

USE WHEN:
- After pushing a feature branch (git_push)
- To request review of changes before merging to main

ALWAYS pass \`cwd\` — the repo (or worktree) where you committed. Without it
the tool uses a fixed default directory, which may be another repo. The head branch is read from \`cwd\` automatically.

DO NOT USE WHEN:
- The branch is not on GitHub yet: this tool pushes nothing — push it first; use git_push when it is among your tools.
- You want to merge, update, list or comment on a pull request: this tool only opens a new one.
- The checked-out branch is the base branch: this tool refuses and opens nothing.

Returns the PR URL on success.`,
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "PR title (short, under 72 chars)",
          },
          body: {
            type: "string",
            description:
              "PR description (markdown). Include summary + test plan.",
          },
          base: {
            type: "string",
            description: "Base branch to merge into (default: main)",
          },
          cwd: {
            type: "string",
            description:
              "Absolute path of the repo/worktree whose checked-out branch is the PR head — the same cwd you passed to git_commit/git_push.",
          },
        },
        required: ["title", "body"],
      },
    },
  },

  execute: lockedByCwd(async (args) => {
    try {
      const title = args.title as string;
      const body = args.body as string;
      const base = (args.base as string) || "main";

      if (!title) return JSON.stringify({ error: "title is required." });
      if (!body) return JSON.stringify({ error: "body is required." });

      // Resolve + validate the working dir (same guard chain as the other git
      // tools), then read the head branch from IT. Before 2026-07-17 this tool
      // had no cwd input and ran `gh` in DEFAULT_CWD — from the jarvis
      // worktree flow every call died against the wrong checkout and the
      // agent burned its remaining turns retrying (task adcda0f2).
      const workDir = resolveWorkDir(args.cwd as string | undefined);
      const head = getCurrentBranch(workDir);
      if (head === "HEAD" || head === base) {
        return JSON.stringify({
          error:
            `cwd ${workDir} is on "${head}" — a PR needs a feature branch checked out. ` +
            `Pass the cwd where you ran git_commit (e.g. the jarvis worktree).`,
        });
      }

      // The pull request is opened by the agent's own account, on every
      // branch; without its token nothing is sent.
      const github = githubAuthority();
      if ("refusal" in github) return JSON.stringify({ error: github.refusal });

      // The pull request carries the branch as origin has it, however it got
      // there: a mission-control branch that changes a protected file gets
      // no pull request. The comparison is always against the default branch,
      // whatever `base` is passed: protected files are judged against what the
      // project runs.
      const protectedRefusal = await mcProtectedPathsRefusal(workDir, head);
      if (protectedRefusal) return JSON.stringify({ error: protectedRefusal });

      // --head makes the PR head explicit so gh does not depend on upstream
      // tracking (a branch pushed another way may have none).
      const prArgs = [
        "pr",
        "create",
        "--title",
        title,
        "--body",
        body,
        "--base",
        base,
        "--head",
        head,
      ];
      try {
        return await runArgs("gh", prArgs, 60_000, workDir, github.env);
      } catch (prErr) {
        const refusal = githubAccessRefusal(
          (prErr as { stderr?: string }).stderr,
          `the repository in ${workDir}`,
        );
        if (!refusal) throw prErr;
        return JSON.stringify({ error: refusal });
      }
    } catch (err) {
      return JSON.stringify({ error: redactAgentToken(errMsg(err)) });
    }
  }),
};
