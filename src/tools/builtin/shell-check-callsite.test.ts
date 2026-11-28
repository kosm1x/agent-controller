/**
 * The shell tool's execute path awaits the command text check's runner. The
 * runner, child_process and the stored-secret lookup are stand-ins for the
 * whole file: every child_process function throws when called, so a command
 * that got past the check would show up as a recorded spawn. No case lets a
 * command pass the check.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const stand = vi.hoisted(() => ({
  spawned: [] as string[],
  check: undefined as unknown as (command: string) => Promise<{ allowed: boolean; reason?: string }>,
}));

async function failClosedChildProcess(importOriginal: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const actual = await importOriginal();
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    out[name] =
      typeof value === "function"
        ? () => {
            stand.spawned.push(name);
            throw new Error(`child_process.${name} is not available in this test`);
          }
        : value;
  }
  return { ...out, default: out };
}
vi.mock("child_process", (importOriginal) => failClosedChildProcess(importOriginal));
vi.mock("node:child_process", (importOriginal) => failClosedChildProcess(importOriginal));
vi.mock("./shell-check-runner.js", () => ({
  checkShellCommand: (command: string) => stand.check(command),
}));
vi.mock("../../lib/secret-refs.js", () => ({
  scrubSecrets: (text: string) => text,
  secretEnvForCommand: () => ({}),
}));

import { shellTool } from "./shell.js";

describe("shell_exec execute awaits the command text check", () => {
  afterEach(() => {
    stand.spawned.length = 0;
    vi.restoreAllMocks();
  });

  it("a rejection of the check rejects execute with that same error, and nothing is spawned", async () => {
    const err = new Error("synthetic check rejection");
    stand.check = () => Promise.reject(err);
    await expect(shellTool.execute({ command: "echo synthetic" })).rejects.toBe(err);
    expect(stand.spawned).toEqual([]);
  });

  it("a refused verdict returns the JSON error with the reason, and nothing is spawned", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    stand.check = () => Promise.resolve({ allowed: false, reason: "synthetic reason" });
    const result = await shellTool.execute({ command: "echo synthetic" });
    expect(stand.spawned).toEqual([]);
    expect(JSON.parse(result)).toEqual({ error: "Command blocked by security policy: synthetic reason" });
  });
});
