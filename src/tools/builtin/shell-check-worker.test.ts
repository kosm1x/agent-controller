/**
 * The worker entry's message handler, run on the test's own thread (no worker
 * is started): the check's verdict comes back under the request's id, the
 * request's cwd reaches the check, and a throw comes back as its message.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const probe = vi.hoisted(() => ({ throws: undefined as unknown, calls: [] as unknown[][] }));
vi.mock("./shell-check.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shell-check.js")>();
  return {
    ...actual,
    validateShellCommand: (...a: Parameters<typeof actual.validateShellCommand>) => {
      probe.calls.push(a);
      if (probe.throws !== undefined) throw probe.throws;
      return actual.validateShellCommand(...a);
    },
  };
});
import { answer } from "./shell-check-worker.js";

describe("shell-check-worker answer()", () => {
  afterEach(() => {
    probe.throws = undefined;
    probe.calls.length = 0;
  });

  it("answers an allowed command with the check's verdict under the request's id", () => {
    expect(answer({ id: 7, command: "ls" })).toEqual({ id: 7, verdict: { allowed: true } });
  });

  it("answers a refused command with the refused verdict", () => {
    const reply = answer({ id: 8, command: "git config core.x 1" });
    expect(reply).toMatchObject({ id: 8, verdict: { allowed: false } });
    expect("verdict" in reply && reply.verdict.reason).toContain("changing git configuration is not done from shell_exec");
  });

  it("hands the request's cwd to the check", () => {
    answer({ id: 9, command: "ls", cwd: "/tmp/site-b" });
    expect(probe.calls).toEqual([["ls", { cwd: "/tmp/site-b" }]]);
  });

  it("answers a throw inside the check with its message, not with a verdict", () => {
    probe.throws = new RangeError("Maximum call stack size exceeded");
    expect(answer({ id: 10, command: "ls" })).toEqual({ id: 10, thrown: "Maximum call stack size exceeded" });
  });
});
