/**
 * tasks/runs retention — archive-then-delete of aged-out terminal tasks.
 *
 * Why (2026-07-05 efficiency audit, Phase 4.4): `tasks` (140 MB) + `runs`
 * (138 MB) were 62% of the whole DB and grew unbounded — ballooning the WAL,
 * the nightly offsite backups, and every scan. Operator-approved window:
 * 90 days (2026-07-05).
 *
 * Safety invariants:
 *  - Only TERMINAL statuses are ever touched (completed, completed_with_concerns,
 *    failed, cancelled). In-flight work (running/pending/queued/needs_context)
 *    is excluded by the status filter, not by timing.
 *  - One exception, an UPDATE not a delete (queue 4au): a `blocked` row idle
 *    for more than STALE_BLOCKED_DAYS is closed as `cancelled` first, then
 *    ages out under the normal window like any other terminal row.
 *  - A parent task is only deleted when its ENTIRE subtree is also being
 *    deleted (fixpoint exclusion) — no orphaned children, and an old parent
 *    with a live retry-child survives.
 *  - Rows are archived to a gzipped JSONL under data/archive/ BEFORE deletion
 *    (archives themselves rotate after a year — no unbounded artifact).
 *  - FK discipline under foreign_keys=ON: within each batch tx, FK-holding
 *    rows delete first (runs, a2a_contexts) and ACROSS batches tasks delete
 *    leaf-first (depth sort), so a parent is never removed in an earlier
 *    batch than one of its children (tasks.parent_task_id is a self-FK).
 *  - task_outcomes rows for deleted tasks are pruned too (analytics windows
 *    are ≤30d; keeping 90d+ orphaned outcome rows only skews joins), and so
 *    are their task_completion_facts rows (neither is archived).
 *    cost_ledger is NEVER touched — spend history stays complete.
 *  - A task an ACTIVE rated eval case resolves to is never deleted, nor its
 *    scope_telemetry rows (operator ruling 2026-12-17): the paid check
 *    rebuilds the case's context from them. Deactivating or deleting the
 *    case ends it at the next sweep.
 *
 * Disk note: SQLite reuses freed pages, so the file stops GROWING but does
 * not shrink without a manual VACUUM (operator action — blocks writes).
 */

import { gzipSync } from "node:zlib";
import {
  mkdirSync,
  writeFileSync,
  readdirSync,
  statSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { getDatabase, writeWithRetry } from "./index.js";
import { errMsg } from "../lib/err-msg.js";
import { ratedCaseTaskId } from "./rated-case-source.js";

/** Keep sweep archives for a year, then drop them (best-effort). */
const ARCHIVE_RETENTION_MS = 365 * 86_400_000;

function pruneOldArchives(archiveDir: string, now: Date): void {
  try {
    for (const f of readdirSync(archiveDir)) {
      if (!f.startsWith("tasks-retention-")) continue;
      const p = join(archiveDir, f);
      if (now.getTime() - statSync(p).mtimeMs > ARCHIVE_RETENTION_MS) {
        rmSync(p, { force: true });
      }
    }
  } catch {
    // best-effort — never fail a sweep over archive housekeeping
  }
}

/**
 * Operator-approved retention window (2026-07-05). Env-overridable, read per
 * sweep so tests and live re-tuning don't need a restart. Guard rail: never
 * allow a window under 14 days — a typo'd "9" or "0" must not mass-delete
 * recent history.
 */
function retentionDays(): number {
  const raw = process.env.TASKS_RETENTION_DAYS;
  const n = raw ? Number(raw) : 90;
  return Number.isFinite(n) && n >= 14 ? Math.floor(n) : 90;
}

const TERMINAL_STATUSES = [
  "completed",
  "completed_with_concerns",
  "failed",
  "cancelled",
] as const;

/**
 * Prune candidates. Ages by the latest lifecycle timestamp we have — a task
 * completed recently but created long ago must NOT be deleted. The COALESCE
 * predicate is unindexable, so `created_at < ?` (same cutoff) narrows it:
 * created_at is never later than completed_at or updated_at, so it drops no
 * candidate and lets the planner range-scan idx_tasks_created_at (queue 4br).
 * The unary `+status` keeps the planner off idx_tasks_status_started: the
 * four terminal statuses are nearly every row (rationale:
 * CANARY_DELIVERY_MISS_SQL in src/rituals/canary.ts).
 * Params: ...TERMINAL_STATUSES, cutoff, cutoff.
 */
export const RETENTION_CANDIDATES_SQL = `SELECT task_id, parent_task_id FROM tasks
       WHERE +status IN (${TERMINAL_STATUSES.map(() => "?").join(",")})
         AND COALESCE(completed_at, updated_at, created_at) < ?
         AND created_at < ?`;

/**
 * Operator ruling 2026-10-31 (queue 4au): a `blocked` task idle for more than
 * 7 days is terminal. Nothing else ever closes one (scope asks the router
 * could not re-run, BLOCKED replies that are not scope asks, scope asks inside
 * scheduled tasks). 7 matches STALLED_DAYS in src/detection/stalled-tasks.ts:
 * a row the stall detector starts flagging is the row this closes, so it is
 * flagged for at most one sweep instead of forever.
 */
const STALE_BLOCKED_DAYS = 7;

/** Params: closed-at (updated_at), closed-at (completed_at), idle cutoff. */
export const STALE_BLOCKED_CLOSE_SQL =
  "UPDATE tasks SET status = 'cancelled', error = 'stale blocked row, closed by retention', updated_at = ?, completed_at = ? WHERE status = 'blocked' AND updated_at < ?";

/** Per-transaction delete batch — bounds write-lock hold time. */
const BATCH_SIZE = 500;

export interface RetentionReport {
  cutoff: string;
  candidates: number;
  skippedParents: number;
  tasksDeleted: number;
  runsDeleted: number;
  outcomesDeleted: number;
  archivePath: string | null;
  /** `blocked` rows idle > STALE_BLOCKED_DAYS closed as `cancelled` this run. */
  staleBlockedClosed: number;
  /** Candidates kept because an active rated case resolves to them. */
  ratedCaseKept: number;
}

/**
 * The task ids the active rated cases resolve to, by the same rule the paid
 * check's context rebuild uses (`ratedCaseTaskId`). Mined cases and inactive
 * rated cases give none.
 */
function ratedCaseTaskIds(db: ReturnType<typeof getDatabase>): Set<string> {
  const rows = db
    .prepare(
      "SELECT case_id, mined_from FROM mined_test_cases WHERE source = 'flywheel' AND active = 1",
    )
    .all() as Array<{ case_id: string; mined_from: string | null }>;
  const ids = new Set<string>();
  for (const r of rows) {
    const id = ratedCaseTaskId(r.case_id, r.mined_from);
    if (id) ids.add(id);
  }
  return ids;
}

/**
 * Telemetry tables with no retention policy (design audit D5, 2026-09-10):
 * `scope_telemetry` (+1.8 MB/mo) and `recall_audit` (+2.8 MB/mo). Pure
 * per-turn instrumentation, not memories (`conversations` /
 * `conversation_embeddings` are untouched). Windows differ by consumer:
 * scope_telemetry's readers take a `days` parameter (case-miner, mc-ctl
 * scope stats) → 90 d; recall_audit is read ALL-TIME by `mc-ctl
 * recall-modes`, `jme-stats` and `jme-signals` (whose success criterion is
 * "vs the first 4 weeks", jme rows since 2026-07-14) → 180 d, which keeps
 * that baseline until the overdue JME verdict is ruled (qa C3). Both
 * DELETEs use the created_at index (114 ms measured on a live copy).
 */
const SCOPE_TELEMETRY_RETENTION_DAYS = 90;
const RECALL_AUDIT_RETENTION_DAYS = 180;
/**
 * Operator ruling 2026-12-28: this long after the answer, a `tool_approvals`
 * row loses its details (args_json, summary); the record itself stays.
 */
const APPROVAL_DETAILS_RETENTION_DAYS = 90;

function cutoffFor(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
}

export function pruneTelemetry(now = new Date()): {
  scopeTelemetry: number;
  recallAudit: number;
  approvalDetails: number;
} {
  const db = getDatabase();
  let scopeTelemetry = 0;
  let recallAudit = 0;
  let approvalDetails = 0;
  // The rows of a request an active rated case resolves to stay; a row
  // without a task is pruned by age as before.
  writeWithRetry(() => {
    const kept = JSON.stringify([...ratedCaseTaskIds(db)]);
    scopeTelemetry = db
      .prepare(
        "DELETE FROM scope_telemetry WHERE created_at < ? AND (task_id IS NULL OR task_id NOT IN (SELECT value FROM json_each(?)))",
      )
      .run(cutoffFor(now, SCOPE_TELEMETRY_RETENTION_DAYS), kept).changes;
  });
  writeWithRetry(() => {
    recallAudit = db
      .prepare("DELETE FROM recall_audit WHERE created_at < ?")
      .run(cutoffFor(now, RECALL_AUDIT_RETENTION_DAYS)).changes;
  });
  // decided_at is stored in the ISO `T…Z` form, so the cut-off is too (not
  // cutoffFor's). A pending row has no decided_at and never matches.
  writeWithRetry(() => {
    approvalDetails = db
      .prepare(
        "UPDATE tool_approvals SET args_json = '{}', summary = NULL WHERE decided_at < ? AND (args_json <> '{}' OR summary IS NOT NULL)",
      )
      .run(
        new Date(now.getTime() - APPROVAL_DETAILS_RETENTION_DAYS * 86_400_000).toISOString(),
      ).changes;
  });
  return { scopeTelemetry, recallAudit, approvalDetails };
}

/**
 * Run one retention sweep. Returns counts; writes the archive file only when
 * there is something to delete. Exported for tests and the daily cron.
 */
export function runTasksRetention(
  dataDir = "./data",
  now = new Date(),
): RetentionReport {
  const db = getDatabase();
  const cutoff = new Date(now.getTime() - retentionDays() * 86_400_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);

  // Queue 4au: close stale `blocked` rows BEFORE the prune pass. They get
  // completed_at = now, so the pass below never deletes them in the same run;
  // they age out under the normal window later. A failure here (busy db)
  // must never skip the day's prune pass: warn and continue with 0.
  const closedAt = cutoffFor(now, 0);
  let staleBlockedClosed = 0;
  try {
    staleBlockedClosed = writeWithRetry(
      () =>
        db
          .prepare(STALE_BLOCKED_CLOSE_SQL)
          .run(closedAt, closedAt, cutoffFor(now, STALE_BLOCKED_DAYS)).changes,
    );
  } catch (err) {
    console.warn("[retention] stale blocked close failed:", errMsg(err));
  }

  const candidates = db
    .prepare(RETENTION_CANDIDATES_SQL)
    .all(...TERMINAL_STATUSES, cutoff, cutoff) as Array<{
    task_id: string;
    parent_task_id: string | null;
  }>;

  const report: RetentionReport = {
    cutoff,
    candidates: candidates.length,
    skippedParents: 0,
    tasksDeleted: 0,
    runsDeleted: 0,
    outcomesDeleted: 0,
    archivePath: null,
    staleBlockedClosed,
    ratedCaseKept: 0,
  };
  if (candidates.length === 0) return report;

  // Fixpoint exclusion: drop any candidate that has a child OUTSIDE the
  // delete set (in-flight or too recent). Loop because removing a parent
  // can expose ITS parent to the same rule.
  const deletable = new Set(candidates.map((c) => c.task_id));
  // A task kept for an active rated case leaves the set BEFORE the fixpoint,
  // so the parent rule keeps its ancestors too.
  for (const id of ratedCaseTaskIds(db)) {
    if (deletable.delete(id)) report.ratedCaseKept++;
  }
  const childrenByParent = db
    .prepare(
      `SELECT parent_task_id AS parent, task_id AS child FROM tasks
       WHERE parent_task_id IS NOT NULL`,
    )
    .all() as Array<{ parent: string; child: string }>;
  let changed = true;
  while (changed) {
    changed = false;
    for (const { parent, child } of childrenByParent) {
      if (deletable.has(parent) && !deletable.has(child)) {
        deletable.delete(parent);
        report.skippedParents++;
        changed = true;
      }
    }
  }
  if (deletable.size === 0) return report;

  // LEAF-FIRST ordering (R1 audit fix): tasks.parent_task_id is a
  // self-referential FK with foreign_keys=ON, and deletes run in 500-row
  // batches, each its own transaction. A parent deleted in batch N while its
  // child waits in batch N+1 fails the FK check at statement end. Sorting by
  // subtree depth (deepest first) guarantees every child is deleted in the
  // same or an earlier batch than its parent. (Within one statement SQLite
  // checks immediate FKs at statement conclusion, so same-batch pairs are
  // fine in either order — the sort covers the cross-batch case.)
  const parentOf = new Map<string, string>();
  for (const { parent, child } of childrenByParent) {
    if (deletable.has(child) && deletable.has(parent)) {
      parentOf.set(child, parent);
    }
  }
  const depthCache = new Map<string, number>();
  const depthOf = (id: string): number => {
    const hit = depthCache.get(id);
    if (hit !== undefined) return hit;
    const parent = parentOf.get(id);
    const d = parent ? depthOf(parent) + 1 : 0;
    depthCache.set(id, d);
    return d;
  };
  const ids = [...deletable].sort((x, y) => depthOf(y) - depthOf(x));

  // Archive BEFORE delete: full task + run rows as JSONL, gzipped.
  const archiveDir = join(dataDir, "archive");
  mkdirSync(archiveDir, { recursive: true });
  const stamp = now.toISOString().replace(/[:T]/g, "-").slice(0, 19);
  const archivePath = join(archiveDir, `tasks-retention-${stamp}.jsonl.gz`);
  const lines: string[] = [];
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const ph = batch.map(() => "?").join(",");
    for (const row of db
      .prepare(`SELECT * FROM tasks WHERE task_id IN (${ph})`)
      .all(...batch)) {
      lines.push(JSON.stringify({ table: "tasks", row }));
    }
    for (const row of db
      .prepare(`SELECT * FROM runs WHERE task_id IN (${ph})`)
      .all(...batch)) {
      lines.push(JSON.stringify({ table: "runs", row }));
    }
  }
  writeFileSync(archivePath, gzipSync(lines.join("\n") + "\n"));
  report.archivePath = archivePath;

  // Batched deletes: FK holders first (runs, a2a_contexts), then outcomes and
  // completion facts, then tasks (leaf-first across batches — see the sort
  // above). Counts are RETURNED from the retry callback, never accumulated
  // inside it — on a SQLITE_BUSY retry the tx rolls back but an outer `+=`
  // would keep the failed attempt's count.
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const batch = ids.slice(i, i + BATCH_SIZE);
    const ph = batch.map(() => "?").join(",");
    const res = writeWithRetry(() =>
      db.transaction(() => {
        const runs = db
          .prepare(`DELETE FROM runs WHERE task_id IN (${ph})`)
          .run(...batch).changes;
        db.prepare(`DELETE FROM a2a_contexts WHERE task_id IN (${ph})`).run(
          ...batch,
        );
        const outcomes = db
          .prepare(`DELETE FROM task_outcomes WHERE task_id IN (${ph})`)
          .run(...batch).changes;
        db.prepare(
          `DELETE FROM task_completion_facts WHERE task_id IN (${ph})`,
        ).run(...batch);
        const tasks = db
          .prepare(`DELETE FROM tasks WHERE task_id IN (${ph})`)
          .run(...batch).changes;
        return { runs, outcomes, tasks };
      })(),
    );
    report.runsDeleted += res.runs;
    report.outcomesDeleted += res.outcomes;
    report.tasksDeleted += res.tasks;
  }

  // Archive rotation (R1 audit fix): without this, data/archive/ grows one
  // gzip per sweep forever — a retention feature must not spawn its own
  // unbounded artifact. 365d keeps a year of recovery window.
  pruneOldArchives(archiveDir, now);

  return report;
}
