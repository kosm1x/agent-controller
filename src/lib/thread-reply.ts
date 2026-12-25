/**
 * A reply as the conversation keeps it: the cut that keeps its trailing ledger
 * lines, and the stored tag that names the task it answers. Imports no module
 * of the router, the memory or the inference layer.
 */

import { isLedgerLine } from "./v8-4/ledger-lines.js";
import { safeSlice } from "./unicode-safe.js";

/** `text` split into its body and the trailing run of ledger / blank lines
 *  (plus any trimmed line `alsoTail` accepts). Shared by the
 *  background-notification cap and capThreadReply. */
export function splitLedgerTail(
  text: string,
  alsoTail: (trimmedLine: string) => boolean = () => false,
): { body: string; tail: string } {
  const lines = text.split("\n");
  let cut = lines.length;
  while (
    cut > 0 &&
    (isLedgerLine(lines[cut - 1]) ||
      lines[cut - 1].trim() === "" ||
      alsoTail(lines[cut - 1].trim()))
  ) {
    cut--;
  }
  return {
    body: lines.slice(0, cut).join("\n").trimEnd(),
    tail: lines.slice(cut).join("\n").trim(),
  };
}

/** Queue 4h: the kept ledger tail is bounded like the background notice's —
 *  its LAST chars, since the lines appended last are the ones to keep. */
const THREAD_TAIL_CAP = 800;

/** Queue 4h: cap a thread reply's HEAD at `limit` chars and always keep its
 *  trailing ledger block (the harness lines appended last — «📄 Reporte
 *  guardado», gates — which a head-only cut lost first), bounded to its last
 *  THREAD_TAIL_CAP chars behind a leading "…". Ledger lines never count
 *  against the limit. Idempotent on its own output: a line starting with "…"
 *  in the tail run is the bounded tail's cut first line. */
export function capThreadReply(text: string, limit: number): string {
  const { body, tail } = splitLedgerTail(text, (t) => t.startsWith("…"));
  if (body.length <= limit) return text;
  const head = safeSlice(body, limit) + "…";
  if (!tail) return head;
  let kept = tail;
  if (kept.length > THREAD_TAIL_CAP) {
    kept = kept.slice(-THREAD_TAIL_CAP);
    // Never start on the low half of a surrogate pair.
    if (/^[\uDC00-\uDFFF]/.test(kept)) kept = kept.slice(1);
    kept = "…" + kept;
  }
  return `${head}\n\n${kept}`;
}

/**
 * What stands in the reply's place of a request that ended without one, by how
 * it ended. Fixed texts: a detail of the run in them would be replayed to the
 * model as conversation.
 */
export const NO_REPLY_MARKERS = {
  failed: "[Petición sin respuesta: terminó con un fallo]",
  cancelled: "[Petición sin respuesta: fue cancelada]",
  unanswered: "[Petición sin respuesta: se agotó el tiempo de espera]",
  interrupted: "[Petición sin respuesta: el servicio se detuvo antes de terminar]",
} as const;

export type NoReplyKind = keyof typeof NO_REPLY_MARKERS;

/** The shape of a task id (dispatcher: `randomUUID`). */
const TASK_ID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isTaskId(id: unknown): id is string {
  return typeof id === "string" && TASK_ID_RE.test(id);
}

/** Opens the conversations tag that carries an exchange's task id across a restart. */
const THREAD_TASK_TAG = "thread-task:";

/** The tag list of an exchange with this task id: one tag, or none without an id. */
export function threadTaskTags(taskId: string | undefined): string[] {
  return taskId === undefined ? [] : [THREAD_TASK_TAG + taskId];
}

/** The task id in a row's stored tags (JSON) as an entry field; {} when it holds none, is no list or does not parse. */
export function storedThreadTask(tags: string | null | undefined): { taskId?: string } {
  let list: unknown;
  try {
    list = JSON.parse(tags ?? "[]");
  } catch {
    // The store's JSON functions read some texts that JSON.parse refuses: no id.
    return {};
  }
  const tag = (Array.isArray(list) ? list : []).find(
    (t): t is string => typeof t === "string" && t.startsWith(THREAD_TASK_TAG),
  );
  const taskId = tag?.slice(THREAD_TASK_TAG.length);
  return isTaskId(taskId) ? { taskId } : {};
}

/** `tags` without that tag: only the rebuild of a conversation reads it. */
export function withoutThreadTask(tags: string[]): string[] {
  return tags.filter((t) => !t.startsWith(THREAD_TASK_TAG));
}
