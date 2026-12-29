/**
 * Task-trace store — V8.5 Phase 6 (plan §7b, merged from plan-9-10 Sprint 1).
 *
 * Per-task forensic timeline: `task.started → tool.called / turn.completed →
 * task.completed | task.failed | task.cancelled`, correlated by task_id in the
 * `task_trace_events` table (created in db/index.ts init). Answers "which
 * tool/round killed this task" without journalctl archaeology. Viewer:
 * `mc-ctl trace <task_id>`.
 *
 * OTel-shaped by design: an event is (name, timestamp, attributes) and the
 * emit seam is this ONE function at the runner/dispatcher layer — a future
 * Langfuse/OTel exporter subscribes here without re-instrumenting call sites
 * (instrumentation-backend-coupling lesson: instrument the stable seam, not
 * the swappable strategy).
 *
 * Coverage: dispatcher lifecycle events cover EVERY runner; per-turn/per-tool
 * events exist only where the SDK loop runs in-process (fast runner —
 * queryClaudeSdk threads `trace`). Container runners (nanoclaw, heavy
 * sandbox) run their SDK loop inside Docker: their traces show lifecycle +
 * the runs-row aggregate, which the viewer renders as a fallback.
 *
 * Every writer is best-effort and never throws — a trace hiccup must not
 * fail the task it is observing.
 */

import type Database from "better-sqlite3";
import { getDatabase } from "../db/index.js";
import { errMsg } from "../lib/err-msg.js";
import { stringifyRedacted } from "../api/mcp-server/redact.js";

/** Event names — a closed set so the viewer and queries can rely on them. */
export type TraceEventName =
  | "task.started"
  | "task.fallback"
  | "tool.called"
  // One finished registry tool call, written by ToolRegistry.executeDirect
  // (2026-12-21): tool, latencyMs, {outcome: ok | error | thrown, result_chars?};
  // a returned call may add (callRecordAttrs) moved_out: true, repeat_n (earlier
  // same calls in the run) and, for shell_exec, ending: exit_zero | exit_nonzero |
  // time_limit | not_run | refused | unknown, exit_code?, heads? (command words
  // of a closed list); never an argument value, result text or error text
  | "tool.completed"
  // Confirmation gate stopped a tool call on the SDK path (2026-09-29)
  | "tool.gated"
  // Router decision after an operator confirmation (2026-09-30)
  | "confirmation.continuation_started"
  | "confirmation.continuation_skipped"
  | "confirmation.continuation_failed"
  // An unanswered approval reached its TTL (ruling 1, 2026-10-03)
  | "confirmation.expired"
  // One failed attempt at the expiry notice (audit A3; bounded retries)
  | "confirmation.expiry_notice_failed"
  // A confirmed card's item failed; the items after it never ran (queue 4l)
  | "confirmation.list_aborted"
  // One confirmed action is about to run: {approval_id?, item, items}; numbers only
  | "confirmation.action_started"
  // The same action is over: the same numbers and {outcome: ok | error | thrown |
  // interrupted}; interrupted = written by the notice after a restart
  | "confirmation.action_ended"
  | "confirmation.partial_reply_refused"
  // openai path dropped tool definitions outside the run's declared list
  // (audit S2, rulings 1–2)
  | "tools.declared_filtered"
  // Ruling 3c (combined audit 2026-10-03): a secret reference / rendered
  // placeholder refused, and a model request not sent (scrub unavailable)
  | "tool.secret_ref_refused"
  // One use of a stored credential in a tool call (2026-12-28): {tool, ref, binding:
  // command | no_host | first | same | other, host?, bound_host?}; names only
  | "tool.secret_ref_used"
  | "inference.scrub_unavailable"
  // SDK last line (2026-10-23): the fallback provider ran after the SDK
  // failed ({provider, model, reason: throw | auth | api_error, errorClass?})
  | "inference.lastline"
  | "turn.completed"
  | "task.completed"
  | "task.failed"
  // The task was cancelled while its run was in flight: the terminal row of
  // a cancelled run (never task.completed or task.failed)
  | "task.cancelled"
  | "task.watchdog_failed"
  // A scheduled job run that was slow or failed (2026-12-21): {sync_ms, outcome}, taskId cron:<id>
  | "cron.completed"
  // Wait from the start of the full inbound pipeline (`submitInboundTask`) to
  // the task's creation; attr `since_sent_ms` is the end-to-end wait (2026-12-21)
  | "task.intake"
  // One finished SDK run: its model time without tools, its call count (2026-12-21)
  | "inference.completed"
  // V8.1 gate (ruling 2026-10-06): explicit operator feedback on a task,
  // emitted whether or not the task has a task_outcomes row
  | "feedback.explicit"
  // queue 4bt P4: an operator positive rating the router could not attribute
  // to a task ({signal, hadMarker, uptimeS}); taskId = stale marker or "unattributed"
  | "feedback.unattributed"
  // V8.4 completion ledger (2026-08-16)
  | "gates.evaluated"
  | "gates.readback"
  | "gates.parent_reverified"
  | "gates.hook_allowed"
  | "gates.hook_blocked"
  | "gates.hook_released"
  // V9 W1 grader gate (2026-10): one per grading decision, and one per
  // spec lifecycle step (registered / withdrawn / error)
  | "gates.graded"
  | "gates.grade_specs"
  | "numbers.audited"
  // Usability Phase 3 (2026-08-23): artifact provenance + citation checks
  | "provenance.checked"
  | "citations.checked"
  // password-gate.ts: a reply stated mailbox passwords ({checked, withheld}:
  // counts only, never a value)
  | "password.checked"
  // Queue 2026-10-08 (late) item 10: done-claim after a failed write
  | "write.failure_claim"
  // S6 WS2: the project a new task was attributed to at insert ({slug, source}, or nulls)
  | "attribution.resolved"
  // S6 ruling 5b: a record-gated capability decision (fallback / refusal / the
  // record-scoped X accounts; slugs + names only), and a project row whose
  // config does not parse (record mode forced) or a handle two records declare
  | "capability.scope"
  | "capability.record_invalid"
  | "capability.handle_shared"
  // Session tail notes on the first turn after a gap (MEMORY_OPEN_WORK
  // shadow|on): {mode, reason, notes, chars} — counts only, never note text
  | "memory.open_work"
  // The context gathered before the task existed (memory-trace.ts): {chars,
  // cut, recalls_failed: 0-2, notes: shown | empty | timed_out | switched_off |
  // no_embedding | error, notes_raw?, notes_shown?, notes_ms?}. "shown" = the
  // notes section joined the block; the cap (cut) may still have cut it.
  // "empty" also covers a search that failed inside its own code (it returns
  // an empty list on its own errors); "error" = a failure thrown into the
  // gathering code
  | "memory.gathered"
  // The block of recent fragments: {outcome: shown | empty | thread_loaded
  // (left out, the thread holds earlier turns), chars}; empty = nothing to
  // show or the read failed. No event for an external caller
  | "memory.fragments"
  // The thread a chat run was given: {turns, chars: the turns before the
  // current message, images: all user turns, pointers: the earlier replies
  // shown as an opening with a pointer line; a reply that stays in the thread
  // is counted again on each later turn}
  | "memory.thread"
  // One of two views of the notes tools: {kind: partial, hits, words} = the
  // search tried again with any of the words (hits after the cut to the limit,
  // 0 = nothing found), or {kind: tail, fitted} = a long note was read, fitted
  // = its end is in the answer — never text
  | "memory.notes_view"
  // Recall floor (MEMORY_RECALL_FLOOR shadow|on), sqlite-backend.ts:
  // {mode, bank, returned, wouldDrop, rareTerms}, or {mode, bank, error: true}
  // when the rare-term lookup failed and the floor was skipped — counts only, never text
  | "memory.recall_floor"
  // Tombstones (MEMORY_TOMBSTONES record|on): on write (tombstones.ts)
  // {mode, reason, terms, newTerms}, or {mode, reason: "reworded" |
  // "expired", skipped: true} for a reword or a non-transient expiry (no
  // tombstone); on recall (sqlite-backend.ts) {mode, bank,
  // returned, wouldDrop|dropped}, or {mode, bank, error: true} when the load
  // failed — counts only, never text
  | "memory.tombstone"
  // A newly extracted fact repeated or replaced a stored one (jme.ts
  // upsertFact): {factId: the stored row, kind: repeat | replace, similarity,
  // statedAt: when it was said again, epoch ms}; never text
  | "memory.said_again"
  // An optional prompt block was left out because building it failed or the
  // prompt had no room ({block, reason}: closed enums, never prompt text)
  | "prompt.block_dropped"
  // The run's row could not be read, so whether it carried a confirmation
  // card is unknown; none is shown or stored ({reason}: closed enum)
  | "confirmation.card_check_failed"
  // Router reply path ({…}: closed enums, counts and booleans, never text).
  // The task row read cancelled when its completed/failed event arrived; the
  // event was dropped, no reply sent ({on: completed | failed, pending})
  | "reply.skipped_cancelled"
  // A ritual's output was not broadcast ({reason}: the delivery policy's
  // reason, or "empty_output" from the router when the output had no text)
  | "reply.ritual_not_broadcast"
  // The deliverable filter removed or replaced part of the reply ({filter, stripped, failureLine})
  | "reply.filtered"
  // The reply text was empty; the fallback ack was sent instead
  | "reply.empty_fallback"
  // A streamed Telegram reply that was not one plain edit of its placeholder: it
  // went out as new messages after a progress line, or the last resort ran
  // ({way: new | edit, chunks, waited_s, resumed_from?: the chunk (from 1) the
  // last resort started at, absent when it did not run, outcome: sent | failed})
  | "reply.stream_delivery"
  // A confirmation card was stored for the operator's next message ({items, continuation})
  | "confirmation.card_stored"
  // The scope-ask gate's choice for the reply ({decision: rerun | no_group | restricted | deliver_as_is, missing, groups})
  | "scope.rerun_decided"
  // The wider-scope re-run of this task was submitted (on the first task)
  | "scope.rerun_submitted"
  // The submit of this task's wider-scope re-run, or a step right after it,
  // failed; the fallback line was sent ({submitted}: whether the submit itself had resolved)
  | "scope.rerun_submit_failed"
  // The router started a background agent; this is its task ({tools}: count)
  | "agent.background_spawned"
  // Fast runner decisions ({…}: closed enums, counts and booleans, never text).
  // `path: openai` names the openai-style tool loop, last-line legs included.
  // The runner starts one more leg on its own ({kind: auto_resume | auth_retry
  // | write_retry, path: sdk | openai}; an openai auto_resume adds {reason:
  // max_rounds | token_budget}, a write_retry adds {failedWrites}: count of
  // distinct failed write tool names)
  | "recovery.leg_started"
  // A started leg threw and the runner went on without it ({kind: auto_resume
  // | auth_retry, path}); without it a leg that threw looks like one that completed
  | "recovery.leg_failed"
  // The write retry's outcome as its counter records it ({outcome: success |
  // fail, unresolved: count of distinct write tool names still failed, aborted})
  | "recovery.write_retry_outcome"
  // The runner replaced the answer with its own text or a tool result ({kind:
  // auth_escalation | confirmation_prompt | not_completed | read_not_verified | tool_result, path})
  | "answer.replaced"
  // A called write tool's result lacks its success marker; a concern was added ({concerns}: count)
  | "write.verification_concern"
  // gmail_send sent a mail from a non-interactive run ({kind: stored | builtin
  // | other, routine: id or null, recipients: count, outside: count of
  // recipients not allowed (always 0 for stored and builtin, every recipient
  // for other), addresses: up to 3 of those, breakInHeader})
  | "mail.unattended_send"
  // gmail_send refused a mail from a stored schedule or a built-in routine
  // ({kind: stored | builtin, routine: id, recipients: count, outside: count of
  // recipients not allowed, addresses: up to 3 of those, reason: not_saved |
  // lookup_failed}; outside can be 0 when an entry could not be compared;
  // outside and addresses are absent for lookup_failed)
  | "mail.unattended_refused"
  // file_write / file_edit / file_delete wrote, or shell_exec ran a command
  // with write targets, inside a run ({kind: chat | unattended | other, op:
  // write | edit | delete | shell, place: other | own | outside; project and
  // sub: folder names below the projects root, only for place other; first:
  // the first record of the run context; batch: how many records (one per
  // file-tool write, one per command (project, sub) pair) one overflow record
  // stands for; shell only: targets, exit}); never a path, a file name or
  // content
  | "write.project_folder"
  // A run nobody attends was refused a note or skill write, or a write into
  // another project's folder ({reason: has_class | sets_class | skill_save |
  // disk_copy | other_project; project: the folder name below the projects
  // root, only for reason other_project}); never a path or a note's name
  | "write.unattended_refused"
  // The text of a shell_exec command in a run nobody attends names another
  // project's folder; one per distinct name, at most 5 per command
  // ({project: the first name below the projects root that the text gives,
  // heads: the first words of the command's segments when they are in a fixed
  // list, else `?`, up to 4}); never a path or another part of the command
  | "shell.project_named"
  // One call of detectImprovements finished, under the fixed task id
  // "improvement-detector" (no task row) ({hours, signal_hours: the read-back
  // window, found: candidates before the cut, handed: candidates returned,
  // suppressed: read-back tools left out because a task of the last 7 days
  // has the title the routine would give their candidate, unverified:
  // read-back groups left out because their stored name is not a string or
  // has no registered verifier}); numbers only
  | "improvement.scanned";

export interface TraceEvent {
  taskId: string;
  name: TraceEventName;
  runId?: string;
  /** Assistant-turn number (1-based) where this event happened. */
  round?: number;
  tool?: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  latencyMs?: number;
  /** Small JSON-serializable extras (agent_type, error, title…). Keep tiny —
   *  this is a timeline, not a payload store. */
  attrs?: Record<string, unknown>;
}

export interface TraceEventRow {
  id: number;
  task_id: string;
  run_id: string | null;
  ts: string;
  name: string;
  round: number | null;
  tool: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  cost_usd: number | null;
  latency_ms: number | null;
  attrs: string | null;
}

/** Cap attrs JSON so a pathological error string can't bloat the table. */
export const ATTRS_MAX_CHARS = 2000;

/**
 * Prepared-statement cache keyed by DB handle (audit W1/rec: this is the
 * highest-frequency writer on the chat path — ~150 emits on a 50-turn task —
 * so don't recompile the INSERT per emit). WeakMap because tests re-init
 * :memory: handles; a stale statement on a closed handle must not survive.
 */
const insertStmtCache = new WeakMap<Database.Database, Database.Statement>();

/** Warn throttle (audit W2): under sustained lock contention a single task
 *  would otherwise spam journald with 150 identical lines. */
const WARN_INTERVAL_MS = 60_000;
let lastWarnAt = 0;
let suppressedWarns = 0;

/** Test helper: reset the warn throttle so emit-failure specs are
 *  order-independent (mirrors _resetRitualFailureAlertState). */
export function _resetTraceWarnThrottle(): void {
  lastWarnAt = 0;
  suppressedWarns = 0;
}

/**
 * Append one trace event. Best-effort: failures are throttled warnings —
 * tracing must never break (or meaningfully slow) the traced task.
 */
export function emitTraceEvent(ev: TraceEvent): void {
  try {
    let attrs: string | null = null;
    if (ev.attrs !== undefined) {
      // Credential-redacted BEFORE the size cap, so a cut never splits a key.
      attrs = stringifyRedacted(ev.attrs);
      if (attrs.length > ATTRS_MAX_CHARS) {
        attrs = JSON.stringify({ truncated: attrs.slice(0, ATTRS_MAX_CHARS) });
      }
    }
    const db = getDatabase();
    let stmt = insertStmtCache.get(db);
    if (!stmt) {
      stmt = db.prepare(
        `INSERT INTO task_trace_events
           (task_id, run_id, name, round, tool, tokens_in, tokens_out,
            cost_usd, latency_ms, attrs)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insertStmtCache.set(db, stmt);
    }
    stmt.run(
      ev.taskId,
      ev.runId ?? null,
      ev.name,
      ev.round ?? null,
      ev.tool ?? null,
      ev.tokensIn ?? null,
      ev.tokensOut ?? null,
      ev.costUsd ?? null,
      ev.latencyMs ?? null,
      attrs,
    );
  } catch (err) {
    const now = Date.now();
    if (now - lastWarnAt >= WARN_INTERVAL_MS) {
      const suffix =
        suppressedWarns > 0 ? ` (+${suppressedWarns} suppressed)` : "";
      console.warn(
        `[task-trace] emit failed (non-fatal, ${ev.name} for ${ev.taskId}): ${errMsg(err)}${suffix}`,
      );
      lastWarnAt = now;
      suppressedWarns = 0;
    } else {
      suppressedWarns++;
    }
  }
}

/** Full ordered timeline for a task (insertion order = replay order). */
export function getTrace(taskId: string): TraceEventRow[] {
  return getDatabase()
    .prepare(
      `SELECT id, task_id, run_id, ts, name, round, tool, tokens_in,
              tokens_out, cost_usd, latency_ms, attrs
       FROM task_trace_events WHERE task_id = ? ORDER BY id`,
    )
    .all(taskId) as TraceEventRow[];
}

/** Trace retention. Traces are incident forensics — 30 days covers every
 *  post-mortem this year while keeping the table bounded (~thousands of
 *  rows/day worst case). Called from the daily retention cron. */
export const TRACE_RETENTION_DAYS = 30;

export function pruneTraceEvents(days: number = TRACE_RETENTION_DAYS): number {
  try {
    const info = getDatabase()
      .prepare(
        `DELETE FROM task_trace_events
         WHERE ts < strftime('%Y-%m-%dT%H:%M:%fZ','now','-' || ? || ' days')`,
      )
      .run(days);
    return info.changes;
  } catch (err) {
    console.warn(`[task-trace] prune failed (non-fatal): ${errMsg(err)}`);
    return 0;
  }
}
