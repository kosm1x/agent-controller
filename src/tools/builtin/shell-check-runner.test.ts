/**
 * The command text check's runner. In-thread mode against the real check;
 * worker mode against a stand-in worker under fake timers (verdicts, throws,
 * the deadline, worker failures, restarts, order, the waiting bound, arming
 * and disarming); and two real worker threads under real timers: a test-only
 * worker that answers arming and then never answers, and the real entry
 * loaded through tsx for one round trip of `ls`.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from "vitest";
import { once } from "node:events";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

const probe = vi.hoisted(() => ({ throws: undefined as unknown }));
vi.mock("./shell-check.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./shell-check.js")>();
  return {
    ...actual,
    validateShellCommand: (...a: Parameters<typeof actual.validateShellCommand>) => {
      if (probe.throws !== undefined) throw probe.throws;
      return actual.validateShellCommand(...a);
    },
  };
});
import { validateShellCommand } from "./shell-check.js";
import {
  armShellCheckWorker,
  checkShellCommand,
  disarmShellCheckWorker,
  SHELL_CHECK_BUSY_REASON,
  SHELL_CHECK_DEADLINE_REASON,
  SHELL_CHECK_FAILED_REASON,
  type CheckWorker,
  type ShellVerdict,
} from "./shell-check-runner.js";

const D = 1000;
const REFUSED = "git config core.x 1";

type Post = { id: number; command: string; cwd?: string };
type Event = "message" | "error" | "exit";

class FakeWorker implements CheckWorker {
  posts: Post[] = [];
  terminated = 0;
  unrefs = 0;
  private listeners: Record<Event, Array<(value: unknown) => void>> = { message: [], error: [], exit: [] };
  postMessage(message: Post): void {
    this.posts.push(message);
  }
  on(event: Event, listener: (value: unknown) => void): this {
    this.listeners[event].push(listener);
    return this;
  }
  /** Like a real worker, an ended stand-in emits `exit` afterwards, not during the call. */
  terminate(): Promise<number> {
    this.terminated++;
    return Promise.resolve(1).then((code) => {
      this.emit("exit", code);
      return code;
    });
  }
  unref(): void {
    this.unrefs++;
  }
  emit(event: Event, value: unknown): void {
    for (const listener of this.listeners[event]) listener(value);
  }
  /** Answers the last post (or post `i`) with `verdict`. */
  answer(verdict: ShellVerdict, i = this.posts.length - 1): void {
    this.emit("message", { id: this.posts[i]!.id, verdict });
  }
}

/** The state of a promise, read without awaiting it. */
function track<T>(p: Promise<T>): { done: boolean; value?: T; error?: unknown } {
  const s: { done: boolean; value?: T; error?: unknown } = { done: false };
  p.then(
    (value) => Object.assign(s, { done: true, value }),
    (error: unknown) => Object.assign(s, { done: true, error }),
  );
  return s;
}

const flush = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};
const message = (s: { error?: unknown }): string | undefined => (s.error instanceof Error ? s.error.message : undefined);

describe("in-thread mode (nothing armed)", () => {
  afterEach(() => {
    probe.throws = undefined;
  });

  it("resolves exactly the synchronous check's verdict", async () => {
    await expect(checkShellCommand("ls")).resolves.toEqual(validateShellCommand("ls"));
    await expect(checkShellCommand(REFUSED, { cwd: "/tmp/site-b" })).resolves.toEqual(validateShellCommand(REFUSED, { cwd: "/tmp/site-b" }));
    expect(validateShellCommand(REFUSED).allowed).toBe(false);
  });

  it("rejects with the very error object the check threw", async () => {
    const err = new RangeError("Maximum call stack size exceeded");
    probe.throws = err;
    await expect(checkShellCommand("ls")).rejects.toBe(err);
  });
});

describe("worker mode, with a stand-in worker", () => {
  let workers: FakeWorker[];
  let start: Mock<() => CheckWorker>;
  let errors: MockInstance<typeof console.error>;

  beforeEach(() => {
    vi.useFakeTimers();
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    workers = [];
    start = vi.fn((): CheckWorker => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    });
  });

  afterEach(() => {
    disarmShellCheckWorker();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const lines = (): string[] => errors.mock.calls.map((c) => String(c[0]));

  async function arm(maxWaiting?: number): Promise<FakeWorker> {
    const armed = armShellCheckWorker({ start, deadlineMs: D, maxWaiting });
    expect(workers[0]!.posts).toEqual([{ id: workers[0]!.posts[0]!.id, command: "ls", cwd: undefined }]);
    workers[0]!.answer({ allowed: true });
    expect(await armed).toBe(true);
    return workers[0]!;
  }

  it("arming succeeds on an allowed `ls`, and a later check is posted to the same worker", async () => {
    const w = await arm();
    expect(w.unrefs).toBe(1);
    const s = track(checkShellCommand("echo a", { cwd: "/tmp/site-b" }));
    expect(w.posts).toHaveLength(2);
    expect(w.posts[1]).toMatchObject({ command: "echo a", cwd: "/tmp/site-b" });
    expect(start).toHaveBeenCalledTimes(1);
    w.answer({ allowed: true });
    await flush();
    expect(s.value).toEqual({ allowed: true });
  });

  it("passes the worker's verdict through unchanged", async () => {
    const w = await arm();
    const p = checkShellCommand("echo a");
    w.answer({ allowed: false, reason: "synthetic reason" });
    await expect(p).resolves.toEqual({ allowed: false, reason: "synthetic reason" });
  });

  it("a `thrown` reply rejects with an Error carrying that message", async () => {
    const w = await arm();
    const p = checkShellCommand("echo a");
    w.emit("message", { id: w.posts[1]!.id, thrown: "synthetic throw" });
    await expect(p).rejects.toThrow(/^synthetic throw$/);
    expect(w.terminated).toBe(0);
  });

  it("the deadline: pending one millisecond before it, refused with the deadline text at it, the worker ended once", async () => {
    const w = await arm();
    const s = track(checkShellCommand("echo a"));
    await vi.advanceTimersByTimeAsync(D - 1);
    expect(s.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(message(s)).toBe(SHELL_CHECK_DEADLINE_REASON);
    expect(w.terminated).toBe(1);
    w.emit("exit", 1);
    await flush();
    expect(w.terminated).toBe(1);
  });

  it("a deadline writes one line with kind, elapsed time, length and waiting count, and no command text", async () => {
    await arm();
    errors.mockClear();
    const s = track(checkShellCommand("echo synthetic-command-text"));
    await vi.advanceTimersByTimeAsync(D);
    expect(message(s)).toBe(SHELL_CHECK_DEADLINE_REASON);
    expect(lines()).toEqual(["[shell-check] deadline: elapsed=1000 ms command_chars=27 waiting=0"]);
  });

  it("a worker error refuses the check in flight with the failure text, and logs the error's class name only", async () => {
    const w = await arm();
    errors.mockClear();
    const s = track(checkShellCommand("echo a"));
    w.emit("error", new TypeError("synthetic message"));
    await flush();
    expect(message(s)).toBe(SHELL_CHECK_FAILED_REASON);
    expect(lines()).toEqual(["[shell-check] failure: elapsed=0 ms command_chars=6 waiting=0 cause=TypeError"]);
  });

  it("an early exit refuses the check in flight with the failure text", async () => {
    const w = await arm();
    const s = track(checkShellCommand("echo a"));
    w.emit("exit", 1);
    await flush();
    expect(message(s)).toBe(SHELL_CHECK_FAILED_REASON);
  });

  it("a memory stop (error, then exit) refuses once, and the next check goes to a new worker", async () => {
    const w = await arm();
    errors.mockClear();
    const s = track(checkShellCommand("echo a"));
    const err = Object.assign(new Error("synthetic"), { code: "ERR_WORKER_OUT_OF_MEMORY" });
    w.emit("error", err);
    w.emit("exit", 1);
    await flush();
    expect(message(s)).toBe(SHELL_CHECK_FAILED_REASON);
    expect(lines()).toHaveLength(1);
    const p = checkShellCommand("echo b");
    expect(start).toHaveBeenCalledTimes(2);
    expect(workers[1]!.posts).toHaveLength(1);
    workers[1]!.answer({ allowed: true });
    await expect(p).resolves.toEqual({ allowed: true });
  });

  it("after a worker ended, no new one starts until the next check, which gets a new worker", async () => {
    const w = await arm();
    const s = track(checkShellCommand("echo a"));
    await vi.advanceTimersByTimeAsync(D);
    expect(message(s)).toBe(SHELL_CHECK_DEADLINE_REASON);
    expect(start).toHaveBeenCalledTimes(1);
    const p = checkShellCommand("echo b");
    expect(start).toHaveBeenCalledTimes(2);
    expect(w.posts).toHaveLength(2);
    expect(workers[1]!.posts.map((x) => x.command)).toEqual(["echo b"]);
    workers[1]!.answer({ allowed: true });
    await expect(p).resolves.toEqual({ allowed: true });
  });

  it("checks are posted one at a time in arrival order and resolve in that order", async () => {
    const w = await arm();
    const order: string[] = [];
    const all = ["a", "b", "c"].map((c) => checkShellCommand(`echo ${c}`).then(() => order.push(c)));
    expect(w.posts.slice(1).map((x) => x.command)).toEqual(["echo a"]);
    w.answer({ allowed: true });
    await flush();
    expect(w.posts.slice(1).map((x) => x.command)).toEqual(["echo a", "echo b"]);
    w.answer({ allowed: true });
    await flush();
    expect(w.posts.slice(1).map((x) => x.command)).toEqual(["echo a", "echo b", "echo c"]);
    w.answer({ allowed: true });
    await Promise.all(all);
    expect(order).toEqual(["a", "b", "c"]);
  });

  it("with one in flight, a 16th waiting check is accepted and a 17th is refused busy", async () => {
    await arm();
    errors.mockClear();
    const accepted = Array.from({ length: 17 }, (_, i) => track(checkShellCommand(`echo ${i}`)));
    const busy = track(checkShellCommand("echo busy"));
    await flush();
    expect(accepted.filter((s) => s.done)).toEqual([]);
    expect(message(busy)).toBe(SHELL_CHECK_BUSY_REASON);
    expect(lines()).toEqual(["[shell-check] busy: elapsed=0 ms command_chars=9 waiting=16"]);
  });

  it("after a deadline the waiting checks stay queued and go to the new worker in arrival order, and the old worker's late exit does not touch them", async () => {
    const w = await arm();
    const a = track(checkShellCommand("echo a"));
    const b = track(checkShellCommand("echo b"));
    const c = track(checkShellCommand("echo c"));
    await vi.advanceTimersByTimeAsync(D);
    await flush();
    expect(message(a)).toBe(SHELL_CHECK_DEADLINE_REASON);
    expect(w.terminated).toBe(1);
    expect(b.done || c.done).toBe(false);
    expect(workers[1]!.terminated).toBe(0);
    expect(w.posts).toHaveLength(2);
    expect(workers[1]!.posts.map((x) => x.command)).toEqual(["echo b"]);
    workers[1]!.answer({ allowed: true });
    await flush();
    expect(workers[1]!.posts.map((x) => x.command)).toEqual(["echo b", "echo c"]);
    workers[1]!.answer({ allowed: true });
    await flush();
    expect([b.value, c.value]).toEqual([{ allowed: true }, { allowed: true }]);
  });

  it("a reply with another id is ignored", async () => {
    const w = await arm();
    const s = track(checkShellCommand("echo a"));
    w.emit("message", { id: w.posts[1]!.id + 100, verdict: { allowed: true } });
    await flush();
    expect(s.done).toBe(false);
    expect(w.terminated).toBe(0);
    w.answer({ allowed: true });
    await flush();
    expect(s.value).toEqual({ allowed: true });
  });

  it("a malformed reply refuses with the failure text and ends the worker", async () => {
    const w = await arm();
    const s = track(checkShellCommand("echo a"));
    w.emit("message", { id: w.posts[1]!.id, verdict: { allowed: "yes" } });
    await flush();
    expect(message(s)).toBe(SHELL_CHECK_FAILED_REASON);
    expect(w.terminated).toBe(1);
  });

  it("disarming returns to in-thread mode and refuses the check in flight", async () => {
    const w = await arm();
    const s = track(checkShellCommand("echo a"));
    disarmShellCheckWorker();
    await flush();
    expect(message(s)).toBe(SHELL_CHECK_FAILED_REASON);
    expect(w.terminated).toBe(1);
    const later = checkShellCommand(REFUSED);
    expect(start).toHaveBeenCalledTimes(1);
    expect(w.posts).toHaveLength(2);
    await expect(later).resolves.toEqual(validateShellCommand(REFUSED));
  });

  it("disarming with one check in flight and two waiting refuses all three with the failure text", async () => {
    await arm();
    const s = ["a", "b", "c"].map((c) => track(checkShellCommand(`echo ${c}`)));
    disarmShellCheckWorker();
    await flush();
    expect(s.map((x) => x.done)).toEqual([true, true, true]);
    expect(s.map((x) => message(x))).toEqual([SHELL_CHECK_FAILED_REASON, SHELL_CHECK_FAILED_REASON, SHELL_CHECK_FAILED_REASON]);
  });

  const failures: Array<[string, (w: FakeWorker) => Promise<void> | void]> = [
    ["a verdict other than allowed", (w) => w.answer({ allowed: false, reason: "synthetic" })],
    ["a thrown reply", (w) => w.emit("message", { id: w.posts[0]!.id, thrown: "synthetic" })],
    ["a worker error", (w) => w.emit("error", new Error("synthetic"))],
    ["an early exit", (w) => w.emit("exit", 1)],
    ["the deadline", () => vi.advanceTimersByTimeAsync(D)],
  ];
  it.each(failures)("arming fails on %s: false, one \"not armed\" line, and later checks run in-thread", async (_name, act) => {
    const armed = armShellCheckWorker({ start, deadlineMs: D });
    await act(workers[0]!);
    expect(await armed).toBe(false);
    expect(lines().filter((l) => l.startsWith("[shell-check] worker not armed"))).toHaveLength(1);
    const later = checkShellCommand(REFUSED);
    expect(start).toHaveBeenCalledTimes(1);
    expect(workers[0]!.posts).toHaveLength(1);
    await expect(later).resolves.toEqual(validateShellCommand(REFUSED));
  });

  it("arming fails when the worker cannot be started: false, one \"not armed\" line, and later checks run in-thread", async () => {
    const throwing = vi.fn((): CheckWorker => {
      throw new Error("synthetic start failure");
    });
    expect(await armShellCheckWorker({ start: throwing, deadlineMs: D })).toBe(false);
    expect(lines().filter((l) => l.startsWith("[shell-check] worker not armed"))).toHaveLength(1);
    const later = checkShellCommand(REFUSED);
    expect(throwing).toHaveBeenCalledTimes(1);
    await expect(later).resolves.toEqual(validateShellCommand(REFUSED));
  });
});

describe("worker mode, with real worker threads", () => {
  afterEach(() => {
    disarmShellCheckWorker();
    vi.restoreAllMocks();
  });

  // Test-only worker code: it answers the arming message as allowed, then never answers again.
  const ANSWERS_ONCE = [
    'const { parentPort } = require("node:worker_threads");',
    "let first = true;",
    'parentPort.on("message", (m) => {',
    "  if (first) { first = false; parentPort.postMessage({ id: m.id, verdict: { allowed: true } }); return; }",
    "  for (;;) {}",
    "});",
  ].join("\n");

  it("a worker that never answers is ended at the deadline, and a parent timer set after the call fires before the refusal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const w = new Worker(ANSWERS_ONCE, { eval: true });
    const exited = once(w, "exit");
    await once(w, "online");
    let started = 0;
    const startOnce = (): Worker => {
      started++;
      if (started > 1) throw new Error("a second worker was asked for");
      return w;
    };
    expect(await armShellCheckWorker({ start: startOnce, deadlineMs: 1000 })).toBe(true);
    const order: string[] = [];
    const refused = checkShellCommand("ls").then(
      () => order.push("verdict"),
      (err: unknown) => {
        order.push("refused");
        return err;
      },
    );
    setTimeout(() => order.push("timer"), 10);
    const err = await refused;
    expect(err instanceof Error && err.message).toBe(SHELL_CHECK_DEADLINE_REASON);
    expect(order).toEqual(["timer", "refused"]);
    await exited;
  });

  it("the real worker entry, loaded through tsx, answers arming's `ls` round trip as allowed", async () => {
    const entry = pathToFileURL(fileURLToPath(new URL("./shell-check-worker.ts", import.meta.url))).href;
    const api = createRequire(import.meta.url).resolve("tsx/esm/api");
    const boot = 'const { workerData } = require("node:worker_threads"); require(workerData.api).tsImport(workerData.entry, workerData.entry);';
    let w: Worker | undefined;
    const start = (): Worker => (w = new Worker(boot, { eval: true, workerData: { api, entry } }));
    expect(await armShellCheckWorker({ start, deadlineMs: 20_000 })).toBe(true);
    disarmShellCheckWorker();
    await once(w!, "exit");
  });
});
