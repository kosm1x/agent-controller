/**
 * Runs the command text check (`validateShellCommand`, shell-check.ts) for its
 * callers. In-thread mode, the default, calls the check directly, so its
 * verdict or its thrown error comes back unchanged. After
 * `armShellCheckWorker` succeeds, each check runs in a worker thread instead,
 * one at a time in arrival order, under a deadline: a check that does not
 * answer in time ends the worker and is refused, and the next check starts a
 * new worker.
 */
import { SHARE_ENV, Worker } from "node:worker_threads";
import { validateShellCommand } from "./shell-check.js";

export type ShellVerdict = { allowed: boolean; reason?: string };

/** The part of a worker thread the runner uses. */
export interface CheckWorker {
  postMessage(message: { id: number; command: string; cwd?: string }): void;
  on(event: "message" | "error" | "exit", listener: (value: unknown) => void): unknown;
  terminate(): Promise<number>;
  unref(): void;
}

export const SHELL_CHECK_DEADLINE_REASON =
  "the command text check did not finish in time, so the command was not run — shorten or simplify the command, or report the exact command instead";
export const SHELL_CHECK_FAILED_REASON =
  "the command text check could not run, so the command was not run — try once more, and if it fails again report the exact command instead";
export const SHELL_CHECK_BUSY_REASON =
  "too many command checks are waiting, so the command was not run — run fewer commands at once, or try again after the earlier ones finish";

const DEFAULT_DEADLINE_MS = 5000;
const DEFAULT_MAX_WAITING = 16;
/** Arming sends this command once; worker mode starts only when it comes back allowed. */
const ARM_COMMAND = "ls";

type Job = {
  command: string;
  cwd?: string;
  queuedAt: number;
  resolve: (verdict: ShellVerdict) => void;
  reject: (err: Error) => void;
};

let armed: { start: () => CheckWorker; deadlineMs: number; maxWaiting: number } | undefined;
let worker: CheckWorker | undefined;
let inFlight: { id: number; job: Job; timer: ReturnType<typeof setTimeout> } | undefined;
const waiting: Job[] = [];
let lastId = 0;

function startDefaultWorker(): CheckWorker {
  return new Worker(new URL("./shell-check-worker.js", import.meta.url), {
    env: SHARE_ENV,
    // A 1 MB stack leaves less usable room than the main thread's default
    // stack, so a check deep enough to overflow on the main thread is expected
    // to overflow here too (frame sizes differ between threads, so this is not
    // exact).
    resourceLimits: { maxOldGenerationSizeMb: 512, stackSizeMb: 1 },
  });
}

const className = (err: unknown): string => (err instanceof Error ? err.name : typeof err);

/** Rejects `job` with `reason` and writes one log line, which never holds the command text. */
function refuse(job: Job, kind: "deadline" | "failure" | "busy", reason: string, cause?: string): void {
  console.error(
    `[shell-check] ${kind}: elapsed=${Date.now() - job.queuedAt} ms command_chars=${job.command.length} waiting=${waiting.length}${cause ? ` cause=${cause}` : ""}`,
  );
  job.reject(new Error(reason));
}

function startWorker(start: () => CheckWorker): CheckWorker {
  const w = start();
  worker = w;
  w.unref();
  w.on("message", (reply) => {
    if (worker === w) onReply(reply);
  });
  w.on("error", (err) => {
    if (worker === w) endWorker("failure", SHELL_CHECK_FAILED_REASON, className(err));
  });
  w.on("exit", () => {
    if (worker === w) endWorker("failure", SHELL_CHECK_FAILED_REASON, "exit");
  });
  return w;
}

/** Posts the first waiting job while none is in flight, starting a worker when there is none. */
function next(): void {
  while (armed && !inFlight && waiting.length > 0) {
    const job = waiting.shift()!;
    let w: CheckWorker;
    try {
      w = worker ?? startWorker(armed.start);
    } catch (err) {
      worker = undefined;
      refuse(job, "failure", SHELL_CHECK_FAILED_REASON, className(err));
      continue;
    }
    const id = ++lastId;
    inFlight = { id, job, timer: setTimeout(() => endWorker("deadline", SHELL_CHECK_DEADLINE_REASON), armed.deadlineMs) };
    w.postMessage({ id, command: job.command, cwd: job.cwd });
  }
}

function isVerdict(v: unknown): v is ShellVerdict {
  if (typeof v !== "object" || v === null) return false;
  const { allowed, reason } = v as { allowed?: unknown; reason?: unknown };
  return typeof allowed === "boolean" && (reason === undefined || typeof reason === "string");
}

function onReply(reply: unknown): void {
  const current = inFlight;
  if (!current) return;
  const r = (typeof reply === "object" && reply !== null ? reply : {}) as { id?: unknown; verdict?: unknown; thrown?: unknown };
  if (typeof r.id === "number" && r.id !== current.id) return;
  if (r.id === current.id && (isVerdict(r.verdict) || typeof r.thrown === "string")) {
    clearTimeout(current.timer);
    inFlight = undefined;
    if (isVerdict(r.verdict)) current.job.resolve(r.verdict);
    else current.job.reject(new Error(r.thrown as string));
    next();
    return;
  }
  endWorker("failure", SHELL_CHECK_FAILED_REASON, "reply");
}

/** Ends the current worker: the job in flight is refused, the waiting jobs go to the next worker. */
function endWorker(kind: "deadline" | "failure", reason: string, cause?: string): void {
  const w = worker;
  const current = inFlight;
  worker = undefined;
  inFlight = undefined;
  if (current) {
    clearTimeout(current.timer);
    refuse(current.job, kind, reason, cause);
  }
  if (w) {
    w.terminate().catch((err: unknown) => {
      console.error(`[shell-check] worker terminate failed: ${className(err)}`);
    });
  }
  next();
}

/**
 * The verdict of the command text check for `command`. In worker mode the
 * deadline, a worker that fails, and a full queue each reject with an Error
 * whose message is one of the three reasons above; a throw inside the check
 * rejects with an Error carrying its message. `opts.writeTargets` is filled
 * only by the in-thread check; in worker mode it stays empty.
 */
export async function checkShellCommand(command: string, opts: { cwd?: string; writeTargets?: string[] } = {}): Promise<ShellVerdict> {
  if (!armed) return validateShellCommand(command, opts);
  const maxWaiting = armed.maxWaiting;
  return new Promise<ShellVerdict>((resolve, reject) => {
    const job: Job = { command, cwd: opts.cwd, queuedAt: Date.now(), resolve, reject };
    if (inFlight && waiting.length >= maxWaiting) {
      refuse(job, "busy", SHELL_CHECK_BUSY_REASON);
      return;
    }
    waiting.push(job);
    next();
  });
}

/**
 * Starts worker mode and sends one fixed command through it. When that comes
 * back allowed it resolves true. Otherwise it writes a "not armed" line
 * (after the rejection's own line, if there was one), returns to in-thread
 * mode, rejecting any check that was pending, and resolves false.
 */
export async function armShellCheckWorker(
  opts: { start?: () => CheckWorker; deadlineMs?: number; maxWaiting?: number } = {},
): Promise<boolean> {
  disarmShellCheckWorker();
  armed = {
    start: opts.start ?? startDefaultWorker,
    deadlineMs: opts.deadlineMs ?? DEFAULT_DEADLINE_MS,
    maxWaiting: opts.maxWaiting ?? DEFAULT_MAX_WAITING,
  };
  let problem: string;
  try {
    const verdict = await checkShellCommand(ARM_COMMAND);
    if (verdict.allowed === true && verdict.reason === undefined) return true;
    problem = "unexpected verdict";
  } catch (err) {
    problem = className(err);
  }
  console.error(`[shell-check] worker not armed, the check runs in-thread: ${problem}`);
  disarmShellCheckWorker();
  return false;
}

/** Back to in-thread mode: the worker is ended and every check still pending is refused. */
export function disarmShellCheckWorker(): void {
  armed = undefined;
  const queued = waiting.splice(0);
  endWorker("failure", SHELL_CHECK_FAILED_REASON, "disarm");
  for (const job of queued) refuse(job, "failure", SHELL_CHECK_FAILED_REASON, "disarm");
}
