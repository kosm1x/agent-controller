/**
 * shell_exec hands the write-target paths its check collected for a command
 * it ran, with the exit status, to the write count; a command it did not run
 * is not counted. The check and the child are replaced: no program is started.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const count = vi.hoisted(() => ({
  recordShellWrites: vi.fn(),
  recordProjectWrite: vi.fn(),
  recordShellProjectNames: vi.fn(),
}));
const check = vi.hoisted(() => ({ verdict: { allowed: true } as { allowed: boolean; reason?: string } }));
const child = vi.hoisted(() => ({ code: 0, commands: [] as string[] }));

vi.mock("./project-write-count.js", () => count);
vi.mock("./shell-check-runner.js", () => ({
  checkShellCommand: async (_command: string, opts: { writeTargets?: string[] } = {}) => {
    opts.writeTargets?.push("/synthetic/alpha-site/a", "/synthetic/beta-app/b");
    return check.verdict;
  },
}));
vi.mock("../../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/secret-refs.js")>()),
  secretEnvForCommand: () => ({}),
}));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    // A stand-in child without a pid: it closes on the next turn with `child.code`.
    spawn: (_file: string, args: string[]) => {
      child.commands.push(args[1]!);
      const c = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        pid: undefined,
        kill: () => true,
      });
      setImmediate(() => c.emit("close", child.code, null));
      return c;
    },
  };
});

import { shellTool } from "./shell.js";
import { _resetFlailingGuard } from "../flailing-guard.js";

/** The paths the stand-in check puts in the collector it is handed. */
const COLLECTED = ["/synthetic/alpha-site/a", "/synthetic/beta-app/b"];

beforeEach(() => {
  count.recordShellWrites.mockClear();
  check.verdict = { allowed: true };
  child.code = 0;
  child.commands = [];
  _resetFlailingGuard();
});

describe("shell_exec → write count", () => {
  it("a command that ran with exit 0 is counted with 0", async () => {
    const out = JSON.parse(await shellTool.execute({ command: "true" }));
    expect(out.exit_code).toBe(0);
    expect(child.commands).toEqual(["true"]);
    expect(count.recordShellWrites.mock.calls).toEqual([[COLLECTED, 0]]);
  });

  it("a command that ran and failed is counted with its exit status", async () => {
    child.code = 3;
    const out = JSON.parse(await shellTool.execute({ command: "false" }));
    expect(out.exit_code).toBe(3);
    expect(count.recordShellWrites.mock.calls).toEqual([[COLLECTED, 3]]);
  });

  it("a refused command is not run and not counted", async () => {
    check.verdict = { allowed: false, reason: "synthetic" };
    const out = JSON.parse(await shellTool.execute({ command: "true" }));
    expect(out.error).toBeTruthy();
    expect(child.commands).toEqual([]);
    expect(count.recordShellWrites).not.toHaveBeenCalled();
  });
});
