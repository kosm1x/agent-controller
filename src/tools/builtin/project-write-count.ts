/**
 * Counts writes into project folders under the projects root that are not the
 * agent's own checkouts or knowledge base: file_write / file_edit /
 * file_delete after a write, and, for a command shell_exec ran, whatever its
 * exit status, the write-target paths its check resolved before the run, up
 * to a bound per command (in worker mode the check collects none). Inside a
 * run only. Records folder names and closed labels as trace events, and never
 * changes a write, a command or a tool result.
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

const otherWrites = new WeakMap<TaskExecutionContext, { n: number }>();

export type WritePlace =
  | { place: "own" | "outside" }
  | { place: "other"; project: string; sub?: string };

type CountedTool = "file_write" | "file_edit" | "file_delete" | "shell_exec";
type CountedOp = "write" | "edit" | "delete" | "shell";

/**
 * Where a resolved path lies. The projects root is the allow-list entry,
 * other than the KB root's, that holds the primary checkout. Under it, the
 * KB root and the agent's checkouts are its own; anything else is "other",
 * named by its first folder (a path one level below the root, file or folder,
 * is named ".") and, when the path goes deeper than one folder, its second.
 */
export function placeOf(resolved: string, kbRootInput: string): WritePlace {
  const kbRoot = resolve(kbRootInput);
  const root = getAllowWritePrefixes(kbRootInput).find(
    (p) => p !== `${kbRootInput}/` && MC_PRIMARY_ROOT.startsWith(p),
  );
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
