/**
 * The duration probe's child env comes from buildChildEnv, not from the whole
 * service env.
 *
 * No case may start a program, so the child-process module is replaced
 * fail-closed for the whole file: every export refuses and records the call;
 * only the promisified execFile answers, with a synthetic value.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => {
  const refused: string[] = [];
  const refuse =
    (name: string) =>
    (..._args: unknown[]): never => {
      refused.push(name);
      throw new Error(`refused: no child process in this test (${name})`);
    };
  const calls: unknown[][] = [];
  const answer = { stdout: "", reject: undefined as unknown };
  const promisified = (...args: unknown[]) => {
    calls.push(args);
    return Object.assign(
      answer.reject !== undefined
        ? Promise.reject(answer.reject)
        : Promise.resolve({ stdout: answer.stdout, stderr: "" }),
      { child: { stdin: { end: () => undefined } } },
    );
  };
  const envHelper = { fail: false };
  return { refused, refuse, calls, answer, promisified, envHelper };
});

vi.mock("child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("child_process")>();
  const refused: Record<string, unknown> = Object.fromEntries(
    Object.keys(real)
      .filter((k) => k !== "default")
      .map((k) => [k, mocks.refuse(k)]),
  );
  refused.execFile = Object.assign(mocks.refuse("execFile"), {
    [Symbol.for("nodejs.util.promisify.custom")]: mocks.promisified,
  });
  return { ...refused, default: refused };
});

// The child env helper runs for real unless a case sets `envHelper.fail`, which
// makes it throw. Its temp-folder call is replaced so no folder is created;
// every other fs export is the real one.
vi.mock("../mcp/env-deny.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp/env-deny.js")>();
  return {
    ...actual,
    buildChildEnv: (...args: Parameters<typeof actual.buildChildEnv>) => {
      if (mocks.envHelper.fail) throw new Error("buildChildEnv failed");
      return actual.buildChildEnv(...args);
    },
  };
});
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return { ...actual, mkdtempSync: () => "/nonexistent/mc-gh-config-test" };
});

import { probeAudioDuration } from "./tts.js";
import { CHILD_ENV_BASE, NO_STORED_LOGIN_NAMES } from "../mcp/env-deny.js";

const AUDIO = "/nonexistent/scene-000.mp3";

beforeEach(() => {
  mocks.refused.length = 0;
  mocks.calls.length = 0;
  mocks.answer.stdout = "";
  mocks.answer.reject = undefined;
  mocks.envHelper.fail = false;
});

describe("probeAudioDuration — child env", () => {
  it("ffprobe env: only allow-listed names, PATH/LANG/LC_ALL kept; argv, timeout and encoding unchanged; the answered duration is returned", async () => {
    const saved = { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL };
    process.env.CHILD_ENV_TEST_PLANTED = "plain-words";
    process.env.LANG = "planted-lang-literal";
    process.env.LC_ALL = "planted-lc-all-literal";
    try {
      mocks.answer.stdout = JSON.stringify({ format: { duration: "2.5" } });

      expect(await probeAudioDuration(AUDIO)).toBe(2.5);

      expect(mocks.calls.length).toBe(1);
      const [file, args, opts] = mocks.calls[0] as [
        unknown,
        unknown,
        { env?: Record<string, string> } & Record<string, unknown>,
      ];
      const { env, ...rest } = opts;
      expect(file).toBe("ffprobe");
      expect(args).toEqual([
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        AUDIO,
      ]);
      expect(rest).toEqual({ timeout: 10_000, encoding: "utf-8" });
      expect({
        envIsObject: typeof env === "object" && env !== null,
        plantedAbsent: env?.CHILD_ENV_TEST_PLANTED === undefined,
        keepsPath: env?.PATH === process.env.PATH,
        pathIsSet: typeof process.env.PATH === "string",
        keepsLang: env?.LANG === "planted-lang-literal",
        keepsLcAll: env?.LC_ALL === "planted-lc-all-literal",
      }).toEqual({
        envIsObject: true,
        plantedAbsent: true,
        keepsPath: true,
        pathIsSet: true,
        keepsLang: true,
        keepsLcAll: true,
      });
      const allowed = new Set([...CHILD_ENV_BASE, ...NO_STORED_LOGIN_NAMES]);
      expect(Object.keys(env ?? {}).filter((k) => !allowed.has(k))).toEqual([]);
      expect(mocks.refused).toEqual([]);
    } finally {
      delete process.env.CHILD_ENV_TEST_PLANTED;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("env helper throws → resolves 0, no ffprobe call, no refused call", async () => {
    mocks.envHelper.fail = true;
    mocks.answer.stdout = JSON.stringify({ format: { duration: "2.5" } });

    expect(await probeAudioDuration(AUDIO)).toBe(0);

    expect(mocks.calls.length).toBe(0);
    expect(mocks.refused).toEqual([]);
  });
});

describe("probeAudioDuration — one fixed log line when no duration is read", () => {
  // The words the self-repair diagnosis keeps from the journal.
  const SELF_REPAIR_KEEPS = /error|FAIL|halluc|BLOCKED/i;
  const line = (kind: string) =>
    `[tts] no duration from ffprobe (${kind}); using 0`;
  const spyWarn = () => vi.spyOn(console, "warn").mockImplementation(() => {});
  const warnFacts = (warn: ReturnType<typeof spyWarn>, expected: string) => {
    const first = warn.mock.calls[0]?.[0];
    return {
      warnCalls: warn.mock.calls.length,
      oneArgument: warn.mock.calls[0]?.length === 1,
      textIsExact: first === expected,
      noPlantedWord: typeof first === "string" && !first.includes("planted"),
      notKeptBySelfRepair:
        typeof first === "string" && !SELF_REPAIR_KEEPS.test(first),
    };
  };
  const logged = {
    warnCalls: 1,
    oneArgument: true,
    textIsExact: true,
    noPlantedWord: true,
    notKeptBySelfRepair: true,
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("probe times out → resolves 0 with one line of kind 'timeout'", async () => {
    const warn = spyWarn();
    mocks.answer.reject = Object.assign(
      new Error("Command failed: /tmp/planted-name.mp3"),
      {
        code: null,
        killed: true,
        signal: "SIGTERM",
        cmd: "ffprobe -v quiet /tmp/planted-name.mp3",
        stdout: "planted output",
        stderr: "planted stderr",
      },
    );

    const result = await probeAudioDuration("/tmp/planted-name.mp3");

    expect({
      ...warnFacts(warn, line("timeout")),
      resultIsZero: result === 0,
      noRefusedCall: mocks.refused.length === 0,
    }).toEqual({ ...logged, resultIsZero: true, noRefusedCall: true });
  });

  it("env helper throws → resolves 0 with one line of kind 'other', no probe call", async () => {
    const warn = spyWarn();
    mocks.envHelper.fail = true;
    mocks.answer.stdout = JSON.stringify({ format: { duration: "2.5" } });

    const result = await probeAudioDuration(AUDIO);

    expect({
      ...warnFacts(warn, line("other")),
      resultIsZero: result === 0,
      probeCalls: mocks.calls.length,
      noRefusedCall: mocks.refused.length === 0,
    }).toEqual({
      ...logged,
      resultIsZero: true,
      probeCalls: 0,
      noRefusedCall: true,
    });
  });

  it("probe answers a duration → no line", async () => {
    const warn = spyWarn();
    mocks.answer.stdout = JSON.stringify({ format: { duration: "2.5" } });

    const result = await probeAudioDuration(AUDIO);

    expect({
      warnCalls: warn.mock.calls.length,
      resultIsAnswer: result === 2.5,
    }).toEqual({ warnCalls: 0, resultIsAnswer: true });
  });

  it("probe answers {} → resolves 0, no line", async () => {
    const warn = spyWarn();
    mocks.answer.stdout = "{}";

    const result = await probeAudioDuration(AUDIO);

    expect({
      warnCalls: warn.mock.calls.length,
      resultIsZero: result === 0,
    }).toEqual({ warnCalls: 0, resultIsZero: true });
  });

  it("probe answers text that is not JSON → resolves 0 with one line of kind 'unreadable-answer'", async () => {
    const warn = spyWarn();
    mocks.answer.stdout = "planted words, not json";

    const result = await probeAudioDuration(AUDIO);

    expect({
      ...warnFacts(warn, line("unreadable-answer")),
      resultIsZero: result === 0,
    }).toEqual({ ...logged, resultIsZero: true });
  });
});
