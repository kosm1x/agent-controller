/**
 * Prometheus metrics exporter — /metrics endpoint.
 *
 * Bridges existing in-memory metrics (tool, provider, event) and SQLite
 * aggregations (budget, outcomes, cost) to Prometheus text format.
 *
 * Metrics are collected on-demand when /metrics is scraped — no background
 * polling. prom-client handles formatting and default Node.js metrics.
 */

import client from "prom-client";
import { toolMetrics } from "./tool-metrics.js";
import { eventMetrics } from "./event-metrics.js";
import { providerMetrics } from "../inference/adapter.js";
import { getBudgetStatus, getThreeWindowStatus } from "../budget/service.js";
import { getDatabase } from "../db/index.js";

// Default Node.js metrics (event loop lag, heap, GC, etc.)
client.collectDefaultMetrics({ prefix: "mc_" });

// ---------------------------------------------------------------------------
// Custom metrics
// ---------------------------------------------------------------------------

// --- Inference providers ---
const providerLatencyAvg = new client.Gauge({
  name: "mc_provider_latency_avg_ms",
  help: "Mean of per-run average model-call latency per provider, last 10 min (ms)",
  labelNames: ["provider"] as const,
});

const providerLatencyP95 = new client.Gauge({
  name: "mc_provider_latency_p95_ms",
  help: "P95 of per-run average model-call latency per provider, last 10 min (ms)",
  labelNames: ["provider"] as const,
});

const providerSuccessRate = new client.Gauge({
  name: "mc_provider_success_rate",
  help: "Provider success rate (0-1)",
  labelNames: ["provider"] as const,
});

const providerRequestCount = new client.Gauge({
  name: "mc_provider_requests_total",
  help: "Total provider requests in rolling window",
  labelNames: ["provider"] as const,
});

// --- Prompt-cache hit ratio (2026-09-12, agents-best-practices gap 6) ---
// cost_ledger already carries cache_read_tokens per run (v8 S4) but nothing
// exported it, so prefix fragmentation (a volatile line creeping into the
// system prompt) was invisible until the bill arrived. Ratio = cache-read /
// total prompt tokens over the trailing 24 h, per model. A long-prefix model
// sitting at 0 for hours is the alarm condition (Prometheus-side rule).
// Models whose provider reports no cache fields at all (openai-compatible
// path: both columns stay at their DEFAULT 0) are NOT exported, so the rule
// cannot fire forever on a provider that simply has no cache telemetry.
const inferenceCacheReadTokens24h = new client.Gauge({
  name: "mc_inference_cache_read_tokens_24h",
  help: "Prompt tokens served from the provider prompt cache, trailing 24h, per model",
  labelNames: ["model"] as const,
});

const inferenceCacheReadRatio24h = new client.Gauge({
  name: "mc_inference_cache_read_ratio_24h",
  help: "cache_read_tokens / prompt_tokens over the trailing 24h, per model (0-1)",
  labelNames: ["model"] as const,
});

// --- Budget (three-window) ---
const budgetDailySpend = new client.Gauge({
  name: "mc_budget_daily_spend_usd",
  help: "Today's total spend in USD",
});

const budgetDailyLimit = new client.Gauge({
  name: "mc_budget_daily_limit_usd",
  help: "Daily budget limit in USD",
});

const budgetRemaining = new client.Gauge({
  name: "mc_budget_remaining_usd",
  help: "Remaining budget today in USD",
});

const budgetHourlySpend = new client.Gauge({
  name: "mc_budget_hourly_spend_usd",
  help: "Current hour spend in USD",
});

const budgetHourlyLimit = new client.Gauge({
  name: "mc_budget_hourly_limit_usd",
  help: "Hourly budget limit in USD",
});

const budgetMonthlySpend = new client.Gauge({
  name: "mc_budget_monthly_spend_usd",
  help: "Current month spend in USD",
});

const budgetMonthlyLimit = new client.Gauge({
  name: "mc_budget_monthly_limit_usd",
  help: "Monthly budget limit in USD",
});

// --- Concurrency ---
const tasksActive = new client.Gauge({
  name: "mc_tasks_active",
  help: "Currently executing tasks",
});

const tasksActiveByRunner = new client.Gauge({
  name: "mc_tasks_active_by_runner",
  help: "Currently executing tasks by runner type",
  labelNames: ["runner"] as const,
});

// --- Tools ---
const toolCallsTotal = new client.Gauge({
  name: "mc_tool_calls_total",
  help: "Total tool calls in rolling window",
  labelNames: ["tool"] as const,
});

const toolErrorsTotal = new client.Gauge({
  name: "mc_tool_errors_total",
  help: "Total tool errors in rolling window",
  labelNames: ["tool"] as const,
});

const toolLatencyAvg = new client.Gauge({
  name: "mc_tool_latency_avg_ms",
  help: "Average tool execution latency (ms)",
  labelNames: ["tool"] as const,
});

// --- Tasks (from SQLite — persistent) ---
const tasksCompletedTotal = new client.Gauge({
  name: "mc_tasks_completed_total",
  help: "Total completed tasks (all time)",
  labelNames: ["status"] as const,
});

const tasksDurationAvg = new client.Gauge({
  name: "mc_tasks_duration_avg_ms",
  help: "Average task duration by runner (last 7 days)",
  labelNames: ["runner"] as const,
});

const tasksSuccessRate = new client.Gauge({
  name: "mc_tasks_success_rate",
  help: "Task success rate by runner (last 7 days)",
  labelNames: ["runner"] as const,
});

// --- Tokens (from SQLite — persistent) ---
const tokensPromptTotal = new client.Gauge({
  name: "mc_tokens_prompt_total",
  help: "Total prompt tokens today",
  labelNames: ["model"] as const,
});

const tokensCompletionTotal = new client.Gauge({
  name: "mc_tokens_completion_total",
  help: "Total completion tokens today",
  labelNames: ["model"] as const,
});

const costTotalUsd = new client.Gauge({
  name: "mc_cost_total_usd",
  help: "Total cost today by model (USD)",
  labelNames: ["model"] as const,
});

// --- Memory ---
const conversationsTotal = new client.Gauge({
  name: "mc_conversations_total",
  help: "Total conversations stored",
});

const embeddingsTotal = new client.Gauge({
  name: "mc_embeddings_total",
  help: "Total conversation embeddings stored",
});

// --- Webhook events ---
const webhookEventsTotal = new client.Gauge({
  name: "mc_webhook_events_total",
  help: "Total webhook events processed",
});

// --- KB drift (queue #12, 2026-05-07) ---
// Hourly kb-reindex ritual surfaces these so silent-state regressions (FS files
// orphaned to the DB) become visible before operators have to ask. Alert in
// monitoring/alerts.yml fires if drift > 10 for two consecutive runs.
const kbReindexDrift = new client.Gauge({
  name: "mc_kb_reindex_drift",
  help: "FS-only files not yet present in jarvis_files (last reindex run)",
});
const kbReindexFsCount = new client.Gauge({
  name: "mc_kb_reindex_fs_files",
  help: "Total .md files on disk under the jarvis-kb mirror root",
});
const kbReindexDbCount = new client.Gauge({
  name: "mc_kb_reindex_db_files",
  help: "Rows in jarvis_files at last reindex run",
});
const kbReindexErrored = new client.Gauge({
  name: "mc_kb_reindex_errored",
  help: "Files that errored during reindex (read fail or upsert exception)",
});

/** Record the result of a kb-reindex ritual run. Called from scheduler.ts. */
export function recordKbReindex(result: {
  drift: number;
  fsCount: number;
  dbCount: number;
  errored: number;
}): void {
  kbReindexDrift.set(result.drift);
  kbReindexFsCount.set(result.fsCount);
  kbReindexDbCount.set(result.dbCount);
  kbReindexErrored.set(result.errored);
}

// --- Ritual heartbeat (cron-liveness observability) ---
//
// Biggest gap before this: a wedged node-cron loop silences every in-process
// detector while /health stays 200. `schedule.run_failed` only fires on an
// EXCEPTION — a ritual that simply STOPS firing (loop starved, handler hung)
// emits nothing at all. This gauge is the positive-signal counterpart: each
// ritual stamps its last SUCCESSFUL run here, so staleness (now - value) past
// the ritual's cadence proves the loop is dead even though nothing threw.
//
// Downstream contract: monitoring/alerts.yml keys a staleness rule off this
// EXACT name — `time() - mc_ritual_last_success_timestamp{...} > <interval>`.
// The name and the 1.5×-interval rule (RITUAL_STALE_FACTOR below) are the
// contract with that rule; do not rename without updating alerts.yml.
const ritualLastSuccessTimestamp = new client.Gauge({
  name: "mc_ritual_last_success_timestamp",
  help: "Unix seconds of each ritual's most recent SUCCESSFUL run, labelled by ritual_id. Staleness (now - value past its cadence) signals a wedged cron loop.",
  labelNames: ["ritual_id"] as const,
});

// Mirror the gauge in a plain map so /health can report per-ritual staleness
// cheaply — no async prom-client registry read, no DB scan. `intervalMs` is the
// ritual's expected cadence, carried here only to size the staleness window; it
// is deliberately NOT a metric label (that would add cardinality for no gain).
interface RitualHeartbeatEntry {
  lastSuccessSec: number;
  intervalMs: number;
}
const ritualHeartbeats = new Map<string, RitualHeartbeatEntry>();

/** A ritual is stale once its heartbeat is older than this multiple of its
 *  expected interval. Shared with the alerts.yml staleness rule. */
const RITUAL_STALE_FACTOR = 1.5;

/**
 * Stamp a ritual's successful run. Called from scheduler.ts on the SUCCESS path
 * only (failures already flow through schedule.run_failed). `intervalMs` is the
 * ritual's expected cadence, used only to size the /health staleness window.
 */
export function recordRitualSuccess(
  ritualId: string,
  intervalMs: number,
): void {
  const nowSec = Math.floor(Date.now() / 1000);
  ritualLastSuccessTimestamp.set({ ritual_id: ritualId }, nowSec);
  ritualHeartbeats.set(ritualId, { lastSuccessSec: nowSec, intervalMs });
}

export interface RitualHeartbeatStatus {
  ritual_id: string;
  lastSuccessSec: number;
  ageSeconds: number;
  staleAfterSeconds: number;
  stale: boolean;
}

export interface RitualStalenessReport {
  /** True when no instrumented ritual is stale (also true before any ran). */
  healthy: boolean;
  rituals: RitualHeartbeatStatus[];
}

/**
 * Per-ritual staleness snapshot for /health. Cheap: iterates the in-memory
 * heartbeat map, no DB or registry read. A ritual is `stale` when its last
 * success is older than RITUAL_STALE_FACTOR × its cadence. An empty map (fresh
 * boot, nothing has fired yet) → healthy:true, so a restart doesn't false-alarm.
 */
export function getRitualStaleness(
  nowMs: number = Date.now(),
): RitualStalenessReport {
  const nowSec = Math.floor(nowMs / 1000);
  const rituals: RitualHeartbeatStatus[] = [];
  for (const [ritual_id, hb] of ritualHeartbeats) {
    const staleAfterSeconds = Math.round(
      (hb.intervalMs * RITUAL_STALE_FACTOR) / 1000,
    );
    const ageSeconds = nowSec - hb.lastSuccessSec;
    rituals.push({
      ritual_id,
      lastSuccessSec: hb.lastSuccessSec,
      ageSeconds,
      staleAfterSeconds,
      stale: ageSeconds > staleAfterSeconds,
    });
  }
  rituals.sort((a, b) => a.ritual_id.localeCompare(b.ritual_id));
  return { healthy: rituals.every((r) => !r.stale), rituals };
}

/** Test helper: clear the in-memory ritual heartbeat map between cases. */
export function _resetRitualHeartbeats(): void {
  ritualHeartbeats.clear();
}

// --- Outcome totals (queue #7 part 3, 2026-05-07) ---
// Counters bumped at logRecall / retain time so outcome distribution is
// observable in Prometheus without scrape-time SQL. Drives the
// RetainOutcomeConcerns alert + cross-references the outcome bias from
// queue #7 part 2.
const recallOutcomeTotal = new client.Counter({
  name: "mc_recall_outcome_total",
  help: "Total recall results bucketed by outcome class (post-bias)",
  labelNames: ["outcome", "bank"] as const,
});
const retainOutcomeTotal = new client.Counter({
  name: "mc_retain_outcome_total",
  help: "Total retain calls bucketed by outcome class derived from tags",
  labelNames: ["outcome", "bank"] as const,
});

// W4 audit fix (queue #7 part 3): bound the bank label cardinality so a
// typo'd producer can't accumulate dead label sets in prom-client memory
// until process restart. Unknown banks fold to "unknown".
const KNOWN_BANKS = new Set([
  "mc-jarvis",
  "mc-operational",
  "mc-system",
  // Agent-memory 5-layer plan P1 (2026-09-16): precedent retrieval logs its
  // shadow rows under this bank so `audit-claim utility --stratify-by=bank`
  // measures it beside the conversation banks.
  "precedents",
]);
function safeBank(bank: string): string {
  return KNOWN_BANKS.has(bank) ? bank : "unknown";
}

/** Record a per-recall outcome distribution. Called from logRecall. */
export function recordRecallOutcomes(
  bank: string,
  breakdown: {
    success: number;
    concerns: number;
    failed: number;
    unknown: number;
  },
): void {
  const b = safeBank(bank);
  if (breakdown.success > 0)
    recallOutcomeTotal.inc({ outcome: "success", bank: b }, breakdown.success);
  if (breakdown.concerns > 0)
    recallOutcomeTotal.inc(
      { outcome: "concerns", bank: b },
      breakdown.concerns,
    );
  if (breakdown.failed > 0)
    recallOutcomeTotal.inc({ outcome: "failed", bank: b }, breakdown.failed);
  if (breakdown.unknown > 0)
    recallOutcomeTotal.inc({ outcome: "unknown", bank: b }, breakdown.unknown);
}

/** Record a single retain by its outcome tag (extracted from tags array).
 *  Multiple outcome:* tags on one retain is not produced today; first match
 *  wins to match the recall-side `findOutcomeTag` semantics. */
export function recordRetainOutcome(
  bank: string,
  tags: string[] | undefined,
): void {
  let outcome = "unknown";
  if (tags) {
    for (const t of tags) {
      if (t === "outcome:success") {
        outcome = "success";
        break;
      } else if (t === "outcome:concerns") {
        outcome = "concerns";
        break;
      } else if (t === "outcome:failed") {
        outcome = "failed";
        break;
      } else if (t === "outcome:unknown") {
        outcome = "unknown";
        break;
      }
    }
  }
  retainOutcomeTotal.inc({ outcome, bank: safeBank(bank) }, 1);
}

// ---------------------------------------------------------------------------
// Collect on scrape
// ---------------------------------------------------------------------------

/**
 * Refresh all custom metrics from in-memory singletons + SQLite.
 * Called before each /metrics scrape.
 */
let embedCountSampledAt = 0;

export function collectMetrics(): void {
  // Provider metrics
  const providerStats = providerMetrics.getAllStats();
  for (const [name, stats] of Object.entries(providerStats)) {
    // No sample in the 10-min window: export no latency rather than an
    // hours-old figure (the watchdog reads max(p95) as current).
    if (stats.stale) {
      providerLatencyAvg.remove({ provider: name });
      providerLatencyP95.remove({ provider: name });
    } else {
      providerLatencyAvg.set({ provider: name }, stats.avgLatencyMs);
      providerLatencyP95.set({ provider: name }, stats.p95LatencyMs);
    }
    providerSuccessRate.set({ provider: name }, stats.successRate);
    providerRequestCount.set({ provider: name }, stats.count);
  }

  // Budget (three-window)
  const budget = getBudgetStatus();
  budgetDailySpend.set(budget.dailySpend);
  budgetDailyLimit.set(budget.dailyLimit);
  budgetRemaining.set(budget.remaining);

  const threeWindow = getThreeWindowStatus();
  budgetHourlySpend.set(threeWindow.hourly.spend);
  budgetHourlyLimit.set(threeWindow.hourly.limit);
  budgetMonthlySpend.set(threeWindow.monthly.spend);
  budgetMonthlyLimit.set(threeWindow.monthly.limit);

  // Tool metrics
  const toolSummary = toolMetrics.getSummary();
  for (const t of toolSummary.topByLatency) {
    toolLatencyAvg.set({ tool: t.name }, t.avgLatencyMs);
  }
  for (const t of toolSummary.topByErrors) {
    toolErrorsTotal.set({ tool: t.name }, t.failures);
  }
  toolCallsTotal.set({ tool: "_total" }, toolSummary.totalCalls);

  // Webhook events
  const eventSummary = eventMetrics.getSummary();
  webhookEventsTotal.set(eventSummary.totalProcessed);

  // SQLite queries (lightweight — cached by DB page cache)
  try {
    const db = getDatabase();

    // Task counts by status
    const taskCounts = db
      .prepare("SELECT status, COUNT(*) as cnt FROM tasks GROUP BY status")
      .all() as Array<{ status: string; cnt: number }>;
    for (const row of taskCounts) {
      tasksCompletedTotal.set({ status: row.status }, row.cnt);
    }

    // Runner performance (last 7 days)
    const runnerStats = db
      .prepare(
        `SELECT ran_on, COUNT(*) as total,
                SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) as successes,
                AVG(duration_ms) as avg_ms
         FROM task_outcomes
         WHERE created_at >= datetime('now', '-7 days')
         GROUP BY ran_on`,
      )
      .all() as Array<{
      ran_on: string;
      total: number;
      successes: number;
      avg_ms: number;
    }>;
    for (const row of runnerStats) {
      tasksDurationAvg.set({ runner: row.ran_on }, row.avg_ms);
      tasksSuccessRate.set(
        { runner: row.ran_on },
        row.total > 0 ? row.successes / row.total : 0,
      );
    }

    // Token usage + cost today (by model)
    const tokenStats = db
      .prepare(
        `SELECT model,
                SUM(prompt_tokens) as prompt_total,
                SUM(completion_tokens) as completion_total,
                SUM(cost_usd) as cost_total,
                SUM(cache_read_tokens) as cache_read_total,
                SUM(cache_creation_tokens) as cache_creation_total
         FROM cost_ledger
         WHERE created_at >= datetime('now', '-1 day')
         GROUP BY model`,
      )
      .all() as Array<{
      model: string;
      prompt_total: number;
      completion_total: number;
      cost_total: number;
      cache_read_total: number;
      cache_creation_total: number;
    }>;
    for (const row of tokenStats) {
      tokensPromptTotal.set({ model: row.model }, row.prompt_total);
      tokensCompletionTotal.set({ model: row.model }, row.completion_total);
      costTotalUsd.set({ model: row.model }, row.cost_total);
      if (row.cache_read_total + row.cache_creation_total > 0) {
        inferenceCacheReadTokens24h.set({ model: row.model }, row.cache_read_total);
        inferenceCacheReadRatio24h.set(
          { model: row.model },
          row.prompt_total > 0 ? row.cache_read_total / row.prompt_total : 0,
        );
      }
    }

    // Memory stats
    const convCount = db
      .prepare("SELECT COUNT(*) as cnt FROM conversations")
      .get() as { cnt: number };
    conversationsTotal.set(convCount.cnt);

    // conversation_embeddings is the largest table (6 KB BLOB rows, no
    // covering index) — a full-scan COUNT(*) on every 30 s scrape evicted the
    // page cache the recall path depends on (design audit D13). Sample it
    // every 10 minutes instead; the gauge is informational.
    if (Date.now() - embedCountSampledAt > 10 * 60_000) {
      const embedCount = db
        .prepare("SELECT COUNT(*) as cnt FROM conversation_embeddings")
        .get() as { cnt: number };
      embedCountSampledAt = Date.now();
      embeddingsTotal.set(embedCount.cnt);
    }
  } catch {
    // A failed query is swallowed: gauges this pass did not reach keep their previous
    // value (stale, or absent if never set) until a later collectMetrics succeeds.
  }
}

// --- Task lifecycle tracking (called from dispatcher) ---

export function taskStarted(runner: string): void {
  tasksActive.inc();
  tasksActiveByRunner.inc({ runner });
}

export function taskCompleted(runner: string): void {
  tasksActive.dec();
  tasksActiveByRunner.dec({ runner });
}

// --- WhatsApp socket flap tracking ---
// Baileys disconnects ~8x/day on this account (reason codes 428/440/etc.)
// and auto-reconnects, so individual disconnects don't break delivery — but
// a sustained spike in the rate is the earliest signal that the session is
// degrading toward a re-auth requirement (logged out). Counter, not log,
// because at 8/day a log line per event is noise; rate() over a window in
// Grafana surfaces a real trend without polluting journald.
//
// The counter must also fire on initial-connect-failure and reconnect-
// failure paths — those bypass the post-connect "close" handler, so a
// session that fails to ever recover would otherwise flatline the metric
// (the opposite of the detection goal). See `recordWhatsappDisconnect`
// call sites in whatsapp.ts.
//
// will_reconnect is intentionally NOT a label: it's derivable from `reason`
// (only loggedOut prevents reconnect) and adds redundant series. The
// failure-class reasons below are self-explanatory.
const whatsappDisconnectsTotal = new client.Counter({
  name: "mc_whatsapp_disconnects_total",
  help: "WhatsApp socket disconnect / connect-failure events bucketed by reason",
  labelNames: ["reason"] as const,
});

/** Translate Baileys numeric `statusCode` into enum-name strings so Grafana
 * labels read like the source-of-truth enum (`loggedOut`, `restartRequired`)
 * instead of HTTP-looking integers that collide with operator muscle memory.
 * Codes pulled from @whiskeysockets/baileys DisconnectReason. */
const WA_REASON_NAME: Record<number, string> = {
  401: "loggedOut",
  403: "forbidden",
  408: "timedOut",
  428: "connectionClosed",
  440: "connectionReplaced",
  500: "badSession",
  503: "unavailableService",
  515: "restartRequired",
};

/** Reasons we expect to see in practice; anything else folds to "other"
 * so a cardinality bomb (e.g. transient codes from upstream changes)
 * can't fill prom-client memory. Includes the two synthetic
 * connect-failure markers bumped from whatsapp.ts catch handlers. */
const KNOWN_WA_REASONS = new Set([
  ...Object.values(WA_REASON_NAME),
  "connect_failed",
  "reconnect_failed",
  "unknown",
]);

// v7.7 Spine 2 Bundle 2 (S3-I2 fold): per-signal + per-cadence cron-tick
// failure counter. Closes the "silent failure in journalctl only" gap pinned
// in feedback_prometheus_counter_recovery_path.
//
// Two labels: `cadence` (hourly|every_4h|nightly|weekly) and `kind`:
//   - 'signal'    → one signal's evaluateSignal threw (per-signal isolation)
//   - 'tick'      → the cadence tick itself threw outside the per-signal loop
//   - 'burst'     → burst detection / persistence threw
// Closed cardinality: 4 cadences × 3 kinds = 12 distinct series.
const s3EvaluatorErrorsTotal = new client.Counter({
  name: "mc_s3_evaluator_errors_total",
  help: "S3 drift-detector cron-tick failures bucketed by cadence + failure kind",
  labelNames: ["cadence", "kind"] as const,
});

const KNOWN_S3_KINDS = new Set(["signal", "tick", "burst"]);
const KNOWN_S3_CADENCES = new Set(["hourly", "every_4h", "nightly", "weekly"]);

export function recordS3EvaluatorError(cadence: string, kind: string): void {
  const c = KNOWN_S3_CADENCES.has(cadence) ? cadence : "unknown";
  const k = KNOWN_S3_KINDS.has(kind) ? kind : "unknown";
  s3EvaluatorErrorsTotal.inc({ cadence: c, kind: k });
}

// v7.7 Spine 2 Bundle 3: P0 push dispatch failures bucketed by channel
// or failure kind. Closed cardinality: {broadcast | router_unavailable | unknown}.
const s3PushErrorsTotal = new client.Counter({
  name: "mc_s3_push_errors_total",
  help: "S3 P0-push dispatch failures bucketed by failure channel",
  labelNames: ["channel"] as const,
});

const KNOWN_S3_PUSH_CHANNELS = new Set(["broadcast", "router_unavailable"]);

export function recordS3PushError(channel: string): void {
  const c = KNOWN_S3_PUSH_CHANNELS.has(channel) ? channel : "unknown";
  s3PushErrorsTotal.inc({ channel: c });
}

// queue #231 (2026-05-23): swarm-runner per-sub-task retry policy.
// One row PER classifier decision (one per failed swarm sub-task) regardless
// of whether the retry actually fired — shadow-mode skipped decisions are
// labelled `shadow_skipped` so the operator can see the would-have-done rate
// during the 1-week shadow window before flipping SWARM_SUBTASK_RETRY_ENABLED.
// Closed cardinality:
//   decision ∈ {retried | shadow_skipped | skipped_side_effect | skipped_budget | skipped_terminal}
//   reason   ∈ {provider_transient | hallucination | tool_error | max_rounds | needs_context | cancelled | unknown_failure}
//   recovery_mode ∈ {plain | hallucination | none}
const swarmSubtaskRetryTotal = new client.Counter({
  name: "mc_swarm_subtask_retry_total",
  help: "Swarm per-sub-task retry classifier decisions (queue #231). 'shadow_skipped' counts what WOULD have retried under SWARM_SUBTASK_RETRY_ENABLED=true.",
  labelNames: ["decision", "reason", "recovery_mode"] as const,
});

const KNOWN_RETRY_DECISIONS = new Set([
  "retried",
  "shadow_skipped",
  "skipped_side_effect",
  "skipped_budget",
  "skipped_terminal",
]);
const KNOWN_RETRY_REASONS = new Set([
  "provider_transient",
  "hallucination",
  "tool_error",
  "max_rounds",
  "needs_context",
  "cancelled",
  "unknown_failure",
]);
const KNOWN_RECOVERY_MODES = new Set(["plain", "hallucination", "none"]);

/**
 * Unknown labels collapse to a DISTINGUISHED sentinel (`"unknown_label"`)
 * that no legitimate call site can produce — so a typo at the caller
 * surfaces in the dashboard as its own bucket instead of silently mixing
 * with a real label like `skipped_terminal` (which would hide the bug).
 * qa-audit W1 fold 2026-05-23.
 */
const UNKNOWN_LABEL_SENTINEL = "unknown_label";

export function recordSwarmSubtaskRetry(input: {
  decision: string;
  reason: string;
  recoveryMode: string;
}): void {
  swarmSubtaskRetryTotal.inc({
    decision: KNOWN_RETRY_DECISIONS.has(input.decision)
      ? input.decision
      : UNKNOWN_LABEL_SENTINEL,
    reason: KNOWN_RETRY_REASONS.has(input.reason)
      ? input.reason
      : UNKNOWN_LABEL_SENTINEL,
    recovery_mode: KNOWN_RECOVERY_MODES.has(input.recoveryMode)
      ? input.recoveryMode
      : UNKNOWN_LABEL_SENTINEL,
  });
}

// v7.7 Spine 1 Phase 2b: community-reply write-gate verdicts.
// One label `verdict` with closed cardinality (pass | fail | error). Used to
// monitor false-positive rate (fail % of non-error replies) and infra health
// (error % of total). Reset to zero on each restart per prom-client default.
const communityGateVerdictTotal = new client.Counter({
  name: "mc_community_gate_verdict_total",
  help: "Community-manager email reply write-gate verdicts bucketed by outcome",
  labelNames: ["verdict"] as const,
});

const KNOWN_GATE_VERDICTS = new Set(["pass", "fail", "error"]);

export function recordCommunityGateVerdict(verdict: string): void {
  const bucket = KNOWN_GATE_VERDICTS.has(verdict) ? verdict : "error";
  communityGateVerdictTotal.inc({ verdict: bucket });
}

// Agent-memory 5-layer plan P0 (2026-09-16): the "memory tax". Every block of
// remembered material injected into a turn is measured in estimated tokens
// (chars / 4, the same estimate the prompt builder logs) so the readout can
// put injection cost next to recall utility per bank. Closed label set.
const memoryInjectionTokens = new client.Histogram({
  name: "mc_memory_injection_tokens",
  help: "Estimated tokens of memory material injected per turn, by block",
  labelNames: ["block"] as const,
  buckets: [50, 100, 250, 500, 1000, 2000, 4000, 8000],
});

const KNOWN_MEMORY_BLOCKS = new Set([
  "user_facts",
  "enrichment",
  "kb",
  "kb_stable",
  "kb_variable",
  "jme",
]);

export function recordMemoryInjection(block: string, chars: number): void {
  if (!KNOWN_MEMORY_BLOCKS.has(block) || !(chars > 0)) return;
  memoryInjectionTokens.observe({ block }, Math.round(chars / 4));
}

// P0 companion: which prompt tier the budget loop drops. Before this the
// only evidence was a console.warn line, so "P4 dropped on every turn for
// months" (reliability audit R1) was invisible to monitoring.
const promptSectionDroppedTotal = new client.Counter({
  name: "mc_prompt_section_dropped_total",
  help: "System-prompt sections dropped by the token budget, by tier",
  labelNames: ["tier"] as const,
});

const KNOWN_PROMPT_TIERS = new Set(["p2", "p3", "p4"]);

export function recordPromptSectionDropped(tier: string): void {
  promptSectionDroppedTotal.inc({
    tier: KNOWN_PROMPT_TIERS.has(tier) ? tier : "unknown",
  });
}

// v7.7 Spine 3 Phase 2 Bundle 2: skill test outcomes bucketed by result.
// One label `result` with closed cardinality (pass | fail | error | timeout).
// Bumped per skill_test_runs row write by the test-runner. The cron-sweep
// reads the same delta to detect decertification events.
const skillsTestRunsTotal = new client.Counter({
  name: "mc_skills_test_runs_total",
  help: "S5 skill test outcomes bucketed by result",
  labelNames: ["result"] as const,
});

const KNOWN_SKILL_TEST_RESULTS = new Set(["pass", "fail", "error", "timeout"]);

export function recordSkillTestResult(result: string): void {
  const bucket = KNOWN_SKILL_TEST_RESULTS.has(result) ? result : "error";
  skillsTestRunsTotal.inc({ result: bucket });
}

// v7.7 Spine 3 Phase 4 Bundle 1: skill_run outcomes by skill name + result.
// `name` is open cardinality (one bucket per distinct skill name); we
// cap potential explosion via the closed result allowlist + the
// skill-name length cap from frontmatter (≤64 chars). Operators with
// >1k distinct skills would need a separate aggregation strategy, but
// the V8.0 activation gate ceiling is "≥5 certified" — single-digit
// real-world cardinality through the V8.x horizon.
const skillsRunsTotal = new client.Counter({
  name: "mc_skills_run_total",
  help: "S5 skill_run outcomes by skill name + result class",
  labelNames: ["name", "result"] as const,
});

const KNOWN_SKILL_RUN_RESULTS = new Set([
  "ok",
  "skill_not_found",
  "skill_inactive",
  "no_active_version",
  "input_validation",
  "cycle_detected",
  "tool_unavailable",
  "wrong_output",
  "timeout",
  "other",
]);

export function recordSkillRun(name: string, result: string): void {
  const bucket = KNOWN_SKILL_RUN_RESULTS.has(result) ? result : "other";
  // Defensive: clip absurdly long names to the frontmatter cap so a
  // dispatcher call with a malformed `name` argument can't leak unbounded
  // label cardinality into prom-client.
  const safeName = String(name).slice(0, 64);
  skillsRunsTotal.inc({ name: safeName, result: bucket });
}

// v7.7 Spine 4 Bundle 3: general-events middle-layer activity, bucketed by
// op. Closed cardinality (4 buckets). `created`/`archived` track write-side
// growth of the ~30-50 row cohort; `retrieved` tracks how often the layer
// is queried. Today `retrieved` increments only from `mc-ctl events
// retrieve` — the V8.1 briefing path that will be its main driver is a
// later spine and not yet wired.
const generalEventsOpsTotal = new client.Counter({
  name: "mc_general_events_ops_total",
  help: "Conway Pattern 1 general-events operations bucketed by op",
  labelNames: ["op"] as const,
});

const KNOWN_GENERAL_EVENT_OPS = new Set([
  "created",
  "archived",
  "retrieved",
  "other",
]);

export function recordGeneralEventOp(op: string): void {
  const bucket = KNOWN_GENERAL_EVENT_OPS.has(op) ? op : "other";
  generalEventsOpsTotal.inc({ op: bucket });
}

// v7.7 Spine 5 Bundle 2: Conway Pattern 2 cohort roll-up observability.
// A counter for roll-up runs (closed cardinality — ok|error) + a gauge for
// the active cohort size by kind, set after each roll-up. The gauge makes
// an empty or collapsed cohort visible without a DB query — the morning
// brief reads the cohort, so a silent collapse would degrade V8.1.
const cohortRollupTotal = new client.Counter({
  name: "mc_cohort_rollup_total",
  help: "Conway Pattern 2 cohort roll-up runs bucketed by result",
  labelNames: ["result"] as const,
});
const cohortSizeGauge = new client.Gauge({
  name: "mc_cohort_size",
  help: "Active self-defining cohort size after the most recent roll-up, by kind",
  labelNames: ["kind"] as const,
});

// `thread` is intentionally pre-declared though the v7.7 roll-up never
// produces it (schema headroom — see self-defining.ts). A flat-0
// `mc_cohort_size{kind="thread"}` series avoids a "no data" gap if a later
// spine starts populating threads (R1-W3).
const COHORT_KINDS = ["project", "objective", "thread"] as const;

export function recordCohortRollup(
  result: "ok" | "error",
  byKind?: Record<string, number>,
): void {
  cohortRollupTotal.inc({ result: result === "ok" ? "ok" : "error" });
  // Only refresh the gauge on a successful roll-up — a failed run must not
  // overwrite the last-known-good cohort size with zeros.
  if (result === "ok" && byKind) {
    for (const kind of COHORT_KINDS) {
      cohortSizeGauge.set({ kind }, byKind[kind] ?? 0);
    }
  }
}

// Sprint 1 R-1 (2026-05-23): per-task retry outcome on the fast runner's
// hallucination-detect → 1-retry protocol (CCP4 in `fast-runner.ts`). R-5
// improves the retry message specificity; this counter measures the lift.
//
// PATH SCOPE (R-1 audit W1): this counter ONLY fires on the openai-compat
// branch of fast-runner. The Claude SDK branch (production default since
// 2026-05-10 per `INFERENCE_PRIMARY_PROVIDER=claude-sdk`) does NOT run
// our hallucination-detect / retry protocol — the SDK manages tool execution
// server-side, so the "model claims it called X without calling X" failure
// mode doesn't apply the same way. Under the production default, this
// counter measures the FALLBACK path only. R-5's lift claim is scoped
// accordingly.
//
// Labels:
//   result="success" — retry produced a clean tool call (no further hallucination)
//   result="fail"    — retry still hallucinated → mechanical replacement fired
//   result="skipped" — retry was decided against (e.g. all errors permanent, budget exhausted)
// `result="none"` is intentionally NOT a label — turns with no hallucination
// don't increment this counter (the denominator lives in `tasks` table).
const fastHallucinationRetryOutcomeTotal = new client.Counter({
  name: "mc_fast_hallucination_retry_outcome_total",
  help: "Fast-runner hallucination retry outcomes (success/fail/skipped). openai-compat path only — SDK path has no in-runner retry.",
  labelNames: ["result"] as const,
});

const KNOWN_RETRY_RESULTS = new Set(["success", "fail", "skipped"]);

export function recordFastRetryOutcome(
  result: "success" | "fail" | "skipped",
): void {
  const safe = KNOWN_RETRY_RESULTS.has(result) ? result : "skipped";
  fastHallucinationRetryOutcomeTotal.inc({ result: safe });
}

// --- NanoClaw image pre-flight ---
//
// Fires when nanoclaw-runner detects `config.heavyRunnerImage` is missing on
// the local docker daemon. Pairs with the `LABEL keep=true` + cron `--filter
// "label!=keep=true"` fix that prevents the daily 00:47 UTC prune from
// removing the production runner image. A non-zero count after the fix lands
// signals the prevention layer leaked — operator should rebuild the image
// AND audit /etc/cron.d/docker-image-prune for unexpected drift.
const nanoclawImageMissingTotal = new client.Counter({
  name: "mc_nanoclaw_image_missing_total",
  help: "Times nanoclaw-runner pre-flight detected a missing runner image. Non-zero after the prune-filter fix means the prevention layer regressed.",
});

export function recordNanoclawImageMissing(): void {
  nanoclawImageMissingTotal.inc();
}

// Fires when a container runner's pre-flight finds the runner image was built
// from a different package-lock.json than the host dist/ it mounts
// (container.ts imageLockDrift, 2026-09-01). scripts/deploy.sh rebuilds the
// image on drift, so a non-zero count means a deploy bypassed deploy.sh —
// rebuild with scripts/build-mc-image.sh.
const nanoclawImageDriftTotal = new client.Counter({
  name: "mc_nanoclaw_image_lock_drift_total",
  help: "Times a container runner pre-flight refused to spawn because the runner image's package-lock label differs from the host lockfile.",
});

export function recordNanoclawImageDrift(): void {
  nanoclawImageDriftTotal.inc();
}

export function recordWhatsappDisconnect(
  reasonCode: number | string | undefined,
): void {
  let raw: string;
  if (reasonCode === undefined) {
    raw = "unknown";
  } else if (typeof reasonCode === "number") {
    raw = WA_REASON_NAME[reasonCode] ?? String(reasonCode);
  } else {
    raw = reasonCode;
  }
  const reason = KNOWN_WA_REASONS.has(raw) ? raw : "other";
  whatsappDisconnectsTotal.inc({ reason });
}

// --- Telegram inbound lag (2026-10-27, queue 4ar) ---
// A dead getUpdates long poll holds every inbound until the grammY client
// timeout frees it; receipt − message.date makes that stall visible.
const telegramInboundLagSeconds = new client.Gauge({
  name: "mc_telegram_inbound_lag_seconds",
  help: "Seconds between the Telegram message date and its receipt by the adapter (last inbound)",
});

export function recordTelegramInboundLag(seconds: number): void {
  telegramInboundLagSeconds.set(seconds);
}

// --- Telegram getUpdates outcomes (2026-11-08, queue 4ar) ---
// grammY retries failed polls silently; 8 min of them delayed inbounds by
// 182 s. Last-success age drives MCTelegramPollStalled; failures by kind.
const telegramPollLastSuccessTimestamp = new client.Gauge({
  name: "mc_telegram_poll_last_success_timestamp_seconds",
  help: "Unix seconds of the last successful Telegram getUpdates",
});
const telegramPollFailuresTotal = new client.Counter({
  name: "mc_telegram_poll_failures_total",
  help: "Failed Telegram getUpdates calls bucketed by kind (timeout, network, aborted, http_<code>, other)",
  labelNames: ["kind"] as const,
});

let telegramPollClockStarted = false;

export function recordTelegramPollSuccess(nowMs = Date.now()): void {
  telegramPollClockStarted = true;
  telegramPollLastSuccessTimestamp.set(nowMs / 1000);
}

/** Stamps the last-success gauge once per process, so its age counts from the first start attempt. */
export function startTelegramPollClock(nowMs = Date.now()): void {
  if (!telegramPollClockStarted) recordTelegramPollSuccess(nowMs);
}

export function recordTelegramPollFailure(kind: string): void {
  telegramPollFailuresTotal.inc({ kind });
}

// --- X (Twitter) posting backend health (per account) ---
const xBackendHealthy = new client.Gauge({
  name: "mc_x_backend_healthy",
  help: "X posting backend health from the proactive probe (1=auth valid, 0=expired/unreachable)",
  labelNames: ["account", "backend"] as const,
});

/**
 * Record an X account's backend probe outcome. Drives proactive cookie-expiry
 * alerting: a daily `verify_credentials` check flips this to 0 ~day 30 BEFORE a
 * real post 401s. Alert rule: `mc_x_backend_healthy{backend="cookie"} == 0`.
 */
export function recordXBackendHealth(
  account: string,
  backend: string,
  healthy: boolean,
): void {
  xBackendHealthy.set({ account, backend }, healthy ? 1 : 0);
}

/** Return Prometheus-formatted metrics string. */
export async function getMetricsText(): Promise<string> {
  collectMetrics();
  return client.register.metrics();
}

/** Content-Type header for Prometheus scraping. */
export const metricsContentType = client.register.contentType;
