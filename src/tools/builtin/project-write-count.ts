/**
 * Counts writes into project folders under the projects root that are not the
 * agent's own checkouts or knowledge base: file_write / file_edit /
 * file_delete after a write, and, for a command shell_exec ran, whatever its
 * exit status, the write-target paths its check resolved before the run, up
 * to a bound per command (in worker mode the check collects none). In a run
 * nobody attends it also counts the other projects a command's text names, by
 * the first name below the projects root that the text gives. Inside a run
 * only. Records folder names, the first words of a command's segments when
 * they are in a fixed list, else `?`, and closed labels as trace events, and
 * never changes a write, a command or a tool result.
 */

import { resolve } from "path";
import {
  currentExecutionContext,
  isUnattendedRun,
  type TaskExecutionContext,
} from "../../inference/execution-context.js";
import { emitTraceEvent } from "../../observability/task-trace.js";
import { getJarvisKbRoot } from "../../db/kb-root.js";
import { MC_CHECKOUT_ROOTS, MC_PRIMARY_ROOT } from "./immutable-core.js";
import { getAllowWritePrefixes } from "./write-boundary.js";

/** Other-project records written one by one per run context. */
const RECORD_CAP = 200;
/** After the cap, one record stands for this many further ones. */
const OVERFLOW_BATCH = 100;
/** A folder name is cut to this many characters. */
const SEGMENT_MAX = 64;
/** A shell record's `targets` is cut to this. */
const TARGETS_MAX = 999;
/** At most this many of a command's collected paths are grouped for the count. */
const PATHS_MAX = 2000;
/** At most this many characters of a command's collected paths are grouped for the count. */
const PATH_CHARS_MAX = 1_000_000;
/** At most this many places where a command names the projects root are looked at. */
const NAMED_SCAN_MAX = 50;
/** At most this many project folders are recorded per command text. */
const NAMED_PROJECTS_MAX = 5;
/** At most this many distinct first words are kept per command. */
const HEADS_MAX = 4;
/** The only first words of a command that are recorded by name. */
const KNOWN_HEADS: ReadonlySet<string> = new Set(
  (
    "cd ls cat head tail grep egrep fgrep wc stat test find diff cmp cut tr sort uniq jq awk sed " +
    "echo printf true file du df pwd which date git npm npx node python python3 bash sh tsx make " +
    "rsync tar cp mv rm mkdir touch tee ln chmod chown install curl wget sqlite3 docker systemctl " +
    "crontab sleep timeout xargs env sudo nohup"
  ).split(" "),
);

const otherWrites = new WeakMap<TaskExecutionContext, { n: number }>();

export type WritePlace =
  | { place: "own" | "outside" }
  | { place: "other"; project: string; sub?: string };

type CountedTool = "file_write" | "file_edit" | "file_delete" | "shell_exec";
type CountedOp = "write" | "edit" | "delete" | "shell";

/**
 * The projects root, with its trailing slash: the allow-list entry, other
 * than the KB root's, that holds the primary checkout.
 */
function projectsRoot(kbRootInput: string): string | undefined {
  return getAllowWritePrefixes(kbRootInput).find(
    (p) => p !== `${kbRootInput}/` && MC_PRIMARY_ROOT.startsWith(p),
  );
}

/**
 * Where a resolved path lies. Under the projects root, the
 * KB root and the agent's checkouts are its own; anything else is "other",
 * named by its first folder (a path one level below the root, file or folder,
 * is named ".") and, when the path goes deeper than one folder, its second.
 */
export function placeOf(resolved: string, kbRootInput: string): WritePlace {
  const kbRoot = resolve(kbRootInput);
  const root = projectsRoot(kbRootInput);
  if (!root || !resolved.startsWith(root)) return { place: "outside" };
  if (resolved === kbRoot || resolved.startsWith(`${kbRoot}/`)) return { place: "own" };
  if (MC_CHECKOUT_ROOTS.some((c) => resolved === c.slice(0, -1) || resolved.startsWith(c))) {
    return { place: "own" };
  }
  const segs = resolved.slice(root.length).split("/", 3);
  return {
    place: "other",
    project: segs.length > 1 ? segs[0].slice(0, SEGMENT_MAX) : ".",
    ...(segs.length > 2 ? { sub: segs[1].slice(0, SEGMENT_MAX) } : {}),
  };
}

/**
 * One record for `ctx`: the run's first record whatever its place, then
 * other-project records only, under the per-run cap.
 */
function record(
  ctx: TaskExecutionContext,
  tool: CountedTool,
  op: CountedOp,
  where: WritePlace,
  extra: Record<string, unknown>,
): void {
  const first = !otherWrites.has(ctx);
  if (first) otherWrites.set(ctx, { n: 0 });
  if (where.place !== "other" && !first) return;
  let batch: number | undefined;
  if (where.place === "other") {
    const state = otherWrites.get(ctx)!;
    state.n++;
    if (state.n > RECORD_CAP) {
      if ((state.n - RECORD_CAP) % OVERFLOW_BATCH !== 0) return;
      batch = OVERFLOW_BATCH;
    }
  }
  const kind = isUnattendedRun(ctx) ? "unattended" : ctx.chatOrigin ? "chat" : "other";
  emitTraceEvent({
    taskId: ctx.taskId,
    name: "write.project_folder",
    tool,
    attrs: {
      kind,
      op,
      ...where,
      ...extra,
      ...(first ? { first: true } : {}),
      ...(batch ? { batch } : {}),
    },
  });
}

/** Called after a file tool's write succeeded. Never throws. */
export function recordProjectWrite(
  tool: "file_write" | "file_edit" | "file_delete",
  op: "write" | "edit" | "delete",
  resolved: string,
  kbRoot?: string,
): void {
  try {
    const ctx = currentExecutionContext();
    if (!ctx) return;
    record(ctx, tool, op, placeOf(resolved, kbRoot ?? getJarvisKbRoot()), {});
  } catch {
    // best-effort: a lost count must not change the write's result
  }
}

/**
 * Called after shell_exec ran a command, with `targets` (the write-target
 * paths its check resolved before the run) and the exit status: one record per
 * other-project (project, sub) pair of the distinct paths, its `targets` the
 * number of distinct paths in that pair. Only the first PATHS_MAX collected
 * paths, and of those only the leading ones within PATH_CHARS_MAX characters
 * in total, are grouped; any after them are not counted. The grouping runs on a
 * later turn of the event loop, so the tool result does not wait for it. Never
 * throws.
 */
export function recordShellWrites(targets: readonly string[], exit: number): void {
  try {
    const ctx = currentExecutionContext();
    if (!ctx) return;
    setImmediate(() => {
      try {
        const kbRoot = getJarvisKbRoot();
        const pairs = new Map<string, { project: string; sub?: string; targets: number }>();
        let firstWhere: WritePlace | undefined;
        const seen = new Set<string>();
        let chars = 0;
        for (const p of targets.slice(0, PATHS_MAX)) {
          if ((chars += p.length) > PATH_CHARS_MAX) break;
          if (seen.has(p)) continue;
          seen.add(p);
          const where = placeOf(p, kbRoot);
          firstWhere ??= where;
          if (where.place !== "other") continue;
          const key = `${where.project}\0${where.sub ?? ""}`;
          const pair = pairs.get(key) ?? {
            project: where.project,
            ...(where.sub !== undefined ? { sub: where.sub } : {}),
            targets: 0,
          };
          pair.targets++;
          pairs.set(key, pair);
        }
        if (!firstWhere) return;
        if (pairs.size === 0) record(ctx, "shell_exec", "shell", firstWhere, { exit });
        for (const { targets: n, ...pair } of pairs.values()) {
          record(ctx, "shell_exec", "shell", { place: "other", ...pair }, {
            targets: Math.min(n, TARGETS_MAX),
            exit,
          });
        }
      } catch {
        // best-effort: a lost count must not change the command or its result
      }
    });
  } catch {
    // best-effort: a lost count must not change the command or its result
  }
}

/**
 * The first words of the command's segments, folder part removed, the first
 * HEADS_MAX distinct ones in order. Leading words that contain `=` are
 * skipped, and so is a segment whose first word is a redirect or only digits
 * (the tail of one, as in `2>&1`). A word outside KNOWN_HEADS becomes `?`, so
 * the result holds nothing but words of that list and `?`.
 */
function commandHeads(command: string): string {
  const heads = new Set<string>();
  for (const segment of command.split(/[;&|(\r\n]/)) {
    const word = segment.split(/\s+/).find((w) => w !== "" && !w.includes("="));
    if (word === undefined || /^(?:\d+$|[<>])/.test(word)) continue;
    const name = word.slice(word.lastIndexOf("/") + 1);
    heads.add(KNOWN_HEADS.has(name) ? name : "?");
    if (heads.size === HEADS_MAX) break;
  }
  return [...heads].join(" ");
}

/**
 * Called before shell_exec runs a command, in a run nobody attends: one record
 * per distinct other project the command TEXT names, whether or not the command
 * writes there: the first name below the projects root that the text gives, and
 * the command's heads (`commandHeads`). A path in the text starts at the root,
 * where the character before it is not a path character, and ends at the first
 * character other than a letter, a digit, `_`, `.`, `/` or `-`. A count, so it
 * is bounded: the first NAMED_SCAN_MAX places where the text holds the root,
 * NAMED_PROJECTS_MAX records. Never throws.
 */
export function recordShellProjectNames(command: string): void {
  try {
    const ctx = currentExecutionContext();
    if (!ctx || !isUnattendedRun(ctx)) return;
    const kbRoot = getJarvisKbRoot();
    const root = projectsRoot(kbRoot);
    if (!root) return;
    const projects = new Set<string>();
    const pathChars = /[A-Za-z0-9_./-]*/y;
    let at = command.indexOf(root);
    for (let n = 0; at !== -1 && n < NAMED_SCAN_MAX && projects.size < NAMED_PROJECTS_MAX; n++) {
      pathChars.lastIndex = at + root.length;
      const resolved = resolve(root + (pathChars.exec(command)?.[0] ?? ""));
      const insideLongerPath = /[A-Za-z0-9_./~-]/.test(command.charAt(at - 1));
      if (!insideLongerPath && placeOf(resolved, kbRoot).place === "other") {
        const project = resolved.slice(root.length).split("/", 1)[0].slice(0, SEGMENT_MAX);
        if (project) projects.add(project);
      }
      at = command.indexOf(root, at + root.length);
    }
    if (projects.size === 0) return;
    const heads = commandHeads(command);
    for (const project of projects) {
      emitTraceEvent({ taskId: ctx.taskId, name: "shell.project_named", attrs: { project, heads } });
    }
  } catch {
    // best-effort: a lost count must not change the command or its result
  }
}
