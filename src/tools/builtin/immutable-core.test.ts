import { describe, it, expect } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { kernelWalk, realResolve } from "./write-guard.js";
import {
  holdsImmutableCorePath,
  isImmutableCorePath,
  validatePathSafety,
  isDangerousRemovalPath,
  isPreciousPath,
  MC_PRIMARY_ROOT,
  MC_WORKTREE_ROOT,
  MC_CONTAINER_ROOT,
} from "./immutable-core.js";

const MC = "/root/claude/mission-control/";
const WT = "/root/claude/mission-control-jarvis/";
const CT = "/workspace/";

describe("isImmutableCorePath", () => {
  describe("immutable files", () => {
    const immutableFiles = [
      "src/index.ts",
      "src/optional-crons.ts",
      "src/stop-sequence.ts",
      "src/config.ts",
      "src/inference/adapter.ts",
      "src/dispatch/dispatcher.ts",
      "src/dispatch/classifier.ts",
      "src/runners/fast-runner.ts",
      "src/runners/fast-runner-messages.ts",
      "src/runners/hallucination-guard.ts",
      "src/runners/denue-guard.ts",
      "src/messaging/router.ts",
      "src/messaging/completion-learning.ts",
      "src/messaging/cache-marker.ts",
      "src/messaging/poisoned-exchange.ts",
      "src/messaging/confirmation-format.ts",
      "src/messaging/day-log.ts",
      "src/messaging/critical-data.ts",
      "src/messaging/message-scope.ts",
      "src/messaging/system-prompt.ts",
      "src/db/index.ts",
      "src/db/jarvis-fs.ts",
      "src/db/kb-root.ts",
      "src/rituals/scheduler.ts",
      "src/rituals/ritual-failure.ts",
      "src/rituals/autonomous-improvement.ts",
      "src/tools/builtin/immutable-core.ts",
      "src/tools/builtin/file.ts",
      "src/tools/builtin/code-editing.ts",
      "src/tools/builtin/shell.ts",
      "src/tools/builtin/shell-check.ts",
      "src/tools/builtin/shell-check-runner.ts",
      "src/tools/builtin/shell-check-worker.ts",
      "src/tools/builtin/write-guard.ts",
      "src/tools/builtin/write-boundary.ts",
      "src/tools/builtin/git.ts",
      "src/tools/builtin/jarvis-dev.ts",
      "src/tools/builtin/jarvis-self-repair.ts",
      "src/tools/builtin/cwd-lock.ts",
      "src/tools/builtin/protected-push.ts",
      "src/tools/rule-of-two.ts",
      "src/lib/operator-gate.ts",
      "src/lib/v8-4/gate-check.ts",
      "src/runners/container.ts",
      "scripts/deploy.sh",
      "scripts/lib/deploy-checks.sh",
      "scripts/lib/code-paths.sh",
      "scripts/lib/operator-gate.sh",
      "scripts/lib/lint-gate-result.ts",
      "scripts/build-info.sh",
      "scripts/build-mc-image.sh",
      "scripts/validate-migration-runner.ts",
      "scripts/backup-db.sh",
      "scripts/backup-state-bundle.sh",
      "mc-ctl",
      "vitest.config.ts",
      "src/tools/task-executor.ts",
      "src/tools/types.ts",
      "src/tools/registry.ts",
      "src/tools/flailing-guard.ts",
      "src/messaging/confirmations.ts",
      "src/lib/secret-refs.ts",
      "src/mcp/env-deny.ts",
      "src/lib/github-authority.ts",
      "src/inference/adapter-openai.ts",
      "src/inference/claude-sdk.ts",
      "src/runners/sandbox-backend.ts",
      "src/runners/opensandbox-backend.ts",
      "src/runners/nanoclaw-runner.ts",
      "src/runners/heavy-runner.ts",
      "src/mcp/config.ts",
      "src/mcp/manager.ts",
      "mcp-servers.json",
      "src/rituals/evolution-log-snapshot.ts",
      "package.json",
      "package-lock.json",
      ".npmrc",
      "tsconfig.json",
      "vitest.setup-env.ts",
    ];

    // The same list holds in the primary checkout, Jarvis's worktree and the
    // container worker's clone.
    for (const root of [MC, WT, CT]) {
      for (const file of immutableFiles) {
        it(`blocks ${root}${file}`, () => {
          const result = isImmutableCorePath(`${root}${file}`);
          expect(result.immutable).toBe(true);
          expect(result.reason).toContain(file);
        });
      }
    }

    it("blocks the model-swap check, the completion gate's number check and the test typecheck settings under every checkout root", () => {
      for (const root of [MC, WT, CT]) {
        for (const file of [
          "src/tuning/gate.ts",
          "scripts/eval-gate.ts",
          "src/lib/v8-4/numbers.ts",
          "tsconfig.test.json",
        ]) {
          const result = isImmutableCorePath(`${root}${file}`);
          expect(result.immutable, `${root}${file}`).toBe(true);
          expect(result.reason, `${root}${file}`).toContain(file);
        }
      }
    });
  });

  describe("checkout roots", () => {
    it("exports the three checkout roots with a trailing slash", () => {
      expect(MC_PRIMARY_ROOT).toBe(MC);
      expect(MC_WORKTREE_ROOT).toBe(WT);
      expect(MC_CONTAINER_ROOT).toBe(CT);
    });

    it("allows the container clone's non-protected files", () => {
      expect(isImmutableCorePath(`${CT}src/intel/x.ts`).immutable).toBe(false);
      expect(isImmutableCorePath(`${CT}scripts/fix.ts`).immutable).toBe(false);
      expect(isImmutableCorePath("/workspace-other/src/index.ts").immutable).toBe(false);
    });

    // Every protected prefix, in both checkouts.
    const prefixes: Array<[string, string]> = [
      ["src/api/", "src/api/routes/health.ts"],
      ["src/tools/builtin/pm-shim/", "src/tools/builtin/pm-shim/pm-shim.sh"],
      [".github/", ".github/workflows/ci.yml"],
      ["scripts/git-hooks/", "scripts/git-hooks/pre-commit"],
      ["lint/", "lint/eslint.config.mjs"],
      ["lint/", "lint/package.json"],
      ["lint/", "lint/package-lock.json"],
      ["lint/", "lint/.npmrc"],
      ["lint/", "lint/zz-other.mjs"], // a file the folder does not hold yet
    ];
    for (const root of [MC, WT, CT]) {
      for (const [prefix, file] of prefixes) {
        it(`blocks ${root}${file} (prefix ${prefix})`, () => {
          const result = isImmutableCorePath(`${root}${file}`);
          expect(result.immutable).toBe(true);
          expect(result.reason).toContain(prefix);
        });
      }
    }

    it("allows the worktree's non-protected files", () => {
      expect(isImmutableCorePath(`${WT}src/tools/builtin/weather.ts`).immutable).toBe(false);
      expect(isImmutableCorePath(`${WT}scripts/reindex-jarvis-kb.ts`).immutable).toBe(false);
      expect(isImmutableCorePath(`${WT}docs/ROADMAP.md`).immutable).toBe(false);
    });

    for (const root of [MC, WT, CT]) {
      it(`${root}src/tools/registry.test.ts, ${root}src/mcp/bridge.ts and ${root}package-lock.json.bak are not immutable`, () => {
        expect(isImmutableCorePath(`${root}src/tools/registry.test.ts`).immutable).toBe(false);
        expect(isImmutableCorePath(`${root}src/mcp/bridge.ts`).immutable).toBe(false);
        expect(isImmutableCorePath(`${root}package-lock.json.bak`).immutable).toBe(false);
      });

      it(`${root}lint-notes/x.ts and ${root}src/lint/x.ts are not immutable`, () => {
        expect(isImmutableCorePath(`${root}lint-notes/x.ts`).immutable).toBe(false);
        expect(isImmutableCorePath(`${root}src/lint/x.ts`).immutable).toBe(false);
      });
    }

    it("does not treat a sibling directory sharing the name prefix as a checkout", () => {
      expect(
        isImmutableCorePath("/root/claude/mission-control-other/src/index.ts").immutable,
      ).toBe(false);
    });
  });

  describe("immutable directories", () => {
    it("blocks src/api/index.ts", () => {
      const result = isImmutableCorePath(`${MC}src/api/index.ts`);
      expect(result.immutable).toBe(true);
      expect(result.reason).toContain("src/api/");
    });

    it("blocks the package-manager shim directory (dependency trust audit 2026-09-16)", () => {
      const result = isImmutableCorePath(`${MC}src/tools/builtin/pm-shim/pm-shim.sh`);
      expect(result.immutable).toBe(true);
      expect(result.reason).toContain("src/tools/builtin/pm-shim/");
    });

    it("blocks src/api/routes/health.ts", () => {
      const result = isImmutableCorePath(`${MC}src/api/routes/health.ts`);
      expect(result.immutable).toBe(true);
    });

    it("blocks src/api/routes/admin.ts", () => {
      const result = isImmutableCorePath(`${MC}src/api/routes/admin.ts`);
      expect(result.immutable).toBe(true);
    });
  });

  describe("newly immutable guard files", () => {
    it("blocks src/tools/builtin/shell.ts", () => {
      expect(
        isImmutableCorePath(`${MC}src/tools/builtin/shell.ts`).immutable,
      ).toBe(true);
    });

    it("blocks src/tools/builtin/file.ts", () => {
      expect(
        isImmutableCorePath(`${MC}src/tools/builtin/file.ts`).immutable,
      ).toBe(true);
    });

    it("blocks src/dispatch/classifier.ts", () => {
      expect(
        isImmutableCorePath(`${MC}src/dispatch/classifier.ts`).immutable,
      ).toBe(true);
    });

    it("blocks src/rituals/autonomous-improvement.ts", () => {
      expect(
        isImmutableCorePath(`${MC}src/rituals/autonomous-improvement.ts`)
          .immutable,
      ).toBe(true);
    });

    for (const file of [
      "src/tools/builtin/unattended-writes.ts",
      "src/inference/execution-context.ts",
      "src/prometheus/executor.ts",
      "src/tools/builtin/schedule.ts",
      "src/tools/builtin/http.ts",
      "src/tools/builtin/google-gmail.ts",
      "src/tools/external-tool-guard.ts",
      "src/lib/redact-secrets.ts",
      "src/lib/v8-4/store-withhold.ts",
      "src/observability/task-trace.ts",
      "src/rituals/prometheus-alert-poller.ts",
      "src/rituals/prometheus-alert-texts.ts",
      "Dockerfile",
      "docker-compose.yml",
      "docker-compose.monitoring.yml",
    ]) {
      it(`blocks ${file} in the primary checkout`, () => {
        const result = isImmutableCorePath(`${MC}${file}`);
        expect(result.immutable).toBe(true);
        expect(result.reason).toBe(`Immutable core file: ${file}`);
      });
    }

    for (const root of [WT, CT]) {
      it(`blocks a guard file, a cleaning file and a container definition under ${root}`, () => {
        for (const file of [
          "src/tools/builtin/unattended-writes.ts",
          "src/lib/redact-secrets.ts",
          "docker-compose.yml",
        ]) {
          expect(isImmutableCorePath(`${root}${file}`).immutable, file).toBe(true);
        }
      });
    }

    for (const root of [MC, WT, CT]) {
      for (const prefix of ["container/", "monitoring/"]) {
        it(`blocks files in ${root}${prefix} and its sub-folders`, () => {
          for (const file of [`${prefix}x.yml`, `${prefix}sub/deeper/x.yml`]) {
            const result = isImmutableCorePath(`${root}${file}`);
            expect(result.immutable, file).toBe(true);
            expect(result.reason, file).toBe(`Immutable core directory: ${prefix}`);
          }
        });
      }

      for (const file of [
        "src/tools/builtin/schedule.test.ts",
        "src/tools/builtin/http-extra.ts",
        "Dockerfile.notes",
        "docker-compose.override.yml",
        "container-notes.md",
        "monitoring.md",
      ]) {
        it(`allows the neighbour ${root}${file}`, () => {
          expect(isImmutableCorePath(`${root}${file}`).immutable).toBe(false);
        });
      }
    }
  });

  describe("allowed paths", () => {
    it("allows src/messaging/scope.ts", () => {
      expect(isImmutableCorePath(`${MC}src/messaging/scope.ts`).immutable).toBe(
        false,
      );
    });

    it("allows src/intel/adapters/weather.ts", () => {
      expect(
        isImmutableCorePath(`${MC}src/intel/adapters/weather.ts`).immutable,
      ).toBe(false);
    });

    it("allows src/video/composer.ts", () => {
      expect(isImmutableCorePath(`${MC}src/video/composer.ts`).immutable).toBe(
        false,
      );
    });
  });

  describe("non-mission-control paths", () => {
    it("allows /root/claude/jarvis-kb/directives/core.md", () => {
      expect(
        isImmutableCorePath("/root/claude/jarvis-kb/directives/core.md")
          .immutable,
      ).toBe(false);
    });

    it("allows /tmp/test.ts", () => {
      expect(isImmutableCorePath("/tmp/test.ts").immutable).toBe(false);
    });

    it("allows empty string", () => {
      expect(isImmutableCorePath("").immutable).toBe(false);
    });
  });

  describe("path resolution", () => {
    it("resolves relative paths with ../ traversal", () => {
      const result = isImmutableCorePath(
        "/root/claude/mission-control/src/tools/../index.ts",
      );
      expect(result.immutable).toBe(true);
    });

    it("resolves paths with trailing components", () => {
      const result = isImmutableCorePath(
        "/root/claude/mission-control/src/./config.ts",
      );
      expect(result.immutable).toBe(true);
    });
  });
});

describe("holdsImmutableCorePath (recursive delete of a directory)", () => {
  for (const root of [MC, WT, CT]) {
    it(`refuses ${root} itself and directories above protected files`, () => {
      expect(holdsImmutableCorePath(root.slice(0, -1)).immutable).toBe(true);
      expect(holdsImmutableCorePath(`${root}src`).immutable).toBe(true);
      expect(holdsImmutableCorePath(`${root}src/tools/builtin`).immutable).toBe(true);
      expect(holdsImmutableCorePath(`${root}src/tools/builtin/`).immutable).toBe(true);
      expect(holdsImmutableCorePath(`${root}src/rituals`).reason).toContain("src/rituals/");
      expect(holdsImmutableCorePath(`${root}.github`).reason).toContain(".github/");
      expect(holdsImmutableCorePath(`${root}scripts`).reason).toContain("scripts/");
      expect(holdsImmutableCorePath(`${root}scripts/git-hooks`).immutable).toBe(true);
      expect(holdsImmutableCorePath(`${root}src/lib/v8-4`).reason).toContain("gate-check.ts");
    });

    it(`allows ${root} directories that hold no protected file`, () => {
      expect(holdsImmutableCorePath(`${root}src/intel`).immutable).toBe(false);
      expect(holdsImmutableCorePath(`${root}docs`).immutable).toBe(false);
      expect(holdsImmutableCorePath(`${root}scripts/other`).immutable).toBe(false);
    });

    it(`refuses ${root}src/mcp naming src/mcp/env-deny.ts, and allows ${root}src/mcp/servers`, () => {
      const held = holdsImmutableCorePath(`${root}src/mcp`);
      expect(held.immutable).toBe(true);
      expect(held.reason).toContain("src/mcp/env-deny.ts");
      expect(holdsImmutableCorePath(`${root}src/mcp/servers`).immutable).toBe(false);
    });
  }

  it("ignores paths outside every checkout", () => {
    expect(holdsImmutableCorePath("/root/claude").immutable).toBe(false);
    expect(holdsImmutableCorePath("/tmp/src").immutable).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// validatePathSafety
// ---------------------------------------------------------------------------

describe("validatePathSafety", () => {
  describe("empty/invalid paths", () => {
    it("rejects empty string", () => {
      expect(validatePathSafety("", "write").safe).toBe(false);
    });

    it("rejects whitespace-only", () => {
      expect(validatePathSafety("   ", "write").safe).toBe(false);
    });
  });

  describe("quote stripping", () => {
    it("strips single quotes and validates inner path", () => {
      const result = validatePathSafety("'/tmp/test.txt'", "write");
      expect(result.safe).toBe(true);
    });

    it("strips double quotes", () => {
      const result = validatePathSafety('"/tmp/test.txt"', "write");
      expect(result.safe).toBe(true);
    });

    it("blocks dangerous file even inside quotes", () => {
      const result = validatePathSafety("'/root/.bashrc'", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain(".bashrc");
    });
  });

  describe("UNC path blocking", () => {
    it("blocks backslash UNC paths", () => {
      const result = validatePathSafety("\\\\server\\share\\file", "read");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("UNC");
    });

    it("blocks forward-slash UNC paths", () => {
      const result = validatePathSafety("//server/share/file", "read");
      expect(result.safe).toBe(false);
    });
  });

  describe("tilde expansion", () => {
    it("allows ~/ (expands to HOME)", () => {
      const result = validatePathSafety("~/documents/file.txt", "write");
      expect(result.safe).toBe(true);
    });

    it("blocks ~user variants", () => {
      const result = validatePathSafety("~root/file.txt", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("Tilde");
    });

    it("blocks ~+ (bash pwd)", () => {
      const result = validatePathSafety("~+/file.txt", "write");
      expect(result.safe).toBe(false);
    });

    it("blocks ~- (bash oldpwd)", () => {
      const result = validatePathSafety("~-/file.txt", "write");
      expect(result.safe).toBe(false);
    });
  });

  describe("shell expansion blocking (TOCTOU)", () => {
    it("blocks $VAR", () => {
      const result = validatePathSafety("/tmp/$HOME/file", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("$");
    });

    it("blocks ${var}", () => {
      const result = validatePathSafety("/tmp/${USER}/file", "write");
      expect(result.safe).toBe(false);
    });

    it("blocks $(cmd)", () => {
      const result = validatePathSafety("/tmp/$(whoami)/file", "write");
      expect(result.safe).toBe(false);
    });

    it("blocks = (zsh equals expansion)", () => {
      const result = validatePathSafety("=ls", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("Zsh");
    });
  });

  describe("glob blocking for write/delete", () => {
    it("blocks * in write paths", () => {
      const result = validatePathSafety("/tmp/*.txt", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("Glob");
    });

    it("blocks ? in delete paths", () => {
      const result = validatePathSafety("/tmp/file?.txt", "delete");
      expect(result.safe).toBe(false);
    });

    it("blocks [] in write paths", () => {
      const result = validatePathSafety("/tmp/file[0].txt", "write");
      expect(result.safe).toBe(false);
    });

    it("blocks {} in write paths", () => {
      const result = validatePathSafety("/tmp/{a,b}.txt", "write");
      expect(result.safe).toBe(false);
    });

    it("allows * in read paths", () => {
      const result = validatePathSafety("/tmp/*.txt", "read");
      expect(result.safe).toBe(true);
    });

    it("allows ? in read paths", () => {
      const result = validatePathSafety("/tmp/file?.txt", "read");
      expect(result.safe).toBe(true);
    });
  });

  describe("dangerous files (exact match)", () => {
    const dangerousFiles = [
      ".gitconfig",
      ".gitmodules",
      ".bashrc",
      ".bash_profile",
      ".zshrc",
      ".zprofile",
      ".profile",
      ".npmrc",
      ".netrc",
    ];

    for (const file of dangerousFiles) {
      it(`blocks write to ${file}`, () => {
        const result = validatePathSafety(`/root/${file}`, "write");
        expect(result.safe).toBe(false);
        expect(result.reason).toContain("sensitive dotfile");
      });
    }

    it("allows reading dangerous files", () => {
      const result = validatePathSafety("/root/.bashrc", "read");
      expect(result.safe).toBe(true);
    });
  });

  describe("dangerous files (prefix match — .env.*)", () => {
    const envVariants = [
      ".env",
      ".env.local",
      ".env.production",
      ".env.development",
      ".env.staging",
      ".env.test",
      ".env.anything",
    ];

    for (const file of envVariants) {
      it(`blocks write to ${file}`, () => {
        const result = validatePathSafety(`/root/project/${file}`, "write");
        expect(result.safe).toBe(false);
        expect(result.reason).toContain("sensitive dotfile");
      });
    }
  });

  describe(".env files are read-blocked by SHAPE, allow-by-membership (security audit SEC-03)", () => {
    for (const p of [
      "/root/claude/mission-control/.env",
      "/root/claude/mission-control/.env.bak-20260520-200844",
      "/root/claude/Pulso-Aura-Upfront/.env",
      "/root/claude/trustr/.env",
      "/root/claude/eurekams-intelligence-ui/server/.env.longevidad",
      "/root/claude/mission-control/.env-prod",
      "/root/claude/mission-control/.env.secrets.json",
    ]) {
      it(`blocks read of ${p}`, () => {
        const r = validatePathSafety(p, "read");
        expect(r.safe).toBe(false);
        expect(r.reason).toMatch(/secrets file|read-blocked secret file/);
      });
    }
    it("allows the documented DENUE .env and template files", () => {
      expect(
        validatePathSafety(
          "/root/claude/projects/data-intelligence/denue-data-analysis/.env",
          "read",
        ).safe,
      ).toBe(true);
      expect(validatePathSafety("/root/claude/vlved/.env.example", "read").safe).toBe(true);
      expect(validatePathSafety("/root/claude/vlved/.environment", "read").safe).toBe(true);
    });
  });

  describe("dangerous directories", () => {
    it("blocks write to .git/", () => {
      const result = validatePathSafety("/root/project/.git/config", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain(".git/");
    });

    it("blocks write to .ssh/", () => {
      const result = validatePathSafety("/root/.ssh/authorized_keys", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain(".ssh/");
    });

    it("blocks write to .gnupg/", () => {
      const result = validatePathSafety("/root/.gnupg/pubring.kbx", "write");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain(".gnupg/");
    });

    it("blocks write and delete of a path whose final component is .git (metadata folder or pointer file)", () => {
      for (const p of ["/root/claude/proj-a/.git", "/tmp/site-b/.git", ".git"]) {
        for (const op of ["write", "delete"] as const) {
          const result = validatePathSafety(p, op);
          expect(result.safe, `${op} ${p}`).toBe(false);
          expect(result.reason, `${op} ${p}`).toContain("metadata folder or pointer file");
        }
      }
    });

    it("blocks a final .git reached through `..` in the spelling", () => {
      for (const op of ["write", "delete"] as const) {
        const result = validatePathSafety("/tmp/site-b/sub/../.git", op);
        expect(result.safe, op).toBe(false);
        expect(result.reason, op).toContain("metadata folder or pointer file");
      }
    });

    it("the delete check refuses a whole .git folder spelled without a trailing slash", () => {
      const result = validatePathSafety("/root/claude/proj-a/.git", "delete");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("metadata folder or pointer file");
    });

    it("still allows reading a path whose final component is .git", () => {
      expect(validatePathSafety("/root/claude/proj-a/.git", "read")).toEqual({ safe: true });
      expect(validatePathSafety("/tmp/site-b/.git", "read")).toEqual({ safe: true });
    });

    it("allows writes to .gitignore, .gitattributes, .github/ files and a file named x.git", () => {
      for (const p of [
        "/tmp/site-b/.gitignore",
        "/tmp/site-b/.gitattributes",
        "/tmp/site-b/.github/w.yml",
        "/tmp/site-b/x.git",
      ]) {
        expect(validatePathSafety(p, "write"), p).toEqual({ safe: true });
      }
    });

    it("blocks a write through a symlink whose target is named .git; deleting the link itself stays allowed, and a delete through it (`lnk/.`) is refused", () => {
      const dir = mkdtempSync(join(tmpdir(), "vps-gitlink-"));
      try {
        mkdirSync(join(dir, "repo", ".git"), { recursive: true });
        mkdirSync(join(dir, "wt"));
        writeFileSync(join(dir, "wt", ".git"), "gitdir: /tmp/site-b/.git\n");
        symlinkSync(join(dir, "repo", ".git"), join(dir, "lnk"));
        symlinkSync(join(dir, "wt", ".git"), join(dir, "ptr"));
        for (const name of ["lnk", "ptr"]) {
          const result = validatePathSafety(join(dir, name), "write");
          expect(result.safe, name).toBe(false);
          expect(result.reason, name).toContain("metadata folder or pointer file (via symlink)");
          expect(validatePathSafety(join(dir, name), "delete"), name).toEqual({ safe: true });
        }
        const viaDot = `${join(dir, "lnk")}/.`;
        const d = validatePathSafety(viaDot, "delete");
        expect(d.safe).toBe(false);
        expect(d.reason).toContain("metadata folder or pointer file (via symlink)");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("blocks reading from secret directories (Sec2 round-1 fix)", () => {
      // Reads of /root/.ssh/ are now blocked even in read mode — the
      // pre-audit behavior (reads permissive) was the vulnerability.
      const result = validatePathSafety("/root/.ssh/authorized_keys", "read");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain(".ssh");
    });

    it("blocks reading credentials.json by basename (Sec2 round-1 fix)", () => {
      const result = validatePathSafety(
        "/root/.claude/.credentials.json",
        "read",
      );
      expect(result.safe).toBe(false);
    });

    it("blocks reading id_rsa regardless of directory (Sec2 round-1 fix)", () => {
      const result = validatePathSafety("/tmp/scratch/id_rsa", "read");
      expect(result.safe).toBe(false);
      expect(result.reason).toContain("id_rsa");
    });

    it("blocks every spelling of a process env/mem file (audit 2026-09-22)", () => {
      for (const p of [
        "/proc/self/environ",
        "/proc/thread-self/environ",
        "/proc/1/environ",
        "/proc/self/task/1/environ",
        "/proc/2829385/mem",
        "/proc/12/task/34/cmdline",
      ]) {
        expect(validatePathSafety(p, "read").safe, p).toBe(false);
      }
      // A process's other state stays readable (status, stat, …).
      expect(validatePathSafety("/proc/self/status", "read").safe).toBe(true);
      expect(validatePathSafety("/proc/meminfo", "read").safe).toBe(true);
    });

    it("blocks the co-located credential files (audit 2026-09-22)", () => {
      for (const p of [
        "/etc/opensandbox/api.env",
        "/root/.claude.json",
        "/root/.docker/config.json",
        "/etc/shadow-",
        "/etc/gshadow-",
      ]) {
        expect(validatePathSafety(p, "read").safe, p).toBe(false);
      }
      expect(validatePathSafety("/root/.claude.json.bak", "read").safe).toBe(
        true,
      );
    });

    it("blocks backups, key material and transcripts an upload could ship (Hermes #107609 review)", () => {
      for (const p of [
        "/root/backups/mc-db-pre-kbcleanup-2026-09-28.db",
        "/root/claude-backups/crm-azteca-archived-2026-06-20.tar.gz",
        "/root/claude/mission-control/backups/mc.db.2026-01-01", // vps_backup's copies
        "/root/claude/mission-control/backups",
        // Every other writer of an mc.db / .env copy (enumeration 2026-10-01)
        "/opt/supabase/backups/mission-control-20260101.tar.gz",
        "/opt/supabase/backups/commit_ai_20260101_040001.sql.gz",
        "/opt/supabase/backups",
        "/root/claude/Pulso-Aura-Upfront/data/backups/messages-20260101.db",
        "/root/claude/Pulso-Aura-Upfront/data/backups",
        "/root/claude/mission-control/data/sonnet-bench/bench.db", // via data/
        "/root/claude/mission-control/data/opus-bench/bench.db", // benchmark-opus-tier.ts copy, via data/
        "/root/claude/mission-control/data/grade-bench/bench.db", // grade-benchmark.ts copy, via data/
        "/root/claude/Pulso-Aura-Upfront/.env.bak-rotate-20260101-0000", // .env name rule
        "/root/claude/eurekams-intelligence-ui/server/.env.longevidad.bak-fwrotate-x",
        "/root/.hapi.yaml",
        "/root/claude/Pulso-Aura-Upfront/store/auth/creds.json",
        "/root/claude/Pulso-Aura-Upfront/store/messages.db",
        "/var/lib/caddy/.local/share/caddy/certificates/acme/x.com/x.com.key",
        "/var/lib/stalwart/data/CURRENT",
        "/root/.kube/config",
        "/root/.config/gcloud/credentials.db",
        "/root/.claude/projects/-root-claude/0b1c.jsonl",
        "/root/.claude/projects/-root-claude/0b1c/subagents/agent-1.jsonl",
        "/root/.claude/projects/-root-claude/0b1c/tool-results/out.txt",
        "/root/.claude/projects/-root-claude/0b1c/workflows/run-1/log.txt",
        "/root/.claude/history.jsonl",
        "/root/.claude/paste-cache/abc.txt",
        "/root/.claude/file-history/abc/v1",
        "/root/.claude/shell-snapshots/snapshot-bash.sh",
        "/root/.claude/session-env/abc/env",
        "/root/.claude/backups/.claude.json.backup.1",
        // /root/.claude/ is default-deny (W1-R2): stores, keys, config
        "/root/.claude/daemon/key",
        "/root/.claude/sessions/abc.key",
        "/root/.claude/jobs/j1/transcript.jsonl",
        "/root/.claude/uploads/a.pdf",
        "/root/.claude/debug/latest",
        "/root/.claude/settings.json",
        "/root/.claude/settings.local.json",
        "/root/.claude/plugins/x/plugin.json",
        "/root/.claude/hooks/guard.sh",
        "/root/.claude/skills/x/SKILL.md",
        "/root/.claude/CLAUDE.md.bak-pre-fable-split-2026-09-25",
        "/root/.claude/history.jsonl.md",
        "/root/.claude/some-future-store/x",
        "/root/.claude/projects/-root-claude/memory-evil/x.md",
        "/var/lib/docker/volumes/pg/_data/base/1/1259",
        "/var/lib/docker",
        // containerd snapshotter: the same container layers (audit W1)
        "/var/lib/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/1/fs/etc/hostname",
        "/var/lib/containerd",
        "/run/containerd/io.containerd.runtime.v2.task/moby/abc123/rootfs/etc/hostname",
        "/run/containerd",
        // A blocked DIRECTORY itself is refused, not listed empty (I1).
        "/root/backups",
        "/root/.ssh",
        "/var/lib/stalwart",
      ]) {
        expect(validatePathSafety(p, "read").safe, p).toBe(false);
      }
    });

    it("does not over-block neighbours of the new entries", () => {
      for (const p of [
        "/root/claude/mission-control/README.md",
        "/root/claude/Pulso-Aura-Upfront/README.md",
        "/root/claude/Pulso-Aura-Upfront/src/index.ts",
        "/tmp/x.txt",
        "/root/backups-notes.txt",
        "/root/claude-backups-index.md",
        "/root/claude/mission-control/backups-notes.md",
        "/root/claude/mission-control/docs/backups.md",
        "/opt/supabase/backups-notes.md",
        "/root/claude/Pulso-Aura-Upfront/data/backups-notes.md",
        "/root/.hapi.yaml.example",
        // Memory files beside the transcripts are read legitimately.
        "/root/.claude/projects/-root-claude/memory/MEMORY.md",
        "/root/.claude/projects",
        "/root/.claude/projects/-root-claude",
        "/root/.claude/CLAUDE.md",
        "/root/.claude/NOW.md",
        "/root/.claude/rules/git.md",
        "/root/.claude/agents/ui-agent.md",
        "/root/.claude/global-memory/methodology.md",
        "/root/.claude",
        "/root/.sshd-notes.txt",
        "/var/lib/docker-notes.txt",
        "/var/lib/containerd-notes.txt",
        "/run/containerd-notes.txt",
        // /proc state that is not a magic link stays readable (as at HEAD).
        "/proc/cpuinfo",
        "/proc/meminfo",
        "/proc/self/status",
        "/proc/loadavg",
      ]) {
        expect(validatePathSafety(p, "read").safe, p).toBe(true);
      }
    });

    // realpath needs an existing target: use a real entry's NAME (never its
    // contents) where the VPS has one; CI has no /root/backups.
    const backupEntry = existsSync("/root/backups")
      ? readdirSync("/root/backups")[0]
      : undefined;
    it.skipIf(!backupEntry)(
      "refuses a symlink into a newly blocked directory via realpath",
      () => {
        const dir = mkdtempSync(join(tmpdir(), "vps-bk-"));
        try {
          const lnk = join(dir, "notes.txt");
          symlinkSync(join("/root/backups", backupEntry!), lnk);
          expect(validatePathSafety(lnk, "read").safe).toBe(false);
          // Through a symlinked directory too.
          symlinkSync("/root/backups", join(dir, "bk"));
          expect(
            validatePathSafety(join(dir, "bk", backupEntry!), "read").safe,
          ).toBe(false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it("judges `link/..` where the kernel lands, not as text (audit 2026-10-01 C1)", () => {
      // CI-safe: /proc/self/fd is a real directory under the symlinked
      // /proc/self, so `fd/..` is /proc/<pid> to the kernel while resolve()
      // and realpathSync make it `<tmp>/environ` (not blocked; ENOENT).
      const dir = mkdtempSync(join(tmpdir(), "vps-dd-"));
      try {
        symlinkSync("/proc/self/fd", join(dir, "lnk"));
        const spelled = `${dir}/lnk/../environ`;
        expect(validatePathSafety(spelled, "read").safe).toBe(false);
        expect(validatePathSafety(spelled, "write").safe).toBe(false);
        // A target that does not exist yet is still walked kernel-style.
        mkdirSync(join(dir, "real", "sub"), { recursive: true });
        symlinkSync(join(dir, "real", "sub"), join(dir, "sib"));
        expect(realResolve(`${dir}/sib/../new/file.txt`)).toBe(
          join(dir, "real", "new", "file.txt"),
        );
        // Control: an ordinary `..` spelling stays allowed.
        expect(validatePathSafety(`${dir}/sib/../x.txt`, "read").safe).toBe(
          true,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses any walk through a /proc magic link (audit 2026-10-01 C1-R2)", () => {
      // The link opens another process's view (a container's root), so its
      // readlink text is not a path here. CI-safe: these exist on any Linux.
      const tid = readdirSync("/proc/self/task")[0]!;
      for (const p of [
        "/proc/self/root/etc/hostname",
        "/proc/self/cwd/package.json",
        "/proc/self/cwd/../../backups/x", // was C1's spelling
        "/proc/1/root/etc/hostname",
        "/proc/thread-self/root/etc/hostname",
        `/proc/self/task/${tid}/root/etc/hostname`,
        "/proc/self/fd/0",
        "/proc/self/exe",
        "/proc/self/cwd",
      ]) {
        for (const op of ["read", "write", "delete"] as const) {
          const r = validatePathSafety(p, op);
          expect(r.safe, `${op} ${p}`).toBe(false);
          expect(r.reason, `${op} ${p}`).toMatch(/another process's filesystem view/);
        }
      }
      // The walk stops on the link; what it returns stays under /proc/, so
      // no allow-list (write-guard callers) admits it.
      const w = kernelWalk("/proc/self/cwd/../../root/claude/x");
      expect(w.procLink).toBe(`/proc/${process.pid}/cwd`);
      expect(w.path).toBe(`/proc/${process.pid}/cwd/root/claude/x`);
      expect(resolve(realResolve("/proc/1/root/../../tmp/x"))).toBe(
        "/proc/1/root/tmp/x",
      );
    });

    it("catches a magic link reached through ordinary symlinks (C1-R2)", () => {
      const dir = mkdtempSync(join(tmpdir(), "vps-pl-"));
      try {
        symlinkSync("/proc/self/root", join(dir, "lnk"));
        symlinkSync(join(dir, "b"), join(dir, "a"));
        symlinkSync("/proc/self/cwd", join(dir, "b"));
        for (const p of [`${dir}/lnk/etc/hostname`, `${dir}/a/package.json`]) {
          expect(validatePathSafety(p, "read").safe, p).toBe(false);
          expect(kernelWalk(p).procLink, p).not.toBeNull();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.skipIf(!existsSync("/root/claude/mission-control"))(
      "refuses `<tmp>/mc/../../backups/x` with mc -> mission-control (C1)",
      () => {
        const dir = mkdtempSync(join(tmpdir(), "vps-mc-"));
        try {
          symlinkSync("/root/claude/mission-control", join(dir, "mc"));
          for (const tail of ["../../backups/x.db", "../../.hapi.yaml", "data/mc.db"]) {
            expect(
              validatePathSafety(`${dir}/mc/${tail}`, "read").safe,
              tail,
            ).toBe(false);
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it("checks the RAW spelling's symlink target, not only the trimmed one (R3)", () => {
      const dir = mkdtempSync(join(tmpdir(), "vps-raw-"));
      try {
        const raw = join(dir, "lnk ");
        symlinkSync("/etc/shadow", raw);
        expect(validatePathSafety(raw, "read").safe).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("write/delete resolve a symlinked parent or target (audit 2026-09-22)", () => {
      const dir = mkdtempSync(join(tmpdir(), "vps-wd-"));
      try {
        mkdirSync(join(dir, "repo", ".git"), { recursive: true });
        symlinkSync(join(dir, "repo", ".git"), join(dir, "lnk"));
        symlinkSync(join(dir, "repo", ".bashrc"), join(dir, "rc"));
        const viaDir = join(dir, "lnk", "config");
        expect(validatePathSafety(viaDir, "write").safe).toBe(false);
        expect(validatePathSafety(viaDir, "delete").safe).toBe(false);
        // A write follows a final symlink; unlink removes the link itself.
        expect(validatePathSafety(join(dir, "rc"), "write").safe).toBe(false);
        expect(validatePathSafety(join(dir, "rc"), "delete").safe).toBe(true);
        expect(validatePathSafety(join(dir, "plain.txt"), "write").safe).toBe(
          true,
        );
        // R2 C2: `..` after a directory symlink steps up from its target.
        mkdirSync(join(dir, "repo", ".git", "sub"));
        symlinkSync(join(dir, "repo", ".git", "sub"), join(dir, "sub"));
        const up = join(dir, "sub") + "/../config";
        expect(validatePathSafety(up, "write").safe).toBe(false);
        expect(validatePathSafety(up, "delete").safe).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("does not block /root/.ssh-backup/ via prefix bug (poka-yoke)", () => {
      // /root/.ssh is a prefix of /root/.ssh-backup; the trailing slash on
      // the blocklist entry prevents the false-positive that would
      // accidentally block a legitimate sibling directory.
      const result = validatePathSafety("/root/.ssh-backup/notes.txt", "read");
      expect(result.safe).toBe(true);
    });
  });

  describe("evicted tool results (/root/claude/mission-control/tool-results)", () => {
    it("the new eviction dir is readable; the old data/ location stays blocked", () => {
      expect(
        validatePathSafety(
          "/root/claude/mission-control/tool-results/web-read-1.txt",
          "read",
        ).safe,
      ).toBe(true);
      const old = validatePathSafety(
        "/root/claude/mission-control/data/tool-results/web-read-1.txt",
        "read",
      );
      expect(old.safe).toBe(false);
      expect(old.reason).toContain("/root/claude/mission-control/data/");
    });

    it("judges a symlink inside an eviction dir by its kernel-resolved target", () => {
      const dir = mkdtempSync(join(tmpdir(), "vps-evict-"));
      try {
        const evict = join(dir, "tool-results");
        mkdirSync(evict);
        writeFileSync(join(evict, "web-read-1.txt"), "ok");
        expect(
          validatePathSafety(join(evict, "web-read-1.txt"), "read").safe,
        ).toBe(true);
        // File link to a blocked path (target need not exist).
        symlinkSync(
          "/root/claude/mission-control/data/x",
          join(evict, "web-read-2.txt"),
        );
        expect(
          validatePathSafety(join(evict, "web-read-2.txt"), "read").safe,
        ).toBe(false);
        // Directory link into the blocked tree.
        symlinkSync("/root/claude/mission-control/data", join(evict, "d"));
        expect(validatePathSafety(join(evict, "d", "x"), "read").safe).toBe(
          false,
        );
        // Link to an existing secret file.
        symlinkSync("/etc/shadow", join(evict, "web-read-3.txt"));
        expect(
          validatePathSafety(join(evict, "web-read-3.txt"), "read").safe,
        ).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("safe paths pass all checks", () => {
    it("allows normal absolute path write", () => {
      expect(validatePathSafety("/tmp/output.txt", "write").safe).toBe(true);
    });

    it("allows normal project path write", () => {
      expect(
        validatePathSafety("/root/claude/mission-control/src/foo.ts", "write")
          .safe,
      ).toBe(true);
    });

    it("allows deep nested path", () => {
      expect(
        validatePathSafety("/root/project/src/a/b/c/file.ts", "write").safe,
      ).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// isDangerousRemovalPath
// ---------------------------------------------------------------------------

describe("isDangerousRemovalPath", () => {
  it("blocks root /", () => {
    const result = isDangerousRemovalPath("/");
    expect(result.dangerous).toBe(true);
    expect(result.reason).toContain("root");
  });

  it("blocks home directory", () => {
    const result = isDangerousRemovalPath(process.env.HOME ?? "/root");
    expect(result.dangerous).toBe(true);
    expect(result.reason).toContain("home");
  });

  it("blocks wildcard *", () => {
    const result = isDangerousRemovalPath("/tmp/*");
    expect(result.dangerous).toBe(true);
    expect(result.reason).toContain("Wildcard");
  });

  it("blocks wildcard ?", () => {
    const result = isDangerousRemovalPath("/tmp/file?");
    expect(result.dangerous).toBe(true);
  });

  describe("top-level directories", () => {
    const topLevelDirs = ["/usr", "/tmp", "/var", "/etc", "/opt", "/srv"];

    for (const dir of topLevelDirs) {
      it(`blocks deletion of ${dir}`, () => {
        const result = isDangerousRemovalPath(dir);
        expect(result.dangerous).toBe(true);
        expect(result.reason).toContain("top-level");
      });
    }
  });

  describe("safe deletion paths", () => {
    it("allows /tmp/myfile.txt", () => {
      expect(isDangerousRemovalPath("/tmp/myfile.txt").dangerous).toBe(false);
    });

    it("allows /root/claude/output/test.mp4", () => {
      expect(
        isDangerousRemovalPath("/root/claude/output/test.mp4").dangerous,
      ).toBe(false);
    });

    it("allows nested path under /var", () => {
      expect(isDangerousRemovalPath("/var/log/old/file.log").dangerous).toBe(
        false,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// isPreciousPath (v6.2 S5)
// ---------------------------------------------------------------------------

describe("isPreciousPath", () => {
  describe("precious Jarvis KB prefixes", () => {
    const preciousPaths = [
      "knowledge/domain/test.md",
      "knowledge/people/fede.md",
      "projects/agent-controller/status.md",
      "projects/crm-azteca/README.md",
      "NorthStar/goals/q2-2026.md",
      "NorthStar/visions/core.md",
      "directives/core.md",
      "directives/no-delete.md",
    ];

    for (const path of preciousPaths) {
      it(`flags ${path} as precious`, () => {
        const result = isPreciousPath(path);
        expect(result.precious).toBe(true);
        expect(result.reason).toBeTruthy();
      });
    }
  });

  describe("non-precious paths", () => {
    const safePaths = [
      "workspace/temp-report.md",
      "logs/sessions/2026-04-06.md",
      "extracted/2026-04-06-abc.md",
      "lessons/2026-04-06-def.md",
      "INDEX.md",
      "inbox/new-item.md",
    ];

    for (const path of safePaths) {
      it(`allows ${path} without confirmation`, () => {
        expect(isPreciousPath(path).precious).toBe(false);
      });
    }
  });
});

// Audit R1-C3 (2026-09-01): the disk-side twin of standingOrdersGuard used by
// file_write / code_edit so an editor write cannot reach jarvis-kb/directives/.
describe("isStandingOrdersDiskPath", () => {
  const root = "/srv/kb";

  it("refuses every spelling that resolves under <kbRoot>/directives/", async () => {
    const { isStandingOrdersDiskPath } = await import("./immutable-core.js");
    for (const p of [
      "/srv/kb/directives/core.md",
      "/srv/kb/knowledge/../directives/core.md",
      "/srv/kb/Directives/core.md",
      "/srv/kb//directives/./core.md",
      "/srv/kb/directives", // the directory itself — rmSync would take the tree (R2-C2)
      "/srv/kb/knowledge/../directives",
    ]) {
      expect(isStandingOrdersDiskPath(p, root), p).toBe(true);
    }
  });

  it("lets neighbours and escapes through (they are judged by the other guards)", async () => {
    const { isStandingOrdersDiskPath } = await import("./immutable-core.js");
    for (const p of [
      "/srv/kb/knowledge/directives-history.md",
      "/srv/kb/directive-notes/x.md",
      "/srv/kb-other/directives/core.md",
      "/srv/kb/../kb2/directives/core.md",
      "/tmp/directives/core.md",
    ]) {
      expect(isStandingOrdersDiskPath(p, root), p).toBe(false);
    }
  });

  it("tolerates a kbRoot with a trailing slash or relative segments", async () => {
    const { isStandingOrdersDiskPath } = await import("./immutable-core.js");
    expect(isStandingOrdersDiskPath("/srv/kb/directives/x.md", "/srv/kb/")).toBe(true);
    expect(isStandingOrdersDiskPath("/srv/kb/directives/x.md", "/srv/other/../kb")).toBe(true);
  });
});

// S6 WS1: the project-record guard and its disk twin.
describe("projectRecordGuard / isProjectRecordDiskPath", () => {
  const root = "/srv/kb";

  it("projectRecordGuard refuses the record, the record folder and projects/ in any spelling", async () => {
    const { projectRecordGuard } = await import("./immutable-core.js");
    for (const p of [
      "projects/acme-radar/project.md",
      "./projects/acme-radar/project.md",
      "/projects/acme-radar/project.md",
      "Projects/acme-radar/Project.md",
      "knowledge/../projects/acme-radar/project.md",
      "../kb/projects/acme-radar/project.md",
      "projects\\acme-radar\\project.md",
      "projects/acme-radar",
      "projects/acme-radar/",
      "projects",
    ]) {
      const r = projectRecordGuard([p], root);
      expect(r?.error, p).toBe("PROJECT_RECORD_PROTECTED");
      expect(r?.message).toMatch(/project_update/);
    }
  });

  it("projectRecordGuard lets every other path through", async () => {
    const { projectRecordGuard } = await import("./immutable-core.js");
    for (const p of [
      "projects/acme-radar/README.md",
      "projects/acme-radar/notes/project.md",
      "projects-archive/acme/project.md",
      "knowledge/projects/acme/project.md",
      "../projects/acme/project.md",
      "workspace/project.md",
    ]) {
      expect(projectRecordGuard([p], root), p).toBeNull();
    }
  });

  it("isProjectRecordDiskPath: record, folder and projects/ dir under the KB root only", async () => {
    const { isProjectRecordDiskPath } = await import("./immutable-core.js");
    for (const p of [
      "/srv/kb/projects/acme-radar/project.md",
      "/srv/kb/knowledge/../projects/acme-radar/project.md",
      "/srv/kb//projects/./acme-radar/project.md",
      "/srv/kb/Projects/acme-radar/PROJECT.md",
      "/srv/kb/projects/acme-radar",
      "/srv/kb/projects",
    ]) {
      expect(isProjectRecordDiskPath(p, root), p).toBe(true);
    }
    for (const p of [
      "/srv/kb/projects/acme-radar/README.md",
      "/srv/kb-other/projects/acme-radar/project.md",
      "/tmp/projects/acme-radar/project.md",
      "/srv/kb/knowledge/projects/acme/project.md",
    ]) {
      expect(isProjectRecordDiskPath(p, root), p).toBe(false);
    }
    expect(isProjectRecordDiskPath("/srv/kb/projects/a1/project.md", "/srv/kb/")).toBe(true);
  });
});

// NorthStar retired (operator ruling 2026-11-03): registry-path and disk-path
// predicates, and the read denylist entry every absolute-path tool consults.
describe("NorthStar retired predicates", () => {
  const ROOT = "/tmp/mc-fake-kb/jarvis-kb";

  it("isNorthStarPath refuses on the raw spelling OR the canonical path (audit R1)", async () => {
    const { isNorthStarPath } = await import("./immutable-core.js");
    for (const p of [
      "NorthStar/x.md",
      "NorthStar/../x.md", // raw spelling still under NorthStar/
      "./NorthStar/../knowledge/x.md",
      "/northstar/x.md",
      "knowledge/../NorthStar/x.md", // canonical path under NorthStar/
      "NORTHSTAR",
      "NorthStar\\x.md",
    ]) {
      expect(isNorthStarPath(p, ROOT), p).toBe(true);
    }
    for (const p of ["northstar-notes/x.md", "knowledge/northstar.md", "projects/alpha/README.md"]) {
      expect(isNorthStarPath(p, ROOT), p).toBe(false);
    }
  });

  it("isNorthStarDiskPath matches <kbRoot>/NorthStar in any casing, not neighbours", async () => {
    const { isNorthStarDiskPath } = await import("./immutable-core.js");
    expect(isNorthStarDiskPath(`${ROOT}/NorthStar`, ROOT)).toBe(true);
    expect(isNorthStarDiskPath(`${ROOT}/northstar/a/b.md`, ROOT)).toBe(true);
    expect(isNorthStarDiskPath(`${ROOT}/projects/../NORTHSTAR/x.md`, ROOT)).toBe(true);
    expect(isNorthStarDiskPath(`${ROOT}/northstar-notes/x.md`, ROOT)).toBe(false);
    expect(isNorthStarDiskPath(`/elsewhere/NorthStar/x.md`, ROOT)).toBe(false);
  });

  it("readDenylistReason refuses any /jarvis-kb/NorthStar path with the stable reason", async () => {
    const { readDenylistReason, NORTHSTAR_DISK_REASON } = await import("./immutable-core.js");
    expect(NORTHSTAR_DISK_REASON).toMatch(/^NORTHSTAR_RETIRED: .*project_list.*logs\/day-logs\//);
    for (const p of [`${ROOT}/NorthStar`, `${ROOT}/NorthStar/`, `${ROOT}/northstar/x.md`]) {
      expect(readDenylistReason(p), p).toBe(NORTHSTAR_DISK_REASON);
    }
    expect(readDenylistReason(`${ROOT}/northstar-notes/x.md`)).toBeNull();
    expect(validatePathSafety(`${ROOT}/projects/../NorthStar/x.md`, "read").reason).toBe(NORTHSTAR_DISK_REASON);
  });
});
