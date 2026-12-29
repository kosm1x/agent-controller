/**
 * Immutable Core — SG3 safeguard.
 *
 * Files that CANNOT be modified by Jarvis under ANY circumstances,
 * even on jarvis/* branches. These are the nervous system of the agent.
 *
 * Checked in all write paths: file_write, file_edit, file_delete, shell_exec.
 */

import { basename as baseOf, posix, relative, resolve } from "path";
import { realpathSync } from "fs";
import { kernelWalk, realResolve, realResolveParent } from "./write-guard.js";

/** The operator's primary checkout (operator-session territory). */
export const MC_PRIMARY_ROOT = "/root/claude/mission-control/";
/**
 * Jarvis's linked worktree of the same repo: every mission-control change
 * Jarvis makes happens here (jarvis_dev bootstraps it, git_* run here). A
 * protected file is protected in every checkout — the worktree's copy is what
 * a jarvis/* branch carries into a PR. The one definition of this path
 * (jarvis-dev.ts and git.ts import it).
 */
export const MC_WORKTREE_ROOT = "/root/claude/mission-control-jarvis/";
/**
 * The nanoclaw container worker's clone of the repo (nanoclaw-worker.ts
 * `WORKSPACE` is derived from it). file_write / file_edit run there and the
 * worker can push from it, so protected files are protected there too.
 */
export const MC_CONTAINER_ROOT = "/workspace/";
/**
 * This project's GitHub repository (`owner/repo`, lower case): what makes a
 * clone at any path a clone of this repository, and the only place a
 * mission-control checkout's origin may point.
 */
export const MC_GITHUB_SLUG = "kosm1x/agent-controller";
/** Every checkout of this repo on the agent's write paths; protected paths hold in all of them. */
export const MC_CHECKOUT_ROOTS: readonly string[] = [MC_PRIMARY_ROOT, MC_WORKTREE_ROOT, MC_CONTAINER_ROOT];

/** Exact file paths (relative to each checkout root in MC_CHECKOUT_ROOTS). */
export const IMMUTABLE_FILES: string[] = [
  "src/index.ts",
  "src/optional-crons.ts", // optional scheduled jobs the entry point registers at boot
  "src/stop-sequence.ts", // ordered stop steps the entry point registers for the stop signals
  "src/config.ts",
  "src/inference/adapter.ts",
  "src/dispatch/dispatcher.ts",
  "src/dispatch/classifier.ts",
  "src/runners/fast-runner.ts",
  "src/runners/fast-runner-messages.ts", // the fast runner's message assembly and its system texts
  "src/runners/hallucination-guard.ts", // claimed-action guard: write-tool names and the detector
  "src/runners/denue-guard.ts", // when the DENUE guard fires and which variant it gets
  "src/messaging/router.ts",
  "src/messaging/completion-learning.ts", // learning steps started by the router
  "src/messaging/cache-marker.ts", // system-prompt cache-break marker
  "src/messaging/poisoned-exchange.ts", // patterns that keep a reply out of the thread context
  "src/messaging/confirmation-format.ts", // confirmation card texts and the failure rule of an approved call
  "src/messaging/day-log.ts", // day-log append
  "src/messaging/critical-data.ts", // credential safety net that stores detected values as facts
  "src/messaging/message-scope.ts", // per-message tool scope and the streaming hold
  "src/messaging/system-prompt.ts", // system-prompt assembly, tier order and size budget
  "src/db/index.ts",
  "src/db/jarvis-fs.ts",
  "src/db/kb-root.ts",
  "src/rituals/scheduler.ts",
  "src/rituals/ritual-failure.ts",
  "src/rituals/autonomous-improvement.ts",
  "src/tools/builtin/immutable-core.ts", // self-protection
  "src/tools/builtin/file.ts", // write guard
  "src/tools/builtin/code-editing.ts", // edit guard
  "src/tools/builtin/shell.ts", // shell guard
  "src/tools/builtin/shell-check.ts", // shell guard: the command text check
  "src/tools/builtin/shell-check-runner.ts", // shell guard: runs the check, in-thread or in a worker
  "src/tools/builtin/shell-check-worker.ts", // shell guard: the check's worker-thread entry
  "src/tools/builtin/write-guard.ts", // symlink resolution + operator-config predicate
  "src/tools/builtin/write-boundary.ts", // shared positional write boundary
  // Files that hold a refusal or authority decision (operator ruling 2026-11-10).
  "src/tools/builtin/git.ts", // git cwd allow-list, push/merge authority
  "src/tools/builtin/jarvis-dev.ts", // worktree bootstrap + PR flow
  "src/tools/builtin/jarvis-self-repair.ts", // self-repair instructions
  "src/tools/builtin/cwd-lock.ts", // serialises git sequences per worktree
  "src/tools/builtin/protected-push.ts", // protected files checked again at push + PR
  "src/tools/rule-of-two.ts", // per-tool risk rows (Rule of Two)
  "src/lib/operator-gate.ts", // operator-only command gate
  "src/lib/v8-4/gate-check.ts", // runs the completion-gate checks
  "src/lib/v8-4/numbers.ts", // the completion gate's number check
  "src/runners/container.ts", // nanoclaw container spawn + mounts
  "scripts/deploy.sh", // operator deploy
  "scripts/lib/deploy-checks.sh", // deploy decisions sourced by deploy.sh
  "scripts/lib/code-paths.sh", // dirty-tree path list sourced by the deploy
  // Files run or read by the deploy, mc-ctl, the scheduler or the test gate: editing one changes what those run.
  "scripts/lib/operator-gate.sh", // operator-only gate sourced by deploy.sh and mc-ctl
  "scripts/lib/lint-gate-result.ts", // reads the linter's result and decides the CI lint job
  "scripts/build-info.sh", // build provenance record
  "scripts/build-mc-image.sh", // sandbox image rebuild
  "scripts/validate-migration-runner.ts", // migration preflight
  "scripts/backup-db.sh", // pre-migration snapshot
  "scripts/backup-state-bundle.sh", // daily state bundle (scheduler)
  "mc-ctl", // operator admin CLI
  "vitest.config.ts", // decides which tests run (the test gate itself)
  "src/tuning/gate.ts", // model-swap check verdict rules
  "scripts/eval-gate.ts", // model-swap check entry point
  // Tool execution gates and the tool registry core.
  "src/tools/task-executor.ts",
  "src/tools/types.ts",
  "src/tools/registry.ts",
  "src/tools/flailing-guard.ts",
  // Confirmation store.
  "src/messaging/confirmations.ts",
  // Child environment and credentials.
  "src/lib/secret-refs.ts",
  "src/mcp/env-deny.ts",
  "src/lib/github-authority.ts",
  // Inference entries.
  "src/inference/adapter-openai.ts",
  "src/inference/claude-sdk.ts",
  // Sandbox and container runners.
  "src/runners/sandbox-backend.ts",
  "src/runners/opensandbox-backend.ts",
  "src/runners/nanoclaw-runner.ts",
  "src/runners/heavy-runner.ts",
  // Tool-server start-up.
  "src/mcp/config.ts",
  "src/mcp/manager.ts",
  "mcp-servers.json",
  // Mechanical weekly copy.
  "src/rituals/evolution-log-snapshot.ts",
  // Guard decisions made outside the write guards.
  "src/tools/builtin/unattended-writes.ts",
  "src/inference/execution-context.ts",
  "src/prometheus/executor.ts",
  "src/tools/builtin/schedule.ts",
  "src/tools/builtin/http.ts",
  "src/tools/builtin/google-gmail.ts",
  "src/tools/external-tool-guard.ts",
  // Cleaning of secrets out of stored text.
  "src/lib/redact-secrets.ts",
  "src/lib/v8-4/store-withhold.ts",
  "src/observability/task-trace.ts",
  "src/rituals/prometheus-alert-poller.ts",
  "src/rituals/prometheus-alert-texts.ts", // wording of the system alerts the poller sends
  // Container definitions.
  "Dockerfile",
  "docker-compose.yml",
  "docker-compose.monitoring.yml",
  // Build, dependency and test settings.
  "package.json",
  "package-lock.json",
  ".npmrc",
  "tsconfig.json",
  "tsconfig.test.json", // compiler settings of the test typecheck
  "vitest.setup-env.ts",
];

/** Directory prefixes (relative to each checkout root) — all files under these are immutable. */
export const IMMUTABLE_PREFIXES: string[] = [
  "src/api/",
  "src/tools/builtin/pm-shim/",
  ".github/", // CI workflows (the merge gate)
  "scripts/git-hooks/", // pre-commit gate
  "lint/", // CI lint job: linter settings, packages and lockfile
  "container/", // container image files
  "monitoring/", // settings of the monitoring containers
];

/**
 * Check if an absolute path is in the immutable core.
 * Returns { immutable: false } or { immutable: true, reason: string }.
 * Resolves the path for defense-in-depth — callers don't need to normalize.
 */
export function isImmutableCorePath(absolutePath: string): {
  immutable: boolean;
  reason?: string;
} {
  const resolved = resolve(absolutePath);
  const root = MC_CHECKOUT_ROOTS.find((r) => resolved.startsWith(r));
  if (!root) return { immutable: false };
  const rel = resolved.slice(root.length);

  for (const file of IMMUTABLE_FILES) {
    if (rel === file) {
      return {
        immutable: true,
        reason: `Immutable core file: ${file}`,
      };
    }
  }

  for (const prefix of IMMUTABLE_PREFIXES) {
    if (rel.startsWith(prefix)) {
      return {
        immutable: true,
        reason: `Immutable core directory: ${prefix}`,
      };
    }
  }

  return { immutable: false };
}

/**
 * A recursive delete of a DIRECTORY takes every file below it, so a directory
 * that holds an immutable file (or is a checkout root) is as protected as the
 * file itself. Used by the delete operation of the write boundary.
 */
export function holdsImmutableCorePath(absolutePath: string): {
  immutable: boolean;
  reason?: string;
} {
  const resolved = resolve(absolutePath);
  for (const root of MC_CHECKOUT_ROOTS) {
    if (resolved === root.slice(0, -1)) {
      return { immutable: true, reason: `Immutable core: ${root} is a mission-control checkout` };
    }
    if (!resolved.startsWith(root)) continue;
    const dir = `${resolved.slice(root.length)}/`;
    const held = [...IMMUTABLE_FILES, ...IMMUTABLE_PREFIXES].find((p) => p.startsWith(dir));
    if (held) {
      return { immutable: true, reason: `Immutable core directory: ${dir} holds ${held}` };
    }
  }
  return { immutable: false };
}

// ---------------------------------------------------------------------------
// Path Safety Pipeline — ported from Claude Code's validatePath()
// ---------------------------------------------------------------------------

/**
 * Sensitive dotfiles that should never be auto-edited by Jarvis.
 * Matches Claude Code's DANGEROUS_FILES list.
 */
const DANGEROUS_FILES_EXACT = new Set([
  ".gitconfig",
  ".gitmodules",
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".profile",
  ".npmrc", // npm auth tokens
  ".netrc", // credentials for curl/git
]);

/** Prefix patterns — any file starting with these is dangerous. */
const DANGEROUS_FILE_PREFIXES = [".env"]; // .env, .env.local, .env.production, .env.*, etc.

/**
 * Directories whose contents should not be auto-edited. A write or delete of a
 * path whose final component is `.git` (the folder itself, or a pointer file of
 * that name) is refused too.
 */
const DANGEROUS_DIRECTORIES = [".git/", ".ssh/", ".gnupg/"];

/**
 * Read-blocked paths (full or prefix match) — hard stop on the *read* path.
 *
 * Sec2 round-1 fix (docs/audit/2026-04-22-security.md): file_read was
 * previously unguarded; even if callers used validatePathSafety(..., "read"),
 * sensitive files fell through because DANGEROUS_FILES and DANGEROUS_DIRECTORIES
 * were only checked for write/delete. An LLM could read `.credentials.json`,
 * `/etc/shadow`, Supabase secrets, etc.
 *
 * Entries are checked against the resolved absolute path; prefix match with a
 * trailing `/` where directory semantics apply (poka-yoke: plain `/root/.ssh`
 * would match `/root/.ssh-backup`, so use `/root/.ssh/`).
 */
const READ_BLOCKED_PATHS = [
  // Auth/secrets under the operator's home dir
  "/root/.claude/.credentials.json",
  "/root/.config/gh/",
  "/root/.ssh/",
  "/root/.gnupg/",
  "/root/.aws/",
  "/root/.npmrc",
  "/root/.netrc",
  "/root/.gitconfig",
  "/root/.git-credentials",
  "/root/.claude.json",
  "/root/.docker/",
  // Linux system secrets
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/shadow-", // shadow-utils backups (audit 2026-09-22)
  "/etc/gshadow-",
  "/etc/sudoers",
  "/etc/sudoers.d/",
  "/etc/ssh/",
  "/proc/self/environ",
  "/proc/self/mem",
  // Project-local secret surfaces
  "/root/claude/mission-control/.env",
  "/root/claude/mission-control/data/",
  // Co-located infra secrets on this VPS
  "/opt/supabase/docker/.env",
  "/opt/supabase/volumes/api/kong.yml",
  "/etc/opensandbox/",
  // Upload-tool exfil holes (Hermes PR #107609 review, 2026-10-01)
  "/root/backups/", // weekly full mc.db copies
  "/root/claude-backups/", // mc.db copies + archived trees with old .env files
  "/root/claude/mission-control/backups/", // vps_backup's mc.db copies
  "/opt/supabase/backups/", // pg_dumps + state bundles (mc.db, .env)
  "/root/claude/Pulso-Aura-Upfront/data/backups/", // db-snapshot.sh: crm.db + messages.db copies
  "/root/.hapi.yaml", // Hostinger API token
  "/root/claude/Pulso-Aura-Upfront/store/", // WhatsApp session keys + messages.db
  "/var/lib/caddy/", // TLS private keys
  "/var/lib/stalwart/", // mail store
  "/root/.kube/",
  "/root/.config/gcloud/",
  "/var/lib/docker/", // volume data files + container filesystems
  "/var/lib/containerd/", // containerd snapshotter: the same container layers
  "/run/containerd/", // mounted container root filesystems
];

/**
 * `/root/.claude/` is DEFAULT-DENY: transcripts, saved prompts, key files and
 * session stores live there and new ones keep appearing (audit 2026-10-01
 * W1-R2). Readable: the documentation (CLAUDE.md, NOW.md, rules/, agents/,
 * global-memory/), per-project memory, and the projects/<proj> directories
 * themselves so a listing can reach memory/ (their entries are judged each).
 */
const CLAUDE_HOME = "/root/.claude/";
const CLAUDE_HOME_READABLE_RE =
  /^\/root\/\.claude\/(?:(?:CLAUDE|NOW)\.md|(?:rules|agents|global-memory)(?:\/.*)?|projects(?:\/[^/]+)?|projects\/[^/]+\/memory(?:\/.*)?)$/;

/**
 * Process-state files that expose a process's secrets. The exact
 * `/proc/self/environ` entry above missed every other spelling of the same
 * file: realpath turns `self` into the pid, and `thread-self`, `<pid>` and
 * `task/<tid>` all name it too (audit 2026-09-22) — file_read runs in-process,
 * so any of them returned mission-control's whole env. Refuse by shape.
 */
const PROC_SECRET_RE =
  /^\/proc\/(?:self|thread-self|\d+)(?:\/task\/\d+)?\/(?:environ|mem|cmdline|auxv)$/;

/**
 * `.env` files are secrets by shape, not by path. The previous exact-path
 * entry blocked ONE file and let every sibling backup (`.env.bak-*`) and every
 * other project's `.env` through (security audit SEC-03) — Pulso's declares
 * the control-plane key. Allow-by-membership: the documented legitimate read
 * (the DENUE analyzer's API key, which fast-runner tells the agent to grep)
 * and template files are the only exceptions. Shared with shell_exec.
 */
export const ENV_FILE_BASENAME_RE = /^\.env(?:[._-][\w.-]+)?$/;
export const ENV_TEMPLATE_BASENAME_RE = /^\.env\.(?:example|sample|template)$/;
export const ENV_READ_ALLOWLIST = new Set([
  "/root/claude/projects/data-intelligence/denue-data-analysis/.env",
]);

/** True when `absPath` names a `.env`-shaped file that tools must not read. */
export function isBlockedEnvFile(absPath: string): boolean {
  const base = absPath.split("/").pop() ?? "";
  if (!ENV_FILE_BASENAME_RE.test(base)) return false;
  if (ENV_TEMPLATE_BASENAME_RE.test(base)) return false;
  // `.env.d.ts` (ambient typings) is the one evidenced non-secret shape
  // (qa R1 W8). Anything else — `.env.secrets.json`, `.env.bak.txt` — is a
  // secret with a data extension (qa R4 C1).
  if (/\.d\.ts$/.test(base)) return false;
  return !ENV_READ_ALLOWLIST.has(absPath);
}

/** Filenames that should never be read by tool path regardless of directory. */
const READ_BLOCKED_BASENAMES = new Set([
  ".credentials.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  ".pgpass",
]);

/**
 * Validate a file path for safety before write/delete operations.
 * 6-check pipeline from Claude Code's validatePath():
 *
 * 1. Quote stripping + tilde expansion
 * 2. UNC path block (SMB credential leak prevention)
 * 3. Tilde variant block (~user, ~+, ~-)
 * 4. Shell expansion syntax block ($, %, =) — TOCTOU prevention
 * 5. Glob block for write operations
 * 6. Dangerous file/directory check
 *
 * Returns { safe: true } or { safe: false, reason: string }.
 */
export function validatePathSafety(
  rawPath: string,
  operation: "read" | "write" | "delete",
): { safe: boolean; reason?: string } {
  if (!rawPath || rawPath.trim().length === 0) {
    return { safe: false, reason: "Empty path" };
  }

  // 1. Strip surrounding quotes
  let path = rawPath.trim().replace(/^['"]|['"]$/g, "");

  // 2. UNC path block — prevents SMB credential leaks on Windows/WSL
  if (path.startsWith("\\\\") || path.startsWith("//")) {
    return { safe: false, reason: "UNC/network paths are blocked" };
  }

  // 3. Tilde expansion — expand ~/ to HOME, block ~user variants
  if (path.startsWith("~/")) {
    path = path.replace("~/", `${process.env.HOME ?? "/root"}/`);
  } else if (path.startsWith("~")) {
    return {
      safe: false,
      reason:
        "Tilde expansion variants (~user, ~+, ~-) are blocked — use absolute paths",
    };
  }

  // 4. Shell expansion syntax block — TOCTOU prevention
  // These create gaps between validation time and execution time:
  // $VAR, ${var}, $(cmd) expand at runtime to different paths than validated
  if (/[$]/.test(path)) {
    return {
      safe: false,
      reason:
        "Shell expansion syntax ($) in paths is blocked -- use resolved absolute paths",
    };
  }
  if (path.startsWith("=")) {
    return {
      safe: false,
      reason: "Zsh equals expansion (=cmd) in paths is blocked",
    };
  }

  // 5. Glob patterns in write/delete operations
  if (operation !== "read" && /[*?[\]{}]/.test(path)) {
    return {
      safe: false,
      reason: "Glob patterns in write/delete paths are blocked",
    };
  }

  // 6. Dangerous files and directories
  const basename = path.split("/").pop() ?? "";
  const isDangerousFile =
    DANGEROUS_FILES_EXACT.has(basename) ||
    DANGEROUS_FILE_PREFIXES.some((p) => basename.startsWith(p));
  if (operation !== "read" && isDangerousFile) {
    return {
      safe: false,
      reason: `'${basename}' is a sensitive dotfile -- manual edit required`,
    };
  }
  if (
    operation !== "read" &&
    DANGEROUS_DIRECTORIES.some((d) => path.includes(d))
  ) {
    const matched = DANGEROUS_DIRECTORIES.find((d) => path.includes(d));
    return {
      safe: false,
      reason: `'${matched}' is a protected directory — manual edit required`,
    };
  }
  if (operation !== "read" && basename === ".git") {
    return {
      safe: false,
      reason: "'.git' is a repository's metadata folder or pointer file — manual edit required",
    };
  }

  // 7. Read-path secret denylist — Sec2 round-1 + round-2 fix
  // Block reads of credential-bearing files regardless of whether the caller
  // passed "read", "write", or "delete". This is defense-in-depth for tools
  // whose sole purpose is to read files.
  //
  // Round 2: also realpath-resolve to catch symlink escapes
  // (e.g. `/tmp/a -> /root/.claude/.credentials.json`). We check the
  // denylist BOTH against the path-resolve (handles ../) AND against the
  // realpath (handles symlinks). realpathSync throws ENOENT for paths
  // that don't exist yet — that's fine for read-mode (we only care when
  // the file exists), and for write/delete we only enforce the denylist
  // on post-resolve string match since writes to a new symlink can't
  // follow one.
  //
  // A /proc magic link (`/proc/<pid>/root`, `cwd`, `exe`, `fd/<n>`,
  // `map_files/…`) opens another process's view — for a container, its
  // filesystem — which no check below can name (audit 2026-10-01 C1-R2). No
  // file tool has a reason to go through one, for any operation.
  for (const spelled of rawPath !== path ? [path, rawPath] : [path]) {
    const { procLink } = kernelWalk(spelled);
    if (procLink) {
      return {
        safe: false,
        reason: `'${procLink}' is a /proc link into another process's filesystem view — blocked for file tools`,
      };
    }
  }
  const candidates = [resolve(path)];
  if (operation === "read") {
    try {
      const real = realpathSync(candidates[0]!);
      if (real !== candidates[0]) candidates.push(real);
    } catch {
      // File doesn't exist yet or lstat failed; only resolve-check applies.
    }
    // Callers read the RAW path. If trimming/unquoting changed it, a raw
    // name like "lnk " can be a symlink the trimmed name never resolves
    // (audit 2026-09-22 R3) — check the raw target too.
    if (rawPath !== path) {
      try {
        candidates.push(realpathSync(resolve(rawPath)));
      } catch {
        // Raw spelling does not exist; the reader will fail on it too.
      }
    }
    // The kernel applies `..` AFTER following a symlink; resolve() and
    // realpathSync collapse it as text first, so `/proc/self/cwd/../../x`
    // was judged as `/proc/x` while the reader opened `/root/x` (audit
    // 2026-10-01 C1). Check the path the kernel walks to, existing or not.
    candidates.push(realResolve(path));
    if (rawPath !== path) candidates.push(realResolve(rawPath));
  } else {
    // Write/delete: a symlinked parent directory (or, for a write, a
    // symlinked target) lands the op where the string checks above never
    // looked (audit 2026-09-22). unlink does not follow the final link.
    // The spelling, not resolve(path): `dir-symlink/..` must be walked on
    // disk, not collapsed as text (R2 C2).
    const abs = candidates[0]!;
    const real =
      operation === "write" ? realResolve(path) : realResolveParent(path);
    if (real !== abs) {
      const realBase = baseOf(real);
      if (
        DANGEROUS_FILES_EXACT.has(realBase) ||
        DANGEROUS_FILE_PREFIXES.some((p) => realBase.startsWith(p))
      ) {
        return {
          safe: false,
          reason: `'${real}' is a sensitive dotfile (via symlink) -- manual edit required`,
        };
      }
      const matched = DANGEROUS_DIRECTORIES.find((d) => real.includes(d));
      if (matched) {
        return {
          safe: false,
          reason: `'${matched}' is a protected directory (via symlink) — manual edit required`,
        };
      }
      if (realBase === ".git") {
        return {
          safe: false,
          reason: `'${real}' is a repository's metadata folder or pointer file (via symlink) — manual edit required`,
        };
      }
      candidates.push(real);
    }
  }

  for (const probe of candidates) {
    const reason = readDenylistReason(probe);
    if (reason) return { safe: false, reason };
  }

  return { safe: true };
}

/**
 * The read denylist alone (secret paths/dirs, sensitive basenames, .env,
 * process state) for one absolute path; the reason, or null when allowed.
 * glob/list_dir filter listed NAMES with this: the full validatePathSafety
 * also refuses `$` and quotes, which hid ordinary files like `routes/$id.tsx`
 * (audit 2026-09-22 R1 W4).
 */
export function readDenylistReason(probe: string): string | null {
  if (NORTHSTAR_DISK_RE.test(probe)) return NORTHSTAR_DISK_REASON;
  if (PROC_SECRET_RE.test(probe)) {
    return `'${probe}' is a read-blocked process-state file`;
  }
  if (probe.startsWith(CLAUDE_HOME) && !CLAUDE_HOME_READABLE_RE.test(probe)) {
    return `'${probe}' is read-blocked: under /root/.claude/ only the docs (CLAUDE.md, NOW.md, rules/, agents/, global-memory/) and projects/*/memory/ are readable`;
  }
  for (const blocked of READ_BLOCKED_PATHS) {
    // Exact-file blocklist: probe === blocked OR probe starts with blocked+"/"
    // (prefix semantics only for entries ending in "/"). Avoids the
    // /root/.ssh-evil matching /root/.ssh class of bug (poka-yoke test).
    if (blocked.endsWith("/")) {
      // The bare directory too, so `list_dir /root/.ssh` is refused rather
      // than answered with an empty (filtered) listing.
      if (probe.startsWith(blocked) || `${probe}/` === blocked) {
        return `'${blocked}' is a read-blocked secret directory`;
      }
    } else if (probe === blocked) {
      return `'${blocked}' is a read-blocked secret file`;
    }
  }
  const probeBase = probe.split("/").pop() ?? "";
  if (READ_BLOCKED_BASENAMES.has(probeBase)) {
    return `'${probeBase}' is a read-blocked sensitive filename`;
  }
  if (isBlockedEnvFile(probe)) {
    return `'${probeBase}' is a secrets file — .env files are not readable by tools (only the DENUE analyzer's .env is allow-listed)`;
  }
  return null;
}

/**
 * Check if a path is dangerous to delete (rm/rmdir).
 * Blocks: root, home, direct children of /, glob wildcards.
 * Ported from Claude Code's isDangerousRemovalPath().
 */
export function isDangerousRemovalPath(path: string): {
  dangerous: boolean;
  reason?: string;
} {
  const resolved = resolve(path);

  // Root filesystem
  if (resolved === "/") {
    return { dangerous: true, reason: "Cannot delete root filesystem" };
  }

  // Home directory
  if (resolved === (process.env.HOME ?? "/root")) {
    return { dangerous: true, reason: "Cannot delete home directory" };
  }

  // Glob wildcard in path
  if (/[*?]/.test(resolved)) {
    return {
      dangerous: true,
      reason: "Wildcard deletion is blocked — specify exact paths",
    };
  }

  // Direct children of / (e.g., /usr, /tmp, /var, /etc, /opt)
  const parts = resolved.split("/").filter(Boolean);
  if (parts.length === 1) {
    return {
      dangerous: true,
      reason: `Cannot delete top-level directory /${parts[0]}`,
    };
  }

  return { dangerous: false };
}

// ---------------------------------------------------------------------------
// Precious path protection (v6.2 S5)
// ---------------------------------------------------------------------------

/**
 * Path prefixes for Jarvis KB entries that require user confirmation
 * before deletion. Softer than SG3 immutable core (which hard-blocks) —
 * precious files CAN be deleted, but only after explicit confirmation.
 *
 * Covers: user-created KB content, project docs, research, directives.
 */
const PRECIOUS_JARVIS_PREFIXES = [
  "knowledge/",
  "projects/",
  "NorthStar/",
  "directives/",
  // logs/day-logs/ is the mechanical verbatim interaction log — never
  // deleted, never overwritten by an LLM. The narrative companion lives
  // under logs/day-narratives/ and is freely writable.
  "logs/day-logs/",
];

/**
 * Check if a Jarvis KB path is precious (requires confirmation to delete).
 * Only applies to jarvis:// paths (internal KB), not filesystem paths.
 *
 * Returns { precious: false } or { precious: true, reason: string }.
 */
export function isPreciousPath(jarvisPath: string): {
  precious: boolean;
  reason?: string;
} {
  for (const prefix of PRECIOUS_JARVIS_PREFIXES) {
    if (jarvisPath.startsWith(prefix)) {
      return {
        precious: true,
        reason: `'${prefix}' contains valuable KB content — confirm deletion first`,
      };
    }
  }
  return { precious: false };
}

// ---------------------------------------------------------------------------
// Standing orders (directives/) — agent-side file tools refuse the prefix
// (Hermes v0.21.0 #81152 "protected agent-instruction files require write
// approval", adopted 2026-09-01)
// ---------------------------------------------------------------------------
//
// `directives/*.md` are Jarvis's standing orders (qualifier enforce /
// always-read / conditional). Until 2026-09-01 the KB file tools guarded them
// with description text ("DO NOT create new ones without user approval") plus
// a model-settable `confirmed:true` on delete — and `upsertFile` replaces the
// content AND resets the qualifier on conflict, so one prompt-injected
// `jarvis_file_write` could silently rewrite or disable a standing order.
// The gated path already exists: `jarvis_propose_directive` (add / modify /
// remove) → `jarvis_apply_proposal` (`requiresConfirmation` → the real
// operator unlock in task-executor). The file tools now refuse the prefix
// outright and point there. Operator-side writers (`upsertFile` from mc-ctl /
// scripts, the proposal tool itself) don't go through the file tools and are
// unaffected.
export const STANDING_ORDERS_PREFIX = "directives/";

export interface StandingOrdersRefusal {
  error: "STANDING_ORDERS_PROTECTED";
  message: string;
  paths: string[];
}

/**
 * Canonical, root-relative spelling of a KB path for prefix checks. String
 * normalisation is not enough: `mirrorToDisk` does `join(kbRoot, path)`, so
 * `knowledge/../directives/x` AND `../<kb-basename>/directives/x` both land on
 * the live file (audit R1-C2, R2-C1). We therefore resolve the path exactly the
 * way the mirror will — against `kbRoot` — and take the relative remainder:
 * trimmed, backslashes folded, a leading `/` read as KB-root-relative (that is
 * what `join` does with it), lower-cased because SQLite `LIKE 'directives/%'`
 * readers are case-insensitive. A path that escapes the root keeps its leading
 * `../` (the mirror refuses it; it is not a standing order).
 */
export function canonicalKbPath(p: string, kbRoot: string): string {
  const cleaned = p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const root = posix.resolve(kbRoot);
  return posix.relative(root, posix.resolve(root, cleaned)).toLowerCase();
}

/**
 * Returns a refusal when any path targets `directives/` — the tree or the
 * directory itself — in any spelling (`canonicalKbPath`), else null. Non-string
 * entries are ignored — the callers validate shape. `kbRoot` is passed in
 * (callers hold `getJarvisKbRoot()`) to keep this module free of db imports.
 */
export function standingOrdersGuard(
  paths: ReadonlyArray<unknown>,
  kbRoot: string,
): StandingOrdersRefusal | null {
  const dir = STANDING_ORDERS_PREFIX.slice(0, -1);
  const hits = paths.filter((p): p is string => {
    if (typeof p !== "string") return false;
    const rel = canonicalKbPath(p, kbRoot);
    return rel === dir || rel.startsWith(STANDING_ORDERS_PREFIX);
  });
  if (hits.length === 0) return null;
  return {
    error: "STANDING_ORDERS_PROTECTED",
    message:
      `${STANDING_ORDERS_PREFIX} holds Jarvis's standing orders. They change ONLY ` +
      "through jarvis_propose_directive (change_type add | modify | remove) → " +
      "operator approval via jarvis_apply_proposal. Direct write/update/delete/move " +
      "is refused here — do not retry with confirmed:true; propose the change instead.",
    paths: hits,
  };
}

// NorthStar retired (operator ruling 2026-11-03): tasks, goals and objectives
// come from the projects list + the day-log. The `NorthStar/` namespace stays in
// the registry (and in MANAGED_NAMESPACES, so the hourly walk never resurrects
// rows) until the operator removes it, but no model-facing file tool reads,
// lists, searches, writes, moves or deletes it: a structural refusal, not
// prompt wording. Matched case-insensitively on the canonical path, so
// `northstar/x.md`, `/NorthStar/x.md` and `knowledge/../NorthStar/x.md` all hit.
const NORTHSTAR_RETIRED_PREFIX = "northstar/";

export interface NorthStarRetiredRefusal {
  error: "NORTHSTAR_RETIRED";
  message: string;
  paths: string[];
}

const isNorthStarRel = (rel: string): boolean =>
  rel === NORTHSTAR_RETIRED_PREFIX.slice(0, -1) ||
  rel.startsWith(NORTHSTAR_RETIRED_PREFIX);

/**
 * True when a KB path is the retired NorthStar tree or its directory — on the
 * canonical path OR the raw spelling (lower-cased, leading `./` and `/`
 * dropped), so `NorthStar/../x.md` is refused rather than stored as a row
 * whose raw path still starts with `NorthStar/` (audit R1).
 */
export function isNorthStarPath(p: string, kbRoot: string): boolean {
  const raw = p
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.?\/)+/, "")
    .toLowerCase();
  return isNorthStarRel(raw) || isNorthStarRel(canonicalKbPath(p, kbRoot));
}

/**
 * Disk-side twin for the absolute-path tools: the KB mirror's `NorthStar/`
 * (`<kbRoot>/NorthStar`) is refused to file_read/write/delete, grep, glob,
 * list_dir (via `readDenylistReason`, basename-bound on `/jarvis-kb/`) and to
 * the shell (shell.ts), with this one stable reason (audit R1-C1).
 */
export const NORTHSTAR_DISK_REASON =
  "NORTHSTAR_RETIRED: jarvis-kb/NorthStar/ is retired — tasks, goals and objectives come from the projects list (project_list, projects/{slug}/README.md) plus the day-log (logs/day-logs/)";
const NORTHSTAR_DISK_RE = /\/jarvis-kb\/northstar(?:\/|$)/i;

/** True when an absolute path is `<kbRoot>/NorthStar` or under it (any casing). */
export function isNorthStarDiskPath(
  absolutePath: string,
  kbRoot: string,
): boolean {
  const rel = relative(resolve(kbRoot), resolve(absolutePath)).toLowerCase();
  return isNorthStarRel(rel);
}

/**
 * Refusal when any path targets `NorthStar/` in any spelling, else null.
 * Non-string entries are ignored, as in `standingOrdersGuard`.
 */
export function northStarRetiredGuard(
  paths: ReadonlyArray<unknown>,
  kbRoot: string,
): NorthStarRetiredRefusal | null {
  const hits = paths.filter(
    (p): p is string => typeof p === "string" && isNorthStarPath(p, kbRoot),
  );
  if (hits.length === 0) return null;
  return {
    error: "NORTHSTAR_RETIRED",
    message:
      "NorthStar/ is retired: tasks, goals and objectives come from the projects list (project_list, projects/{slug}/README.md) plus the day-log (logs/day-logs/) — do not retry NorthStar/.",
    paths: hits,
  };
}

// S6 WS1 (spec docs/planning/s6-project-contract-spec-2026-10-11.md §2): a
// project enters Jarvis only through its record, `projects/<slug>/project.md`,
// and the record decides what code runs at boot (MCP commands, repo write
// access). The model-facing file tools therefore refuse it the way they refuse
// `directives/`; `project_update` is the model's way to change a project (it
// rewrites the record's JSON block through the registry path). Matched: the
// record file in any spelling, the `projects/<slug>` folder itself and the
// `projects` directory (a move or a recursive delete of either takes records).
const PROJECT_RECORD_REL_RE = /^projects\/[^/]+\/project\.md$/;
const PROJECT_RECORD_DIR_RE = /^projects(\/[a-z0-9][a-z0-9-]*)?$/;

/** True when a canonical (`canonicalKbPath`) KB path is a record or its folder. */
export function isProjectRecordRel(canonicalRel: string): boolean {
  return (
    PROJECT_RECORD_REL_RE.test(canonicalRel) ||
    PROJECT_RECORD_DIR_RE.test(canonicalRel)
  );
}

export interface ProjectRecordRefusal {
  error: "PROJECT_RECORD_PROTECTED";
  message: string;
  paths: string[];
}

/**
 * Refusal when any path targets a project record (`projects/*\/project.md`)
 * or a record folder, in any spelling (`canonicalKbPath`), else null.
 * Non-string entries are ignored, as in `standingOrdersGuard`.
 */
export function projectRecordGuard(
  paths: ReadonlyArray<unknown>,
  kbRoot: string,
): ProjectRecordRefusal | null {
  const hits = paths.filter(
    (p): p is string =>
      typeof p === "string" && isProjectRecordRel(canonicalKbPath(p, kbRoot)),
  );
  if (hits.length === 0) return null;
  return {
    error: "PROJECT_RECORD_PROTECTED",
    message:
      "projects/<slug>/project.md is the project's record (its contract). Change a " +
      "project ONLY with project_update (name, description, status, urls, config, " +
      "credentials) — it rewrites the record and the projects row together. Direct " +
      "write/update/delete/move of the record or its folder is refused here; reading it is fine.",
    paths: hits,
  };
}

/**
 * Disk-side twin of `projectRecordGuard` for the absolute-path tools
 * (`file_write`, `file_delete`, `file_edit`): the hourly kb-reindex refreshes
 * a record from disk, so an editor write there is another door into it.
 */
export function isProjectRecordDiskPath(
  absolutePath: string,
  kbRoot: string,
): boolean {
  const rel = relative(resolve(kbRoot), resolve(absolutePath)).toLowerCase();
  return isProjectRecordRel(rel);
}

/**
 * Disk-side twin of `standingOrdersGuard` for the absolute-path tools
 * (`file_write`, `file_delete`, `file_edit`). The KB mirror's `directives/` is
 * the operator-facing copy (synced to Drive) and kb-reindex used to import
 * disk-only paths as rows, so an editor write or a recursive delete there was
 * another door into the standing orders (audit R1-C3, R2-C2). Matches the tree
 * AND the directory itself. Callers pass a symlink-resolved path where they
 * can (`realResolve`); `kbRoot` is passed in to keep this module db-free.
 */
export function isStandingOrdersDiskPath(
  absolutePath: string,
  kbRoot: string,
): boolean {
  const root = resolve(kbRoot).toLowerCase();
  const target = resolve(absolutePath).toLowerCase();
  const dir = `${root}/${STANDING_ORDERS_PREFIX.slice(0, -1)}`;
  return target === dir || target.startsWith(`${dir}/`);
}

/**
 * Disk-side refusal for skill definitions (`<kbRoot>/skills/<name>/SKILL.md`).
 * The hourly kb-reindex imports a disk-only file as a row and the boot loader
 * then registers it with the critic SKIPPED, so an editor write there bypasses
 * the critic-gated `jarvis_file_write` path (src/skills/kb-file.ts).
 */
export function isSkillFileDiskPath(
  absolutePath: string,
  kbRoot: string,
): boolean {
  const rel = relative(resolve(kbRoot), resolve(absolutePath)).toLowerCase();
  return /^skills\/[^/]+\/skill\.md$/.test(rel);
}
