/**
 * A `wc` check that reads its file through an input redirect: which shapes the
 * read-only grammar accepts, where such a check runs, and how its path is
 * rewritten. The commands are strings handed to the functions; none is run.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, initDatabase } from "../../db/index.js";
import { declareGates, listGates } from "./gates.js";
import {
  evaluateLedger,
  isReadOnlyCheck,
  resolveCheckCommand,
  resolveCheckCwd,
  type CheckExecutor,
} from "./gate-check.js";

describe("isReadOnlyCheck — an input redirect in a wc segment", () => {
  it.each([
    "wc -c < projects/a.md",
    "wc -c <projects/a.md",
    "wc -c < projects/a.md 2>/dev/null",
    "wc -l < 'projects/a b.md'",
    "test -f projects/a.md && wc -c < projects/a.md",
    "wc -c < projects/a.md | tr -d ' '",
    "wc -c  <  projects/a.md",
    "wc < projects/a.md < projects/b.md",
    "wc < projects/a.md -c",
  ])("accepts: %s", (cmd) => {
    expect(isReadOnlyCheck(cmd)).toBe(true);
  });

  it.each([
    "grep x < projects/a.md",
    "grep wc < projects/a.md",
    "cat < projects/a.md",
    "< projects/a.md wc -c",
    // The target is not the segment's first word: dash runs `-c` here.
    "< wc -c projects/a.md",
    "wc -c<projects/a.md",
    "wc -c'x'<projects/a.md",
    "wc -c << projects/a.md",
    "wc -c <<< projects/a.md",
    "wc -c <> projects/a.md",
    "wc -c <& projects/a.md",
    "wc -c <&0",
    "wc -c < >projects/a.md",
    "wc -c <",
    "wc -c < ",
    "wc -c < | cat",
    "wc -c < ; true",
    "wc -c < && true",
    "wc -c < 2>/dev/null",
    "wc -c 0< projects/a.md",
    "wc -c < $HOME/a.md",
    'wc -c < "projects/a.md"',
    "wc -c < projects/a.md > projects/b.md",
    "wc -c < projects/a.md >> projects/b.md",
    "wc -c < (cat projects/a.md)",
    "wc -c < projects/a.md 2>&1",
    "/usr/bin/wc -c < projects/a.md",
    "echo x | wc -c < projects/a.md | tee projects/a.md",
    "wc -c < projects/a.md; grep x < projects/a.md",
  ])("refuses: %s", (cmd) => {
    expect(isReadOnlyCheck(cmd)).toBe(false);
  });
});

describe("resolveCheckCwd — a wc check with an input redirect", () => {
  const depsWith = (...files: string[]) => ({
    kbRoot: "/x/kb",
    processCwd: "/x/repo",
    exists: (p: string) => files.includes(p),
  });

  it("runs in the notes folder when the file exists only there", () => {
    expect(
      resolveCheckCwd("wc -c < projects/a.md 2>/dev/null", depsWith("/x/kb/projects/a.md")),
    ).toBe("/x/kb");
  });

  it("keeps the default folder when the file exists only under the process folder", () => {
    expect(
      resolveCheckCwd("wc -c < projects/a.md 2>/dev/null", depsWith("/x/repo/projects/a.md")),
    ).toBeUndefined();
  });

  it("keeps the default folder for an input redirect in a grep segment", () => {
    expect(
      resolveCheckCwd("grep x < projects/a.md", depsWith("/x/kb/projects/a.md")),
    ).toBeUndefined();
  });

  it("keeps the default folder when the target is named like a write verb", () => {
    expect(resolveCheckCwd("wc -c < tee", depsWith("/x/kb/tee"))).toBeUndefined();
    expect(isReadOnlyCheck("wc -c < projects/tee")).toBe(true);
    expect(resolveCheckCwd("wc -c < projects/tee", depsWith("/x/kb/projects/tee"))).toBeUndefined();
  });
});

describe("resolveCheckCommand — a wc check with an input redirect", () => {
  it("rewrites an absolute target on the guessed root to the notes folder", () => {
    const resolved = resolveCheckCommand("wc -c < /x/projects/a.md", {
      kbRoot: "/x/kb",
      processCwd: "/x/repo",
      exists: (p) => p === "/x/kb/projects/a.md",
      kbTopDirs: ["projects"],
    });
    expect(resolved.command).toBe("wc -c < /x/kb/projects/a.md");
    expect(resolved.rewritten).toEqual(["/x/projects/a.md"]);
  });
});

describe("evaluateLedger — a wc check with an input redirect", () => {
  let kbRoot: string;
  let savedKb: string | undefined;
  beforeEach(() => {
    initDatabase(":memory:");
    kbRoot = mkdtempSync(join(tmpdir(), "gate-input-redirect-kb-"));
    mkdirSync(join(kbRoot, "projects/zz-gate-redirect-test"), { recursive: true });
    writeFileSync(join(kbRoot, "projects/zz-gate-redirect-test/README.md"), "seventeen bytes.\n");
    savedKb = process.env.JARVIS_KB_MIRROR_DIR;
    process.env.JARVIS_KB_MIRROR_DIR = kbRoot;
  });
  afterEach(() => {
    if (savedKb === undefined) delete process.env.JARVIS_KB_MIRROR_DIR;
    else process.env.JARVIS_KB_MIRROR_DIR = savedKb;
    rmSync(kbRoot, { recursive: true, force: true });
    closeDatabase();
  });

  it("runs in the notes folder, is met, and its evidence says so", async () => {
    const cmd = "wc -c < projects/zz-gate-redirect-test/README.md 2>/dev/null";
    declareGates("t-redirect", [{ criterion: "README has text", check: cmd, expect: "gt 5" }], "plan");
    const seen: Array<{ cmd: string; cwd: string | undefined }> = [];
    const exec: CheckExecutor = async (command, opts) => {
      seen.push({ cmd: command, cwd: opts.cwd });
      return { output: "17\n", exitCode: 0, timedOut: false };
    };
    const v = await evaluateLedger({ taskId: "t-redirect", exec, timeoutMs: 1000 });
    expect(seen).toEqual([{ cmd, cwd: kbRoot }]);
    expect(v.verdict).toBe("met");
    expect(listGates("t-redirect")[0]!.evidence).toMatch(/^\[cwd=kb\]/);
  });
});
