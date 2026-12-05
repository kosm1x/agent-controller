/**
 * Improvement detector tests — db-derived candidates plus the journalctl
 * guard/nudge/tool-failure scan, which runs through promisified execFile
 * (async since 2026-10-26, MCEventLoopBlock).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  // Records the journalctl call (args without the callback) and returns
  // stdout, a promise of it (held open until the test releases it), or throws.
  execFile: vi.fn().mockReturnValue(""),
  stdinEnd: vi.fn(),
  failures: [] as Array<{ error: string; cnt: number }>,
  missed: [] as Array<{ error: string; cnt: number }>,
  readbacks: [] as Array<{ tool: unknown; cnt: number }>,
  readbackThrows: false,
  // Titles a recent task has, the title query's args, and the 1-based call
  // of the title query that throws (0: none).
  triedTitles: [] as string[],
  triedArgs: [] as unknown[][],
  triedThrowAt: 0,
  // Names the tool registry holds, and tools with a read-back verifier.
  registered: [] as string[],
  readbackTools: [] as string[],
  emit: vi.fn(),
  events: [] as string[],
}));

type ChildErr = Error & { stdout?: string; stderr?: string };
type ChildCb = (err: ChildErr | null, stdout: string, stderr: string) => void;

/**
 * Callback-style child mock with the real `(…, cb) => cb(err, stdout, stderr)`
 * shape, delivering on setImmediate like a real child; util.promisify.custom
 * resolves `{stdout, stderr}` with `.child` on the promise, like real execFile.
 */
vi.mock("child_process", () => {
  const fail = (cb: ChildCb, e: unknown) => {
    const err = e as ChildErr;
    setImmediate(() => cb(err, err.stdout ?? "", err.stderr ?? ""));
  };
  const child = (...args: unknown[]) => {
    const cb = args.pop() as ChildCb;
    mocks.events.push("journalctl");
    try {
      Promise.resolve(mocks.execFile(...args) as string).then(
        (out) => setImmediate(() => cb(null, out, "")),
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
        { child: { stdin: { end: mocks.stdinEnd } } },
      ),
  });
  return { execFile: child };
});

// The journalctl child's env helper passes through to the real one; a case
// can switch it to throw (and switches it back in its own `finally`).
const envHelper = vi.hoisted(() => ({ fail: false }));
vi.mock("../mcp/env-deny.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp/env-deny.js")>();
  return {
    ...actual,
    buildChildEnv: (extra?: Record<string, string>) => {
      if (envHelper.fail) throw new Error("synthetic env helper failure");
      return actual.buildChildEnv(extra);
    },
  };
});

// The env helper's empty login folder is named, not created.
vi.mock("fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs")>()),
  mkdtempSync: () => "/nonexistent/mc-gh-config-test",
}));

// Minimal prepared-statement stub routed by each query's SQL.
vi.mock("../db/index.js", () => ({
  getDatabase: () => ({
    prepare: (sql: string) => {
      if (sql.includes("Required tools not called")) {
        mocks.events.push("db:missed");
        return { all: () => mocks.missed };
      }
      if (sql.includes("FROM task_gates")) {
        mocks.events.push("db:readbacks");
        return {
          all: () => {
            if (mocks.readbackThrows) throw new Error("synthetic query failure");
            return mocks.readbacks;
          },
        };
      }
      if (sql.includes("title = ?")) {
        mocks.events.push("db:tried");
        return {
          get: (...args: unknown[]) => {
            mocks.triedArgs.push(args);
            if (mocks.triedArgs.length === mocks.triedThrowAt) {
              throw new Error("synthetic query failure");
            }
            return mocks.triedTitles.includes(args[0] as string)
              ? { 1: 1 }
              : undefined;
          },
        };
      }
      mocks.events.push("db:failures");
      return { all: () => mocks.failures };
    },
  }),
}));

vi.mock("../tools/registry.js", () => ({
  toolRegistry: { has: (name: string) => mocks.registered.includes(name) },
}));
vi.mock("../lib/v8-4/readback.js", () => ({
  hasReadback: (tool: string) => mocks.readbackTools.includes(tool),
}));
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: mocks.emit,
}));

import {
  ROUTINE_TITLE_ACTION_CHARS,
  ROUTINE_TITLE_PREFIX,
  detectImprovements,
  formatCandidates,
} from "./improvement-detector.js";

const rep = (line: string, n: number) => Array(n).fill(line).join("\n");

/** Synthetic values planted in the process env for the env case. */
const PLANTED: Record<string, string> = {
  SB3C_PLANTED: "plain-words",
  TZ: "Etc/UTC",
  LANG: "C.UTF-8",
  LC_ALL: "C",
};

/** Sets `values` in process.env; the returned function restores the names. */
function plantEnv(values: Record<string, string>): () => void {
  const saved = Object.keys(values).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, values);
  return () => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
}

/** Labelled checks on a child's env, so a failure prints booleans only. */
function envChecks(env: unknown): Record<string, boolean> {
  const e = (env ?? {}) as Record<string, string | undefined>;
  return {
    envIsObject: typeof env === "object" && env !== null,
    plantedAbsent: !("SB3C_PLANTED" in e),
    keepsPath: e.PATH !== undefined && e.PATH === process.env.PATH,
    keepsHome: e.HOME !== undefined && e.HOME === process.env.HOME,
    keepsTz: e.TZ === "Etc/UTC",
    keepsLang: e.LANG === "C.UTF-8",
    keepsLcAll: e.LC_ALL === "C",
  };
}

const DB_ROWS = () => {
  mocks.failures = [{ error: "ECONNRESET upstream", cnt: 4 }];
  mocks.missed = [{ error: "Required tools not called: jarvis_dev", cnt: 2 }];
};

const timeoutErr = () =>
  Object.assign(new Error("Command failed: journalctl (timed out)"), {
    killed: true,
    code: null,
    signal: "SIGTERM",
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.execFile.mockReturnValue("");
  mocks.failures = [];
  mocks.missed = [];
  mocks.readbacks = [];
  mocks.readbackThrows = false;
  mocks.triedTitles = [];
  mocks.triedArgs = [];
  mocks.triedThrowAt = 0;
  mocks.registered = ["file_read"];
  mocks.readbackTools = [];
  mocks.events = [];
});

describe("detectImprovements", () => {
  it("turns journalctl guard/nudge/tool-failure lines into candidates; journalctl args and the options other than env unchanged", async () => {
    mocks.execFile.mockReturnValue(
      [
        rep("[fast] hallucination guard: narration detected", 3),
        rep("[fast] Post-nudge tool skip on task t1", 3),
        rep("[fast] Failed tool calls (excluded from ledger): [file_read]", 3),
      ].join("\n"),
    );
    const out = await detectImprovements(12);
    expect(out.map((c) => c.type).sort()).toEqual([
      "guard-trigger",
      "scope-miss",
      "tool-failure",
    ]);
    expect(out.find((c) => c.type === "guard-trigger")?.description).toBe(
      "Hallucination guard fired 3 times in 12h",
    );
    expect(out.find((c) => c.type === "tool-failure")?.description).toBe(
      'Tool "file_read" failed 3 times',
    );
    expect(mocks.execFile.mock.calls.length).toBe(1);
    const [cmd, args, options] = mocks.execFile.mock.calls[0] as [
      string,
      string[],
      Record<string, unknown>,
    ];
    const { env: _env, ...rest } = options;
    expect([cmd, args]).toEqual([
      "journalctl",
      ["-u", "mission-control", "--since", "12 hours ago", "--no-pager"],
    ]);
    expect(rest).toEqual({ encoding: "utf-8", timeout: 10_000 });
  });

  it("gives journalctl the base allow-list env: a planted variable absent, PATH/HOME/TZ/LANG/LC_ALL kept", async () => {
    const restoreEnv = plantEnv(PLANTED);
    try {
      await detectImprovements(12);
    } finally {
      restoreEnv();
    }
    expect(mocks.execFile.mock.calls.length).toBe(1);
    const options = mocks.execFile.mock.calls[0][2] as Record<string, unknown>;
    expect(envChecks(options.env)).toEqual({
      envIsObject: true,
      plantedAbsent: true,
      keepsPath: true,
      keepsHome: true,
      keepsTz: true,
      keepsLang: true,
      keepsLcAll: true,
    });
  });

  it("a throwing env helper lands in the same catch: no journalctl child, db-derived candidates kept", async () => {
    DB_ROWS();
    envHelper.fail = true;
    try {
      const out = await detectImprovements();
      expect(out.map((c) => c.type)).toEqual(["task-failure", "scope-miss"]);
      expect(mocks.events).toEqual(["db:failures", "db:missed", "db:readbacks"]);
      expect(mocks.execFile.mock.calls.length).toBe(0);
    } finally {
      envHelper.fail = false;
    }
  });

  it("keeps the db queries before and after journalctl, in order", async () => {
    await detectImprovements();
    expect(mocks.events).toEqual([
      "db:failures",
      "journalctl",
      "db:missed",
      "db:readbacks",
    ]);
  });

  it("keeps db-derived candidates when journalctl fails", async () => {
    DB_ROWS();
    mocks.execFile.mockImplementation(() => {
      throw Object.assign(new Error("spawn journalctl ENOENT"), {
        code: "ENOENT",
      });
    });
    const out = await detectImprovements();
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ type: "task-failure", frequency: 4 });
    expect(out[1]).toMatchObject({
      type: "scope-miss",
      description: "Required tools not called: jarvis_dev",
    });
  });

  it("a journalctl timeout lands in the same catch", async () => {
    DB_ROWS();
    mocks.execFile.mockImplementation(() => {
      throw timeoutErr();
    });
    const out = await detectImprovements();
    expect(out.map((c) => c.type)).toEqual(["task-failure", "scope-miss"]);
  });

  it("does not settle synchronously — journalctl is delivered on a later tick", async () => {
    let settled = false;
    const p = detectImprovements().then((r) => {
      settled = true;
      return r;
    });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(settled).toBe(false);
    expect(mocks.events).not.toContain("db:missed");
    await p;
    expect(settled).toBe(true);
  });

  it("waits for a held-open journalctl before the trailing db query", async () => {
    let release!: (out: string) => void;
    mocks.execFile.mockReturnValue(
      new Promise<string>((r) => {
        release = r;
      }),
    );
    let settled = false;
    const p = detectImprovements().then((r) => {
      settled = true;
      return r;
    });
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(settled).toBe(false);
    expect(mocks.events).toEqual(["db:failures", "journalctl"]);

    release(rep("Failed-write hallucination on file_write", 3));
    const out = await p;
    expect(out.map((c) => c.type)).toEqual(["guard-trigger"]);
  });

  it("closes the journalctl child's stdin right after spawn", async () => {
    await detectImprovements();
    expect(mocks.stdinEnd).toHaveBeenCalledOnce();
  });
});

describe("candidate text and the read-back kind", () => {
  it("U1 keeps a read-back tool only when a verifier is registered for it", async () => {
    mocks.readbackTools = ["synthetic_write"];
    mocks.readbacks = [
      { tool: "unverified_write", cnt: 4 },
      { tool: null, cnt: 4 },
      { tool: "synthetic_write", cnt: 3 },
    ];
    const out = await detectImprovements();
    expect(out).toEqual([
      {
        type: "tool-failure",
        description: "Read-back failed for synthetic_write: 3 times in 72h",
        frequency: 3,
        severity: "medium",
        suggestedAction:
          "Check the synthetic_write write handler and its read-back verifier",
      },
    ]);
    expect({ unverified: mocks.emit.mock.calls[0]![0].attrs.unverified }).toEqual(
      { unverified: 2 },
    );
  });

  it("read-back severity is high from five, medium from three, low below", async () => {
    mocks.readbackTools = ["w5", "w4", "w3", "w2"];
    mocks.readbacks = [
      { tool: "w5", cnt: 5 },
      { tool: "w4", cnt: 4 },
      { tool: "w3", cnt: 3 },
      { tool: "w2", cnt: 2 },
    ];
    const out = await detectImprovements();
    expect(out.map((c) => ({ count: c.frequency, severity: c.severity }))).toEqual([
      { count: 5, severity: "high" },
      { count: 4, severity: "medium" },
      { count: 3, severity: "medium" },
      { count: 2, severity: "low" },
    ]);
  });

  it("a throwing read-back query leaves the other candidates and the scan record", async () => {
    mocks.failures = [{ error: "e", cnt: 2 }];
    mocks.readbackThrows = true;
    await expect(detectImprovements()).resolves.toMatchObject([
      { type: "task-failure", frequency: 2 },
    ]);
    expect({ emitCalls: mocks.emit.mock.calls.length }).toEqual({ emitCalls: 1 });
  });

  it("a throwing title query stops the read-back kind and keeps the candidate already added", async () => {
    mocks.readbackTools = ["first_write", "second_write", "third_write"];
    mocks.readbacks = [
      { tool: "first_write", cnt: 3 },
      { tool: "second_write", cnt: 2 },
      { tool: "third_write", cnt: 2 },
    ];
    mocks.triedThrowAt = 2;
    const out = await detectImprovements();
    expect(out.map((c) => c.description)).toEqual([
      "Read-back failed for first_write: 3 times in 72h",
    ]);
    expect({ titleQueries: mocks.triedArgs.length }).toEqual({ titleQueries: 2 });
    expect({ emitCalls: mocks.emit.mock.calls.length }).toEqual({ emitCalls: 1 });
  });

  it("U4 a planted free-text marker reaches no candidate and no formatted line", async () => {
    const MARK = "PLANTED-MARKER-7Q";
    mocks.failures = [{ error: `boom ${MARK}`, cnt: 3 }];
    mocks.readbacks = [{ tool: MARK, cnt: 3 }];
    mocks.execFile.mockReturnValue(
      rep(
        `[fast] ${MARK} Failed tool calls (excluded from ledger): [file_read, ${MARK}]`,
        3,
      ),
    );
    const out = await detectImprovements();
    expect(out.map((c) => c.type).sort()).toEqual([
      "task-failure",
      "tool-failure",
    ]);
    expect(formatCandidates(out)).not.toContain(MARK);
  });

  it("U5 leaves out a read-back tool whose routine title a recent task has, asks with that title, and counts it", async () => {
    mocks.readbackTools = ["synthetic_write", "other_write"];
    mocks.readbacks = [
      { tool: "synthetic_write", cnt: 3 },
      { tool: "other_write", cnt: 2 },
    ];
    const title =
      ROUTINE_TITLE_PREFIX +
      "Check the synthetic_write write handler and its read-back verifier".slice(
        0,
        ROUTINE_TITLE_ACTION_CHARS,
      );
    mocks.triedTitles = [title];
    const out = await detectImprovements();
    expect(out.map((c) => c.description)).toEqual([
      "Read-back failed for other_write: 2 times in 72h",
    ]);
    expect(mocks.triedArgs[0]).toEqual([title]);
    expect(mocks.emit.mock.calls[0]![0].attrs).toEqual({
      hours: 24,
      signal_hours: 72,
      found: 1,
      handed: 1,
      suppressed: 1,
      unverified: 0,
    });
  });

  it("U6 records one scan event of numbers per call, also with no candidates, after the cut", async () => {
    expect(await detectImprovements(12)).toEqual([]);
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.emit).toHaveBeenCalledWith({
      taskId: "improvement-detector",
      name: "improvement.scanned",
      attrs: {
        hours: 12,
        signal_hours: 72,
        found: 0,
        handed: 0,
        suppressed: 0,
        unverified: 0,
      },
    });

    mocks.emit.mockClear();
    mocks.failures = Array.from({ length: 6 }, (_, i) => ({
      error: `e${i}`,
      cnt: 2,
    }));
    expect(await detectImprovements(12)).toHaveLength(5);
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.emit.mock.calls[0]![0].attrs).toMatchObject({
      found: 6,
      handed: 5,
    });
  });

  it("U7 input 1's candidate holds none of the stored error text, the title-forming field included", async () => {
    const MARK = "PLANTED-ERROR-TEXT";
    mocks.failures = [{ error: `${MARK} upstream reset`, cnt: 2 }];
    const out = await detectImprovements(24);
    expect(out).toHaveLength(1);
    expect(out[0]!.description).toBe(
      "Recurring task failure: 2 failed tasks with one identical error in 24h",
    );
    // The routine's task title is formed from this field.
    expect(out[0]!.suggestedAction).toBe(
      "Investigate the recurring task failure",
    );
    expect(JSON.stringify(out)).not.toContain(MARK);
  });

  it("U8 input 4 keeps a registered tool name and drops an unregistered one", async () => {
    mocks.execFile.mockReturnValue(
      rep(
        "[fast] Failed tool calls (excluded from ledger): [file_read, not_a_tool]",
        3,
      ),
    );
    const out = await detectImprovements();
    expect(out.map((c) => c.description)).toEqual([
      'Tool "file_read" failed 3 times',
    ]);
  });
});
