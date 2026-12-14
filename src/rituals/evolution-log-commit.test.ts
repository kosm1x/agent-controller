import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

// commitEvolutionLogIfDirty runs its git children through promisified
// execFile (async since 2026-10-26, MCEventLoopBlock). Hoisted so vi.mock can
// see them.
const { execFileMock, stdinEndMock, realpath } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  stdinEndMock: vi.fn(),
  // identity: realpathSync returns its argument (the default checkout, which
  // a test does not read from disk); otherwise the real realpathSync.
  realpath: { identity: false },
}));

vi.mock("fs", async (orig) => {
  const actual = await orig<typeof import("fs")>();
  const realpathSync = Object.assign(
    (p: string, ...rest: unknown[]) =>
      realpath.identity
        ? p
        : (actual.realpathSync as (...a: unknown[]) => string)(p, ...rest),
    { native: actual.realpathSync.native },
  );
  return { ...actual, realpathSync };
});

type ChildErr = Error & { stdout?: string; stderr?: string; code?: number };
type ChildCb = (err: ChildErr | null, stdout: string, stderr: string) => void;

/**
 * Callback-style child mock with the real `(…, cb) => cb(err, stdout, stderr)`
 * shape. `execFileMock` records the call (args without the callback) and
 * returns stdout (or a promise of it, to hold the child open until the test
 * releases it) or throws; the result is delivered on setImmediate, like a real
 * child. Real execFile carries util.promisify.custom resolving
 * `{stdout, stderr}` with `.child` on the promise — mirrored here so
 * promisify() sees the same shape.
 */
vi.mock("child_process", () => {
  const fail = (cb: ChildCb, e: unknown) => {
    const err = e as ChildErr;
    setImmediate(() => cb(err, err.stdout ?? "", err.stderr ?? ""));
  };
  const child = (...args: unknown[]) => {
    const cb = args.pop() as ChildCb;
    try {
      Promise.resolve(execFileMock(...args)).then(
        (out) => setImmediate(() => cb(null, (out as string) ?? "", "")),
        (e) => fail(cb, e),
      );
    } catch (e) {
      fail(cb, e);
    }
  };
  Object.defineProperty(child, Symbol.for("nodejs.util.promisify.custom"), {
    value: (...args: unknown[]) =>
      Object.assign(
        new Promise((res, rej) =>
          child(...args, ((err, stdout, stderr) =>
            err ? rej(err) : res({ stdout, stderr })) as ChildCb),
        ),
        { child: { stdin: { end: stdinEndMock } } },
      ),
  });
  return { execFile: child };
});

import {
  commitEvolutionLogIfDirty,
  commitEvolutionLogIn,
} from "./evolution-log-commit.js";

/** Sub-command (first git arg) of each recorded child, in call order. */
const subcommands = () =>
  execFileMock.mock.calls.map((c) => (c[1] as string[])[0]);

const LINK_REL = "docs/EVOLUTION-LOG.md";
const REAL_REL = "docs/evolution-log/EVOLUTION-LOG.md";

/** A throwaway checkout folder under the OS temp dir, removed after each test. */
let dir = "";
const mkCheckout = (): string => {
  const d = mkdtempSync(join(tmpdir(), "evo-log-commit-"));
  mkdirSync(join(d, "docs/evolution-log"), { recursive: true });
  return d;
};
/** docs/EVOLUTION-LOG.md is a regular file. */
const fileLayout = (d: string): void => writeFileSync(join(d, LINK_REL), "# log\n");
/** docs/EVOLUTION-LOG.md is a link to `target` (relative to docs/). */
const linkLayout = (d: string, target = "evolution-log/EVOLUTION-LOG.md"): void =>
  symlinkSync(target, join(d, LINK_REL));

beforeEach(() => {
  realpath.identity = false;
  dir = mkCheckout();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("commitEvolutionLogIfDirty", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    stdinEndMock.mockReset();
    fileLayout(dir);
  });

  it("no-ops (no commit) when the log has no uncommitted changes", async () => {
    execFileMock.mockReturnValueOnce("   "); // git status --porcelain → blank
    const res = await commitEvolutionLogIn(dir);
    expect(res).toEqual({ committed: false, reason: "clean" });
    // Only `git status` ran — no commit, no rev-parse.
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][1]).toEqual([
      "status",
      "--porcelain",
      "--",
      "docs/EVOLUTION-LOG.md",
    ]);
  });

  it("commits ONLY docs/EVOLUTION-LOG.md, pathspec-scoped, when dirty", async () => {
    execFileMock
      .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n") // status: dirty
      .mockReturnValueOnce("") // add
      .mockReturnValueOnce("") // commit
      .mockReturnValueOnce("abc1234\n"); // rev-parse --short HEAD

    const res = await commitEvolutionLogIn(dir);
    expect(res).toEqual({
      committed: true,
      reason: "committed",
      hash: "abc1234",
    });
    // Sequence unchanged: status → add → commit → rev-parse.
    expect(subcommands()).toEqual(["status", "add", "commit", "rev-parse"]);

    const commitCall = execFileMock.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "commit",
    );
    expect(commitCall).toBeDefined();
    const args = commitCall![1] as string[];
    // Pathspec scoping invariant: `-m <msg>` MUST come before `--`; only our one
    // file after `--`; never ["."] (which would sweep a dirty index / secrets).
    const dashDash = args.indexOf("--");
    expect(dashDash).toBeGreaterThan(0);
    expect(args.indexOf("-m")).toBeLessThan(dashDash);
    expect(args.slice(dashDash + 1)).toEqual(["docs/EVOLUTION-LOG.md"]);
    expect(args).not.toContain(".");
    // Mechanical durability commit must not be hostage to the pre-commit hook.
    expect(args).toContain("--no-verify");
    // `git add` is also scoped to the one file (never the whole tree).
    const addCall = execFileMock.mock.calls.find(
      (c) => Array.isArray(c[1]) && (c[1] as string[])[0] === "add",
    );
    expect(addCall![1]).toEqual(["add", "--", "docs/EVOLUTION-LOG.md"]);
    // Timeouts/encoding unchanged per child.
    expect(execFileMock.mock.calls.map((c) => c[2])).toEqual([
      expect.objectContaining({ timeout: 10_000, encoding: "utf-8" }),
      expect.objectContaining({ timeout: 10_000, encoding: "utf-8" }),
      expect.objectContaining({ timeout: 15_000, encoding: "utf-8" }),
      expect.objectContaining({ timeout: 5_000, encoding: "utf-8" }),
    ]);
  });

  it("propagates a git failure (so the cron records the ritual failure)", async () => {
    execFileMock
      .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n") // dirty
      .mockReturnValueOnce("") // add
      .mockImplementationOnce(() => {
        throw new Error("commit failed");
      }); // commit throws
    await expect(commitEvolutionLogIn(dir)).rejects.toThrow(/commit failed/);
    // No rev-parse after a failed commit.
    expect(subcommands()).toEqual(["status", "add", "commit"]);
  });

  it("propagates a non-zero git exit unchanged (code + stderr intact)", async () => {
    const exitErr = Object.assign(new Error("Command failed: git commit"), {
      code: 1,
      stdout: "",
      stderr: "fatal: unable to auto-detect email address",
    });
    execFileMock
      .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n")
      .mockReturnValueOnce("")
      .mockImplementationOnce(() => {
        throw exitErr;
      });
    const err = await commitEvolutionLogIn(dir).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBe(exitErr);
    expect(err).toMatchObject({
      code: 1,
      stderr: "fatal: unable to auto-detect email address",
    });
  });

  it("runs git in the mission-control working directory", async () => {
    realpath.identity = true; // the default checkout is not read from disk
    execFileMock.mockReturnValueOnce(""); // clean
    await commitEvolutionLogIfDirty();
    expect(execFileMock.mock.calls[0][2]).toMatchObject({
      cwd: "/root/claude/mission-control",
    });
    expect(execFileMock.mock.calls[0][1]).toEqual([
      "status",
      "--porcelain",
      "--",
      "docs/EVOLUTION-LOG.md",
    ]);
  });

  it("runs git in the checkout it is given", async () => {
    execFileMock.mockReturnValueOnce(""); // clean
    await commitEvolutionLogIn(dir);
    expect(execFileMock.mock.calls[0][2]).toMatchObject({ cwd: dir });
  });

  it("every child gets the base env with repository hooks off, not the service env", async () => {
    vi.stubEnv("SB3A_PLANTED", "plain-words");
    vi.stubEnv("GH_TOKEN", "planted-token-value");
    vi.stubEnv("JARVIS_GH_TOKEN", "planted-token-value");
    vi.stubEnv("PATH", "/synthetic/bin");
    vi.stubEnv("HOME", "/synthetic/home");
    vi.stubEnv("LANG", "C.UTF-8");
    vi.stubEnv("TZ", "UTC");
    try {
      execFileMock
        .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("")
        .mockReturnValueOnce("abc1234\n");
      await commitEvolutionLogIn(dir);
      const envs = execFileMock.mock.calls.map(
        (c) => (c[2] as { env?: Record<string, string> }).env,
      );
      expect(envs).toHaveLength(4);
      for (const env of envs) {
        expect(env).toBeDefined();
        expect(env).not.toHaveProperty("SB3A_PLANTED");
        expect(JSON.stringify(env)).not.toContain("planted-token-value");
        expect(env!.GIT_CONFIG_COUNT).toBe("2");
        expect([env!.GIT_CONFIG_KEY_0, env!.GIT_CONFIG_VALUE_0]).toEqual([
          "credential.helper",
          "",
        ]);
        expect([env!.GIT_CONFIG_KEY_1, env!.GIT_CONFIG_VALUE_1]).toEqual([
          "core.hooksPath",
          "/dev/null",
        ]);
        expect(env!.PATH).toBe("/synthetic/bin");
        expect(env!.HOME).toBe("/synthetic/home");
        expect(env!.LANG).toBe("C.UTF-8");
        expect(env!.TZ).toBe("UTC");
        // git resolves the commit identity itself; the agent's is not set.
        expect(env).not.toHaveProperty("GIT_AUTHOR_NAME");
        expect(env).not.toHaveProperty("GIT_COMMITTER_NAME");
        expect(env).not.toHaveProperty("GH_TOKEN");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("yields the event loop: a setImmediate queued before the call runs first", async () => {
    execFileMock.mockReturnValueOnce(""); // clean
    const order: string[] = [];
    setImmediate(() => order.push("tick"));
    await commitEvolutionLogIn(dir);
    order.push("done");
    expect(order).toEqual(["tick", "done"]);
  });

  it("does not settle while `git commit` is still running", async () => {
    let release!: (out: string) => void;
    execFileMock
      .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n")
      .mockReturnValueOnce("")
      .mockImplementationOnce(() => new Promise<string>((r) => (release = r))) // commit held open
      .mockReturnValueOnce("def5678\n");

    let settled = false;
    const p = commitEvolutionLogIn(dir).then((r) => {
      settled = true;
      return r;
    });
    await vi.waitFor(() => expect(subcommands()).toContain("commit"));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    expect(subcommands()).toEqual(["status", "add", "commit"]);

    release("");
    await expect(p).resolves.toEqual({
      committed: true,
      reason: "committed",
      hash: "def5678",
    });
  });

  it("does not start `git commit` while `git add` is still running", async () => {
    let release!: (out: string) => void;
    execFileMock
      .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n")
      .mockImplementationOnce(() => new Promise<string>((r) => (release = r))) // add held open
      .mockReturnValueOnce("") // commit
      .mockReturnValueOnce("abc1234\n"); // rev-parse

    let settled = false;
    const p = commitEvolutionLogIn(dir).then((r) => {
      settled = true;
      return r;
    });
    await vi.waitFor(() => expect(subcommands()).toContain("add"));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(subcommands()).toEqual(["status", "add"]);
    expect(settled).toBe(false);

    release("");
    await expect(p).resolves.toEqual({
      committed: true,
      reason: "committed",
      hash: "abc1234",
    });
    expect(subcommands()).toEqual(["status", "add", "commit", "rev-parse"]);
  });

  it("closes stdin of every child exactly once", async () => {
    execFileMock
      .mockReturnValueOnce(" M docs/EVOLUTION-LOG.md\n")
      .mockReturnValueOnce("")
      .mockReturnValueOnce("")
      .mockReturnValueOnce("abc1234\n");
    await commitEvolutionLogIn(dir);
    expect(execFileMock).toHaveBeenCalledTimes(4);
    expect(stdinEndMock).toHaveBeenCalledTimes(4);
  });
});

describe("commitEvolutionLogIn — the real file behind docs/EVOLUTION-LOG.md", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    stdinEndMock.mockReset();
  });

  /** The pathspec (everything after `--`) of each git child, in call order. */
  const pathspecs = () =>
    execFileMock.mock.calls
      .map((c) => c[1] as string[])
      .filter((a) => a.includes("--"))
      .map((a) => a.slice(a.indexOf("--") + 1));

  const dirty = (rel: string) =>
    execFileMock
      .mockReturnValueOnce(` M ${rel}\n`) // status
      .mockReturnValueOnce("") // add
      .mockReturnValueOnce("") // commit
      .mockReturnValueOnce("abc1234\n"); // rev-parse

  it("(a) link layout: status, add and commit name the real file in docs/evolution-log/", async () => {
    writeFileSync(join(dir, REAL_REL), "# log\n");
    linkLayout(dir);
    dirty(REAL_REL);
    const res = await commitEvolutionLogIn(dir);
    expect(res).toEqual({ committed: true, reason: "committed", hash: "abc1234" });
    expect(subcommands()).toEqual(["status", "add", "commit", "rev-parse"]);
    expect(pathspecs()).toEqual([[REAL_REL], [REAL_REL], [REAL_REL]]);
  });

  it("(a) link layout, clean: only the status of the real file runs", async () => {
    writeFileSync(join(dir, REAL_REL), "# log\n");
    linkLayout(dir);
    execFileMock.mockReturnValueOnce("");
    expect(await commitEvolutionLogIn(dir)).toEqual({ committed: false, reason: "clean" });
    expect(execFileMock.mock.calls.map((c) => c[1])).toEqual([
      ["status", "--porcelain", "--", REAL_REL],
    ]);
  });

  it("(b) regular-file layout: status, add and commit name docs/EVOLUTION-LOG.md", async () => {
    fileLayout(dir);
    dirty(LINK_REL);
    await commitEvolutionLogIn(dir);
    expect(pathspecs()).toEqual([[LINK_REL], [LINK_REL], [LINK_REL]]);
  });

  it("(c) a dangling link throws; no git child runs", async () => {
    linkLayout(dir); // the target was never created
    await expect(commitEvolutionLogIn(dir)).rejects.toThrow(/ENOENT/);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("(c) a missing path throws; no git child runs", async () => {
    writeFileSync(join(dir, REAL_REL), "# log\n"); // the file alone, no link
    await expect(commitEvolutionLogIn(dir)).rejects.toThrow(/ENOENT/);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([
    ["another file in docs/evolution-log/", "evolution-log/other.md", "docs/evolution-log/other.md"],
    ["another file in docs/", "other.md", "docs/other.md"],
    ["a file of the same name under src/", "../src/EVOLUTION-LOG.md", "src/EVOLUTION-LOG.md"],
  ])("(d) a link to %s throws; no git child runs", async (_label, target, rel) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), "# other\n");
    linkLayout(dir, target);
    await expect(commitEvolutionLogIn(dir)).rejects.toThrow(/is not one of/);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("(d) a link to a file outside the checkout throws; no git child runs", async () => {
    const outside = `${dir}-outside.md`; // beside the checkout folder
    writeFileSync(outside, "# other\n");
    try {
      linkLayout(dir, `../../${basename(outside)}`);
      await expect(commitEvolutionLogIn(dir)).rejects.toThrow(/is not one of/);
      expect(execFileMock).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { force: true });
    }
  });
});
