/**
 * What one registry call leaves behind: the `tool.completed` attributes, the
 * per-tool figure and the overall outcome counter. Every tool here is a
 * stand-in that returns a crafted text; no command is run.
 */
import client from "prom-client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/task-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/task-trace.js")>()),
  emitTraceEvent: vi.fn(),
}));
// For `zz_cr_fill` only: a stand-in for a stored credential filled in on a
// copy, a new value on every call.
let fills = 0;
vi.mock("../lib/secret-refs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/secret-refs.js")>();
  return {
    ...actual,
    resolveSecretRefs: (name: string, args: Record<string, unknown>) =>
      name === "zz_cr_fill"
        ? { args: { ...args, token: `filled-${++fills}` } }
        : actual.resolveSecretRefs(name, args),
  };
});
// The real functions, with the counting one watched.
vi.mock("./call-record.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./call-record.js")>();
  return { ...actual, countEarlierSameCalls: vi.fn(actual.countEarlierSameCalls) };
});

import { countEarlierSameCalls } from "./call-record.js";
import { traceToolCompleted } from "../lib/secret-ref-trace.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { toolMetrics } from "../observability/tool-metrics.js";
import { ToolRegistry } from "./registry.js";
import { enterRunToolContext } from "./rule-of-two.js";
import type { Tool } from "./types.js";

function registryWith(
  name: string,
  body: (args: Record<string, unknown>) => string,
): ToolRegistry {
  const tool: Tool = {
    name,
    definition: {
      type: "function",
      function: {
        name,
        description: "stand-in",
        parameters: { type: "object", properties: {} },
      },
    },
    execute: async (args) => body(args),
  };
  const reg = new ToolRegistry();
  reg.register(tool);
  return reg;
}

/** The attributes of every `tool.completed` record written so far, in order. */
const completedAttrs = () =>
  vi
    .mocked(emitTraceEvent)
    .mock.calls.map(([ev]) => ev)
    .filter((ev) => ev.name === "tool.completed")
    .map((ev) => ev.attrs);

const inRun = <T>(fn: () => T): T => enterRunToolContext("t-call-record", fn);

/** mc_tool_executions_total by outcome. */
async function outcomes(): Promise<Record<string, number>> {
  const metric = await client.register.getSingleMetric("mc_tool_executions_total")!.get();
  return Object.fromEntries(metric.values.map((v) => [v.labels.outcome, v.value]));
}

beforeEach(() => {
  vi.mocked(emitTraceEvent).mockClear();
});

describe("what a registry call leaves behind", () => {
  it("a shell call with a non-zero exit: ok, how it ended, and still ok in the overall counter", async () => {
    const result = JSON.stringify({ exit_code: 3, stdout: "", stderr: "broken" });
    const reg = registryWith("shell_exec", () => result);
    const before = await outcomes();
    expect(await inRun(() => reg.execute("shell_exec", { command: "ls notes" }))).toBe(result);
    expect(completedAttrs()).toEqual([
      { outcome: "ok", result_chars: result.length, ending: "exit_nonzero", exit_code: 3, heads: "ls" },
    ]);
    const after = await outcomes();
    expect([after.ok - before.ok, after.error - before.error, after.thrown - before.thrown]).toEqual([1, 0, 0]);
  });

  it("another tool with a plain result: exactly the outcome and the length", async () => {
    const reg = registryWith("zz_cr_plain", () => "all fine");
    await inRun(() => reg.execute("zz_cr_plain", {}));
    expect(completedAttrs()).toEqual([{ outcome: "ok", result_chars: 8 }]);
  });

  it("the same call again in the run carries how many came before", async () => {
    const reg = registryWith("zz_cr_again", () => "all fine");
    await inRun(async () => {
      await reg.execute("zz_cr_again", { q: "a" });
      await reg.execute("zz_cr_again", { q: "a" });
    });
    expect(completedAttrs()).toEqual([
      { outcome: "ok", result_chars: 8 },
      { outcome: "ok", result_chars: 8, repeat_n: 1 },
    ]);
  });

  it("the per-tool figure: a returned error is a failure, an ok result a success", async () => {
    await registryWith("zz_cr_err", () => '{"error":"nope"}').execute("zz_cr_err", {});
    await registryWith("zz_cr_ok", () => "all fine").execute("zz_cr_ok", {});
    expect(toolMetrics.getStats("zz_cr_err")).toMatchObject({ calls: 1, successes: 0, failures: 1 });
    expect(toolMetrics.getStats("zz_cr_ok")).toMatchObject({ calls: 1, successes: 1, failures: 0 });
  });

  it("a thrown call: only the outcome word, one failure in the figure", async () => {
    const reg = registryWith("zz_cr_throw", () => {
      throw new Error("zz failure");
    });
    await expect(inRun(() => reg.execute("zz_cr_throw", {}))).rejects.toThrow("zz failure");
    expect(completedAttrs()).toEqual([{ outcome: "thrown" }]);
    expect(toolMetrics.getStats("zz_cr_throw")).toMatchObject({ calls: 1, failures: 1 });
  });

  it("a tool that changes its arguments object: the same call again is still a repeat", async () => {
    let n = 0;
    const reg = registryWith("zz_cr_mutates", (args) => {
      args.q = `changed ${++n}`;
      return "all fine";
    });
    await inRun(async () => {
      await reg.execute("zz_cr_mutates", { q: "a" });
      await reg.execute("zz_cr_mutates", { q: "a" });
    });
    expect(completedAttrs()).toEqual([
      { outcome: "ok", result_chars: 8 },
      { outcome: "ok", result_chars: 8, repeat_n: 1 },
    ]);
  });

  it("the same call after one that threw is a repeat; the thrown record is as before", async () => {
    let n = 0;
    const reg = registryWith("zz_cr_retry", () => {
      if (++n === 1) throw new Error("zz failure");
      return "all fine";
    });
    await inRun(async () => {
      await expect(reg.execute("zz_cr_retry", { q: "a" })).rejects.toThrow("zz failure");
      await reg.execute("zz_cr_retry", { q: "a" });
    });
    expect(completedAttrs()).toEqual([
      { outcome: "thrown" },
      { outcome: "ok", result_chars: 8, repeat_n: 1 },
    ]);
  });

  it("a shell call that throws, also a repeated one, has only the outcome word", async () => {
    const reg = registryWith("shell_exec", () => {
      throw new Error("zz failure");
    });
    const call = () => reg.execute("shell_exec", { command: "ls notes" });
    await inRun(async () => {
      await expect(call()).rejects.toThrow("zz failure");
      await expect(call()).rejects.toThrow("zz failure");
    });
    expect(completedAttrs()).toEqual([{ outcome: "thrown" }, { outcome: "thrown" }]);
  });

  it("the count is of the arguments as sent, not of those with a stored value filled in", async () => {
    const received: unknown[] = [];
    const reg = registryWith("zz_cr_fill", (args) => {
      received.push(args.token);
      return "all fine";
    });
    const sent = { token: "reference" };
    vi.mocked(countEarlierSameCalls).mockClear();
    await inRun(async () => {
      await reg.execute("zz_cr_fill", sent);
      await reg.execute("zz_cr_fill", sent);
    });
    expect(received).toEqual(["filled-1", "filled-2"]);
    const counted = vi.mocked(countEarlierSameCalls).mock.calls.map(([, args]) => args);
    expect(counted).toHaveLength(2);
    for (const args of counted) expect(args).toBe(sent);
    expect(completedAttrs()).toEqual([
      { outcome: "ok", result_chars: 8 },
      { outcome: "ok", result_chars: 8, repeat_n: 1 },
    ]);
  });

  it("arguments that cannot be hashed: the call still returns its result", async () => {
    // JSON text can be made of the object, but not of its field on its own.
    const q = { toJSON: () => "x", n: BigInt(1) };
    const reg = registryWith("zz_cr_unhashable", () => "all fine");
    expect(await inRun(() => reg.execute("zz_cr_unhashable", { q }))).toBe("all fine");
    expect(completedAttrs()).toEqual([{ outcome: "ok", result_chars: 8 }]);
  });

  it("an extra attribute never replaces the outcome or the length", () => {
    inRun(() =>
      traceToolCompleted("zz_cr_extra", 1, "ok", 5, undefined, { outcome: "other", result_chars: 9, note: true }),
    );
    expect(completedAttrs()).toEqual([{ outcome: "ok", result_chars: 5, note: true }]);
  });
});
