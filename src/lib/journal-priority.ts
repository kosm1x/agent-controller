/**
 * Journal priority for console.error / console.warn.
 *
 * The service unit sends stderr to the journal with `SyslogLevelPrefix=yes`:
 * a line starting with `<3>` is stored at priority "err", `<4>` at "warning",
 * and journald strips the prefix. Without it every console line is stored at
 * "info" and a priority filter on the journal shows nothing.
 *
 * Installs only when stderr IS the journal stream (`JOURNAL_STREAM` names the
 * device:inode of fd 2), so a terminal, a pipe or a test runner keep plain
 * output. Every line of a multi-line message gets the prefix, because journald
 * stores each line as its own record. console.log/info/debug are untouched.
 *
 * The structured logger (`logger.ts`) follows the same rule on stdout: when fd 1
 * IS the journal stream, a JSON line whose level is warn gets `<4>` and one whose
 * level is error or fatal gets `<3>`; every other line is written as it is. The
 * journal strips the prefix, so the stored text is the line the logger wrote.
 */

import { fstatSync } from "fs";
import { format } from "util";

type ConsoleFn = (...args: unknown[]) => void;

interface PriorityTarget {
  error: ConsoleFn;
  warn: ConsoleFn;
}

export interface JournalPriorityDeps {
  env?: Record<string, string | undefined>;
  fstat?: (fd: number, opts: { bigint: true }) => { dev: bigint; ino: bigint };
  target?: PriorityTarget;
}

/** Marks a wrapped method, shared across module copies, so a second install is a no-op. */
const WRAPPED = Symbol.for("mission-control.journal-priority");

/** True when file descriptor `fd` IS the journal stream named by `JOURNAL_STREAM` (device:inode). */
function fdIsJournal(fd: number, deps: JournalPriorityDeps): boolean {
  const env = deps.env ?? process.env;
  const fstat = deps.fstat ?? ((n, opts) => fstatSync(n, opts));
  const m = /^(\d+):(\d+)$/.exec(env.JOURNAL_STREAM ?? "");
  if (!m) return false;
  const st = fstat(fd, { bigint: true });
  return st.dev === BigInt(m[1]!) && st.ino === BigInt(m[2]!);
}

/** True when stdout IS the journal stream. Never throws: a failed check means plain output. */
export function stdoutIsJournal(deps: Omit<JournalPriorityDeps, "target"> = {}): boolean {
  try {
    return fdIsJournal(1, deps);
  } catch {
    // A failed check leaves plain output; logging setup must never stop boot.
    return false;
  }
}

/** Journal prefix for one logger line, by the level it starts with: `<3>`, `<4>` or "". */
export function journalLinePrefix(line: string): string {
  if (line.startsWith('{"level":"error"') || line.startsWith('{"level":"fatal"')) return "<3>";
  if (line.startsWith('{"level":"warn"')) return "<4>";
  return "";
}

function wrap(target: PriorityTarget, key: "error" | "warn", prefix: string): void {
  const original = target[key];
  if ((original as unknown as Record<symbol, unknown>)[WRAPPED]) return;
  const wrapped: ConsoleFn = (...args) => {
    let line: string;
    try {
      line = format(...args)
        .split("\n")
        .map((l) => prefix + l)
        .join("\n");
    } catch {
      // Formatting failed: hand the arguments over unchanged, as before.
      return original.apply(target, args);
    }
    return original.call(target, line);
  };
  (wrapped as unknown as Record<symbol, unknown>)[WRAPPED] = true;
  target[key] = wrapped;
}

/** Route console.error to priority "err" and console.warn to "warning". Never throws. */
export function installJournalPriority(deps: JournalPriorityDeps = {}): void {
  try {
    const target = deps.target ?? console;
    if (!fdIsJournal(2, deps)) return;
    wrap(target, "error", "<3>");
    wrap(target, "warn", "<4>");
  } catch {
    // A failed check leaves plain output; logging setup must never stop boot.
  }
}
