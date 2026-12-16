/**
 * jarvis_dev writes only into its own clone's git store: the test cache sits
 * under the clone's `.git`, and the first-use bootstrap builds the clone in a
 * side folder (reading the primary only: clone source and origin address),
 * then makes it the work copy by one rename. child_process, fs and
 * fs/promises are mocked file-wide: no real git, no real file write, nothing
 * read, removed or renamed under either checkout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const PRIMARY = "/root/claude/mission-control";
const WORKTREE = "/root/claude/mission-control-jarvis";
const ASIDE = `${WORKTREE}.bootstrap`;
const WORKTREE_CACHE = `${WORKTREE}/.git/jarvis-test-cache.json`;
const PRIMARY_STORE = `${PRIMARY}/.git`;
/** A made-up origin address carrying a marker word. */
const MARKER = "zebramarker";
const ORIGIN = `https://example.invalid/${MARKER}/agent-controller.git`;

const m = vi.hoisted(() => {
  const state = {
    worktreeExists: true,
    origin: "",
    /** When set, the git child whose argv contains this text fails. */
    failOn: null as string | null,
    failErr: null as Error | null,
    /** When set, the bootstrap's rm / rename fails with it. */
    rmErr: null as Error | null,
    renameErr: null as Error | null,
  };
  /** git children, removals and renames, in call order. */
  const events: string[] = [];
  const git = (argv: string[]): string => {
    const args =
      argv[0] === "-c" && argv[1] === "core.hooksPath=/dev/null"
        ? argv.slice(2)
        : argv;
    if (args[0] === "-C" && args.slice(2).join(" ") === "remote get-url origin")
      return `${state.origin}\n`;
    if (args[0] === "ls-remote" || args[0] === "remote")
      return "https://example.invalid/o/r.git\n";
    if (args[0] === "branch") return "jarvis/feat/x\n";
    if (args[0] === "rev-parse") return "abc123\n";
    if (args[0] === "symbolic-ref") return "refs/heads/jarvis/feat/x\n";
    if (args[0] === "merge-base") return `${"b".repeat(40)}\n`;
    if (args[0] === "status" && args.includes("-z")) return " M src/x.ts\0";
    if (args[0] === "diff" && args.includes("-z"))
      return args.some((a) => a.endsWith("...HEAD")) ? "src/x.ts\0" : "";
    return "";
  };
  const execFileAsync = vi.fn((cmd: string, args: string[]) => {
    const child = { stdin: { end: vi.fn() } };
    if (cmd === "git") events.push(`git ${args.join(" ")}`);
    if (
      cmd === "git" &&
      state.failOn &&
      args.join(" ").includes(state.failOn)
    ) {
      return Object.assign(Promise.reject(state.failErr), { child });
    }
    const result = Promise.resolve({
      stdout:
        cmd === "git"
          ? git(args)
          : cmd === "gh"
            ? "https://github.com/o/r/pull/9\n"
            : "Test Files  1 passed (1)\nTests  1 passed (1)",
      stderr: "",
    });
    return Object.assign(result, { child });
  });
  const execFile = Object.assign(vi.fn(), {
    [Symbol.for("nodejs.util.promisify.custom")]: execFileAsync,
  });
  const execFileSync = vi.fn(() => "");
  return { state, events, execFileAsync, execFile, execFileSync };
});

vi.mock("child_process", async (orig) => ({
  ...(await orig<typeof import("child_process")>()),
  execFile: m.execFile,
  execFileSync: m.execFileSync,
}));
vi.mock("fs", async (orig) => {
  const actual = await orig<typeof import("fs")>();
  return {
    ...actual,
    existsSync: vi.fn((p: unknown) =>
      p === WORKTREE ? m.state.worktreeExists : true,
    ),
    symlinkSync: vi.fn(),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn((p: unknown, ...rest: unknown[]) => {
      if (
        typeof p === "string" &&
        (p.startsWith(`${WORKTREE}/`) || p.startsWith(`${PRIMARY_STORE}/`))
      )
        throw new Error("ENOENT");
      return (actual.readFileSync as (...a: unknown[]) => unknown)(p, ...rest);
    }),
  };
});
// Every removal and rename is recorded and never reaches the disk, whatever
// the path.
vi.mock("fs/promises", async (orig) => ({
  ...(await orig<typeof import("fs/promises")>()),
  rm: vi.fn((p: unknown) => {
    m.events.push(`rm ${String(p)}`);
    return m.state.rmErr ? Promise.reject(m.state.rmErr) : Promise.resolve();
  }),
  rename: vi.fn((p: unknown, to: unknown) => {
    m.events.push(`rename ${String(p)} ${String(to)}`);
    return m.state.renameErr
      ? Promise.reject(m.state.renameErr)
      : Promise.resolve();
  }),
}));
vi.mock("../../db/index.js", () => ({ getDatabase: vi.fn() }));

import { readFileSync, writeFileSync } from "fs";
import { rename, rm } from "fs/promises";
import { ensureJarvisWorktree, jarvisDevTool } from "./jarvis-dev.js";

const gitCalls = (): string[][] =>
  (m.execFileAsync.mock.calls as unknown[][])
    .filter((c) => c[0] === "git")
    .map((c) => c[1] as string[]);

beforeEach(() => {
  m.state.worktreeExists = true;
  m.state.origin = ORIGIN;
  m.state.failOn = null;
  m.state.failErr = null;
  m.state.rmErr = null;
  m.state.renameErr = null;
  m.events.length = 0;
  m.execFileAsync.mockClear();
  vi.mocked(readFileSync).mockClear();
  vi.mocked(writeFileSync).mockClear();
  vi.mocked(rm).mockClear();
  vi.mocked(rename).mockClear();
  vi.stubEnv("JARVIS_GH_TOKEN", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("jarvis_dev — the test cache lives in the worktree's own git store", () => {
  it("action=pr reads and action=test writes the cache under the worktree's .git, never the primary's", async () => {
    await jarvisDevTool.execute({ action: "pr", title: "t", body: "b" });
    const reads = vi.mocked(readFileSync).mock.calls.map((c) => String(c[0]));
    const writes = vi
      .mocked(writeFileSync)
      .mock.calls.map((c) => String(c[0]));
    expect(reads).toContain(WORKTREE_CACHE);
    expect(writes).toEqual([WORKTREE_CACHE]);
    for (const p of [...reads, ...writes])
      expect(p.startsWith(`${PRIMARY_STORE}/`), p).toBe(false);
  });
});

describe("jarvis_dev — first-use bootstrap builds the clone aside and renames it into place", () => {
  it("clears the side folder, clones into it, sets origin, detaches, then renames it to the work copy — exact arguments, in that order", async () => {
    m.state.worktreeExists = false;
    await ensureJarvisWorktree();
    expect(gitCalls()).toEqual([
      ["clone", "--no-hardlinks", PRIMARY, ASIDE],
      ["-C", PRIMARY, "remote", "get-url", "origin"],
      ["-C", ASIDE, "remote", "set-url", "origin", ORIGIN],
      ["-C", ASIDE, "checkout", "--detach"],
    ]);
    expect(m.events).toEqual([
      `rm ${ASIDE}`,
      `git clone --no-hardlinks ${PRIMARY} ${ASIDE}`,
      `git -C ${PRIMARY} remote get-url origin`,
      `git -C ${ASIDE} remote set-url origin ${ORIGIN}`,
      `git -C ${ASIDE} checkout --detach`,
      `rename ${ASIDE} ${WORKTREE}`,
    ]);
    expect(vi.mocked(rm)).toHaveBeenCalledWith(ASIDE, {
      recursive: true,
      force: true,
    });
    expect(vi.mocked(rename)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rename)).toHaveBeenCalledWith(ASIDE, WORKTREE);
  });

  it("no git child names the work copy itself or `worktree`; the only child aimed at the primary with -C reads its origin", async () => {
    m.state.worktreeExists = false;
    await ensureJarvisWorktree();
    const calls = gitCalls();
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(args, args.join(" ")).not.toContain("worktree");
      expect(args, args.join(" ")).not.toContain(WORKTREE);
      const at = args.indexOf("-C");
      if (at >= 0 && args[at + 1] === PRIMARY)
        expect(args.slice(at + 2)).toEqual(["remote", "get-url", "origin"]);
    }
  });

  it("closes stdin on every bootstrap child", async () => {
    m.state.worktreeExists = false;
    await ensureJarvisWorktree();
    const results = m.execFileAsync.mock.results as Array<{
      value: { child: { stdin: { end: ReturnType<typeof vi.fn> } } };
    }>;
    expect(results).toHaveLength(4);
    for (const r of results)
      expect(r.value.child.stdin.end).toHaveBeenCalledTimes(1);
  });

  it("the mocked removal and rename resolve for a path outside the work copy and only record the call", async () => {
    const elsewhere = "/nonexistent-gg1b-test-root/folder";
    await expect(
      rm(elsewhere, { recursive: true, force: true }),
    ).resolves.toBeUndefined();
    await expect(rename(elsewhere, `${elsewhere}.moved`)).resolves.toBeUndefined();
    expect(vi.mocked(rm).mock.calls).toEqual([
      [elsewhere, { recursive: true, force: true }],
    ]);
    expect(vi.mocked(rename).mock.calls).toEqual([
      [elsewhere, `${elsewhere}.moved`],
    ]);
    expect(m.events).toEqual([
      `rm ${elsewhere}`,
      `rename ${elsewhere} ${elsewhere}.moved`,
    ]);
  });

  it("is skipped when the worktree already exists: no git child, no removal, no rename", async () => {
    await ensureJarvisWorktree();
    expect(m.execFileAsync).not.toHaveBeenCalled();
    expect(vi.mocked(rm)).not.toHaveBeenCalled();
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
  });
});

describe("jarvis_dev — a failed bootstrap leaves no work copy and names neither the origin address nor the side folder", () => {
  const failingRun = async () => {
    m.state.worktreeExists = false;
    const thrown = await ensureJarvisWorktree().then(
      () => null,
      (e: unknown) => e as Error,
    );
    const renamesAfterFirst = vi.mocked(rename).mock.calls.length;
    const returned = await jarvisDevTool.execute({ action: "status" });
    return { thrown, renamesAfterFirst, returned };
  };
  const expectClean = (
    r: Awaited<ReturnType<typeof failingRun>>,
    sentence: string,
  ) => {
    expect(r.thrown).toBeInstanceOf(Error);
    expect(r.thrown!.message).toBe(sentence);
    expect(r.renamesAfterFirst).toBe(0);
    expect(JSON.parse(r.returned).error).toBe(
      `jarvis worktree bootstrap failed: ${sentence}`,
    );
    for (const text of [r.thrown!.message, r.returned]) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toContain(ASIDE);
    }
  };
  const gitFailure = (failOn: string, err: Error) => {
    m.state.failOn = failOn;
    m.state.failErr = err;
  };

  it("the clone fails: a fixed sentence, no rename", async () => {
    gitFailure(
      "clone",
      new Error(
        `Command failed: git clone --no-hardlinks ${PRIMARY} ${ASIDE}\nfatal: synthetic`,
      ),
    );
    expectClean(
      await failingRun(),
      "could not build the work copy (cloning the primary)",
    );
  });

  it("reading the primary's origin fails: a fixed sentence, no rename", async () => {
    gitFailure(
      "remote get-url",
      Object.assign(new Error(`Command failed: synthetic ${ORIGIN}`), {
        stdout: ORIGIN,
      }),
    );
    expectClean(
      await failingRun(),
      "could not build the work copy (setting the clone's origin)",
    );
  });

  it("setting the origin fails: a fixed sentence, no detach, no rename", async () => {
    gitFailure(
      "remote set-url",
      Object.assign(
        new Error(
          `Command failed: git -C ${ASIDE} remote set-url origin ${ORIGIN}\nfatal: synthetic`,
        ),
        { stderr: `fatal: synthetic ${ORIGIN}` },
      ),
    );
    expectClean(
      await failingRun(),
      "could not build the work copy (setting the clone's origin)",
    );
    expect(gitCalls().some((a) => a.includes("checkout"))).toBe(false);
  });

  it("the detach fails: a fixed sentence, no rename", async () => {
    gitFailure(
      "checkout --detach",
      new Error(
        `Command failed: git -C ${ASIDE} checkout --detach\nfatal: synthetic checkout failure`,
      ),
    );
    expectClean(
      await failingRun(),
      "could not build the work copy (detaching the clone)",
    );
  });

  it("clearing the earlier attempt fails: a fixed sentence, no clone, no rename", async () => {
    m.state.rmErr = new Error(`EACCES: permission denied, rmdir '${ASIDE}'`);
    expectClean(
      await failingRun(),
      "could not build the work copy (clearing an earlier attempt)",
    );
    expect(m.execFileAsync).not.toHaveBeenCalled();
  });

  it("the rename fails: the bootstrap rejects with a fixed sentence", async () => {
    m.state.renameErr = new Error(
      `ENOTEMPTY: directory not empty, rename '${ASIDE}' -> '${WORKTREE}'`,
    );
    m.state.worktreeExists = false;
    await expect(ensureJarvisWorktree()).rejects.toThrow(
      /^could not build the work copy \(moving the clone into place\)$/,
    );
  });

  it("a later attempt removes the earlier attempt's side folder before it clones", async () => {
    gitFailure("checkout --detach", new Error("fatal: synthetic"));
    m.state.worktreeExists = false;
    await ensureJarvisWorktree().catch(() => {});
    m.state.failOn = null;
    m.events.length = 0;
    await ensureJarvisWorktree();
    expect(m.events[0]).toBe(`rm ${ASIDE}`);
    expect(m.events[1]).toBe(`git clone --no-hardlinks ${PRIMARY} ${ASIDE}`);
    expect(m.events.at(-1)).toBe(`rename ${ASIDE} ${WORKTREE}`);
  });
});
