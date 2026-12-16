import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// git runs through promisified execFile. mockExecFile records each call (args
// without the callback) and returns stdout or throws; the mock has the real
// callback shape, delivers on setImmediate, and carries
// util.promisify.custom resolving `{stdout, stderr}` with `.child` on the
// promise, like the real one.
const mockExecFile = vi.hoisted(() => vi.fn());
const mockStdinEnd = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => {
  type ChildErr = Error & { stdout?: string; stderr?: string };
  type ChildCb = (err: ChildErr | null, stdout: string, stderr: string) => void;
  const fail = (cb: ChildCb, e: unknown) => {
    const err = e as ChildErr;
    setImmediate(() => cb(err, err.stdout ?? "", err.stderr ?? ""));
  };
  const child = (...args: unknown[]) => {
    const cb = args.pop() as ChildCb;
    try {
      Promise.resolve(mockExecFile(...args)).then(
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
        { child: { stdin: { end: mockStdinEnd } } },
      ),
  });
  return {
    ...(await importOriginal<typeof import("child_process")>()),
    execFile: child,
  };
});

// The rename passes through to the real one; a case can make it fail.
const fsFault = vi.hoisted(() => ({ renameFails: false }));
vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return {
    ...actual,
    rename: (...args: Parameters<typeof actual.rename>) =>
      fsFault.renameFails
        ? Promise.reject(new Error("synthetic rename failure"))
        : actual.rename(...args),
  };
});

import { recordPreCycleCommit } from "./pre-cycle-record.js";

// 21:00 on 2026-12-16 in Mexico City; already 2026-12-17 in UTC.
const NOW = new Date("2026-12-17T03:00:00Z");
const TODAY = "2026-12-16";
const C40 = "a".repeat(40);
const C64 = "b".repeat(64);
const commitFor = (n: number) => String(n).padStart(40, "0");
const line = (date: string, commit: string) =>
  JSON.stringify({ date, commit }) + "\n";

let dir: string;
let file: string;

const lines = () =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { date: string; commit: string });

beforeEach(() => {
  mockExecFile.mockReset();
  mockStdinEnd.mockReset();
  mockExecFile.mockReturnValue(`${C40}\n`);
  fsFault.renameFails = false;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "pre-cycle-record-"));
  file = join(dir, "data", "pre-cycle-commits.jsonl");
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("recordPreCycleCommit", () => {
  it("writes one line with the Mexico-City date and the commit, creating the folder", async () => {
    await recordPreCycleCommit({ file, now: NOW });
    expect(readFileSync(file, "utf8")).toBe(line(TODAY, C40));
    expect(statSync(join(dir, "data")).mode & 0o777).toBe(0o700);
    expect(console.log).toHaveBeenCalledWith(
      `[rituals] pre-cycle record: ${C40.slice(0, 12)}`,
    );
    expect(console.error).not.toHaveBeenCalled();
  });

  it("accepts a 64-character commit id", async () => {
    mockExecFile.mockReturnValue(`${C64}\n`);
    await recordPreCycleCommit({ file, now: NOW });
    expect(lines()).toEqual([{ date: TODAY, commit: C64 }]);
  });

  it("runs exactly `git rev-parse HEAD` in the operator's copy, with stdin closed, and no tag call", async () => {
    await recordPreCycleCommit({ file, now: NOW });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = mockExecFile.mock.calls[0] as [
      string,
      string[],
      { cwd: string; timeout: number; env: Record<string, string> },
    ];
    expect(cmd).toBe("git");
    expect(args).toEqual(["rev-parse", "HEAD"]);
    expect(opts.cwd).toBe("/root/claude/mission-control");
    expect(opts.timeout).toBe(5000);
    // Booleans, so a failure message never prints the env object.
    expect(opts.env.GIT_OPTIONAL_LOCKS === "0").toBe(true);
    expect(opts.env.GIT_CONFIG_COUNT !== undefined).toBe(true);
    expect(mockStdinEnd).toHaveBeenCalledTimes(1);
    expect(
      mockExecFile.mock.calls.some((c) => (c[1] as string[]).includes("tag")),
    ).toBe(false);
  });

  it("uses the given repository folder", async () => {
    await recordPreCycleCommit({ file, now: NOW, repoDir: dir });
    expect(mockExecFile.mock.calls[0][2]).toMatchObject({ cwd: dir });
  });

  it("writes nothing and runs no git when the newest line already has today's date", async () => {
    await recordPreCycleCommit({ file, now: NOW });
    const before = readFileSync(file, "utf8");
    mockExecFile.mockClear();
    mockExecFile.mockReturnValue(`${C64}\n`);
    await recordPreCycleCommit({ file, now: NOW });
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it.each([
    ["not a commit"],
    ["a".repeat(39)],
    ["a".repeat(41)],
    ["g".repeat(40)],
    [""],
  ])("rejects git output %j without writing", async (out) => {
    mockExecFile.mockReturnValue(`${out}\n`);
    await expect(recordPreCycleCommit({ file, now: NOW })).resolves.toBeUndefined();
    expect(existsSync(file)).toBe(false);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(console.error).mock.calls[0][0])).toMatch(
      /^\[rituals\] pre-cycle record failed: /,
    );
    expect(console.log).not.toHaveBeenCalled();
  });

  describe("with an existing record", () => {
    const seed = (text: string, mode = 0o600) => {
      file = join(dir, "pre-cycle-commits.jsonl");
      writeFileSync(file, text, { mode });
    };
    const days = (from: number, count: number) =>
      Array.from(
        { length: count },
        (_, i) => `2026-12-${String(from + i).padStart(2, "0")}`,
      );

    it("12 lines, 3 of them older than 30 days: the 10 newest stay, the 3 old ones go", async () => {
      const old = ["2026-10-01", "2026-10-02", "2026-10-03"];
      const recent = days(7, 9); // 12-07 … 12-15
      const existing = [...old, ...recent];
      expect(existing).toHaveLength(12);
      seed(existing.map((d, i) => line(d, commitFor(i))).join(""));
      await recordPreCycleCommit({ file, now: NOW });
      expect(lines()).toEqual([
        ...recent.map((date, i) => ({ date, commit: commitFor(i + 3) })),
        { date: TODAY, commit: C40 },
      ]);
    });

    it("a line beyond the newest 10 stays at 30 days old and goes at 31", async () => {
      const existing = ["2026-11-15", "2026-11-16", ...days(6, 10)]; // 31 d, 30 d, 12-06 … 12-15
      seed(existing.map((d, i) => line(d, commitFor(i))).join(""));
      await recordPreCycleCommit({ file, now: NOW });
      expect(lines().map((e) => e.date)).toEqual([
        "2026-11-16",
        ...days(6, 10),
        TODAY,
      ]);
    });

    it("drops unparseable lines", async () => {
      seed(
        [
          "not json\n",
          "{}\n",
          JSON.stringify({ date: "yesterday", commit: commitFor(1) }) + "\n",
          JSON.stringify({ date: "2026-12-14", commit: "xyz" }) + "\n",
          line("2026-12-15", commitFor(2)),
          "[1,2]\n",
        ].join(""),
      );
      await recordPreCycleCommit({ file, now: NOW });
      expect(lines()).toEqual([
        { date: "2026-12-15", commit: commitFor(2) },
        { date: TODAY, commit: C40 },
      ]);
    });

    it("rewrites the file with mode 600 and leaves no temporary file", async () => {
      seed(line("2026-12-15", commitFor(2)), 0o644);
      await recordPreCycleCommit({ file, now: NOW });
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["pre-cycle-commits.jsonl"]);
    });

    it("a write failure does not throw, logs the fixed prefix, and keeps the old file", async () => {
      const before = line("2026-12-15", commitFor(2));
      seed(before);
      fsFault.renameFails = true;
      await expect(recordPreCycleCommit({ file, now: NOW })).resolves.toBeUndefined();
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(
        "[rituals] pre-cycle record failed: synthetic rename failure",
      );
      expect(console.log).not.toHaveBeenCalled();
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(readdirSync(dir)).toEqual(["pre-cycle-commits.jsonl"]);
    });
  });

  it("a git failure does not throw, logs the fixed prefix with the message only, and writes nothing", async () => {
    mockExecFile.mockImplementation(() => {
      throw Object.assign(new Error("fatal: not a git repository"), {
        code: 128,
      });
    });
    await expect(recordPreCycleCommit({ file, now: NOW })).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[rituals] pre-cycle record failed: git failed",
    );
    expect(existsSync(file)).toBe(false);
  });

  it("a file-system error logs only its code, never a path", async () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "");
    file = join(blocker, "sub", "rec.jsonl"); // a regular file stands where a folder must be
    await expect(recordPreCycleCommit({ file, now: NOW })).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(1);
    const logged = String(vi.mocked(console.error).mock.calls[0][0]);
    expect(logged).toBe("[rituals] pre-cycle record failed: ENOTDIR");
    expect(logged.includes(dir)).toBe(false);
    expect(logged.includes("rec.jsonl")).toBe(false);
  });

  it("two calls started together both settle with one new line, no temporary file and no failure", async () => {
    await Promise.all([
      recordPreCycleCommit({ file, now: NOW }),
      recordPreCycleCommit({ file, now: NOW }),
    ]);
    expect(lines()).toEqual([{ date: TODAY, commit: C40 }]);
    expect(readdirSync(join(dir, "data"))).toEqual(["pre-cycle-commits.jsonl"]);
    expect(console.error).not.toHaveBeenCalled();
  });
});
