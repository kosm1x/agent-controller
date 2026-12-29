/**
 * Pending tool confirmation — stores high-risk tool operations awaiting user approval.
 *
 * Adapted from Executor's pause/resume pattern (RhysSullivan/executor).
 * Simplified for messaging: task completes, pending op stored, next message
 * either confirms (direct execution) or declines (clear + "Cancelado").
 *
 * Flow:
 * 1. task-executor returns CONFIRMATION_REQUIRED for high-risk tool
 * 2. LLM asks user "¿Lo envío?" → task completes
 * 3. fast-runner includes pendingConfirmation in output metadata
 * 4. router stores it here, keyed by thread
 * 5. User says "sí" → router executes tool directly → sends result
 *
 * Durability (2026-09-12, agents-best-practices gap 3): every pending op is
 * also written to `tool_approvals` (mc.db) with a sha256 of its args. The
 * in-memory map is the fast path; a miss falls back to the newest pending
 * row for the thread, so a restart between "¿Lo envío?" and "sí" no longer
 * drops the approval. Resolving records who decided and when, and refuses
 * when the stored args no longer hash to the recorded value — the yes is
 * bound to the exact action the user saw. DB writes are best-effort: the
 * map keeps working when the DB is unavailable (tests, early boot).
 */

import { argsSha256 } from "../lib/args-sha256.js";
import { getDatabase } from "../db/index.js";
import { buildGwsArgv } from "../tools/builtin/google-workspace-cli.js";
import { toolRegistry } from "../tools/registry.js";
import {
  scheduledToolsNeedingApproval,
  isToolSetCarrier,
} from "../tools/task-executor.js";
import { describeCron } from "../rituals/cron-next.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { CONFIRMATION_LIST_MAX } from "../inference/execution-context.js";

/** One action on a confirmation card (queue 4l: a card lists 1..N). */
export interface PendingConfirmationItem {
  toolName: string;
  args: Record<string, unknown>;
  /** Harness-rendered line for this action (renderConfirmationSummary). */
  summary: string;
  /** sha256 over sorted-key JSON of `args` — the identity the approval binds to. */
  argsSha256: string;
  /** Its row in `tool_approvals`, when the durable write succeeded. */
  approvalId?: number;
}

/**
 * Pending confirmation waiting for user approval: ONE card (one yes/no, one
 * TTL) holding `items` in the order they will run. The top-level tool /
 * args / summary / sha / approvalId are the first item's (pre-4l shape).
 */
export interface PendingConfirmation extends PendingConfirmationItem {
  /** Queue 4l: every action on the card, in order; `items[0]` is the first. */
  items: PendingConfirmationItem[];
  timestamp: number;
  /** Task whose run showed the card (its `tool_approvals.task_id`; the trace key at expiry). */
  taskId?: string;
}

/** The card for `items` (non-empty), the first item's fields on top. */
function cardOf(
  items: PendingConfirmationItem[],
  timestamp: number,
  taskId?: string,
): PendingConfirmation {
  return { ...items[0], items, timestamp, ...(taskId !== undefined && { taskId }) };
}

/** The card's durable row ids, in item order. */
function approvalIdsOf(pending: PendingConfirmation): number[] {
  return pending.items.flatMap((i) =>
    i.approvalId === undefined ? [] : [i.approvalId],
  );
}

/** `?, ?, …` for an `IN (…)` over `n` values. */
function marks(n: number): string {
  return Array.from({ length: n }, () => "?").join(", ");
}

/** Why an expiry ended the way it did (trace `confirmation.expired`). */
export type ExpiryReason =
  | "notified"
  | "already_decided"
  | "no_notifier"
  | "notify_failed"
  | "stale_at_boot"
  | "notice_superseded";

export type ApprovalDecision = "confirmed" | "declined" | "expired" | "superseded";

const CONFIRMATION_TTL_MS = 5 * 60 * 1000; // 5 minutes

/** In-memory store of pending confirmations, keyed by thread key. */
const pendingConfirmations = new Map<string, PendingConfirmation>();

/**
 * Decisions whose row write did not reach the store, by approval id. The next
 * read of the thread writes them again and does not re-create the card.
 */
const unwrittenDecisions = new Map<
  number,
  { decision: ApprovalDecision; approver: string }
>();

/** Confirmed actions that are running now, counted in this process only. */
let confirmedActionsInFlight = 0;

/** Called as a confirmed action starts. */
export function confirmedActionStarted(): void {
  confirmedActionsInFlight += 1;
}

/** Called as a confirmed action ends, however it ends. */
export function confirmedActionEnded(): void {
  confirmedActionsInFlight = Math.max(0, confirmedActionsInFlight - 1);
}

/** How many confirmed actions are running now; the stop sequence waits for zero. */
export function confirmedActionsRunning(): number {
  return confirmedActionsInFlight;
}

/** Timers for auto-expiry. */
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Sends the one expiry line to the asked chat. May return a promise: the
 * notice counts as delivered only when it resolves (audit A3); a sync return
 * counts as delivered at once, a throw / rejection as a failed attempt.
 */
type ExpiryNotifier = (notice: string) => void | Promise<void>;

/** Who to tell when the thread's pending approval lapses (the asked chat). */
const expiryNotifiers = new Map<string, ExpiryNotifier>();

/** Attempts per expiry notice (first send + bounded retries) — audit A3. */
export const EXPIRY_NOTICE_MAX_ATTEMPTS = 3;
/** Retry n waits n × this after the failed attempt n. */
export const EXPIRY_NOTICE_RETRY_MS = 30_000;
/** Failure id `recordRitualFailure` gets when every attempt failed. */
export const EXPIRY_NOTICE_FAILURE_ID = "confirmation-expiry-notice";
/**
 * Pending notice retries (unref'd; cleared by the test reset), with the
 * thread and lapsed card each one belongs to: a newer card, a decision or a
 * clear in the same chat cancels them (a stale notice never lands after it).
 */
const noticeRetryTimers = new Map<
  ReturnType<typeof setTimeout>,
  { threadKey: string; pending: PendingConfirmation; attempt: number }
>();

/**
 * Per-thread notice generation, bumped by every `cancelNoticeRetries`. Each
 * attempt captures it before sending: a retry timer that already fired is
 * out of `noticeRetryTimers`, so if a newer card / decision / clear lands
 * while that attempt's send is in flight, only the changed generation tells
 * its failure handler not to schedule another (stale) attempt.
 */
const noticeGenerations = new Map<string, number>();

function noticeGeneration(threadKey: string): number {
  return noticeGenerations.get(threadKey) ?? 0;
}

/**
 * Cancel the thread's pending expiry-notice retries; each cancelled notice
 * is traced `notice_superseded` (its last trace said `will_retry`). Also
 * bumps the thread's generation so an attempt in flight never retries.
 */
function cancelNoticeRetries(threadKey: string): void {
  noticeGenerations.set(threadKey, noticeGeneration(threadKey) + 1);
  for (const [timer, entry] of noticeRetryTimers) {
    if (entry.threadKey !== threadKey) continue;
    clearTimeout(timer);
    noticeRetryTimers.delete(timer);
    traceExpiry(threadKey, entry.pending, "notice_superseded", entry.attempt);
  }
}

/** Exact-action identity (moved to a leaf module for the queue 4l dedup). */
export { argsSha256 };

/**
 * Fields named first in a confirmation line — who receives it, what it
 * touches — per tool; everything else goes in the JSON tail.
 */
const DEFAULT_KEY_FIELDS = [
  "to",
  "cc",
  "bcc",
  "subject",
  "path",
  "paths",
  "id",
  "ids",
];
const SUMMARY_KEY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  tweet_post: ["account", "reply_to_id", "text"],
  wp_raw_api: ["method", "path", "site"],
  run_schedule: ["schedule_id", "id"],
  delete_schedule: ["schedule_id", "id"],
  update_schedule: ["schedule_id", "id"],
  jarvis_dev: ["action", "type", "slug"],
  wp_publish: ["site", "status", "post_id", "slug"],
  wp_plugins: ["site", "action", "plugin"],
  calendar_create: ["event_id", "start", "end", "attendees", "status"],
  calendar_update: ["event_id", "start", "end", "attendees", "status"],
  gdrive_share: ["file_id", "email", "role"],
  schedule_task: ["name", "cron", "tools", "delivery", "email_to"],
};
const SUMMARY_VALUE_CAP = 120;
const SUMMARY_CAP = 400;

function clip(text: string, cap: number): string {
  return text.length > cap ? `${text.slice(0, cap)}…` : text;
}

/**
 * What a confirmation approves, rendered by the harness from the STORED args
 * the sha binds — never the model's wording (audit 2026-09-30 W1). Shown to
 * the operator under the reply and stored as `tool_approvals.summary`.
 * google_workspace_cli shows the exact gws argv it will run; other tools
 * show their key fields by name (each value capped, never dropped), then the
 * rest as compact JSON, shortest values first — the tail is what the line
 * cap clips, so free text goes before an identifier does (W-C, round 3). A
 * truncated array says how many items it holds. Nested values render as
 * JSON, never `[object Object]`. One line, no backtick, so the router can
 * show it as inline code (no chat markdown applies inside).
 */
export function renderConfirmationSummary(
  toolName: string,
  args: Record<string, unknown>,
): string {
  return confirmationSummaryParts(toolName, args).summary;
}

/**
 * The summary with the part of it that names the tools a schedule's runs use
 * unattended and how often: `summary` always ends with `closing`, which is
 * empty when the call has no such part.
 */
export function confirmationSummaryParts(
  toolName: string,
  args: Record<string, unknown>,
): { summary: string; closing: string } {
  const oneLine = (s: string): string =>
    s.replace(/`/g, "\\u0060").replace(/[\r\n]+/g, " ");
  // A value with a control character or backtick renders as JSON (escaped).
  const text = (v: unknown): string =>
    typeof v === "string" && !/[\u0000-\u001f`]/.test(v)
      ? v
      : (JSON.stringify(v) ?? String(v));
  if (toolName === "google_workspace_cli") {
    const argv = buildGwsArgv(args).map(text).join(" ");
    return { summary: oneLine(clip(`${toolName}(gws ${argv})`, SUMMARY_CAP)), closing: "" };
  }
  const keyValue = (v: unknown): string => {
    const full = text(v);
    if (!Array.isArray(v) || full.length <= SUMMARY_VALUE_CAP) {
      return clip(full, SUMMARY_VALUE_CAP);
    }
    const items: string[] = [];
    for (const item of v) {
      const next = JSON.stringify(item) ?? "null";
      if ([...items, next].join(",").length > SUMMARY_VALUE_CAP) break;
      items.push(next);
    }
    const shown =
      items.length > 0 ? items.join(",") : clip(full, SUMMARY_VALUE_CAP);
    return `[${shown},…] (${v.length} total)`;
  };
  const keys = SUMMARY_KEY_FIELDS[toolName] ?? DEFAULT_KEY_FIELDS;
  const parts = keys
    .filter((k) => args[k] !== undefined)
    .map((k) => `${k}: ${keyValue(args[k])}`);
  const size = (v: unknown): number => (JSON.stringify(v) ?? "").length;
  const rest = Object.fromEntries(
    Object.entries(args)
      .filter(([k]) => !keys.includes(k))
      .sort(([, a], [, b]) => size(a) - size(b)),
  );
  if (Object.keys(rest).length > 0) {
    const head = `${toolName}(${parts.join(", ")}${parts.length > 0 ? ", " : ""}`;
    const room = SUMMARY_CAP - head.length - 2; // "…" + ")"
    const tail = JSON.stringify(rest);
    parts.push(room > 0 ? clip(tail, room) : "…");
  }
  const line = oneLine(`${toolName}(${parts.join(", ")})`);
  // A schedule's yes is asked once, so the line names the tools needing
  // approval that its runs will use unattended and how often, outside the
  // capped key values (a long tools array is truncated above). An edit's line
  // names them for the schedule as it will be after the edit.
  const schedule =
    toolName === "schedule_task"
      ? args
      : toolName === "update_schedule"
        ? scheduleAfterEdit(args)
        : null;
  if (!schedule) return { summary: line, closing: "" };
  const risky = scheduledToolsNeedingApproval(toolRegistry, schedule);
  if (risky.length === 0) return { summary: line, closing: "" };
  const cadence =
    typeof schedule.cron === "string" ? describeCron(schedule.cron) : "?";
  const closing = oneLine(
    ` · usará sin pedir confirmación: ${renderRiskyToolList(risky)} (cadencia: ${cadence})`,
  );
  return { summary: `${line}${closing}`, closing };
}

/**
 * The tools, cron and delivery a schedule will have after an `update_schedule`
 * call: what the call sends, else what the row stores. Null when the row cannot
 * be read. Reads the table here because rituals/dynamic.ts imports messaging.
 */
function scheduleAfterEdit(
  args: Record<string, unknown>,
): Record<string, unknown> | null {
  try {
    const row = getDatabase()
      .prepare("SELECT tools, cron_expr, delivery FROM scheduled_tasks WHERE schedule_id = ?")
      .get(String(args.schedule_id).trim()) as
      | { tools: string; cron_expr: string; delivery: string }
      | undefined;
    if (!row) return null;
    return {
      tools: Array.isArray(args.tools) ? args.tools : JSON.parse(row.tools),
      cron: typeof args.cron === "string" ? args.cron : row.cron_expr,
      delivery: typeof args.delivery === "string" ? args.delivery : row.delivery,
    };
  } catch {
    // best-effort: an unreadable row leaves the plain line; the tool itself refuses an unknown id
    return null;
  }
}

/** At most this many risky tool names on a schedule card; the rest are counted. */
export const CARD_RISKY_TOOLS_MAX = 5;

/**
 * Sort key of a risky tool on the schedule card, lower first. Four groups:
 * a registered tool whose effective tier is high (a registered carrier of
 * high tier included); any other tool-set carrier or unregistered name;
 * medium tier; low tier. Inside each group `destructiveHint` true comes
 * first, then `requiresConfirmation` true; ties keep the list order (the
 * sort is stable). An unregistered name has no annotations and counts as
 * true for both.
 */
function cardStrength(t: string): number {
  const tier = toolRegistry.getEffectiveRiskTier(t);
  const group =
    tier === "high"
      ? 0
      : isToolSetCarrier(toolRegistry, t)
        ? 1
        : tier === "medium"
          ? 2
          : 3;
  const a = toolRegistry.annotationsOf(t);
  return (
    group * 4 +
    ((a?.destructiveHint ?? true) ? 0 : 2) +
    ((a?.requiresConfirmation ?? true) ? 0 : 1)
  );
}

/**
 * Re-audit should-fix (2026-10-03): a tool-set carrier (`batch_decompose`,
 * `schedule_task`, a name the registry does not know) is marked "(puede usar
 * cualquier herramienta)" — its tier says nothing about what its runs reach —
 * and the list is capped so a long tools array cannot flood the card. The
 * strongest names are shown first (`cardStrength`).
 */
function renderRiskyToolList(risky: string[]): string {
  const shown = [...risky]
    .sort((x, y) => cardStrength(x) - cardStrength(y))
    .slice(0, CARD_RISKY_TOOLS_MAX)
    .map((t) =>
      isToolSetCarrier(toolRegistry, t)
        ? `${t} (puede usar cualquier herramienta)`
        : t,
    );
  const more = risky.length - shown.length;
  return more > 0 ? `${shown.join(", ")} y ${more} más` : shown.join(", ");
}

/**
 * Ruling 2026-10-01: the ONE line sent to the asked chat when an approval
 * lapses unanswered — the same harness summary the card showed, never
 * raw args or model text. Not a question: nothing is pending after it.
 */
export function renderExpiryNotice(summary: string | readonly string[]): string {
  const summaries = typeof summary === "string" ? [summary] : summary;
  if (summaries.length === 1) {
    return `⏱ La aprobación para \`${summaries[0]}\` venció sin respuesta. Si aún lo quieres, pídemelo de nuevo.`;
  }
  // Queue 4l: one card, one notice naming every action it held.
  const list = summaries.map((s) => `\`${s}\``).join("; ");
  return `⏱ La aprobación para ${summaries.length} acciones (${list}) venció sin respuesta. Si aún las quieres, pídemelo de nuevo.`;
}

/** Best-effort durable write; never throws (DB may be absent in tests / early boot). */
function dbWrite<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch (err) {
    // Fail open on purpose (the map keeps working) but never silently: a
    // missing approval record must be visible in the journal (qa-audit W-3).
    console.warn(
      `[confirmations] approval record not written: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

function markThreadRows(threadKey: string, decision: ApprovalDecision): void {
  dbWrite(() =>
    getDatabase()
      .prepare(
        `UPDATE tool_approvals SET decision = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE thread_key = ? AND decision = 'pending'`,
      )
      .run(decision, threadKey),
  );
}

/**
 * The TTL passed with no answer (ruling 2026-10-01). Re-reads the row at
 * fire time: the one notice goes out only when THIS approval was still
 * pending (a confirmed/declined/superseded row changes nothing), and only
 * when the router registered the chat it asked in. The pending → expired
 * flip happens BEFORE the send and only one caller can win it, so a row is
 * announced at most once — a later boot sweep never sees it as pending.
 * The notice stores nothing, so a late "sí" finds no pending op and runs
 * nothing. `staleAtBoot` (boot sweep, audit A2): the row expired so long
 * ago that a notice now would be noise — it closes silently. Every outcome
 * emits `confirmation.expired`; a notice's outcome is traced when its send
 * settles (audit A3), not when it is handed off. Never throws — it runs
 * from a timer.
 */
function lapsePendingConfirmation(
  threadKey: string,
  pending: PendingConfirmation,
  staleAtBoot = false,
): void {
  let reason: ExpiryReason = "no_notifier";
  try {
    const notify = expiryNotifiers.get(threadKey);
    const current = pendingConfirmations.get(threadKey);
    clearInMemory(threadKey);
    // Queue 4l: the card's rows lapse together (one card, one TTL).
    const ids = approvalIdsOf(pending);
    const closed =
      ids.length === 0
        ? undefined
        : dbWrite(
            () =>
              getDatabase()
                .prepare(
                  `UPDATE tool_approvals SET decision = 'expired', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                   WHERE id IN (${marks(ids.length)}) AND decision = 'pending'`,
                )
                .run(...ids).changes >= 1,
          );
    markThreadRows(threadKey, "expired");
    // No durable row (or the DB is down): fall back to the in-memory identity.
    const lapsed = closed ?? current === pending;
    if (!lapsed) reason = "already_decided";
    else if (staleAtBoot) reason = "stale_at_boot";
    else if (notify) {
      // The trace waits for the send's outcome (deliverExpiryNotice).
      deliverExpiryNotice(threadKey, pending, notify, 1);
      return;
    }
  } catch (err) {
    console.warn(
      `[confirmations] expiry failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  traceExpiry(threadKey, pending, reason);
}

/**
 * Audit A3: one attempt at the expiry notice. `notified` is traced only once
 * the send resolved. A failed attempt is traced
 * (`confirmation.expiry_notice_failed`) and retried after a backoff, at most
 * `EXPIRY_NOTICE_MAX_ATTEMPTS` attempts in all (no unbounded loop); after
 * the last one the expiry is traced `notify_failed` and the failure goes to
 * `recordRitualFailure` (schedule.run_failed → operator alert) so it is
 * never silent. The row is already closed, so a retry never re-opens it.
 */
function deliverExpiryNotice(
  threadKey: string,
  pending: PendingConfirmation,
  notify: ExpiryNotifier,
  attempt: number,
): void {
  const generation = noticeGeneration(threadKey);
  const onSent = (): void => traceExpiry(threadKey, pending, "notified", attempt);
  const onFailed = (err: unknown): void => {
    const message = err instanceof Error ? err.message : String(err);
    // A newer card / decision / clear in this chat landed while the send was
    // in flight: no further attempt (a stale notice never follows it).
    const superseded = noticeGeneration(threadKey) !== generation;
    const willRetry = !superseded && attempt < EXPIRY_NOTICE_MAX_ATTEMPTS;
    console.warn(
      `[confirmations] expiry notice failed: ${message} (attempt ${attempt}/${EXPIRY_NOTICE_MAX_ATTEMPTS}${willRetry ? ", will retry" : superseded ? ", superseded" : ", giving up"})`,
    );
    emitTraceEvent({
      taskId: expiryTraceKey(threadKey, pending),
      name: "confirmation.expiry_notice_failed",
      tool: pending.toolName,
      attrs: {
        tool: pending.toolName,
        attempt,
        max_attempts: EXPIRY_NOTICE_MAX_ATTEMPTS,
        will_retry: willRetry,
        ...(superseded && { superseded: true }),
        error: message.slice(0, 300),
      },
    });
    if (superseded) {
      traceExpiry(threadKey, pending, "notice_superseded", attempt);
      return;
    }
    if (willRetry) {
      const timer = setTimeout(() => {
        noticeRetryTimers.delete(timer);
        deliverExpiryNotice(threadKey, pending, notify, attempt + 1);
      }, EXPIRY_NOTICE_RETRY_MS * attempt);
      timer.unref?.();
      noticeRetryTimers.set(timer, { threadKey, pending, attempt });
      return;
    }
    traceExpiry(threadKey, pending, "notify_failed", attempt);
    const failure = `expiry notice for ${pending.toolName} (${threadKey}) not delivered after ${attempt} attempts: ${message}`;
    import("../rituals/scheduler.js")
      .then(({ recordRitualFailure }) =>
        recordRitualFailure(EXPIRY_NOTICE_FAILURE_ID, failure, "execute"),
      )
      .catch((importErr) =>
        console.warn(
          `[confirmations] ${failure} — and not recorded: ${importErr instanceof Error ? importErr.message : String(importErr)}`,
        ),
      );
  };
  let sent: void | Promise<void>;
  try {
    sent = notify(renderExpiryNotice(pending.items.map((i) => i.summary)));
  } catch (err) {
    onFailed(err);
    return;
  }
  if (sent && typeof (sent as Promise<void>).then === "function") {
    (sent as Promise<void>).then(onSent, onFailed);
  } else {
    onSent();
  }
}

/** The timeline an expiry is traced on. */
function expiryTraceKey(threadKey: string, pending: PendingConfirmation): string {
  // A card with no task id (stored without one, or a pre-v11 row) is keyed
  // by its approval row (or the thread) instead.
  return (
    pending.taskId ??
    (pending.approvalId !== undefined
      ? `approval:${pending.approvalId}`
      : `approval:${threadKey}`)
  );
}

/** Trace the expiry decision (dashboard timeline); best-effort like every emit. */
function traceExpiry(
  threadKey: string,
  pending: PendingConfirmation,
  reason: ExpiryReason,
  attempts = 1,
): void {
  emitTraceEvent({
    taskId: expiryTraceKey(threadKey, pending),
    name: "confirmation.expired",
    tool: pending.toolName,
    attrs: {
      tool: pending.toolName,
      notified: reason === "notified",
      reason,
      ...(attempts > 1 && { attempts }),
      ...(pending.items.length > 1 && { items: pending.items.length }),
      ...(pending.approvalId !== undefined && {
        approval_id: pending.approvalId,
      }),
    },
  });
}

/**
 * Store a pending confirmation for a thread.
 * Overwrites any existing pending for the same thread (durable row → superseded).
 * Auto-expires after 5 minutes; `onExpire` (the router's send to the chat
 * that showed the card) then gets the one expiry notice. The timer lives in
 * memory; after a restart `rearmPendingConfirmationsAtBoot` re-arms it from
 * the row. `taskId` (the run that showed the card) keys the expiry trace.
 */
export function storePendingConfirmation(
  threadKey: string,
  toolName: string,
  args: Record<string, unknown>,
  summary: string,
  onExpire?: ExpiryNotifier,
  taskId?: string,
): void {
  storePendingConfirmationList(
    threadKey,
    [{ toolName, args, summary }],
    onExpire,
    taskId,
  );
}

/**
 * Queue 4l (ruling a): store ONE card holding `items` (in run order, at most
 * CONFIRMATION_LIST_MAX — extra items are dropped, logged, never shown or
 * run). The thread's earlier pending rows are superseded ONCE, then one row
 * per item is written in a single INSERT (same `requested_at`, which is how
 * a restart regroups the card), each with its own sha and approval id.
 */
export function storePendingConfirmationList(
  threadKey: string,
  items: ReadonlyArray<{
    toolName: string;
    args: Record<string, unknown>;
    summary: string;
  }>,
  onExpire?: ExpiryNotifier,
  taskId?: string,
): void {
  if (items.length === 0) return;
  if (items.length > CONFIRMATION_LIST_MAX) {
    console.warn(
      `[confirmations] card for ${threadKey} capped at ${CONFIRMATION_LIST_MAX} of ${items.length} action(s)`,
    );
  }
  const list = items.slice(0, CONFIRMATION_LIST_MAX);
  // Clear existing timer if any
  const existing = expiryTimers.get(threadKey);
  if (existing) clearTimeout(existing);
  expiryNotifiers.delete(threadKey);
  cancelNoticeRetries(threadKey);
  markThreadRows(threadKey, "superseded");

  const shas = list.map((i) => argsSha256(i.args));
  const ids = dbWrite(() => {
    const rows = getDatabase()
      .prepare(
        `INSERT INTO tool_approvals (thread_key, tool, args_sha256, args_json, summary, task_id)
         VALUES ${list.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")} RETURNING id`,
      )
      .all(
        ...list.flatMap((i, n) => [
          threadKey,
          i.toolName,
          shas[n],
          JSON.stringify(i.args),
          i.summary.slice(0, 2000),
          taskId ?? null,
        ]),
      ) as Array<{ id: number }>;
    return rows.map((r) => r.id).sort((a, b) => a - b);
  });
  const withIds = ids !== undefined && ids.length === list.length;

  const pending = cardOf(
    list.map((i, n) => ({
      toolName: i.toolName,
      args: i.args,
      summary: i.summary,
      argsSha256: shas[n],
      ...(withIds && { approvalId: ids[n] }),
    })),
    Date.now(),
    taskId,
  );
  pendingConfirmations.set(threadKey, pending);
  if (onExpire) expiryNotifiers.set(threadKey, onExpire);
  armExpiryTimer(threadKey, pending, CONFIRMATION_TTL_MS);
}

/**
 * The one expiry timer per thread, always through `lapsePendingConfirmation`
 * (unref'd: a pending approval never holds the process open).
 */
function armExpiryTimer(
  threadKey: string,
  pending: PendingConfirmation,
  delayMs: number,
): void {
  const existing = expiryTimers.get(threadKey);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(
    () => lapsePendingConfirmation(threadKey, pending),
    Math.max(0, delayMs),
  );
  timer.unref?.();
  expiryTimers.set(threadKey, timer);
}

interface ApprovalRow {
  id: number;
  tool: string;
  args_sha256: string;
  args_json: string;
  summary: string | null;
  requested_at: string;
  task_id: string | null;
}

/**
 * Queue 4l: the thread's newest card from the DB — its pending rows written
 * by the same INSERT (equal `requested_at`), in item order. Throws on a DB
 * failure (callers wrap it).
 */
function loadCardRows(threadKey: string): ApprovalRow[] {
  return getDatabase()
    .prepare(
      `SELECT id, tool, args_sha256, args_json, summary, requested_at, task_id
       FROM tool_approvals WHERE thread_key = ? AND decision = 'pending'
         AND requested_at = (
           SELECT requested_at FROM tool_approvals
           WHERE thread_key = ? AND decision = 'pending'
           ORDER BY id DESC LIMIT 1)
       ORDER BY id ASC LIMIT ?`,
    )
    .all(threadKey, threadKey, CONFIRMATION_LIST_MAX) as ApprovalRow[];
}

/**
 * The card's items from its rows, or null when any row is unparseable or no
 * longer hashes to its sha (the whole card is then void: one card).
 */
function itemsFromRows(rows: ApprovalRow[]): PendingConfirmationItem[] | null {
  const items: PendingConfirmationItem[] = [];
  for (const row of rows) {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(row.args_json) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (argsSha256(args) !== row.args_sha256) return null;
    items.push({
      toolName: row.tool,
      args,
      summary: row.summary ?? row.tool,
      argsSha256: row.args_sha256,
      approvalId: row.id,
    });
  }
  return items;
}

/**
 * Whether the run of a confirmed action is on record for any of these
 * approvals. Throws on a DB failure (callers wrap it).
 */
function hasStartRecord(ids: readonly number[]): boolean {
  const found = getDatabase()
    .prepare(
      `SELECT 1 FROM task_trace_events
       WHERE name = 'confirmation.action_started'
         AND json_extract(attrs, '$.approval_id') IN (${marks(ids.length)})
       LIMIT 1`,
    )
    .get(...ids);
  return found !== undefined;
}

/**
 * Write a decision on the still-pending rows among `ids`; a null `approver`
 * keeps the stored one. Returns the number of rows written. Throws on a DB
 * failure (callers wrap it).
 */
function writeDecision(
  ids: readonly number[],
  decision: ApprovalDecision,
  approver: string | null,
): number {
  return getDatabase()
    .prepare(
      `UPDATE tool_approvals SET decision = ?, approver = COALESCE(?, approver), decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
       WHERE id IN (${marks(ids.length)}) AND decision = 'pending'`,
    )
    .run(decision, approver, ...ids).changes;
}

/**
 * Restart recovery: the thread's newest card, if still inside the TTL. A card
 * that is already decided (its decision is held in memory, or its action has a
 * start record) gets that decision on its rows and is not re-created; when the
 * start record cannot be looked up, this read returns no card.
 */
function rehydrateFromDb(threadKey: string): PendingConfirmation | null {
  const rows = dbWrite(() => loadCardRows(threadKey));
  if (!rows || rows.length === 0) return null;
  const ids = rows.map((r) => r.id);
  const held = ids.filter((id) => unwrittenDecisions.has(id));
  if (held.length > 0) {
    const { decision, approver } = unwrittenDecisions.get(held[0])!;
    const written = dbWrite(() => writeDecision(held, decision, approver));
    if (written !== undefined) held.forEach((id) => unwrittenDecisions.delete(id));
    return null;
  }
  const started = dbWrite(() => hasStartRecord(ids));
  if (started === undefined) return null;
  if (started) {
    dbWrite(() => writeDecision(ids, "confirmed", null));
    return null;
  }
  const requestedAt = Date.parse(rows[0].requested_at);
  if (!Number.isFinite(requestedAt) || Date.now() - requestedAt > CONFIRMATION_TTL_MS) {
    markThreadRows(threadKey, "expired");
    return null;
  }
  const items = itemsFromRows(rows);
  if (!items) {
    markThreadRows(threadKey, "superseded");
    return null;
  }
  const pending = cardOf(items, requestedAt, rows[0].task_id ?? undefined);
  pendingConfirmations.set(threadKey, pending);
  // Re-arm expiry for the remaining TTL so a silent thread still closes the
  // row — through the one lapse path (trace, and the notice when the boot
  // sweep's resolver knows the chat).
  const notify = resolveBootNotifier(threadKey, rows[0].id);
  if (notify) expiryNotifiers.set(threadKey, notify);
  armExpiryTimer(
    threadKey,
    pending,
    CONFIRMATION_TTL_MS - (Date.now() - requestedAt),
  );
  return pending;
}

/** The router's thread-key → chat resolver, set by the boot sweep. */
let bootNotifierResolver:
  | ((threadKey: string) => ExpiryNotifier | null)
  | null = null;

function resolveBootNotifier(
  threadKey: string,
  approvalId: number,
): ExpiryNotifier | null {
  if (!bootNotifierResolver) return null;
  try {
    const notify = bootNotifierResolver(threadKey);
    if (!notify) {
      console.warn(
        `[confirmations] approval ${approvalId}: chat not resolvable after restart — it lapses without a notice`,
      );
    }
    return notify;
  } catch (err) {
    console.warn(
      `[confirmations] approval ${approvalId}: notifier resolve failed (${err instanceof Error ? err.message : String(err)}) — it lapses without a notice`,
    );
    return null;
  }
}

/** Rows one boot sweep handles at most (newest first); older ones lapse on read. */
export const BOOT_SWEEP_MAX_ROWS = 50;

/**
 * Audit A2: how long past its TTL a row found pending at boot still gets the
 * expiry notice. Ruling 1 promises the line AT the 5-minute TTL; a restart
 * window (deploy, crash loop) delays it a little, but a notice about a card
 * that lapsed long ago (the service was down for hours) only confuses the
 * chat — that row closes silently (trace reason `stale_at_boot`).
 */
export const BOOT_NOTICE_GRACE_MS = 15 * 60 * 1000;

interface SweepRow extends ApprovalRow {
  thread_key: string;
}

/**
 * Re-audit should-fix (2026-10-03): the expiry timer lives in memory, so a
 * restart inside the 5-minute window would drop the notice. ONE pass at
 * boot (bounded by `maxRows`, newest first, one row per thread) re-arms
 * every still-pending approval: past its TTL it lapses at once, otherwise a
 * timer runs for the remainder — both through `lapsePendingConfirmation`.
 * A card whose action has a start record is marked confirmed instead.
 * Audit A2 — at most one notice per approval, never a stale one:
 * - expired while the service was down, within `BOOT_NOTICE_GRACE_MS` past
 *   its TTL: lapses now with the ONE notice it never got;
 * - expired longer ago than that: lapses silently (`stale_at_boot`);
 * - already announced: its row was flipped to `expired` before that send,
 *   so it is not pending and the sweep never sees it. (Residual: a notice
 *   sent while the DB write failed leaves the row pending; nothing durable
 *   records that send, so a boot inside the grace window repeats it.)
 * `resolveNotifier` maps a thread key to the chat that showed the card;
 * when it cannot (unknown key shape, channel not up), the row lapses
 * silently (trace reason `no_notifier`) — never a guessed recipient. Never
 * throws. Not a cron: a single bounded pass.
 */
export function rearmPendingConfirmationsAtBoot(
  resolveNotifier: (threadKey: string) => ExpiryNotifier | null,
  maxRows: number = BOOT_SWEEP_MAX_ROWS,
): { armed: number; lapsed: number } {
  const tally = { armed: 0, lapsed: 0 };
  bootNotifierResolver = resolveNotifier;
  try {
    const rows = getDatabase()
      .prepare(
        `SELECT id, thread_key, tool, args_sha256, args_json, summary, requested_at, task_id
         FROM tool_approvals WHERE decision = 'pending'
         ORDER BY id DESC LIMIT ?`,
      )
      .all(Math.max(0, Math.floor(maxRows))) as SweepRow[];
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.thread_key)) continue; // older row of the same chat
      seen.add(row.thread_key);
      if (pendingConfirmations.has(row.thread_key)) continue;
      // Queue 4l: the whole card this newest row belongs to.
      const cardRows = dbWrite(() => loadCardRows(row.thread_key));
      if (cardRows === undefined) continue;
      const items = cardRows.length > 0 ? itemsFromRows(cardRows) : null;
      if (!items) {
        markThreadRows(row.thread_key, "superseded");
        continue;
      }
      // A card whose action has a start record is decided: neither armed nor
      // lapsed. When the lookup fails the card stays unarmed; its next read decides.
      const ids = cardRows.map((r) => r.id);
      const started = dbWrite(() => hasStartRecord(ids));
      if (started === undefined) continue;
      if (started) {
        dbWrite(() => writeDecision(ids, "confirmed", null));
        continue;
      }
      const requestedAt = Date.parse(cardRows[0].requested_at);
      const pending = cardOf(
        items,
        Number.isFinite(requestedAt) ? requestedAt : 0,
        cardRows[0].task_id ?? undefined,
      );
      pendingConfirmations.set(row.thread_key, pending);
      const notify = resolveBootNotifier(row.thread_key, cardRows[0].id);
      if (notify) expiryNotifiers.set(row.thread_key, notify);
      const remaining = CONFIRMATION_TTL_MS - (Date.now() - pending.timestamp);
      if (remaining <= 0) {
        lapsePendingConfirmation(
          row.thread_key,
          pending,
          -remaining > BOOT_NOTICE_GRACE_MS,
        );
        tally.lapsed++;
      } else {
        armExpiryTimer(row.thread_key, pending, remaining);
        tally.armed++;
      }
    }
    if (rows.length > 0) {
      console.log(
        `[confirmations] boot sweep: ${tally.armed} re-armed, ${tally.lapsed} lapsed (of ${rows.length} pending row(s), cap ${maxRows})`,
      );
    }
  } catch (err) {
    console.warn(
      `[confirmations] boot sweep failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return tally;
}

/**
 * Get a pending confirmation for a thread. Returns null if none or expired.
 * Falls back to the durable row when the process restarted in between.
 */
export function getPendingConfirmation(
  threadKey: string,
): PendingConfirmation | null {
  const pending = pendingConfirmations.get(threadKey) ?? rehydrateFromDb(threadKey);
  if (!pending) return null;
  if (Date.now() - pending.timestamp > CONFIRMATION_TTL_MS) {
    // Read before a late timer fired: the same one-notice expiry path.
    lapsePendingConfirmation(threadKey, pending);
    return null;
  }
  return pending;
}

/**
 * Resolve the pending confirmation: record WHO decided WHAT, verify the
 * args still hash to the approved identity, and clear it. Returns the
 * approved operation on `confirmed`, or null when nothing valid is pending
 * (the caller must not execute anything in that case). Queue 4l: the card is
 * decided whole — every item's args are re-hashed (one mismatch voids the
 * card) and every item's row gets the decision.
 */
export function resolvePendingConfirmation(
  threadKey: string,
  decision: "confirmed" | "declined",
  approver: string,
): PendingConfirmation | null {
  const pending = getPendingConfirmation(threadKey);
  if (!pending) return null;
  const tampered = pending.items.find(
    (i) => argsSha256(i.args) !== i.argsSha256,
  );
  if (tampered) {
    console.warn(
      `[confirmations] args hash mismatch for ${tampered.toolName} on ${threadKey} — refusing to execute`,
    );
    clearPendingConfirmation(threadKey, "superseded");
    return null;
  }
  // Pin the decision to the rows the user saw — the card's (qa-audit W-2: a
  // thread predicate stamped every pending row, including one the user never
  // saw when an earlier supersede write was lost). Thread fallback only when
  // the durable insert itself failed and there is no id.
  const ids = approvalIdsOf(pending);
  const written = dbWrite(() =>
    ids.length > 0
      ? getDatabase()
          .prepare(
            `UPDATE tool_approvals SET decision = ?, approver = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE id IN (${marks(ids.length)}) AND decision = 'pending'`,
          )
          .run(decision, approver.slice(0, 200), ...ids)
      : getDatabase()
          .prepare(
            `UPDATE tool_approvals SET decision = ?, approver = ?, decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE thread_key = ? AND decision = 'pending'`,
          )
          .run(decision, approver.slice(0, 200), threadKey),
  );
  // A decision that did not reach its rows is held for the next read (`ids` is
  // empty for a card without rows, so nothing is held for it).
  if (written === undefined) {
    for (const id of ids) {
      unwrittenDecisions.set(id, { decision, approver: approver.slice(0, 200) });
    }
  }
  clearInMemory(threadKey);
  return decision === "confirmed" ? pending : null;
}

/**
 * Queue 4l: confirmed items the router did NOT run (an earlier item on the
 * card failed) are recorded as `declined` — the yes never reached them.
 */
export function markApprovalItemsDeclined(approvalIds: readonly number[]): void {
  if (approvalIds.length === 0) return;
  dbWrite(() =>
    getDatabase()
      .prepare(
        `UPDATE tool_approvals SET decision = 'declined', decided_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id IN (${marks(approvalIds.length)}) AND decision = 'confirmed'`,
      )
      .run(...approvalIds),
  );
}

function clearInMemory(threadKey: string): void {
  pendingConfirmations.delete(threadKey);
  expiryNotifiers.delete(threadKey);
  cancelNoticeRetries(threadKey);
  const timer = expiryTimers.get(threadKey);
  if (timer) {
    clearTimeout(timer);
    expiryTimers.delete(threadKey);
  }
}

/**
 * Clear a pending confirmation for a thread. The durable row is closed with
 * `decision` (default `superseded`: the user moved on without deciding).
 */
export function clearPendingConfirmation(
  threadKey: string,
  decision: ApprovalDecision = "superseded",
): void {
  clearInMemory(threadKey);
  markThreadRows(threadKey, decision);
}

/** Test seam: drop the in-memory map so rehydration from the DB can be exercised. */
export function _resetPendingConfirmationsForTests(): void {
  for (const timer of expiryTimers.values()) clearTimeout(timer);
  expiryTimers.clear();
  for (const timer of noticeRetryTimers.keys()) clearTimeout(timer);
  noticeRetryTimers.clear();
  noticeGenerations.clear();
  expiryNotifiers.clear();
  pendingConfirmations.clear();
  unwrittenDecisions.clear();
  confirmedActionsInFlight = 0;
  bootNotifierResolver = null;
}

// ---------------------------------------------------------------------------
// Confirmation / decline detection
// ---------------------------------------------------------------------------

import { buildConfirmRegex, buildDeclineRegex } from "./confirmation-verbs.js";

/** Lax matcher — full vocabulary (generic + action + clitic + EN). */
const CONFIRM_PATTERNS = buildConfirmRegex("lax");
/** Strict matcher — generic affirmations + destructive-aligned clitic stems
 * only (bórralo, elimínalo, etc.). Used when the pending op has
 * destructiveHint: true. Excludes broad action verbs (dale/hazlo/procede)
 * and non-destructive clitics (súbelo/créalo) so an action verb in incidental
 * text or a verb/op-type mismatch can't accidentally confirm an irreversible
 * operation. See `confirmation-verbs.ts:DESTRUCTIVE_CLITIC_CONFIRM_SRC`. */
const CONFIRM_PATTERNS_STRICT = buildConfirmRegex("strict");
const DECLINE_PATTERNS = buildDeclineRegex();

/** Caller-supplied options. `strict: true` narrows the matcher. */
export interface DetectOptions {
  /** Use the strict matcher — required for destructive-hint tools. */
  strict?: boolean;
}

/**
 * Detect if a user message is a confirmation or decline of a pending operation.
 * Only checks short messages (< 60 chars lax / < 30 chars strict) to avoid
 * false positives. Returns null for ambiguous or unrelated messages. "confirm"
 * means the message OPENS as a yes; `isPlainYes` tells if it says more.
 */
export function detectConfirmationResponse(
  text: string,
  options: DetectOptions = {},
): "confirm" | "decline" | null {
  const stripped = text.replace(/^\[Grupo:.*?\]\n?/i, "").trim();
  const maxLen = options.strict ? 30 : 60;
  if (stripped.length > maxLen) return null;

  const confirmRe = options.strict ? CONFIRM_PATTERNS_STRICT : CONFIRM_PATTERNS;
  if (confirmRe.test(stripped)) return "confirm";
  if (DECLINE_PATTERNS.test(stripped)) return "decline";
  return null;
}

/** What a yes may carry besides confirming words. Closed list: each entry adds no instruction. */
const YES_FILLER_RE = new RegExp(
  `^(?:${[
    // courtesy and the assistant's name
    "porfa|por\\s+fa|plis|please|(?:(?:muchas|mil)\\s+)?gracias|thanks|thank\\s+you|que\\s+s[ií]|jarvis",
    // agreement
    "(?:as[ií]\\s+)?(?:est[aá]\\s+bien|tal\\s+cual)|(?:todo\\s+|me\\s+parece\\s+)?bien|as[ií]\\s+es|correcto|perfecto|exacto|de\\s+acuerdo|por\\s+supuesto|desde\\s+luego|va|vale|listo|seguro|confirmado|sure",
    // do it, whatever it is; and hurry
    "ejec[uú]talo|h[aá]galo|ya|ahora(?:\\s+mismo)?",
    // the card's only action, by its number
    "(?:al|el)\\s+(?:1|primero)|la\\s+primera",
  ].join("|")})(?=[\\s.,!?]|$)`,
  "i",
);

/** Stripped before judging: some punctuation and emoji, but no symbol that refuses. */
const YES_SYMBOLS_RE =
  /[;:¡¿…]|(?![👎❌🚫⛔🛑✋🙅\u2717\u2718\u2716\u274E\u{1F91A}])[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D\uFE0F]/gu;

/** An unaccented "si" after the first word and before another one: an "if", not
 *  a second yes. Not the one in "claro que si, gracias". */
const YES_CONDITION_RE =
  /(?<=[\s.,!?])(?<!\bclaro\s+que\s+)si[\s.,!?]+(?!si(?:[\s.,!?]|$))[^\s.,!?]/i;

/** Known words that say more together: "hazlo bien" (do it properly; "vale,
 *  bien" is no verb), "ya listo" (already done). */
const YES_PAIR_RE =
  /(?:(?<!\bva)l[aeo]s?[\s.,!?]+bien|\bya[\s.,!?]+(?:listo|confirmado))(?=[\s.,!?]|$)/i;

/**
 * Whether a message that `detectConfirmationResponse` reads as "confirm" says
 * nothing else: only confirming words (any the matcher knows, whatever the
 * tool), the fillers above, emoji and punctuation; never a question. It only
 * narrows: what it does not know says more, and the user is asked once.
 * For cards with ONE action: a card with several takes exact literals only.
 */
export function isPlainYes(text: string): boolean {
  let rest = text.replace(/^\[Grupo:.*?\]\n?/i, "");
  if (/[?¿]/.test(rest)) return false;
  rest = rest.replace(YES_SYMBOLS_RE, " ").trim();
  if (YES_CONDITION_RE.test(rest) || YES_PAIR_RE.test(rest)) return false;
  for (;;) {
    rest = rest.replace(/^[\s.,!?]+/, "");
    if (rest === "") return true;
    const next = rest.replace(CONFIRM_PATTERNS, "").replace(YES_FILLER_RE, "");
    if (next === rest) return false;
    rest = next;
  }
}

/**
 * The transcript of a voice message that has no caption (the adapters put it
 * under an `[Audio…]` header line); null for any other message.
 */
export function voiceTranscript(text: string): string | null {
  const spoken = text
    .replace(/^\[Grupo:.*?\]\n?/i, "")
    .match(/^\s*\[Audio\b[^\]\n]*\]\s*(?:Transcripción:\s*)?¡?([\s\S]*)$/i)?.[1]
    .trim();
  return spoken ? spoken : null;
}
