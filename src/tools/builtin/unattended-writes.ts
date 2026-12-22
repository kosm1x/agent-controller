/**
 * Refusals for a run nobody attends. Operator ruling 2026-12-03: such a run
 * cannot give a note a class the prompt builder loads by itself, cannot change
 * a note that has one (through the note tools, or through file_write,
 * file_edit and project_update on the note's copy on disk; a shell command
 * plus the hourly walk is not covered), and cannot save a skill. Operator
 * ruling 2026-12-22: it cannot write into another project's folder through
 * file_write, file_edit, file_delete, or a shell_exec command whose check
 * resolved such a write target. Outside any run, and in an attended run,
 * nothing is refused. Each refusal records a trace event with its reason; the
 * other-project one also records the folder name.
 */

import { currentExecutionContext, inUnattendedRun } from "../../inference/execution-context.js";
import { emitTraceEvent } from "../../observability/task-trace.js";
import { getFile } from "../../db/jarvis-fs.js";
import { getJarvisKbRoot } from "../../db/kb-root.js";
import { placeOf } from "./project-write-count.js";

/** The note classes the prompt builder loads without being asked. */
const AUTO_LOADED_QUALIFIERS: ReadonlySet<string> = new Set([
  "enforce",
  "always-read",
  "conditional",
]);

type RefusalReason = "has_class" | "sets_class" | "skill_save" | "disk_copy" | "other_project";

function refuse(reason: RefusalReason, error: string, extra: { project?: string } = {}): string {
  const ctx = currentExecutionContext();
  if (ctx) {
    emitTraceEvent({ taskId: ctx.taskId, name: "write.unattended_refused", attrs: { reason, ...extra } });
  }
  return JSON.stringify({ error });
}

const changeError = (path: string, cls: string) =>
  `a run nobody attends cannot change ${path}: its class ${cls} is loaded automatically`;

/**
 * The error JSON when a run nobody attends would change the note at `path`
 * whose class is `had`, or give it the class `sets`; null when allowed.
 */
export function autoLoadedRefusal(
  path: string,
  had: string | null | undefined,
  sets?: string | null,
): string | null {
  if (!inUnattendedRun()) return null;
  if (had && AUTO_LOADED_QUALIFIERS.has(had)) {
    return refuse("has_class", changeError(path, had));
  }
  if (sets && AUTO_LOADED_QUALIFIERS.has(sets)) {
    return refuse("sets_class", `a run nobody attends cannot give a note the class ${sets}`);
  }
  return null;
}

/**
 * The error JSON when a run nobody attends would write the disk copy of the
 * note at `notePath` (null: the file is not a note's copy) and that note has
 * an auto-loaded class; null when allowed.
 */
export function diskCopyRefusal(notePath: string | null): string | null {
  if (notePath === null || !inUnattendedRun()) return null;
  const cls = getFile(notePath)?.qualifier;
  if (!cls || !AUTO_LOADED_QUALIFIERS.has(cls)) return null;
  return refuse("disk_copy", changeError(notePath, cls));
}

/** The error JSON when a run nobody attends would save a skill; null when allowed. */
export function skillSaveRefusal(): string | null {
  return inUnattendedRun()
    ? refuse("skill_save", "a run nobody attends cannot save a skill")
    : null;
}

/**
 * The error JSON when a run nobody attends would write one of the `resolved`
 * paths and it lies in another project's folder (`placeOf`); null when
 * allowed. Every path is looked at; the first such one names the folder.
 */
export function otherProjectRefusal(resolved: readonly string[], kbRoot?: string): string | null {
  if (!inUnattendedRun()) return null;
  const root = kbRoot ?? getJarvisKbRoot();
  for (const path of new Set(resolved)) {
    const where = placeOf(path, root);
    if (where.place !== "other") continue;
    return refuse(
      "other_project",
      `a run nobody attends cannot write into another project's folder (${where.project}); report this instead of trying another way`,
      { project: where.project },
    );
  }
  return null;
}
