/**
 * Trace events for what memory put in front of the model on a chat turn: the
 * gathered context (router), the block of recent fragments and the
 * conversation thread (chat runner), plus the record of a gathered context
 * that was left out. Attributes are numbers, booleans and fixed words, never
 * text of a message, a note or a query. It records only: nothing here changes
 * a prompt, and nothing here throws into the turn.
 *
 * A turn that gathers nothing records nothing about the gathered context. A
 * re-run records only drops of it, under its own task. A confirmed
 * continuation reuses a built description and records nothing about it.
 *
 * The notes tools record two of their views here too: a search answered by its
 * any-word second try, and a long note read with or without its end.
 */

import { shownTurn } from "../lib/turn-text.js";
import { emitTraceEvent, type TraceEvent } from "./task-trace.js";
import {
  notePromptBlockDropped,
  type PromptBlockDropReason,
} from "./failure-counters.js";

/** How the search over the operator's notes ended. */
export type NotesOutcome =
  | "shown"
  | "empty"
  | "timed_out"
  | "switched_off"
  | "no_embedding"
  | "error";

/** The notes search of one gathering; `outcome` is unset until it is over. */
export interface NotesSearchRecord {
  outcome?: NotesOutcome;
  /** Hits the search returned, before duplicates and weak ones are left out. */
  raw?: number;
  /** Hits written into the notes section. */
  shown?: number;
  ms?: number;
}

/** What one gathering of context produced. */
export interface GatheredContextRecord {
  /** Characters of the final context block. */
  chars: number;
  /** The cap cut the block. */
  cut: boolean;
  /** How many of the two recalls threw. */
  recallsFailed: number;
  notes: NotesSearchRecord;
}

/** Builds and emits one event; a failure to build it is swallowed. */
function emitQuietly(build: () => TraceEvent): void {
  try {
    emitTraceEvent(build());
  } catch {
    // best-effort: a record must never change the turn, and emitTraceEvent logs its own failures
  }
}

/** Counts and traces a gathered context that is not in the task's prompt. */
/**
 * Counts once per prompt built without the context, so a missed gathering and
 * its re-run count twice.
 */
function recordContextDrop(taskId: string, reason: PromptBlockDropReason): void {
  notePromptBlockDropped("gathered_context", reason);
  emitQuietly(() => ({
    taskId,
    name: "prompt.block_dropped",
    attrs: { block: "gathered_context", reason },
  }));
}

/** Holds a turn's gathering outcome until its task exists. */
export interface GatheredContextTrace {
  /** The gathering stage ended without a result. */
  missed(reason: PromptBlockDropReason): void;
  /** Writes the turn's records under its task. */
  emit(
    taskId: string,
    record: GatheredContextRecord | undefined,
    noRoom: boolean | undefined,
  ): void;
  /** The prompt was built again for a re-run; `noRoom` = without the context. */
  rebuilt(noRoom: boolean | undefined): void;
  /**
   * Writes, under the re-run's task, why its prompt has no gathered context:
   * the gathering ended without a result, or the rebuilt prompt had no room.
   */
  emitRebuilt(taskId: string): void;
}

export function startGatheredContextTrace(): GatheredContextTrace {
  let missedReason: PromptBlockDropReason | undefined;
  let rebuiltNoRoom = false;
  return {
    missed(reason) {
      missedReason = reason;
    },
    emit(taskId, record, noRoom) {
      if (missedReason) recordContextDrop(taskId, missedReason);
      if (record) {
        emitQuietly(() => ({
          taskId,
          name: "memory.gathered",
          attrs: gatheredAttrs(record),
        }));
      }
      if (noRoom) recordContextDrop(taskId, "no_room");
    },
    rebuilt(noRoom) {
      rebuiltNoRoom = noRoom === true;
    },
    emitRebuilt(taskId) {
      if (missedReason) recordContextDrop(taskId, missedReason);
      if (rebuiltNoRoom) recordContextDrop(taskId, "no_room");
    },
  };
}

function gatheredAttrs({
  chars,
  cut,
  recallsFailed,
  notes,
}: GatheredContextRecord): Record<string, unknown> {
  return {
    chars,
    cut,
    recalls_failed: recallsFailed,
    ...(notes.outcome !== undefined && { notes: notes.outcome }),
    ...(notes.raw !== undefined && { notes_raw: notes.raw }),
    ...(notes.shown !== undefined && { notes_shown: notes.shown }),
    ...(notes.ms !== undefined && { notes_ms: notes.ms }),
  };
}

/**
 * Records the block of recent fragments of a chat turn. `empty` covers a read
 * that failed too: the reader returns an empty string for both.
 */
export function traceFragments(
  taskId: string,
  block: string,
  threadLoaded: boolean,
): void {
  emitQuietly(() => ({
    taskId,
    name: "memory.fragments",
    attrs: {
      outcome: threadLoaded ? "thread_loaded" : block ? "shown" : "empty",
      chars: block.length,
    },
  }));
}

/**
 * Records one view of the notes tools; a call outside a task records nothing.
 * `hits` counts the results after the cut to the limit, `words` the words the
 * second try searched with.
 */
export function traceNotesView(
  taskId: string | undefined,
  view:
    | { kind: "partial"; hits: number; words: number }
    | { kind: "tail"; fitted: boolean },
): void {
  if (!taskId) return;
  emitQuietly(() => ({ taskId, name: "memory.notes_view", attrs: view }));
}

/**
 * Records the size of the thread a chat turn runs with. The last turn is the
 * current message: `turns` and `chars` count the ones before it, `images`
 * every image the model gets (user turns only, the current one included),
 * `pointers` the earlier replies shown as an opening with a pointer line, per
 * turn: a reply that stays in the thread is counted again on each later turn.
 */
export function traceThreadSize(
  taskId: string,
  history: ReadonlyArray<{
    role: string;
    content: string;
    imageUrl?: string;
    taskId?: unknown;
    replyCut?: unknown;
  }>,
): void {
  emitQuietly(() => {
    const earlier = history.slice(0, -1);
    return {
      taskId,
      name: "memory.thread",
      attrs: {
        turns: earlier.length,
        chars: earlier.reduce((sum, t) => sum + t.content.length, 0),
        images: history.filter((t) => t.imageUrl && t.role === "user").length,
        pointers: earlier.filter((t, i) => shownTurn(history, i) !== t.content)
          .length,
      },
    };
  });
}
