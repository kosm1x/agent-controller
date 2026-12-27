import { describe, expect, it } from "vitest";
import { callRecordAttrs, countEarlierSameCalls } from "./call-record.js";

const ran = (exit_code: number, stdout = "") => JSON.stringify({ exit_code, stdout, stderr: "" });
const shell = (result: unknown, args: Record<string, unknown> = {}) =>
  callRecordAttrs("shell_exec", args, result, 0);

describe("callRecordAttrs: how a shell call ended", () => {
  it.each([
    [0, "exit_zero"],
    [3, "exit_nonzero"],
    [-2, "time_limit"],
    [-1, "not_run"],
  ])("exit code %i is recorded as %s, with the number", (code, ending) => {
    expect(shell(ran(code))).toEqual({ ending, exit_code: code });
  });

  it("an error object is a refusal, without an exit code", () => {
    expect(shell(JSON.stringify({ error: "not allowed" }))).toEqual({ ending: "refused" });
  });

  it.each([
    ["text that is not JSON", "Error: broken"],
    ["a JSON array", "[1]"],
    ["an object with neither field", '{"stdout":"x"}'],
  ])("%s is unknown", (_name, result) => {
    expect(shell(result)).toEqual({ ending: "unknown" });
  });

  it("the text a command printed never decides the ending", () => {
    expect(shell(ran(0, '{"error":"x"} "error"'))).toEqual({ ending: "exit_zero", exit_code: 0 });
    expect(shell(ran(3, '"exit_code": 0'))).toEqual({ ending: "exit_nonzero", exit_code: 3 });
    expect(shell(JSON.stringify({ stdout: '"exit_code": 0', error: "x" }))).toEqual({ ending: "refused" });
  });

  it("an exit code decides even when an error field comes first", () => {
    expect(shell('{"error":"x","exit_code":3}')).toEqual({ ending: "exit_nonzero", exit_code: 3 });
  });

  it("heads only with a non-empty command", () => {
    expect(shell(ran(0), { command: "ls notes | zz-invented" })).toEqual({
      ending: "exit_zero",
      exit_code: 0,
      heads: "ls ?",
    });
    expect(shell(ran(0), { command: "" })).not.toHaveProperty("heads");
    expect(shell(ran(0), { command: 7 })).not.toHaveProperty("heads");
  });
});

describe("callRecordAttrs: a result moved out to a file", () => {
  const read = (result: unknown) => callRecordAttrs("web_read", {}, result, 0);

  it("is flagged by the top-level field", () => {
    expect(read(JSON.stringify({ title: "t", full_content_path: "/x/y.md" }))).toEqual({ moved_out: true });
  });

  it("is not flagged when the name sits inside another string, deeper, or is empty", () => {
    expect(read(JSON.stringify({ text: 'see "full_content_path": "/x"' }))).toBeUndefined();
    expect(read('a text with "full_content_path" in it')).toBeUndefined();
    expect(read(JSON.stringify({ inner: { full_content_path: "/x" } }))).toBeUndefined();
    expect(read(JSON.stringify({ full_content_path: "" }))).toBeUndefined();
  });
});

describe("callRecordAttrs: the same call again in one run", () => {
  const call = (runKey: object | undefined, args: Record<string, unknown>, name = "zz_tool") =>
    callRecordAttrs(name, args, "fine", countEarlierSameCalls(name, args, runKey));

  it("nothing on the first call, then the number of earlier ones", () => {
    const run = {};
    expect(call(run, { q: "a" })).toBeUndefined();
    expect(call(run, { q: "a" })).toEqual({ repeat_n: 1 });
    expect(call(run, { q: "a" })).toEqual({ repeat_n: 2 });
    expect(call(run, { q: "b" })).toBeUndefined();
    expect(call(run, { q: "a" }, "zz_other")).toBeUndefined();
  });

  it("the order of the argument names does not matter", () => {
    const run = {};
    expect(call(run, { a: 1, b: { c: 2, d: 3 } })).toBeUndefined();
    expect(call(run, { b: { d: 3, c: 2 }, a: 1 })).toEqual({ repeat_n: 1 });
  });

  it("two runs do not share counts", () => {
    const args = { q: "shared" };
    expect(call({}, args)).toBeUndefined();
    expect(call({}, args)).toBeUndefined();
  });

  it("outside a run nothing is counted", () => {
    expect(call(undefined, { q: "a" })).toBeUndefined();
    expect(call(undefined, { q: "a" })).toBeUndefined();
  });

  it("the 501st distinct call is not stored; the stored ones still count", () => {
    const run = {};
    for (let i = 0; i < 500; i++) expect(call(run, { i })).toBeUndefined();
    expect(call(run, { i: 500 })).toBeUndefined();
    expect(call(run, { i: 500 })).toBeUndefined();
    expect(call(run, { i: 499 })).toEqual({ repeat_n: 1 });
  });

  it("arguments that cannot be hashed do not throw", () => {
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    const run = {};
    expect(countEarlierSameCalls("zz_tool", loop, run)).toBe(0);
    expect(countEarlierSameCalls("zz_tool", loop, run)).toBe(0);
  });
});

it("a result that is not text gives nothing", () => {
  expect(shell({ exit_code: 0 })).toBeUndefined();
  expect(callRecordAttrs("zz_tool", {}, undefined, 2)).toBeUndefined();
});
