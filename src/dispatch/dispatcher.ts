/**
 * Task dispatcher.
 *
 * Manages the full task lifecycle: creation, classification, runner routing,
 * concurrency control, and status updates. All state is persisted to SQLite.
 */

import { createHash, randomUUID } from "crypto";
import { getDatabase } from "../db/index.js";
import { getEventBus } from "../lib/event-bus.js";
import { classify } from "./classifier.js";
import { getConfig } from "../config.js";
import { checkoutTask } from "./checkout.js";
import {
  isAnyWindowExceeded,
  getThreeWindowStatus,
  recordCost,
} from "../budget/service.js";
import { taskStarted, taskCompleted } from "../observability/prometheus.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { terminationFromTaskStatus } from "../runners/termination.js";
import type {
  AgentType,
  RunnerInput,
  Runner,
  RunnerOutput,
} from "../runners/types.js";
import { createLogger } from "../lib/logger.js";
import { stripCacheMarker } from "../messaging/cache-marker.js";
import { getRouter } from "../messaging/index.js";
import { SONNET_MODEL_ID } from "../inference/claude-sdk.js";
import { ritualContext } from "../tools/flailing-guard.js";
import {
  enterRunToolContext,
  outsideRunToolContext,
  type RunOrigin,
} from "../tools/rule-of-two.js";
import {
  TaskExecutionContext,
  currentExecutionContext,
  runWithExecutionContext,
} from "../inference/execution-context.js";
import { getMemoryService } from "../memory/index.js";
import type { MemoryBank } from "../memory/types.js";
import { errMsg } from "../lib/err-msg.js";
import {
  redactCredentials,
  redactCredentialsForPersist,
  stringifyRedacted,
} from "../api/mcp-server/redact.js";
import { extractDeliverableText } from "../lib/deliverable.js";
import { storeReplacer, withholdForStore } from "../lib/v8-4/store-withhold.js";
import {
  declareGates,
  freezeGates,
  gatesMode,
  listGates,
  renderGatesBlock,
  type GateSource,
  type GateSpec,
} from "../lib/v8-4/gates.js";
import {
  appendToDeliverable,
  applyCompletionLedger,
  type CompletionLedgerOutcome,
} from "../lib/v8-4/consumer.js";
import { isReadbackRow, isUnreadReadback } from "../lib/v8-4/readback.js";
import { REPORT_PERSIST_PREFIX } from "../lib/v8-4/ledger-lines.js";
import { upsertFile } from "../db/jarvis-fs.js";
import { deriveTopicSlug } from "../memory/auto-persist.js";
import { scrubSecrets } from "../lib/secret-refs.js";
import { nowMexIsoDate } from "../lib/timezone.js";
import { takeToolEvidence } from "../lib/v8-4/numbers.js";
import { cleanConcernDetail, noteConcernDetail } from "../db/task-outcomes.js";
import {
  recordCompletionFacts,
  recordTaskBuild,
} from "../db/task-completion-facts.js";
import { runningBuild } from "../lib/build-info.js";
import { classifyConcernReason } from "../intelligence/concern-reason.js";
import { attributeNewTask } from "../projects/attribution.js";
import { noteWriteFailure } from "../observability/failure-counters.js";

// Per-window soft-cap warn timestamps. Rate-limits the warn log so an
// operator over budget for the rest of the month doesn't get 60+ warn
// lines/hour burying other warnings in journalctl. One warn per window
// per WARN_INTERVAL_MS, separately tracked for hourly/daily/monthly.
const SOFT_CAP_WARN_INTERVAL_MS = 60_000;
const lastSoftCapWarnAt: Record<string, number> = {};

const log = createLogger("dispatch");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TaskSubmission {
  title: string;
  description: string;
  priority?: "critical" | "high" | "medium" | "low";
  agentType?: string;
  tags?: string[];
  tools?: string[];
  input?: unknown;
  /**
   * Full, UNTRUNCATED user text for runner-classification of messaging tasks.
   * `title` is truncated to 60 chars for display and a mid-word cut can forge a
   * coding signal ("precio"→"pr") that misroutes a chat into the nanoclaw sandbox
   * (2026-07-06). Chat callers set this to the raw inbound message; the classifier
   * detects on it instead of the truncated title. See ClassificationInput.
   * Dynamic schedules set it to their own prompt (explicit agentType, so the
   * classifier ignores it); the fast runner's DENUE guard reads it.
   */
  detectionText?: string;
  parentTaskId?: string;
  spawnType?: "root" | "subtask" | "user-background";
  /** Prior conversation turns for thread continuity (chat tasks). */
  conversationHistory?: import("../runners/types.js").ConversationTurn[];
  /** Tools that MUST appear in toolCalls for the task to be considered successful. */
  requiredTools?: string[];
  /** Streaming callback — receives text chunks as the LLM generates them. */
  onTextChunk?: (text: string) => void;
  /** Abort controller for task cancellation (v6.2 S2). Caller creates and retains it. */
  abortController?: AbortController;
  /** Whether the task has an interactive user who can confirm high-risk actions.
   *  Defaults to true. Scheduled tasks, rituals set this to false. */
  interactive?: boolean;
  /** `/loop` (operator-instructed): the runner lifts the turn cap + SDK
   *  wall-clock; the "loop" tag exempts the stuck-task kill. */
  unlimited?: boolean;
  /**
   * Request from an external agent (jarvis-pull) or a router non-owner chat
   * turn. The fast runner filters its KB rows through the external KB
   * policy; NO JME recall, NO operator user-facts/essentials; tool rounds
   * capped at maxRounds.
   */
  external?: { maxRounds: number };
  /** @internal Set by dispatcher on auto-retry to prevent infinite retry loops. */
  _isRequiredToolRetry?: boolean;
  /**
   * @internal Router only: the router tracks this task's reply in
   * `pendingReplies`, so a confirmation question the run ends with is stored
   * and the operator's answer handled. Never persisted — a reaction retry or
   * a required-tool retry is a new task the router does not track.
   */
  replyTracked?: boolean;
  /**
   * @internal Set on a retry submission: the value stored in the new
   * task's `retry_count` column. Passed by the required-tool retry in
   * `dispatchWithSlot` and by `attemptSubtaskRetry` in
   * src/runners/swarm-runner.ts. Defaults to 0 for fresh submissions.
   */
  retryCount?: number;
  /**
   * Ritual identifier (e.g. "evolution-log", "morning-briefing"). Set by the
   * scheduler for scheduled-ritual tasks. When present, dispatchWithSlot
   * wraps `runner.execute()` in `ritualContext.run({ ritualId })` so the
   * flailing-guard short-circuits across the runner's tool-call loop. Any
   * sub-task spawned by this runner inherits the exemption via ALS — see
   * the head comment in flailing-guard.ts for the rationale. See P1+P2 in
   * the 2026-05-24 /diagnose run: ritual SELECT/curl chains were tripping
   * FLAILING strikes and steering Jarvis to write "API unreachable" in
   * EVOLUTION-LOG.md even when the API was healthy.
   */
  ritualId?: string;
  /**
   * V8.3 seam origin (2026-08-17): the conversation thread key of the operator
   * turn this run answers (router chat submit / user-background spawn). When
   * set, every gated tool executed inside the run is ledgered as
   * `source:"operator"` on this thread instead of the `"background"` literal;
   * absent = inherit the parent run's origin or default to background.
   */
  threadId?: string;
  /**
   * Deterministic output persistence for rituals (skill-evolution /diagnose,
   * 2026-06-28). When set, the dispatcher stores the runner's report text to
   * memory in CODE on completion — instead of relying on the agent to call
   * `memory_store` itself. The old skill-evolution ritual gated success on a
   * final discretionary `memory_store` call the model skipped ~100% of the
   * time on Sonnet (0/10), failing the ritual for 9 straight days. Persisting
   * here removes the dependency on the agent's tool choice. Stores on a normal
   * completion whether the reflector judged it success or failure; never blocks
   * completion. NOTE: the required-tools-missing early returns short-circuit
   * before this point, so a submission that sets BOTH `requiredTools` and
   * `persistResult` would not persist on that specific failure — fine for
   * rituals (they set `tools`, not `requiredTools`).
   */
  persistResult?: { bank: MemoryBank; tags: string[] };
  /**
   * V8.4 completion ledger (2026-08-16): acceptance gates declared BEFORE the
   * work. Persisted to `task_gates` at submit, frozen at run start, rendered
   * into the runner's task description, and evaluated by the harness at
   * completion (`lib/v8-4/consumer.ts`) — the model never writes the ledger.
   * `gatesSource` defaults to "submission"; rituals pass "ritual".
   */
  gates?: GateSpec[];
  gatesSource?: GateSource;
  /**
   * S6 WS2: a project the submitter names for this task — the chat detector
   * (`projectSource: "chat"`), the chat turn's single record-derived scope
   * group (`"classifier"`, ruling 3t) or the jarvis-pull seam (`"inbound"`,
   * no producer yet). One input of `resolveProjectAttribution`
   * (`projects/attribution.ts`); `tasks.project_slug`/`project_source` are
   * set once, at the insert.
   */
  projectSlug?: string;
  projectSource?: "inbound" | "chat" | "classifier";
}

export interface TaskRow {
  id: number;
  task_id: string;
  parent_task_id: string | null;
  spawn_type: string;
  title: string;
  description: string;
  priority: string;
  status: string;
  agent_type: string | null;
  classification: string | null;
  assigned_to: string | null;
  input: string | null;
  output: string | null;
  error: string | null;
  progress: number;
  metadata: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  completed_at: string | null;
  retry_count: number;
}

interface RunRow {
  id: number;
  run_id: string;
  task_id: string;
  agent_type: string;
  status: string;
  phase: string | null;
  trace: string | null;
  goal_graph: string | null;
  input: string;
  output: string | null;
  error: string | null;
  token_usage: string | null;
  duration_ms: number | null;
  container_id: string | null;
  created_at: string;
  completed_at: string | null;
}

// ---------------------------------------------------------------------------
// Runner registry
// ---------------------------------------------------------------------------

const runners = new Map<AgentType, Runner>();

/** Register a runner implementation. Called at startup by each runner module. */
export function registerRunner(runner: Runner): void {
  runners.set(runner.type, runner);
}

// ---------------------------------------------------------------------------
// Concurrency control
// ---------------------------------------------------------------------------

let activeContainers = 0;
let maxContainers = 5;

export function setMaxContainers(max: number): void {
  maxContainers = max;
}

function acquireContainerSlot(): boolean {
  if (activeContainers >= maxContainers) return false;
  activeContainers++;
  return true;
}

function releaseContainerSlot(): void {
  if (activeContainers > 0) activeContainers--;
  drainContainerQueue();
}

/** Returns true if the runner type requires a container slot. */
function needsContainer(agentType: AgentType): boolean {
  if (agentType === "nanoclaw") return true;
  if (agentType === "heavy") return getConfig().heavyRunnerContainerized;
  return false;
}

// ---------------------------------------------------------------------------
// Container queue — retries queued tasks when a slot frees up
// ---------------------------------------------------------------------------

interface QueuedContainerTask {
  taskId: string;
  agentType: AgentType;
  submission: TaskSubmission;
  gateContext: TaskExecutionContext;
}

const containerQueue: QueuedContainerTask[] = [];

/**
 * Abort controllers of tasks currently executing in a runner, keyed by
 * taskId. `cancelTask()` used to flip the DB rows only — the runner kept
 * running (and billing) and a container task kept its slot until it exited
 * on its own (reliability audit R4).
 */
const activeAborts = new Map<string, AbortController>();

/**
 * Tasks with a run in flight whose cancel `cancelWithCause()` has announced on
 * the bus. The run's cancelled close announces only when its task is not here,
 * so a cancel is announced exactly once whichever way it arrived. An entry
 * lives exactly as long as the task's `activeAborts` entry.
 */
const announcedCancels = new Set<string>();

/** Runs that the hung-run check has ended; their late result is closed quietly. */
const endedRuns = new Set<string>();

/** @internal Test seam only: how many runs hold a registered abort controller. */
export function _activeAbortCountForTests(): number {
  return activeAborts.size;
}

/** @internal Test seam only: how many announced-cancel records are held. */
export function _announcedCancelCountForTests(): number {
  return announcedCancels.size;
}

/** @internal Test seam only: how many ended-run records are held. */
export function _endedRunCountForTests(): number {
  return endedRuns.size;
}

/**
 * V8.3 seam origin for a submission: `operator` iff the submitter named the
 * operator thread it answers (`threadId`); otherwise `undefined` so
 * `enterRunToolContext` inherits the parent run's origin (nested dispatch)
 * or falls back to background.
 */
function runOriginOf(submission: TaskSubmission): RunOrigin | undefined {
  return submission.threadId
    ? { source: "operator", threadId: submission.threadId }
    : undefined;
}

/**
 * Confirmation-gate facts for one run (audit 2026-09-30 C2/W3). Computed at
 * SUBMIT time — inside the submitting run's context, before a container-queue
 * drain drops it — and entered around every `runner.execute`, so the gate on
 * any SDK path (heavy, swarm, Prometheus) knows them:
 * - interactive: the submission's, else the submitting run's (a child of a
 *   scheduled run has no one to ask either), else true.
 * - routerRoot: the router tracks this task's reply (`replyTracked` on an
 *   operator-thread root). Never a sub-task or a retry: an ask there would
 *   land only in that task's run output and be dropped.
 * - chatOrigin: the run answers a chat message (any sender).
 * - unattended: a background agent (spawnType `user-background` or tag
 *   `background-agent`) or any sub-task of one — the operator is not
 *   watching the run.
 * - declaredTools / inheritedDeclaredTools: the run's own `tools`; on a
 *   sub-task of a NON-interactive run, that run's declared list (or its own
 *   inherited one; `[]` when it declared none) — the gate refuses a
 *   high-risk tool / carrier outside it.
 * - originScheduleId: `ritualId`, else the `schedule:<id>` tag, else the
 *   parent's — where a refused sub-task's failure is reported.
 * The context itself never asks (`canAskOperator` false): only a runner that
 * surfaces the pending action (fast) enters one that may.
 */
export function gateContextFor(
  taskId: string,
  submission: TaskSubmission,
): TaskExecutionContext {
  const parent = currentExecutionContext();
  const scheduleTag = submission.tags
    ?.find((t) => t.startsWith("schedule:"))
    ?.slice("schedule:".length);
  return new TaskExecutionContext(
    taskId,
    submission.interactive ?? parent?.interactive ?? true,
    {
      // Operator ruling 2026-10-03: a sub-task of a background run may not
      // reach a high-risk tool / carrier that run did not declare.
      declaredTools: submission.tools,
      // Audit A1: a background run that declared NO list hands its children
      // an EMPTY allow-list (every high-risk tool / carrier undeclared), not
      // "unrestricted". Low-risk tools are unaffected (the gate checks only
      // risky names); an interactive parent or a root run sets no limit.
      // Audit S3: an inherited list is never dropped — a sub-task that set
      // `interactive: true` under a background root still carries the root's
      // list down to its own children.
      inheritedDeclaredTools:
        parent?.inheritedDeclaredTools ??
        (parent && !parent.interactive
          ? (parent.declaredTools ?? [])
          : undefined),
      originScheduleId:
        submission.ritualId ?? scheduleTag ?? parent?.originScheduleId,
      routerRoot:
        submission.replyTracked === true &&
        !!submission.threadId &&
        !submission.parentTaskId &&
        !submission._isRequiredToolRetry &&
        !submission.retryCount,
      chatOrigin:
        !!submission.threadId ||
        !!submission.tags?.includes("messaging") ||
        parent?.chatOrigin === true,
      a2aOrigin:
        !!submission.tags?.includes("a2a") || parent?.a2aOrigin === true,
      unattended:
        submission.spawnType === "user-background" ||
        !!submission.tags?.includes("background-agent") ||
        parent?.unattended === true,
    },
  );
}

/**
 * The failure text of a background sub-task whose gate refused tools its run
 * did not declare (operator ruling 2026-10-03). Operator-facing (task error,
 * schedule.run_failed alert), not model-facing.
 */
export function undeclaredRunFailure(tools: readonly string[]): string {
  return `Sub-tarea en segundo plano rechazada: usó ${tools.join(", ")}, que el schedule no declaró`;
}

function enqueueContainerTask(
  taskId: string,
  agentType: AgentType,
  submission: TaskSubmission,
  gateContext: TaskExecutionContext,
): void {
  containerQueue.push({ taskId, agentType, submission, gateContext });
  log.info(
    { taskId, queueLength: containerQueue.length },
    "task queued for container slot",
  );
}

function drainContainerQueue(): void {
  while (containerQueue.length > 0) {
    const next = containerQueue[0];
    if (!acquireContainerSlot()) break;
    containerQueue.shift();
    log.info(
      { taskId: next.taskId },
      "dequeued task — container slot acquired",
    );
    // Rule of Two: the drain fires from releaseContainerSlot() inside the
    // FINISHING run's async frame — exit its run-tool context so the dequeued
    // (unrelated) task neither inherits that run's prior nor leaks into it.
    outsideRunToolContext(() =>
      dispatchHoldingSlot(
        next.taskId,
        next.agentType,
        next.submission,
        next.gateContext,
      ),
    ).catch((err) => {
      log.error({ err, taskId: next.taskId }, "queued task failed");
      updateTaskStatus(next.taskId, "failed", undefined, String(err));
    });
  }
}

// ---------------------------------------------------------------------------
// Task operations
// ---------------------------------------------------------------------------

/**
 * Slugs + names of registered projects that are NOT mission-control. Fed to the
 * classifier so a coding task that NAMES a sibling project (e.g. "termina la
 * landing de <project>") routes to a host runner instead of the
 * mission-control-only nanoclaw sandbox — the path-literal `targetsForeignRepo`
 * guard alone misses name references (2026-06-24 landing incident).
 * Cheap (small table), recomputed per submission so newly-registered projects
 * take effect immediately. Length-gated ≥4 to avoid spurious short-slug matches.
 * Never throws — routing must not break on a project-table read.
 */
// TTL cache (2026-07-05 efficiency audit): this fed the classifier's
// foreign-repo guard with a synchronous SELECT on EVERY task-creating message,
// over a ≤30-row table that changes rarely (project add/rename). 30s staleness
// is acceptable — a just-registered project's misroute window is one refresh.
const FOREIGN_PROJECTS_TTL_MS = 30_000;
let foreignProjectsCache: { at: number; names: string[] } | null = null;

function getForeignProjectNames(db: ReturnType<typeof getDatabase>): string[] {
  if (
    foreignProjectsCache &&
    Date.now() - foreignProjectsCache.at < FOREIGN_PROJECTS_TTL_MS
  ) {
    return foreignProjectsCache.names;
  }
  try {
    const rows = db
      .prepare(
        `SELECT slug, name, config FROM projects
         WHERE lower(slug) NOT IN ('mission-control', 'agent-controller', 'jarvis')
           AND lower(COALESCE(status, 'active')) NOT IN ('archived', 'completed')`,
      )
      .all() as Array<{
      slug: string | null;
      name: string | null;
      config: string | null;
    }>;
    const out = new Set<string>();
    for (const r of rows) {
      const slug = r.slug?.trim();
      const name = r.name?.trim();
      if (slug && slug.length >= 4) out.add(slug);
      if (name && name.length >= 4) out.add(name);
      // config.aliases: user-facing shorthand that names the project without
      // its slug/name — e.g. "el Journal W29" targets a project's
      // journal repo but contains neither its slug nor its name. The W29
      // misroute (task cf40a528, 2026-07-18) sailed past this guard into the
      // nanoclaw sandbox on exactly that gap.
      try {
        const aliases = JSON.parse(r.config ?? "{}")?.aliases;
        if (Array.isArray(aliases)) {
          for (const a of aliases) {
            if (typeof a === "string" && a.trim().length >= 4) {
              out.add(a.trim());
            }
          }
        }
      } catch {
        // Malformed config JSON — slug/name coverage still applies.
      }
    }
    foreignProjectsCache = { at: Date.now(), names: [...out] };
    return foreignProjectsCache.names;
  } catch {
    // Don't cache the failure — retry on the next message.
    return [];
  }
}

/** The stored text of a schedule, by its id. */
export const SCHEDULE_TEXT_SQL =
  "SELECT description FROM scheduled_tasks WHERE schedule_id = ?";

/**
 * sha256 hex of the stored text of the schedule named by the first
 * `schedule:<id>` tag (read as src/complaints/query.ts reads it), kept in
 * the task's metadata so the weekly complaints proposals can count the runs
 * made under a schedule's current text. Undefined when there is no such tag
 * or no stored text, and when the read throws (a missing table included;
 * logged as one warning).
 */
function scheduleTextHash(
  db: ReturnType<typeof getDatabase>,
  tags: string[] | undefined,
): string | undefined {
  try {
    const id = tags
      ?.find((t) => t.startsWith("schedule:"))
      ?.slice("schedule:".length);
    if (!id) return undefined;
    const row = db
      .prepare(SCHEDULE_TEXT_SQL)
      .get(id) as { description: unknown } | undefined;
    return typeof row?.description === "string"
      ? createHash("sha256").update(row.description, "utf8").digest("hex")
      : undefined;
  } catch (err) {
    log.warn({ err: errMsg(err) }, "scheduleTextHash: stored text not read");
    return undefined;
  }
}

/**
 * Submit a new task. Classifies it, persists it, and dispatches to the
 * appropriate runner asynchronously.
 */
export async function submitTask(submission: TaskSubmission): Promise<{
  taskId: string;
  agentType: AgentType;
  classification: { score: number; reason: string; explicit: boolean };
}> {
  const db = getDatabase();
  const taskId = randomUUID();

  // v8 S1: strip cache-break marker for persistence + classifier + events.
  // The marker is preserved on `submission.description` for the in-memory
  // `RunnerInput` built in `beginRun`, so the fast-runner chat branch
  // still splits on it. DB / dashboards / mc-ctl / classifier / event
  // listeners see clean text. Retries fetched from DB will lack the marker —
  // they fall back gracefully (whole description treated as stable, no cache
  // benefit on retry, no functional break).
  const cleanDescription = stripCacheMarker(submission.description);

  // Classify
  const classification = classify({
    title: submission.title,
    description: cleanDescription,
    tags: submission.tags,
    priority: submission.priority,
    agentType: submission.agentType,
    // Full untruncated inbound for messaging detection (chat titles are truncated
    // to 60 chars → a mid-word cut can forge a coding signal). See classifier.
    detectionText: submission.detectionText,
    // Sibling projects named (not just path-referenced) keep a coding task off
    // the mission-control-only nanoclaw sandbox. Resolved fresh per submission.
    foreignProjectNames: getForeignProjectNames(db),
    // The requested toolset decides sandbox-capability (swarm children inherit
    // the root's Google Workspace/KB tools — none exist in the sandbox).
    tools: submission.tools,
  });

  // S6 WS2: the project columns are resolved ONCE here, from the same
  // origin schedule the gate context reports, and written only by the INSERT
  // below — a retry is a new row with its own resolution.
  const gateContext = gateContextFor(taskId, submission);
  const project = attributeNewTask(db, {
    originScheduleId: gateContext.originScheduleId,
    parentTaskId: submission.parentTaskId,
    ritualId: submission.ritualId,
    threadId: submission.threadId,
    projectSlug: submission.projectSlug,
    projectSource: submission.projectSource,
  });
  const textHash = scheduleTextHash(db, submission.tags);

  insertTaskRow(
    db,
    taskId,
    submission,
    cleanDescription,
    classification,
    textHash,
    project,
  );
  emitTraceEvent({
    taskId,
    name: "attribution.resolved",
    attrs: { slug: project?.slug ?? null, source: project?.source ?? null },
  });

  declareSubmissionGates(taskId, submission, db);

  // Emit event
  try {
    getEventBus().emitEvent("task.created", {
      task_id: taskId,
      title: submission.title,
      description: cleanDescription,
      priority: submission.priority ?? "medium",
      tags: submission.tags ?? [],
      created_by: "api",
    });
  } catch {
    // Event bus emission should not block task creation
  }

  // Dispatch asynchronously
  dispatchTask(taskId, classification.agentType, submission, gateContext).catch((err) => {
    log.error({ err, taskId }, "failed to dispatch task");
    updateTaskStatus(taskId, "failed", undefined, String(err));
  });

  return {
    taskId,
    agentType: classification.agentType,
    classification: {
      score: classification.score,
      reason: classification.reason,
      explicit: classification.explicit,
    },
  };
}

/** Writes the submitted task's row to the tasks table. */
function insertTaskRow(
  db: ReturnType<typeof getDatabase>,
  taskId: string,
  submission: TaskSubmission,
  cleanDescription: string,
  classification: ReturnType<typeof classify>,
  textHash: string | undefined,
  project: ReturnType<typeof attributeNewTask>,
): void {
  // Insert task. retry_count defaults to 0 for fresh submissions; the
  // required-tool retry in `retryMissingRequiredTools` and `attemptSubtaskRetry` in
  // src/runners/swarm-runner.ts pass a `retryCount` to budget the
  // per-sub-task retry window (queue #231). Title, description and input pass
  // the mailbox-password store rule (store-withhold.ts); the runner still
  // gets the submission as it came.
  db.prepare(
    `
    INSERT INTO tasks (task_id, parent_task_id, spawn_type, title, description, priority, status, agent_type, classification, input, metadata, retry_count, project_slug, project_source)
    VALUES (@taskId, @parentTaskId, @spawnType, @title, @description, @priority, 'queued', @agentType, @classification, @input, @metadata, @retryCount, @projectSlug, @projectSource)
  `,
  ).run({
    taskId,
    parentTaskId: submission.parentTaskId ?? null,
    spawnType: submission.spawnType ?? "root",
    title: withholdForStore(submission.title),
    description: withholdForStore(cleanDescription),
    priority: submission.priority ?? "medium",
    agentType: classification.agentType,
    classification: JSON.stringify(classification),
    input: submission.input
      ? JSON.stringify(submission.input, storeReplacer)
      : null,
    // Persist metadata when ANY of tags/tools/ritualId is set. The earlier
    // `tags ? {tags, tools} : null` shape silently dropped `tools` for
    // submissions that had tools but no tags (e.g. ritual factories like
    // createEvolutionRitual). On retry, the reactions manager couldn't
    // recover the original tool subset because it was never persisted —
    // the retry then went through the classifier with no hints and landed
    // on the wrong runner. ritualId is also persisted so reaction-retried
    // rituals inherit the flailing-guard exemption (yesterday's Fix 1).
    // threadId (V8.3 seam origin, qa W4 2026-08-17) is persisted for the same
    // reason: a reaction-retried operator chat task must keep its `operator`
    // label instead of silently re-ledgering as background.
    metadata:
      submission.tags ||
      submission.tools ||
      submission.ritualId ||
      submission.threadId
        ? JSON.stringify({
            ...(submission.tags && { tags: submission.tags }),
            ...(submission.tools && { tools: submission.tools }),
            ...(submission.ritualId && { ritualId: submission.ritualId }),
            ...(submission.threadId && { threadId: submission.threadId }),
            ...(textHash && { scheduleTextHash: textHash }),
          })
        : null,
    retryCount: submission.retryCount ?? 0,
    projectSlug: project?.slug ?? null,
    projectSource: project?.source ?? null,
  });
}

/** Declares the submission's acceptance gates; a failed declaration leaves the task ungated. */
function declareSubmissionGates(
  taskId: string,
  submission: TaskSubmission,
  db: ReturnType<typeof getDatabase>,
): void {
  // V8.4: the ledger is written before any work happens (rule zero). A
  // malformed gates payload must not lose the task — log and run ungated.
  if (submission.gates?.length) {
    try {
      declareGates(
        taskId,
        submission.gates,
        submission.gatesSource ?? "submission",
        db,
      );
    } catch (err) {
      log.warn(
        { taskId, err: errMsg(err) },
        "gates: declaration failed — task runs ungated",
      );
    }
  }
}

/**
 * Dispatch a task to its runner. Handles concurrency for container-based runners.
 */
async function dispatchTask(
  taskId: string,
  agentType: AgentType,
  submission: TaskSubmission,
  gateContext: TaskExecutionContext,
): Promise<void> {
  const runner = runners.get(agentType);
  if (!runner) {
    updateTaskStatus(
      taskId,
      "failed",
      undefined,
      `No runner registered for type: ${agentType}`,
    );
    return;
  }

  // Budget gate. Soft-cap mode by default (log + emit but don't block);
  // hard-enforce when config.budgetEnforce is true. Either way, requires
  // config.budgetEnabled to fire at all — if disabled, no warn, no block.
  // See P6 from 2026-05-24 /diagnose: operator chose soft-cap so spend
  // is observable without surprising task-blocking.
  const config = getConfig();
  if (config.budgetEnabled && isAnyWindowExceeded()) {
    const windows = getThreeWindowStatus();
    const exceededWindow = windows.hourly.exceeded
      ? {
          name: "hourly",
          spend: windows.hourly.spend,
          limit: windows.hourly.limit,
        }
      : windows.daily.exceeded
        ? {
            name: "daily",
            spend: windows.daily.spend,
            limit: windows.daily.limit,
          }
        : {
            name: "monthly",
            spend: windows.monthly.spend,
            limit: windows.monthly.limit,
          };
    const exceededLabel = `${exceededWindow.name} ($${exceededWindow.spend.toFixed(2)} / $${exceededWindow.limit.toFixed(2)})`;

    if (config.budgetEnforce) {
      log.info(
        { taskId, exceeded: exceededLabel, enforce: true },
        "task blocked: budget exceeded",
      );
      updateTaskStatus(
        taskId,
        "blocked",
        undefined,
        `Budget exceeded: ${exceededWindow.name} limit reached`,
      );
      return;
    }

    // Soft-cap: log warn (rate-limited per window) so the breach is
    // visible in journalctl without burying every other warning when
    // the operator is over budget for the rest of the month. The
    // /health endpoint exposes the live per-window state for dashboards.
    const now = Date.now();
    const lastWarnAt = lastSoftCapWarnAt[exceededWindow.name] ?? 0;
    if (now - lastWarnAt >= SOFT_CAP_WARN_INTERVAL_MS) {
      log.warn(
        {
          taskId,
          exceeded: exceededLabel,
          enforce: false,
        },
        "budget soft-cap exceeded (tracking only, task proceeds)",
      );
      lastSoftCapWarnAt[exceededWindow.name] = now;
    }
    // Fall through to dispatch.
  }

  // Container concurrency check
  if (needsContainer(agentType)) {
    if (!acquireContainerSlot()) {
      enqueueContainerTask(taskId, agentType, submission, gateContext);
      return;
    }
  }

  await dispatchHoldingSlot(taskId, agentType, submission, gateContext);
}

/**
 * Pull the human-readable report text out of a runner's output object for
 * `TaskSubmission.persistResult`. Prefers `finalAnswer` — the agent's actual
 * report (heavy-runner derives it from the goal answers via collectFinalAnswer).
 * `content` is the REFLECTOR's 1-3 sentence meta-summary, NOT what the agent
 * produced, so it is only a last-resort fallback. Falls back across the shapes
 * the router's `extractResultText` reads, then to null when nothing is usable.
 */
export function extractPersistText(output: unknown): string | null {
  // V8.5 Phase 4.2: delegates to the canonical extractor — this used to be
  // a divergent copy with its own preference order (content SECOND, ahead
  // of text), the exact smell that produced the 07-11/07-12 meta-summary
  // deliveries on the router side. One order, one module.
  return extractDeliverableText(output)?.trim() || null;
}

/** Queue 4f (B): a root swarm/heavy deliverable longer than this is saved to the KB. */
export const LONG_ANSWER_PERSIST_MIN_CHARS = 4000;

/** Queue 4f (B) R1 W1: only a delivered success is saved — never a failed / blocked run. */
const REPORT_PERSIST_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "completed_with_concerns",
]);

/**
 * Queue 4f (B): a long root swarm/heavy answer otherwise lives only in the
 * chat reply and `tasks.output` — no tool reads it back. Save it to
 * `workspace/reports/<task-id-8>-<slug>-<YYYY-MM-DD MX>.md` (same task → same
 * path, so a re-run overwrites) and append ONE harness footer line naming the
 * path. Mechanical: no model call. Runs after the completion ledger, so the
 * saved text is what the user receives (inline `(sin verificar)` marks
 * included) and the footer is never numbers-audited; it is not a tool call,
 * so it records no run write and no tool evidence. Non-fatal: on any throw
 * the output passes through unchanged (no footer).
 *
 * Only answers an operator reads (R1 W2): never a ritual (`ritualId`), a
 * scheduled run (`schedule:<id>` tag — the delivery policy's key), or a
 * background agent (spawnType `user-background` / tag `background-agent` —
 * the `unattended` markers of `gateContextFor`). Only `finalAnswer` / `text`
 * count: the reflector's `content` is a meta-summary, not the answer (W1).
 */
function persistLongRootAnswer(
  taskId: string,
  submission: TaskSubmission,
  agentType: AgentType,
  taskStatus: string,
  output: RunnerOutput["output"],
): RunnerOutput["output"] {
  if ((submission.spawnType ?? "root") !== "root") return output;
  if (agentType !== "swarm" && agentType !== "heavy") return output;
  if (!REPORT_PERSIST_STATUSES.has(taskStatus)) return output;
  if (submission.ritualId) return output;
  const tags = submission.tags ?? [];
  if (tags.some((t) => t.startsWith("schedule:"))) return output;
  if (tags.includes("background-agent")) return output;
  if (!output || typeof output !== "object") return output;
  const text = extractDeliverableText(output);
  if (!text || (text !== output.finalAnswer && text !== output.text)) {
    return output;
  }
  if (text.length <= LONG_ANSWER_PERSIST_MIN_CHARS) return output;
  try {
    const safeTitle = redactCredentials(scrubSecrets(submission.title));
    const path = `workspace/reports/${taskId.slice(0, 8)}-${deriveTopicSlug(safeTitle)}-${nowMexIsoDate()}.md`;
    upsertFile(
      path,
      safeTitle.slice(0, 120),
      redactCredentials(scrubSecrets(text)),
      ["report", agentType],
      "workspace",
    );
    log.info({ taskId, path, chars: text.length }, "[report-persist] saved");
    return appendToDeliverable(output, `${REPORT_PERSIST_PREFIX} ${path}`);
  } catch (err) {
    log.warn({ taskId, err: errMsg(err) }, "[report-persist] failed");
    return output;
  }
}

/** Task statuses after which a late abort signal no longer cancels the run. */
const TERMINAL_TASK_STATUSES = new Set([
  "completed",
  "completed_with_concerns",
  "failed",
]);

/** Runs a dispatch; gives back its container slot once, however it ends. */
async function dispatchHoldingSlot(
  taskId: string,
  agentType: AgentType,
  submission: TaskSubmission,
  gateContext: TaskExecutionContext,
): Promise<void> {
  let slotHeld = needsContainer(agentType);
  const releaseSlot = (): void => {
    if (!slotHeld) return;
    slotHeld = false;
    releaseContainerSlot();
  };
  try {
    await dispatchWithSlot(
      taskId,
      agentType,
      submission,
      gateContext,
      releaseSlot,
    );
  } finally {
    releaseSlot();
  }
}

/**
 * Execute a task whose container slot, if it needs one, its caller holds.
 * `releaseSlot` gives the slot back early; the caller gives it back when this
 * ends.
 */
async function dispatchWithSlot(
  taskId: string,
  agentType: AgentType,
  submission: TaskSubmission,
  gateContext: TaskExecutionContext,
  releaseSlot: () => void,
): Promise<void> {
  const runner = runners.get(agentType);
  if (!runner) {
    updateTaskStatus(
      taskId,
      "failed",
      undefined,
      `No runner registered for type: ${agentType}`,
    );
    return;
  }

  const db = getDatabase();
  const runId = randomUUID();

  insertRunRow(db, runId, taskId, agentType, submission);

  // Atomic checkout: queued → running (CAS prevents double-dispatch)
  const claimId = `runner:${agentType}:${runId}`;
  const checkout = closeRunIfThrows(db, runId, taskId, () =>
    checkoutTask(taskId, claimId),
  );
  if (!checkout.success) {
    log.info({ taskId, reason: checkout.reason }, "task checkout failed");
    // Roll back the run row we just created
    db.prepare("DELETE FROM runs WHERE run_id = ?").run(runId);
    return;
  }

  // The task is marked running: its completion-facts row gets the running
  // build NOW, before anything below can throw or see a cancel, so every way
  // of ending keeps the build it started on. A failed write is counted and
  // never changes what happens to the task.
  const { abortController, input } = closeRunIfThrows(db, runId, taskId, () =>
    beginRun(taskId, agentType, submission, db, runId),
  );
  // The runner that ultimately ANSWERS this task. Starts as the classified type
  // but is re-stamped to "fast" if the nanoclaw→fast misroute fallback below
  // succeeds, so cost + outcome are attributed to the runner that actually ran
  // (not the sandbox that failed). See `runFastFallback` for the rationale.
  let effectiveAgentType: AgentType = agentType;
  const isCancelled = (): boolean =>
    taskIsCancelled(db, taskId, abortController);
  const announceCancelUnlessRecorded = (): void =>
    announceUnrecordedCancel(taskId, abortController);
  const isEnded = (): boolean => endedRuns.has(taskId);
  // Registered on the line before the try whose finally removes it: a throw
  // above must not leave an entry (or a cancel record) behind.
  activeAborts.set(taskId, abortController);
  try {
    const start = Date.now();
    // Ritual tasks: wrap the runner's entire async execution in ritualContext
    // so the flailing-guard short-circuits across all shell_exec calls inside
    // the LLM loop. Non-ritual submissions skip the wrap entirely, preserving
    // the original process-global guard behavior for normal traffic.
    const ritualId = submission.ritualId;
    // Rule of Two (V8.5 Phase 5.2): every runner execution enters a run-tool
    // context so `ToolRegistry.execute` can see which tools THIS run invoked
    // before a gated capability fires (composition demotion in the V8.3
    // pipeline). Same ALS propagation path ritualContext already relies on.
    // V8.3 seam origin (2026-08-17): an operator-initiated submission labels
    // the run (and its nested dispatches) `operator` on its thread; anything
    // else inherits the parent's origin or defaults to background.
    const runOrigin = runOriginOf(submission);
    // Confirmation gate (audit 2026-09-30 C2): every runner runs inside its
    // task's gate context, so an SDK tool call anywhere in it is gated.
    let result = await runWithExecutionContext(gateContext, () =>
      enterRunToolContext(
        taskId,
        () =>
          ritualId
            ? ritualContext.run({ ritualId }, () => runner.execute(input))
            : runner.execute(input),
        runOrigin,
        abortController.signal,
      ),
    );

    // effectiveAgentType is read when the close runs, not when it is made.
    const closeCancelled = (out: RunnerOutput, spendBooked = false): void =>
      closeCancelledRun(
        out,
        spendBooked,
        db,
        runId,
        taskId,
        start,
        agentType,
        effectiveAgentType,
        announceCancelUnlessRecorded,
      );
    const closeEnded = (out: RunnerOutput, spendBooked = false): void =>
      closeEndedRun(
        out,
        spendBooked,
        db,
        runId,
        taskId,
        start,
        agentType,
        effectiveAgentType,
      );

    // After the first runner.
    if (isEnded()) {
      closeEnded(result);
      return;
    }
    if (isCancelled()) {
      closeCancelled(result);
      return;
    }

    // Fast-fallback for a chat that misrouted to the nanoclaw coding sandbox and
    // failed there WITHOUT an error. The sandbox mounts ONLY mission-control, so a
    // plain question — or any non-mc-coding chat that slips classification — has
    // nothing to author and self-assesses failure (success:false, no error). We
    // re-run ONCE on the fast runner IN-PROCESS: the taskId is unchanged, so the
    // router's pending reply still delivers, and `input` (persona + messaging
    // tools + history) is already assembled. The classifier fix (detectionText,
    // 2026-07-06) prevents the truncation misroute at the source; this is the net
    // for any OTHER no-op nanoclaw chat failure. R1: gated on `!result.error` so
    // an ERROR-bearing nanoclaw failure (container crash, real coding error)
    // surfaces honestly instead of being masked by a confident fast non-answer.
    // Loop-free: a single inline fast.execute, gated on agentType==='nanoclaw'.
    // True once `result`'s spend is in the cost ledger (the fallback booked it).
    let resultSpendBooked = false;
    if (
      !result.success &&
      !result.error &&
      agentType === "nanoclaw" &&
      (submission.tags ?? []).includes("messaging")
    ) {
      const fastRunner = runners.get("fast");
      if (fastRunner) {
        let fb: RunnerOutput | undefined;
        ({ fb, result, effectiveAgentType, resultSpendBooked } =
          await runFastFallback({
            fastRunner,
            taskId,
            runId,
            releaseSlot,
            result,
            db,
            gateContext,
            input,
            runOrigin,
            abortController,
            effectiveAgentType,
          }));
        // After the fallback re-run: the row carries the re-run's own usage,
        // or the first attempt's when the re-run threw; the fallback already
        // booked that usage in every case but a re-run that succeeded.
        if (isEnded()) {
          closeEnded(fb ?? result, resultSpendBooked);
          return;
        }
        if (isCancelled()) {
          closeCancelled(fb ?? result, resultSpendBooked);
          return;
        }
      }
    }

    // A run that judged itself unsuccessful states why in `failureNote`; it
    // becomes the error only here, because the fallback above needs it empty.
    if (!result.success && !result.error && result.failureNote) {
      result = { ...result, error: result.failureNote };
    }

    // Operator ruling 2026-10-03 (batch_decompose): a background sub-task
    // whose gate refused a high-risk tool / carrier its run did not declare
    // FAILS — never a quiet success — and the schedule it serves gets the
    // existing schedule.run_failed alert. Decided here, on the runner's
    // result, before the one status mapping and the completion ledger.
    result = applyUndeclaredRefusal(result, gateContext, taskId);

    const durationMs = Date.now() - start;

    // Update run
    writeRunRow(db, runId, result, durationMs);

    // Map runner status to task status
    let taskStatus: string = taskStatusOf(result);

    // Required tool validation: check that critical tools were actually called
    if (submission.requiredTools?.length && result.success) {
      const calledTools = result.toolCalls ?? [];
      const missing = submission.requiredTools.filter(
        (t) => !calledTools.includes(t),
      );
      if (missing.length > 0) {
        // Both branches act outward (a retry task, a warning); a cancelled
        // task gets neither and takes the cancelled close.
        if (isCancelled()) {
          closeCancelled(result);
          return;
        }
        // The runner's own stated reason (2026-09-19: a dead model login read
        // only "Required tools not called" here — the cause sat in the output).
        const why = result.concerns?.[0]
          ? ` — runner: ${redactCredentialsForPersist(result.concerns[0])!
              .replace(/\s+/g, " ")
              .slice(0, 200)}`
          : "";
        if (submission._isRequiredToolRetry) {
          failRequiredToolsAfterRetry({
            taskId,
            missing,
            submission,
            why,
            result,
            runId,
            agentType,
            effectiveAgentType,
            durationMs,
          });
          return;
        }

        retryMissingRequiredTools({
          taskId,
          missing,
          submission,
          why,
          result,
          runId,
          agentType,
          effectiveAgentType,
          durationMs,
        });
        return;
      }
    }

    // V8.4 completion ledger + numbers audit. Runs the declared checks (mode
    // shadow/enforce), may demote completed → completed_with_concerns and
    // append the ledger block / unverified-numbers footer (enforce / flag).
    // Never throws; on any internal failure status + output pass through.
    const ledgerOutcome = await applyCompletionLedger({
      taskId,
      runId,
      agentType: effectiveAgentType,
      tags: submission.tags ?? [],
      taskDescription: stripCacheMarker(submission.description),
      result,
      taskStatus,
    });
    if (ledgerCheckFailed(taskStatus, ledgerOutcome)) {
      result.concernOrigin = { ...result.concernOrigin, check: true };
    }
    taskStatus = ledgerOutcome.taskStatus;
    result.output = persistLongRootAnswer(
      taskId,
      submission,
      effectiveAgentType,
      taskStatus,
      ledgerOutcome.output,
    );

    updateTaskStatus(taskId, taskStatus, result.output, result.error);

    // Deterministic ritual-output persistence (skill-evolution /diagnose,
    // 2026-06-28). Rituals that declare `persistResult` get their report
    // stored to memory HERE, in code — not by the agent voluntarily calling
    // memory_store, which it skipped ~100% of the time on Sonnet. Stores
    // whether the reflector judged success or failure: the analysis report has
    // value even when the score is docked. Never blocks completion. (The
    // required-tools early returns above short-circuit before this — see the
    // persistResult docstring; moot for rituals, which set tools not
    // requiredTools.)
    if (submission.persistResult) {
      try {
        const report = extractPersistText(result.output);
        if (report) {
          await getMemoryService().retain(report, {
            bank: submission.persistResult.bank,
            tags: submission.persistResult.tags,
            async: true,
            trustTier: 3,
            source: "ritual",
          });
        }
      } catch (err) {
        log.warn(
          { taskId, err: errMsg(err) },
          "ritual persistResult: failed to store report",
        );
      }
    }

    // After the post-run awaits (completion ledger, result persistence) and
    // before the cost, the terminal timeline row and the bus event: nothing
    // below awaits, so no cancel can land between this check and the emit.
    if (isEnded()) {
      closeEnded(result, resultSpendBooked);
      return;
    }
    if (isCancelled()) {
      closeCancelled(result, resultSpendBooked);
      return;
    }

    recordRunOutcome({
      result,
      runId,
      taskId,
      agentType,
      effectiveAgentType,
      taskStatus,
      durationMs,
      spendBooked: resultSpendBooked,
    });
  } catch (err) {
    if (!isEnded()) {
      closeThrownRun(
        err,
        isCancelled,
        db,
        runId,
        taskId,
        announceCancelUnlessRecorded,
      );
    } else {
      log.warn(
        { taskId, runId, err: errMsg(err) },
        "ended run threw, nothing more is written",
      );
    }
  } finally {
    activeAborts.delete(taskId);
    announcedCancels.delete(taskId);
    endedRuns.delete(taskId);
    taskCompleted(agentType);
    // V8.4: free the numbers-provenance corpus on every exit path (the
    // consumer already took it on the normal path; this covers early returns
    // and thrown errors so the per-task buffer never outlives its run).
    takeToolEvidence(taskId);
  }
}

/** Writes the run's row, as running, to the runs table. */
function insertRunRow(
  db: ReturnType<typeof getDatabase>,
  runId: string,
  taskId: string,
  agentType: AgentType,
  submission: TaskSubmission,
): void {
  // Create run row
  db.prepare(
    `
    INSERT INTO runs (run_id, task_id, agent_type, status, input)
    VALUES (@runId, @taskId, @agentType, 'running', @input)
  `,
  ).run({
    runId,
    taskId,
    agentType,
    // The full description already lives on tasks.description; copying it
    // here duplicated ~57 MB (audit 2026-09-22). Keep the length only (no
    // marker text). The RunnerInput from `beginRun` still carries it in full.
    input: JSON.stringify({
      title: withholdForStore(submission.title),
      descriptionChars: stripCacheMarker(submission.description).length,
    }),
  });
}

/** Tells whether the task of a running dispatch has been cancelled. */
function taskIsCancelled(
  db: ReturnType<typeof getDatabase>,
  taskId: string,
  abortController: AbortController,
): boolean {
  // Has this task been cancelled? The task row decides: a cancel written
  // there counts whoever wrote it (another process never reaches the
  // signal), and a signal that fires after the row is already completed or
  // failed does not. The signal answers alone while the row is not terminal,
  // or when the row cannot be read: a broken read never fails a good run.
  let status: string | undefined;
  try {
    status = (
      db
        .prepare("SELECT status FROM tasks WHERE task_id = ?")
        .get(taskId) as { status?: string } | undefined
    )?.status;
  } catch (err) {
    log.warn(
      { taskId, err: errMsg(err) },
      "cancel check: task status unreadable, deciding by the abort signal",
    );
    return abortController.signal.aborted;
  }
  if (status === "cancelled") return true;
  return (
    abortController.signal.aborted &&
    !TERMINAL_TASK_STATUSES.has(status ?? "")
  );
}

/** Announces a run's cancel on the bus unless cancelWithCause() already did. */
function announceUnrecordedCancel(
  taskId: string,
  abortController: AbortController,
): void {
  // A cancel is announced on the bus exactly once. cancelWithCause() records
  // the cancels it announced; any other cancel (a row written by another
  // process, or an abort whose caller never got a cancel announced) is
  // announced here by the cancelled close.
  if (announcedCancels.has(taskId)) return;
  try {
    getEventBus().emitEvent(
      "task.cancelled",
      abortController.signal.aborted
        ? {
            task_id: taskId,
            cancelled_by: "signal",
            reason: "Run aborted without a cancel request",
          }
        : {
            task_id: taskId,
            cancelled_by: "db",
            reason: "Cancelled in the task store",
          },
    );
  } catch {
    // best-effort: the cancel is already recorded in the task row
  }
}

/** Closes the run of a cancelled task as cancelled, books its spend and announces the cancel. */
function closeCancelledRun(
  out: RunnerOutput,
  spendBooked: boolean,
  db: ReturnType<typeof getDatabase>,
  runId: string,
  taskId: string,
  start: number,
  agentType: AgentType,
  effectiveAgentType: AgentType,
  announceCancelUnlessRecorded: () => void,
): void {
  // A cancelled task is closed as cancelled, whatever the runner handed back
  // after the abort: never a completed run, never a completed delivery of the
  // partial text, never a failure alarm (task.failed feeds the reaction
  // engine). The cancel entry point already marked the task and announced
  // the cancel. Nothing runs after the point of detection (no fallback
  // re-run, retry or completion ledger); the spend is still booked. Called
  // wherever the answer to isCancelled() can have changed.
  const cancelledMs = Date.now() - start;
  db.prepare(
    `
        UPDATE runs SET
          status = 'cancelled',
          runner_status = NULL,
          output = @output,
          error = @error,
          token_usage = @tokenUsage,
          tool_calls = @toolCalls,
          duration_ms = @durationMs,
          completed_at = datetime('now')
        WHERE run_id = @runId
      `,
  ).run({
    runId,
    output: out.output
      ? stringifyRedacted(out.output, ["pendingConfirmation"])
      : null,
    error: redactCredentialsForPersist(out.error),
    tokenUsage: out.tokenUsage ? JSON.stringify(out.tokenUsage) : null,
    toolCalls: out.toolCalls ? JSON.stringify(out.toolCalls) : "[]",
    durationMs: cancelledMs,
  });
  updateTaskStatus(taskId, "cancelled");
  // spendBooked: this usage was already booked (by the fast fallback, for a
  // first attempt or a failed re-run); the row keeps it, the ledger does not
  // get it twice.
  if (!spendBooked) {
    recordRunCost(out, runId, taskId, agentType, effectiveAgentType);
  }
  // The one terminal timeline row of a cancelled run: counts and enum
  // values only, no runner text.
  emitTraceEvent({
    taskId,
    runId,
    name: "task.cancelled",
    tokensIn: out.tokenUsage?.promptTokens,
    tokensOut: out.tokenUsage?.completionTokens,
    costUsd: out.tokenUsage?.actualCostUsd,
    latencyMs: cancelledMs,
    ...(out.toolCalls?.length && {
      tool: out.toolCalls[out.toolCalls.length - 1],
    }),
    attrs: {
      status: "cancelled",
      termination_reason: "aborted",
      agent_type: effectiveAgentType,
      tool_calls: out.toolCalls?.length ?? 0,
    },
  });
  announceCancelUnlessRecorded();
}

/**
 * Closes the run row of a run the hung-run check ended: the usage the runner reports is kept,
 * the row reads failed, its error and output columns stay as they are, and no event is sent.
 */
function closeEndedRun(
  out: RunnerOutput,
  spendBooked: boolean,
  db: ReturnType<typeof getDatabase>,
  runId: string,
  taskId: string,
  start: number,
  agentType: AgentType,
  effectiveAgentType: AgentType,
): void {
  db.prepare(
    `
      UPDATE runs SET
        status = 'failed',
        token_usage = @tokenUsage,
        tool_calls = @toolCalls,
        duration_ms = @durationMs
      WHERE run_id = @runId
    `,
  ).run({
    runId,
    tokenUsage: out.tokenUsage ? JSON.stringify(out.tokenUsage) : null,
    toolCalls: out.toolCalls ? JSON.stringify(out.toolCalls) : "[]",
    durationMs: Date.now() - start,
  });
  if (!spendBooked) {
    recordRunCost(out, runId, taskId, agentType, effectiveAgentType);
  }
}

/**
 * W1: records the failed nanoclaw attempt's own token spend before `result`
 * is overwritten, so it isn't dropped from the cost ledger. Same phantom-
 * zero guard and cache breakdown as the main cost block (skip
 * aborted/zero-usage rows).
 */
function recordSandboxAttemptCost(
  result: RunnerOutput,
  runId: string,
  taskId: string,
): void {
  if (result.tokenUsage && !isPhantomZeroCostRow(result)) {
    try {
      recordCost({
        runId,
        taskId,
        agentType: "nanoclaw",
        model: result.tokenUsage.actualModel ?? getModelFromTask(taskId),
        promptTokens: result.tokenUsage.promptTokens,
        completionTokens: result.tokenUsage.completionTokens,
        ...(result.tokenUsage.actualCostUsd !== undefined && {
          costUsdOverride: result.tokenUsage.actualCostUsd,
        }),
        ...(result.tokenUsage.cacheReadTokens !== undefined && {
          cacheReadTokens: result.tokenUsage.cacheReadTokens,
        }),
        ...(result.tokenUsage.cacheCreationTokens !== undefined && {
          cacheCreationTokens: result.tokenUsage.cacheCreationTokens,
        }),
      });
    } catch (err) {
      // Cost recording must never block completion
      noteWriteFailure("cost_attempt", err);
    }
  }
}

/** Re-runs a no-op nanoclaw chat once on the fast runner; returns the re-run and the result and agent type the run goes on with. */
async function runFastFallback({
  fastRunner,
  taskId,
  runId,
  releaseSlot,
  result,
  db,
  gateContext,
  input,
  runOrigin,
  abortController,
  effectiveAgentType,
}: {
  fastRunner: Runner;
  taskId: string;
  runId: string;
  releaseSlot: () => void;
  result: RunnerOutput;
  db: ReturnType<typeof getDatabase>;
  gateContext: TaskExecutionContext;
  input: RunnerInput;
  runOrigin: RunOrigin | undefined;
  abortController: AbortController;
  effectiveAgentType: AgentType;
}): Promise<FastFallbackOutcome> {
  log.warn(
    { taskId },
    "nanoclaw chat failed (no-op/scope) — falling back to fast runner",
  );
  emitTraceEvent({
    taskId,
    runId,
    name: "task.fallback",
    attrs: { from: "nanoclaw", to: "fast" },
  });
  // W2: the nanoclaw container already spawned + exited inside the runner;
  // free the scarce container slot before the container-less fast re-run so
  // other queued nanoclaw tasks aren't blocked by the extra round-trip.
  releaseSlot();
  recordSandboxAttemptCost(result, runId, taskId);
  // Restart the stuck-task clock for the fallback attempt: the watchdog
  // fails any running task whose liveness stamp (updated_at, refreshed
  // by task.progress) is older than 15 min, and the
  // dead nanoclaw attempt may have eaten most of that window (task
  // fda02e04: 14 min in the sandbox left the fast fallback 2 minutes
  // before the watchdog killed it mid-work).
  db.prepare(
    "UPDATE tasks SET started_at = datetime('now'), updated_at = datetime('now') WHERE task_id = ? AND status = 'running'",
  ).run(taskId);
  let fb: RunnerOutput | undefined;
  try {
    fb = await runWithExecutionContext(gateContext, () =>
      enterRunToolContext(
        taskId,
        () => fastRunner.execute(input),
        runOrigin,
        abortController.signal,
      ),
    );
    if (fb.success) {
      result = fb;
      // W1: attribute the rescued task to the runner that actually answered.
      // Without this, the outcome tracker books a fast success as a nanoclaw
      // success, and the classifier's outcome signal then nudges future
      // similar chats BACK toward the sandbox — a self-reinforcing misroute.
      effectiveAgentType = "fast";
      db.prepare(
        "UPDATE tasks SET agent_type = 'fast' WHERE task_id = ?",
      ).run(taskId);
    }
  } catch (err) {
    log.error({ err, taskId }, "fast-runner fallback threw");
  }
  return settleFallbackSpend({ fb, result, effectiveAgentType }, runId, taskId);
}

/** The re-run, and the result and agent type the run goes on with; resultSpendBooked: that result's spend is in the cost ledger already. */
type FastFallbackOutcome = {
  fb: RunnerOutput | undefined;
  result: RunnerOutput;
  effectiveAgentType: AgentType;
  resultSpendBooked: boolean;
};

/**
 * Books a fast re-run that returned failed, under the fast agent type, and
 * says whether the result the run goes on with is booked already: it is
 * whenever that result is the sandbox attempt (the re-run failed or threw),
 * which was booked before the re-run. A re-run that threw has no usage to
 * book.
 */
function settleFallbackSpend(
  out: Omit<FastFallbackOutcome, "resultSpendBooked">,
  runId: string,
  taskId: string,
): FastFallbackOutcome {
  if (out.fb && !out.fb.success) {
    recordRunCost(out.fb, runId, taskId, "nanoclaw", "fast");
  }
  return { ...out, resultSpendBooked: !out.fb?.success };
}

/** Fails a required-tools retry that still missed a required tool, with a warning on the bus. */
function failRequiredToolsAfterRetry({
  taskId,
  missing,
  submission,
  why,
  result,
  runId,
  agentType,
  effectiveAgentType,
  durationMs,
}: {
  taskId: string;
  missing: string[];
  submission: TaskSubmission;
  why: string;
  result: RunnerOutput;
  runId: string;
  agentType: AgentType;
  effectiveAgentType: AgentType;
  durationMs: number;
}): void {
  // Retry also failed — alert and give up
  log.error(
    { taskId, missingTools: missing },
    "required tools still missing after retry",
  );
  try {
    getEventBus().emitEvent("notification.warning", {
      title: "Required tools not called",
      message: `Task "${submission.title}" completed without calling: ${missing.join(", ")} (even after retry)${why}`,
      source: "dispatcher",
      context: { taskId, missing },
    });
  } catch {
    /* event emission should not block */
  }
  updateTaskStatus(
    taskId,
    "failed",
    result.output,
    `Required tools not called after retry: ${missing.join(", ")}${why}`,
  );
  recordRunCost(result, runId, taskId, agentType, effectiveAgentType);
  emitTraceEvent({
    taskId,
    runId,
    name: "task.failed",
    latencyMs: durationMs,
    attrs: {
      termination_reason: "required_tools_missing",
      error: `required tools missing after retry: ${missing.join(", ")}`,
    },
  });
}

/** Submits one retry of a run that missed a required tool and fails the original task. */
function retryMissingRequiredTools({
  taskId,
  missing,
  submission,
  why,
  result,
  runId,
  agentType,
  effectiveAgentType,
  durationMs,
}: {
  taskId: string;
  missing: string[];
  submission: TaskSubmission;
  why: string;
  result: RunnerOutput;
  runId: string;
  agentType: AgentType;
  effectiveAgentType: AgentType;
  durationMs: number;
}): void {
  // First attempt — auto-retry once with explicit instruction.
  // The `...submission` spread preserves agentType, tools, ritualId,
  // and every other field automatically — if this block is ever
  // refactored to explicit field forwarding, remember to include
  // ritualId so reaction-retried rituals keep the flailing-guard
  // exemption (commit `ef5b04e`).
  log.warn(
    { taskId, missingTools: missing },
    "required tools missing, auto-retrying once",
  );
  const retrySubmission: TaskSubmission = {
    ...submission,
    description: `${submission.description}\n\nCRITICAL: You MUST call the following tools before completing this task: ${missing.join(", ")}. The previous attempt completed without calling them. Do not skip these tools.`,
    _isRequiredToolRetry: true,
    // queue #231: shared retry budget with swarm-retry-policy. The
    // resubmitted task gets retry_count=1; if swarm-retry-policy then
    // tries to retry this same lineage on a downstream failure, it
    // sees retry_count>=MAX_RETRIES_PER_GOAL(=1) and gives up.
    retryCount: 1,
  };
  submitTask(retrySubmission)
    .then((retry) => {
      // The ritual scheduler registered its completion watch on the
      // ORIGINAL taskId; without re-registering here the retry's
      // output is produced and never broadcast (reliability audit R5).
      if (submission.ritualId) {
        getRouter()?.watchRitualTask(retry.taskId, submission.ritualId);
      }
    })
    .catch((err) => {
      log.error({ err, taskId }, "required-tool retry failed");
    });
  // Mark original as failed with clear reason
  updateTaskStatus(
    taskId,
    "failed",
    result.output,
    `Required tools not called: ${missing.join(", ")}${why}`,
  );
  recordRunCost(result, runId, taskId, agentType, effectiveAgentType);
  emitTraceEvent({
    taskId,
    runId,
    name: "task.failed",
    latencyMs: durationMs,
    attrs: {
      termination_reason: "required_tools_missing",
      error: `required tools missing (auto-retrying): ${missing.join(", ")}`,
    },
  });
}

/** Prepares a run and marks it started; returns its abort controller and runner input. */
function beginRun(
  taskId: string,
  agentType: AgentType,
  submission: TaskSubmission,
  db: ReturnType<typeof getDatabase>,
  runId: string,
): { abortController: AbortController; input: RunnerInput } {
  try {
    recordTaskBuild(taskId, runningBuild());
  } catch (err) {
    noteWriteFailure("completion_facts", err);
  }

  const abortController = submission.abortController ?? new AbortController();

  const input: RunnerInput = {
    taskId,
    runId,
    title: submission.title,
    description: submission.description,
    tools: submission.tools,
    input: submission.input,
    parentTaskId: submission.parentTaskId,
    modelTier: getModelTierFromTask(taskId),
    conversationHistory: submission.conversationHistory,
    detectionText: submission.detectionText,
    onTextChunk: submission.onTextChunk,
    signal: abortController.signal,
    interactive: submission.interactive,
    unlimited: submission.unlimited,
    external: submission.external,
  };

  // V8.4: freeze the ledger (gates declared so far are the fixed contract for
  // this run) and show it to the runner. Only tasks WITH gates see the block —
  // ungated traffic's prompt is byte-for-byte unchanged.
  const gateRows = listGates(taskId, db);
  if (gateRows.length > 0) {
    freezeGates(taskId, db);
    input.description = `${input.description}${renderGatesBlock(gateRows)}`;
  }

  taskStarted(agentType);
  // V8.5 Phase 6: forensic timeline start. Best-effort by contract.
  emitTraceEvent({
    taskId,
    runId,
    name: "task.started",
    attrs: {
      agent_type: agentType,
      title: redactCredentialsForPersist(submission.title)!.slice(0, 120),
      ...(input.modelTier && { tier: input.modelTier }),
    },
  });
  return { abortController, input };
}

/** Fails the result when the run's gate refused a tool the run did not declare. */
function applyUndeclaredRefusal(
  result: RunnerOutput,
  gateContext: TaskExecutionContext,
  taskId: string,
): RunnerOutput {
  const undeclared = [...new Set(gateContext.undeclaredRefusalSink)];
  if (undeclared.length > 0) {
    const refusal = undeclaredRunFailure(undeclared);
    result = {
      ...result,
      success: false,
      status: undefined,
      error: result.error ? `${refusal} — ${result.error}` : refusal,
    };
    log.warn(
      { taskId, tools: undeclared, schedule: gateContext.originScheduleId },
      "background sub-task failed: undeclared high-risk tool refused",
    );
    const scheduleId = gateContext.originScheduleId;
    if (scheduleId) {
      import("../rituals/scheduler.js")
        .then(({ recordRitualFailure }) =>
          recordRitualFailure(scheduleId, refusal, "execute"),
        )
        .catch((err) =>
          log.error(
            { taskId, err: errMsg(err) },
            "undeclared-tool failure not recorded as a schedule failure",
          ),
        );
    }
  }
  return result;
}

/** Writes the finished run's outcome to its runs row. */
function writeRunRow(
  db: ReturnType<typeof getDatabase>,
  runId: string,
  result: RunnerOutput,
  durationMs: number,
): void {
  db.prepare(
    `
      UPDATE runs SET
        status = @status,
        runner_status = @runnerStatus,
        output = @output,
        error = @error,
        token_usage = @tokenUsage,
        goal_graph = @goalGraph,
        trace = @trace,
        tool_calls = @toolCalls,
        duration_ms = @durationMs,
        completed_at = datetime('now')
      WHERE run_id = @runId
    `,
  ).run({
    runId,
    status: result.success ? "completed" : "failed",
    runnerStatus: result.status ?? null,
    // Credential-redacted: output, error, trace. Raw by design:
    // output.pendingConfirmation (router executes its args on "sí"; the
    // hash-bound copy is tool_approvals.args_json), goal_graph (resume
    // input; the mailbox-password store rule only), token_usage (numbers).
    output: result.output
      ? stringifyRedacted(result.output, ["pendingConfirmation"])
      : null,
    error: redactCredentialsForPersist(result.error),
    tokenUsage: result.tokenUsage ? JSON.stringify(result.tokenUsage) : null,
    goalGraph: result.goalGraph
      ? JSON.stringify(result.goalGraph, storeReplacer)
      : null,
    trace: result.trace ? stringifyRedacted(result.trace) : null,
    // queue #231: persist bare tool names for the swarm-retry classifier.
    // Defensive JSON-encode of an empty array if toolCalls is missing —
    // null distinguishes "no run completed" from "ran but called no tools".
    toolCalls: result.toolCalls ? JSON.stringify(result.toolCalls) : "[]",
    durationMs,
  });
}

/** Maps the runner's result to the task status. */
function taskStatusOf(result: RunnerOutput): string {
  let taskStatus: string;
  if (result.success) {
    taskStatus =
      result.status === "DONE_WITH_CONCERNS"
        ? "completed_with_concerns"
        : "completed";
  } else {
    if (result.status === "NEEDS_CONTEXT") taskStatus = "needs_context";
    else if (result.status === "BLOCKED") taskStatus = "blocked";
    else taskStatus = "failed";
  }
  return taskStatus;
}

/** Whether the ledger demoted the run, or one of its checks failed on a run that carried concerns already (it demotes only `completed`). */
function ledgerCheckFailed(
  statusBefore: string,
  { taskStatus, gates }: CompletionLedgerOutcome,
): boolean {
  if (taskStatus !== statusBefore) return true;
  return !!gates?.rows.some((r) =>
    r.state === "failed"
      ? isReadbackRow(r) || gatesMode() === "enforce"
      : isUnreadReadback(r),
  );
}

/**
 * Terminal trace attrs: on a with-concerns ending, where the flag came from as
 * three independent facts (absent on every other ending); on it and on a
 * needs-context or blocked ending, the reason the model itself wrote. Kept
 * here, not in concern_detail: the complaints digest reads that column.
 * Control characters and lone surrogates (six characters each in JSON) become
 * spaces: the 500-character reason then takes at most 1,002 of the 2,000
 * (ATTRS_MAX_CHARS) past which the trace helper drops every attr, facts too.
 */
function concernAttrs(taskStatus: string, result: RunnerOutput) {
  const flagged = taskStatus === "completed_with_concerns";
  const origin = result.concernOrigin;
  const reason =
    flagged || taskStatus === "needs_context" || taskStatus === "blocked"
      ? cleanConcernDetail(result.modelReason)
          ?.replace(/[\p{Cc}\p{Cs}]/gu, " ")
          .trim()
      : null;
  return {
    ...(flagged && {
      concern_model: origin?.model === true,
      concern_check: origin?.check === true,
      concern_forced: origin?.forced === true,
    }),
    ...(reason && { model_reason: reason }),
  };
}

/** Records a finished run's cost, terminal trace, concern and completion facts, then emits its bus event. */
function recordRunOutcome({
  result,
  runId,
  taskId,
  agentType,
  effectiveAgentType,
  taskStatus,
  durationMs,
  spendBooked,
}: {
  result: RunnerOutput;
  runId: string;
  taskId: string;
  agentType: AgentType;
  effectiveAgentType: AgentType;
  taskStatus: string;
  durationMs: number;
  /** The result's spend is in the cost ledger already (the fast fallback booked it). */
  spendBooked: boolean;
}): void {
  if (!spendBooked) {
    recordRunCost(result, runId, taskId, agentType, effectiveAgentType);
  }

  // V8.5 Phase 6: terminal trace event. For a failed task the last
  // tool.called row before this one names the terminal round/tool; here we
  // carry the aggregate (tokens, cost, wall-clock) and the mapped status.
  emitTraceEvent({
    taskId,
    runId,
    name: result.success ? "task.completed" : "task.failed",
    tokensIn: result.tokenUsage?.promptTokens,
    tokensOut: result.tokenUsage?.completionTokens,
    costUsd: result.tokenUsage?.actualCostUsd,
    latencyMs: durationMs,
    ...(result.toolCalls?.length && {
      tool: result.toolCalls[result.toolCalls.length - 1],
    }),
    attrs: {
      status: taskStatus,
      termination_reason:
        result.terminationReason ??
        terminationFromTaskStatus(taskStatus, result.success),
      agent_type: effectiveAgentType,
      tool_calls: result.toolCalls?.length ?? 0,
      // V8.1 gate (ruling 2026-10-06): the reason CODE only, from the same
      // classifier trackTaskOutcome uses — scheduled tasks get no outcome
      // row, so this is their only persisted reason. Never free text.
      concern_reason: classifyConcernReason(
        taskStatus,
        result.output == null
          ? null
          : typeof result.output === "string"
            ? result.output
            : JSON.stringify(result.output),
        result.error ?? null,
      ),
      ...concernAttrs(taskStatus, result),
      // Redact BEFORE the cut: a fixed-length key rule misses a split key.
      ...(result.error && {
        error: redactCredentialsForPersist(result.error)!.slice(0, 300),
      }),
    },
  });

  // The first runner concern for task_outcomes.concern_detail — storage
  // only; trackTaskOutcome takes it (see noteConcernDetail). Noted BEFORE
  // the emit: the tracker runs inside the task.completed handler.
  try {
    noteConcernDetail(
      taskId,
      result.success ? (result.concerns?.[0] ?? null) : null,
    );
  } catch {
    // Storage only — must never change the task's outcome
  }

  // The same concern, at rest for every kind of task that ends on this path
  // (the note above is only taken for tasks the tracker records), added to
  // the row written when the task was marked running (its build stays as
  // written then). Written BEFORE the emit so a handler in the same tick
  // sees it; a failed write is counted and never changes the outcome or
  // skips the event.
  try {
    recordCompletionFacts(taskId, {
      build: runningBuild(),
      concernDetail: result.success ? (result.concerns?.[0] ?? null) : null,
    });
  } catch (err) {
    noteWriteFailure("completion_facts", err);
  }

  emitRunEndEvent(result, taskId, effectiveAgentType, durationMs);
}

/** Emits a finished run's task.completed or task.failed event on the bus. */
function emitRunEndEvent(
  result: RunnerOutput,
  taskId: string,
  effectiveAgentType: AgentType,
  durationMs: number,
): void {
  // Emit completion event
  try {
    if (result.success) {
      getEventBus().emitEvent("task.completed", {
        task_id: taskId,
        agent_id: effectiveAgentType,
        result: result.output,
        duration_ms: durationMs,
      });
    } else {
      getEventBus().emitEvent("task.failed", {
        task_id: taskId,
        agent_id: effectiveAgentType,
        error: result.error ?? "Unknown error",
        recoverable: false,
        attempts: 1,
        // Failed runners often still produced text — NEEDS_CONTEXT/BLOCKED
        // carry the clarifying question / blocker description, and heavy
        // graded-down failures carry the partial report — so the router
        // can deliver it instead of the generic failure message.
        result: result.output,
      });
    }
  } catch {
    // Event emission should not block
  }
}

/** Closes a run that threw, as cancelled or failed. */
function closeThrownRun(
  err: unknown,
  isCancelled: () => boolean,
  db: ReturnType<typeof getDatabase>,
  runId: string,
  taskId: string,
  announceCancelUnlessRecorded: () => void,
): void {
  const errorMsg = errMsg(err);
  const cancelled = isCancelled();
  db.prepare(
    `
      UPDATE runs SET status = @status, error = @error, completed_at = datetime('now')
      WHERE run_id = @runId
    `,
  ).run({
    runId,
    // A run whose task was cancelled closes as cancelled, thrown or not.
    status: cancelled ? "cancelled" : "failed",
    error: redactCredentialsForPersist(errorMsg),
  });

  updateTaskStatus(
    taskId,
    cancelled ? "cancelled" : "failed",
    undefined,
    errorMsg,
  );
  emitTraceEvent(
    cancelled
      ? {
          taskId,
          runId,
          name: "task.cancelled",
          attrs: {
            status: "cancelled",
            termination_reason: "aborted",
            thrown: true,
          },
        }
      : {
          taskId,
          runId,
          name: "task.failed",
          attrs: {
            termination_reason: "error",
            error: redactCredentialsForPersist(errorMsg)!.slice(0, 300),
            thrown: true,
          },
        },
  );
  if (cancelled) announceCancelUnlessRecorded();
}

/**
 * Runs one step between the run-row insert and the guarded section. If the
 * step throws, the run row (while still running) is closed as failed with the
 * timeline row of a thrown run, and the error goes on to the caller, which
 * marks the task failed.
 */
function closeRunIfThrows<T>(
  db: ReturnType<typeof getDatabase>,
  runId: string,
  taskId: string,
  step: () => T,
): T {
  try {
    return step();
  } catch (err) {
    const errorMsg = errMsg(err);
    try {
      db.prepare(
        `UPDATE runs SET status = 'failed', error = ?, completed_at = datetime('now') WHERE run_id = ? AND status = 'running'`,
      ).run(redactCredentialsForPersist(errorMsg), runId);
    } catch (closeErr) {
      log.warn(
        { taskId, runId, err: errMsg(closeErr) },
        "run row not closed after a throw before the run",
      );
    }
    emitTraceEvent({
      taskId,
      runId,
      name: "task.failed",
      attrs: {
        termination_reason: "error",
        error: redactCredentialsForPersist(errorMsg)!.slice(0, 300),
        thrown: true,
      },
    });
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Model tier helper
// ---------------------------------------------------------------------------

/** Extract modelTier from the task's persisted classification JSON. */
function getModelTierFromTask(taskId: string): string | undefined {
  const task = getTask(taskId);
  if (!task?.classification) return undefined;
  try {
    const parsed = JSON.parse(task.classification);
    return parsed.modelTier;
  } catch {
    return undefined;
  }
}

/**
 * Book one attempt's token spend in the cost ledger. Called once per booked
 * attempt on every path that ends a run after the runner returned (including
 * the required-tools early returns, whose retry is a separate task with its
 * own run): `runFastFallback` books the sandbox attempt itself, directly,
 * and books through this function a fast re-run after it that failed; the
 * end of the run skips this call when the result it goes on with was booked
 * there already.
 */
function recordRunCost(
  result: RunnerOutput,
  runId: string,
  taskId: string,
  agentType: AgentType,
  effectiveAgentType: AgentType,
): void {
  // Record cost in ledger (if budget feature is available and we have token
  // data). Phantom-zero guard (open since 2026-05-23): an aborted/timed-out
  // SDK query that streamed no assistant turn yields all-zero usage with no
  // authoritative cost; recording it writes a $0.00 / tokens=0 row that
  // pollutes cost accounting. Skip it — but preserve legitimate $0 rows from
  // real no-op tasks (success=true). See isPhantomZeroCostRow.
  if (result.tokenUsage && isPhantomZeroCostRow(result)) {
    log.info(
      { taskId, runId, agentType, status: result.status ?? null },
      "cost-ledger: skipping phantom zero-cost row (aborted run, zero usage)",
    );
  } else if (result.tokenUsage) {
    try {
      // Prefer the model ID the inference layer actually invoked over the
      // config-derived label — under claude-sdk, cfg.inferencePrimaryModel
      // is an unused/stale string and would mislabel every row.
      const model = result.tokenUsage.actualModel ?? getModelFromTask(taskId);
      recordCost({
        runId,
        taskId,
        // effectiveAgentType so a nanoclaw→fast rescue books its cost as "fast"
        // (the failed nanoclaw attempt's cost was already recorded separately).
        agentType: effectiveAgentType,
        model,
        promptTokens: result.tokenUsage.promptTokens,
        completionTokens: result.tokenUsage.completionTokens,
        // Prefer provider-reported cost. The Anthropic SDK reports $0 under
        // Max auth (accurate) where calculateCost() would overstate using a
        // generic API rate card. Falls back to the pricing-table compute
        // when actualCostUsd is undefined (openai path, older callers).
        ...(result.tokenUsage.actualCostUsd !== undefined && {
          costUsdOverride: result.tokenUsage.actualCostUsd,
        }),
        // v8 S4: persist cache breakdown for cache-hit ratio observability.
        // claude-sdk path sets these; openai/qwen path leaves undefined and
        // the ledger defaults to 0.
        ...(result.tokenUsage.cacheReadTokens !== undefined && {
          cacheReadTokens: result.tokenUsage.cacheReadTokens,
        }),
        ...(result.tokenUsage.cacheCreationTokens !== undefined && {
          cacheCreationTokens: result.tokenUsage.cacheCreationTokens,
        }),
      });
    } catch (err) {
      // Cost recording should never block task completion
      noteWriteFailure("cost_task", err);
    }
  }
}

/**
 * Extract the inference model name used for a task (for cost tracking).
 *
 * Called only as a fallback — callers prefer `result.tokenUsage.actualModel`
 * when the inference layer reports one. This function handles older paths
 * that don't thread actualModel through.
 *
 * Under `inferencePrimaryProvider='claude-sdk'`, `cfg.inferencePrimaryModel`
 * is typically empty string or a stale qwen-era value (the SDK auths via
 * ~/.claude/.credentials.json and picks its own model). Labeling every SDK
 * row with that stale string mislabels Sonnet traffic as qwen. Returning the
 * canonical Sonnet ID keeps `cost_ledger.model` attribution coherent.
 */
function getModelFromTask(taskId: string): string {
  const cfg = getConfig();
  if (cfg.inferencePrimaryProvider === "claude-sdk") {
    return SONNET_MODEL_ID;
  }
  const tier = getModelTierFromTask(taskId);
  if (tier === "capable" || tier === "standard")
    return cfg.inferencePrimaryModel;
  if (tier === "flash" && cfg.inferenceFallbackModel)
    return cfg.inferenceFallbackModel;
  return cfg.inferencePrimaryModel;
}

/**
 * True when a run's cost row would be a phantom zero-cost entry that pollutes
 * cost accounting instead of recording real spend.
 *
 * Open since 2026-05-23: an SDK query that ABORTS / TIMES OUT before any
 * assistant message streams leaves `usage` at all-zeros and `costAuthoritative`
 * false — the shim then omits `actualCostUsd`, so `recordCost` falls back to
 * `calculateCost(model, 0, 0)` = $0 and writes a `$0.00 / tokens=0` row despite
 * real subprocess work having happened. The 2026-05-23 `costAuthoritative`
 * mechanism only fixed aborts that streamed PARTIAL usage (nonzero tokens →
 * a real calculateCost); the zero-usage abort still slips through to a phantom
 * row. This predicate catches exactly that residue.
 *
 * Phantom iff ALL hold:
 *   - the run did NOT complete normally (`success === false`), AND
 *   - both token counts are zero, AND
 *   - no provider-authoritative cost was reported (`actualCostUsd === undefined`
 *     — the abort/timeout catch path; a legitimate Max-auth $0 sets it to 0).
 *
 * A real no-op task (`success === true`, zero tokens) is NOT phantom — its $0
 * row is legitimate and is preserved.
 */
export function isPhantomZeroCostRow(result: {
  success: boolean;
  tokenUsage?: {
    promptTokens: number;
    completionTokens: number;
    actualCostUsd?: number;
  };
}): boolean {
  const tu = result.tokenUsage;
  if (!tu) return false;
  return (
    !result.success &&
    tu.promptTokens === 0 &&
    tu.completionTokens === 0 &&
    tu.actualCostUsd === undefined
  );
}

// ---------------------------------------------------------------------------
// Task status helpers
// ---------------------------------------------------------------------------

// Exported for tests (update-task-status.test.ts) — production callers are
// all internal to this module.
export function updateTaskStatus(
  taskId: string,
  status: string,
  output?: unknown,
  error?: string,
): void {
  const db = getDatabase();

  // tasks.error is credential-redacted at write; tasks.output keeps
  // credentials on purpose — swarm parents deliver child tasks.output to the
  // user verbatim — and passes the mailbox-password store rule only
  // (store-withhold.ts).

  // C2 fix (queue #7 audit, 2026-05-07): once a task reaches a terminal
  // status (cancelled / completed / failed) it should NEVER be flipped to
  // a different terminal status by a runner that finishes after the user
  // already cancelled. The `AND status NOT IN (...)` guards make terminal
  // updates idempotent at the DB layer. Event emission still fires from
  // the caller — the deeper "stop emitting after cancel" fix is queued
  // separately (router.ts handlers should also fresh-read status).
  if (status === "running") {
    db.prepare(
      `UPDATE tasks SET status = 'running', started_at = datetime('now'), updated_at = datetime('now') WHERE task_id = ? AND status NOT IN ('cancelled','completed','failed','completed_with_concerns')`,
    ).run(taskId);
  } else if (status === "completed") {
    db.prepare(
      `UPDATE tasks SET status = 'completed', progress = 100, output = ?, updated_at = datetime('now'), completed_at = datetime('now') WHERE task_id = ? AND status NOT IN ('cancelled','completed','failed','completed_with_concerns')`,
    ).run(output ? JSON.stringify(output, storeReplacer) : null, taskId);
  } else if (status === "completed_with_concerns") {
    db.prepare(
      `UPDATE tasks SET status = 'completed_with_concerns', progress = 100, output = ?, updated_at = datetime('now'), completed_at = datetime('now') WHERE task_id = ? AND status NOT IN ('cancelled','completed','failed','completed_with_concerns')`,
    ).run(output ? JSON.stringify(output, storeReplacer) : null, taskId);
  } else if (status === "needs_context" || status === "blocked") {
    db.prepare(
      `UPDATE tasks SET status = ?, error = ?, updated_at = datetime('now') WHERE task_id = ? AND status NOT IN ('cancelled','completed','failed','completed_with_concerns')`,
    ).run(status, redactCredentialsForPersist(error), taskId);
  } else if (status === "failed") {
    // Persist whatever the runner produced even on failure — post-mortems on
    // graded-down heavy tasks (e6f3dfa0, 2026-07-27) had tasks.output=null
    // and needed the conversations table to reconstruct the deliverable.
    db.prepare(
      `UPDATE tasks SET status = 'failed', error = ?, output = ?, updated_at = datetime('now'), completed_at = datetime('now') WHERE task_id = ? AND status NOT IN ('cancelled','completed','failed','completed_with_concerns')`,
    ).run(
      redactCredentialsForPersist(error),
      output ? JSON.stringify(output, storeReplacer) : null,
      taskId,
    );
  } else {
    // Round-2 audit W2 fix (2026-05-07): guard the generic UPDATE too so
    // any future caller passing a non-enumerated status (e.g. "claimed",
    // "queued") cannot flip a row out of a terminal state. Same exclusion
    // list as the terminal branches above.
    db.prepare(
      `UPDATE tasks SET status = ?, updated_at = datetime('now') WHERE task_id = ? AND status NOT IN ('cancelled','completed','failed','completed_with_concerns')`,
    ).run(status, taskId);
  }
}

// ---------------------------------------------------------------------------
// Query helpers
// ---------------------------------------------------------------------------

export function getTask(taskId: string): TaskRow | null {
  const db = getDatabase();
  return (
    (db
      .prepare("SELECT * FROM tasks WHERE task_id = ?")
      .get(taskId) as TaskRow) ?? null
  );
}

/**
 * Read the bare tool names from the most-recent run for a task. Used by
 * the swarm-retry-policy classifier to compute side-effect taint
 * (queue #231). Returns [] when the task has no completed run yet or the
 * tool_calls column is NULL (legacy rows pre-migration). Safe to call on
 * any task_id; legitimately empty array means "ran but called no tools".
 */
export function getRunToolCalls(taskId: string): string[] {
  const db = getDatabase();
  const row = db
    .prepare(
      "SELECT tool_calls FROM runs WHERE task_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .get(taskId) as { tool_calls: string | null } | undefined;
  if (!row || !row.tool_calls) return [];
  try {
    const parsed = JSON.parse(row.tool_calls) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

/**
 * List-view projection of TaskRow: everything EXCEPT the fat payload columns
 * (description/input/output/metadata — `output` alone averages ~1.6 KB, max
 * ~21 KB). A 50-row page of SELECT * pulled up to ~1 MB nobody rendered; the
 * single-row getTask/getTaskWithRuns detail paths keep the full row.
 */
export type TaskListRow = Omit<
  TaskRow,
  "description" | "input" | "output" | "metadata"
>;

const TASK_LIST_COLUMNS =
  "id, task_id, parent_task_id, spawn_type, title, priority, status, " +
  "agent_type, classification, assigned_to, error, progress, " +
  "created_at, updated_at, started_at, completed_at, retry_count";

export function listTasks(filters: {
  status?: string;
  agentType?: string;
  parentTaskId?: string;
  limit?: number;
  offset?: number;
}): TaskListRow[] {
  const db = getDatabase();
  const conditions: string[] = [];
  const params: Record<string, unknown> = {};

  if (filters.status) {
    conditions.push("status = @status");
    params.status = filters.status;
  }
  if (filters.agentType) {
    conditions.push("agent_type = @agentType");
    params.agentType = filters.agentType;
  }
  if (filters.parentTaskId) {
    conditions.push("parent_task_id = @parentTaskId");
    params.parentTaskId = filters.parentTaskId;
  }

  const where =
    conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = filters.limit ?? 50;
  const offset = filters.offset ?? 0;

  return db
    .prepare(
      `SELECT ${TASK_LIST_COLUMNS} FROM tasks ${where} ORDER BY created_at DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit, offset }) as TaskListRow[];
}

export function getTaskWithRuns(
  taskId: string,
): { task: TaskRow; runs: RunRow[]; subtasks: TaskRow[] } | null {
  const task = getTask(taskId);
  if (!task) return null;

  const db = getDatabase();
  const runs = db
    .prepare("SELECT * FROM runs WHERE task_id = ? ORDER BY created_at DESC")
    .all(taskId) as RunRow[];
  const subtasks = db
    .prepare(
      "SELECT * FROM tasks WHERE parent_task_id = ? ORDER BY created_at ASC",
    )
    .all(taskId) as TaskRow[];

  return { task, runs, subtasks };
}

/** Who cancelled a task and why, as announced on the bus. */
interface CancelCause {
  cancelled_by: string;
  reason: string;
}
const CANCELLED_BY_REQUEST: CancelCause = {
  cancelled_by: "api",
  reason: "User requested cancellation",
};
const CANCELLED_WITH_HUNG_PARENT: CancelCause = {
  cancelled_by: "hung-run",
  reason: "The parent run was ended as hung",
};

/**
 * Ends the run of a task that the hung-run check is about to mark failed.
 * Writes no row and sends no event for the task itself: the caller does both.
 * Returns false when no run of the task is in flight in this process.
 */
export function endHungRun(taskId: string): boolean {
  const inFlight = activeAborts.get(taskId);
  if (!inFlight) return false;
  endedRuns.add(taskId);
  inFlight.abort();
  try {
    const children = getDatabase()
      .prepare(
        "SELECT task_id FROM tasks WHERE parent_task_id = ? AND status NOT IN ('completed', 'completed_with_concerns', 'failed', 'cancelled')",
      )
      .all(taskId) as { task_id: string }[];
    for (const child of children)
      cancelWithCause(child.task_id, CANCELLED_WITH_HUNG_PARENT);
  } catch (err) {
    log.warn(
      { taskId, err: errMsg(err) },
      "hung run ended, its children could not be cancelled",
    );
  }
  return true;
}

/**
 * Cancel a task and all its sub-tasks (cascade).
 */
export function cancelTask(taskId: string): boolean {
  return cancelWithCause(taskId, CANCELLED_BY_REQUEST);
}

/** Cancels a task and all its sub-tasks, announcing each cancel with the given cause. */
function cancelWithCause(taskId: string, cause: CancelCause): boolean {
  const db = getDatabase();
  const task = getTask(taskId);
  if (!task) return false;
  // Same terminal set as the updateTaskStatus guards: a task that completed
  // with concerns has delivered its answer and stays as it is.
  if (
    task.status === "completed" ||
    task.status === "completed_with_concerns" ||
    task.status === "failed" ||
    task.status === "cancelled"
  ) {
    return false;
  }

  // Atomic cancel: task + runs + subtask cascade in one transaction
  db.transaction(() => {
    db.prepare(
      `UPDATE tasks SET status = 'cancelled', updated_at = datetime('now'), completed_at = datetime('now') WHERE task_id = ?`,
    ).run(taskId);

    db.prepare(
      `UPDATE runs SET status = 'cancelled', completed_at = datetime('now') WHERE task_id = ? AND status = 'running'`,
    ).run(taskId);

    const subtasks = db
      .prepare(
        "SELECT task_id FROM tasks WHERE parent_task_id = ? AND status NOT IN ('completed', 'completed_with_concerns', 'failed', 'cancelled')",
      )
      .all(taskId) as { task_id: string }[];
    for (const sub of subtasks) {
      cancelWithCause(sub.task_id, cause);
    }
  })();

  // Stop the work, not just the bookkeeping: a queued container task must
  // never be dispatched, and a running one is aborted so the runner returns
  // (its container slot is given back when its dispatch ends).
  const queued = containerQueue.findIndex((q) => q.taskId === taskId);
  if (queued >= 0) containerQueue.splice(queued, 1);
  const inFlight = activeAborts.get(taskId);
  inFlight?.abort();

  try {
    getEventBus().emitEvent("task.cancelled", {
      task_id: taskId,
      ...cause,
    });
    // Recorded only once the emit returned: a failed emit leaves the
    // announcement to the run's cancelled close. The close cannot run before
    // this line (it resumes after an await), and the run's finally drops it.
    if (inFlight) announcedCancels.add(taskId);
  } catch {
    // Event emission should not block
  }

  return true;
}
