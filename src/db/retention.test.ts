/**
 * tasks/runs retention sweep — safety invariants (2026-07-05, Phase 4.4).
 * Real schema through initDatabase(":memory:"): the invariants live in SQL +
 * the fixpoint exclusion, and the batch-ordering invariant only exists under
 * the real FK topology (tasks self-FK on parent_task_id, runs + a2a_contexts
 * referencing tasks, foreign_keys=ON), so the tests run on the real tables
 * with their CHECK and NOT NULL constraints.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import {
  existsSync,
  readFileSync,
  rmSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
} from "node:fs";
import { gunzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { initDatabase, closeDatabase } from "./index.js";
import {
  runTasksRetention,
  pruneTelemetry,
  STALE_BLOCKED_CLOSE_SQL,
} from "./retention.js";

const NOW = new Date("2026-07-05T12:00:00Z");
const OLD = "2026-01-01 00:00:00"; // far past the 90d cutoff
const RECENT = "2026-07-01 00:00:00"; // inside the window

function insertTask(
  id: string,
  status: string,
  at: string,
  parent: string | null = null,
): void {
  db.prepare(
    `INSERT INTO tasks (task_id, parent_task_id, title, description, status, created_at, updated_at, completed_at)
     VALUES (?, ?, 't', 'd', ?, ?, ?, ?)`,
  ).run(id, parent, status, at, at, at);
}

let db: Database.Database;
let dataDir: string;

beforeEach(() => {
  db = initDatabase(":memory:");
  dataDir = mkdtempSync(join(tmpdir(), "retention-test-"));
});

afterEach(() => {
  closeDatabase();
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.TASKS_RETENTION_DAYS;
});

describe("runTasksRetention", () => {
  it("archives then deletes old terminal tasks with their runs and outcomes", () => {
    insertTask("old-done", "completed", OLD);
    db.prepare(
      "INSERT INTO runs (run_id, task_id, agent_type, input, output) VALUES (?, ?, 'fast', 'in', ?)",
    ).run("run-old-done", "old-done", "big blob");
    db.prepare(
      "INSERT INTO task_outcomes (task_id, classified_as, ran_on) VALUES (?, 'fast', 'fast')",
    ).run("old-done");
    // A task inside the window with its own run: neither is archived.
    insertTask("recent-keep", "completed", RECENT);
    db.prepare(
      "INSERT INTO runs (run_id, task_id, agent_type, input) VALUES ('run-recent-keep', 'recent-keep', 'fast', 'in')",
    ).run();

    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(1);
    expect(r.runsDeleted).toBe(1);
    expect(r.outcomesDeleted).toBe(1);
    expect(db.prepare("SELECT task_id FROM tasks").all()).toEqual([
      { task_id: "recent-keep" },
    ]);

    // Archive exists and contains both rows
    expect(r.archivePath).not.toBeNull();
    expect(existsSync(r.archivePath!)).toBe(true);
    const lines = gunzipSync(readFileSync(r.archivePath!))
      .toString()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    // Exactly the deleted rows are archived, nothing from the kept task.
    const archived = (table: string, key: string) =>
      lines.filter((l) => l.table === table).map((l) => l.row[key]);
    expect(archived("tasks", "task_id")).toEqual(["old-done"]);
    expect(archived("runs", "run_id")).toEqual(["run-old-done"]);
    // Full real rows (SELECT *), so a restore has every NOT NULL column.
    expect(lines.find((l) => l.table === "tasks")?.row).toMatchObject({
      task_id: "old-done",
      title: "t",
      description: "d",
      retry_count: 0,
    });
    expect(lines.find((l) => l.table === "runs")?.row).toMatchObject({
      run_id: "run-old-done",
      task_id: "old-done",
      agent_type: "fast",
      input: "in",
      output: "big blob",
    });
  });

  it("a deleted task's completion-facts row goes with it, unarchived; a kept task's stays", () => {
    insertTask("old-facts", "completed_with_concerns", OLD);
    insertTask("recent-facts", "completed", RECENT);
    const facts = db.prepare(
      "INSERT INTO task_completion_facts (task_id, build, concern_detail) VALUES (?, 'abc1234', ?)",
    );
    facts.run("old-facts", "sin datos del día");
    facts.run("recent-facts", null);

    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(1);
    expect(
      db.prepare("SELECT task_id FROM task_completion_facts ORDER BY task_id").all(),
    ).toEqual([{ task_id: "recent-facts" }]);
    const tables = gunzipSync(readFileSync(r.archivePath!))
      .toString()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l).table);
    expect([...new Set(tables)].sort()).toEqual(["tasks"]);
  });

  it("NEVER touches in-flight tasks regardless of age", () => {
    // Every non-terminal status the real status CHECK allows, except
    // `blocked` (closed by its own rule below).
    const inFlight = ["running", "pending", "classifying", "queued", "needs_context"];
    for (const status of inFlight) {
      insertTask(`old-${status}`, status, OLD);
    }
    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(0);
    expect(db.prepare("SELECT COUNT(*) n FROM tasks").get()).toEqual({
      n: inFlight.length,
    });
    expect(r.archivePath).toBeNull(); // nothing to archive
  });

  it("keeps recent terminal tasks (inside the window)", () => {
    insertTask("recent-done", "completed", RECENT);
    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(0);
  });

  it("boundary: only rows strictly older than the 90 d cutoff are pruned — a row exactly at it survives", () => {
    const CUTOFF = "2026-04-06 12:00:00"; // NOW - 90 d exactly
    insertTask("at-cutoff", "completed", CUTOFF);
    // Created earlier, last lifecycle stamp exactly at the cutoff.
    db.prepare(
      `INSERT INTO tasks (task_id, title, description, status, created_at, updated_at, completed_at)
       VALUES ('completed-at-cutoff', 't', 'd', 'completed', ?, ?, ?)`,
    ).run(OLD, CUTOFF, CUTOFF);
    insertTask("past-cutoff", "completed", "2026-04-06 11:59:59"); // 1 s older
    const r = runTasksRetention(dataDir, NOW);
    expect(r.cutoff).toBe(CUTOFF);
    expect(r.tasksDeleted).toBe(1);
    expect(
      db.prepare("SELECT task_id FROM tasks ORDER BY task_id").all(),
    ).toEqual([{ task_id: "at-cutoff" }, { task_id: "completed-at-cutoff" }]);
  });

  it("ages by the LATEST lifecycle timestamp — old created_at but recent completion survives", () => {
    db.prepare(
      `INSERT INTO tasks (task_id, title, description, status, created_at, updated_at, completed_at)
       VALUES ('long-runner', 't', 'd', 'completed', ?, ?, ?)`,
    ).run(OLD, RECENT, RECENT);
    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(0);
  });

  it("skips a parent whose child survives (no orphaned children) — transitively", () => {
    insertTask("grandparent", "completed", OLD);
    insertTask("parent", "completed", OLD, "grandparent");
    insertTask("child-recent", "completed", RECENT, "parent");
    insertTask("unrelated-old", "failed", OLD);

    const r = runTasksRetention(dataDir, NOW);
    // parent kept (recent child), grandparent kept (surviving child = parent)
    expect(r.skippedParents).toBe(2);
    expect(r.tasksDeleted).toBe(1); // only unrelated-old
    const remaining = db
      .prepare("SELECT task_id FROM tasks ORDER BY task_id")
      .all()
      .map((x) => (x as { task_id: string }).task_id);
    expect(remaining).toEqual(["child-recent", "grandparent", "parent"]);
  });

  it("deletes a whole old subtree together", () => {
    insertTask("p", "completed", OLD);
    insertTask("c1", "failed", OLD, "p");
    insertTask("c2", "cancelled", OLD, "p");
    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(3);
    expect(r.skippedParents).toBe(0);
  });

  it("enforces the 14-day floor on TASKS_RETENTION_DAYS misconfig", () => {
    process.env.TASKS_RETENTION_DAYS = "0"; // typo'd config
    insertTask("done-30d-ago", "completed", "2026-06-05 00:00:00");
    const r = runTasksRetention(dataDir, NOW);
    // Floor kicks in → effective window stays 90d → 30d-old row survives
    expect(r.tasksDeleted).toBe(0);
  });

  it("returns a zero report on an empty database", () => {
    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({
      candidates: 0,
      tasksDeleted: 0,
      runsDeleted: 0,
      archivePath: null,
    });
  });

  it("deletes a >BATCH_SIZE subtree without tripping the self-FK across batches (R1 fix)", () => {
    // Parent + 600 children: with naive candidate ordering the parent can land
    // in an earlier delete batch than some children → FK error under
    // foreign_keys=ON. The leaf-first depth sort must make this pass.
    insertTask("mega-parent", "completed", OLD);
    const insert = db.prepare(
      `INSERT INTO tasks (task_id, parent_task_id, title, description, status, created_at, updated_at, completed_at)
       VALUES (?, 'mega-parent', 't', 'd', 'completed', ?, ?, ?)`,
    );
    for (let i = 0; i < 600; i++) insert.run(`child-${i}`, OLD, OLD, OLD);

    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(601);
    expect(db.prepare("SELECT COUNT(*) n FROM tasks").get()).toEqual({ n: 0 });
    // Every deleted task is archived, across both 500-row batches.
    const archivedIds = gunzipSync(readFileSync(r.archivePath!))
      .toString()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.table === "tasks")
      .map((l) => l.row.task_id as string);
    expect(archivedIds).toHaveLength(601);
    expect(new Set(archivedIds).size).toBe(601);
  });

  it("deletes a2a_contexts rows referencing deleted tasks (FK holder)", () => {
    insertTask("ctx-task", "completed", OLD);
    db.prepare(
      "INSERT INTO a2a_contexts (context_id, task_id, created_at) VALUES ('c1', 'ctx-task', ?)",
    ).run(OLD);
    const r = runTasksRetention(dataDir, NOW);
    expect(r.tasksDeleted).toBe(1);
    expect(db.prepare("SELECT COUNT(*) n FROM a2a_contexts").get()).toEqual({
      n: 0,
    });
  });

  it("rotates archives older than a year", () => {
    // Seed a stale archive, then trigger a sweep that deletes something.
    const stale = join(dataDir, "archive");
    mkdirSync(stale, { recursive: true });
    const staleFile = join(
      stale,
      "tasks-retention-2024-01-01-00-00-00.jsonl.gz",
    );
    writeFileSync(staleFile, "old");
    const old = new Date("2024-01-01T00:00:00Z");
    utimesSync(staleFile, old, old);

    insertTask("old-done-2", "completed", OLD);
    runTasksRetention(dataDir, NOW);
    expect(existsSync(staleFile)).toBe(false);
  });
});

describe("stale blocked close (queue 4au)", () => {
  const D8 = "2026-06-27 12:00:00"; // 8 d before NOW
  const D6 = "2026-06-29 12:00:00"; // 6 d before NOW
  const NOW_SQL = "2026-07-05 12:00:00";
  const row = (id: string) =>
    db
      .prepare(
        "SELECT status, error, updated_at, completed_at FROM tasks WHERE task_id = ?",
      )
      .get(id) as {
      status: string;
      error: string | null;
      updated_at: string;
      completed_at: string | null;
    };

  it("closes a blocked row idle 8 d as cancelled with the note, completed_at set, never pruned in the same run", () => {
    db.prepare(
      "INSERT INTO tasks (task_id, title, description, status, created_at, updated_at) VALUES ('b8', 't', 'd', 'blocked', ?, ?)",
    ).run(D8, D8);
    const r = runTasksRetention(dataDir, NOW);
    expect(r.staleBlockedClosed).toBe(1);
    expect(r.tasksDeleted).toBe(0);
    expect(row("b8")).toEqual({
      status: "cancelled",
      error: "stale blocked row, closed by retention",
      updated_at: NOW_SQL,
      completed_at: NOW_SQL,
    });
  });

  it("leaves a blocked row idle 6 d untouched", () => {
    insertTask("b6", "blocked", D6);
    const r = runTasksRetention(dataDir, NOW);
    expect(r.staleBlockedClosed).toBe(0);
    expect(row("b6")).toEqual({
      status: "blocked",
      error: null,
      updated_at: D6,
      completed_at: D6,
    });
  });

  it("never touches needs_context, running, queued, pending or a terminal row idle 8 d", () => {
    const statuses = [
      "needs_context",
      "running",
      "queued",
      "pending",
      "completed",
      "completed_with_concerns",
      "failed",
      "cancelled",
    ];
    for (const st of statuses) insertTask(`x-${st}`, st, D8);
    const r = runTasksRetention(dataDir, NOW);
    expect(r.staleBlockedClosed).toBe(0);
    for (const st of statuses) {
      expect(row(`x-${st}`)).toEqual({
        status: st,
        error: null,
        updated_at: D8,
        completed_at: D8,
      });
    }
  });

  it("boundary: updated_at exactly at the 7 d cutoff is untouched, one second older is closed", () => {
    insertTask("at-cutoff", "blocked", "2026-06-28 12:00:00"); // NOW - 7 d exactly
    insertTask("past-cutoff", "blocked", "2026-06-28 11:59:59"); // 1 s older
    const r = runTasksRetention(dataDir, NOW);
    expect(r.staleBlockedClosed).toBe(1);
    expect(row("at-cutoff").status).toBe("blocked");
    expect(row("past-cutoff").status).toBe("cancelled");
  });

  it("a failing close warns, reports 0 and still runs the prune pass", () => {
    insertTask("b8", "blocked", D8);
    insertTask("old-done", "completed", OLD);
    const realPrepare = db.prepare.bind(db);
    // The real writeWithRetry retries a busy error a bounded number of times,
    // then rethrows it; the sweep must warn with that error and go on.
    const prep = vi
      .spyOn(db, "prepare")
      .mockImplementation(((sql: string) => {
        if (sql === STALE_BLOCKED_CLOSE_SQL) throw new Error("SQLITE_BUSY: database is locked");
        return realPrepare(sql);
      }) as typeof db.prepare);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const r = runTasksRetention(dataDir, NOW);
      expect(r.staleBlockedClosed).toBe(0);
      expect(r.tasksDeleted).toBe(1);
      expect(row("b8").status).toBe("blocked");
      expect(warn).toHaveBeenCalledWith(
        "[retention] stale blocked close failed:",
        "SQLITE_BUSY: database is locked",
      );
    } finally {
      prep.mockRestore();
      warn.mockRestore();
    }
  });

  it("is idempotent: a second run closes 0", () => {
    insertTask("b8", "blocked", D8);
    expect(runTasksRetention(dataDir, NOW).staleBlockedClosed).toBe(1);
    expect(runTasksRetention(dataDir, NOW).staleBlockedClosed).toBe(0);
    expect(row("b8").status).toBe("cancelled");
  });

  it("a row closed by this rule is pruned by the terminal pass once past the 90 d window", () => {
    insertTask("b8", "blocked", D8);
    expect(runTasksRetention(dataDir, NOW).staleBlockedClosed).toBe(1);
    const at89 = new Date(NOW.getTime() + 89 * 86_400_000);
    expect(runTasksRetention(dataDir, at89).tasksDeleted).toBe(0);
    const at91 = new Date(NOW.getTime() + 91 * 86_400_000);
    const r = runTasksRetention(dataDir, at91);
    expect(r.staleBlockedClosed).toBe(0);
    expect(r.tasksDeleted).toBe(1);
    expect(db.prepare("SELECT COUNT(*) n FROM tasks").get()).toEqual({ n: 0 });
  });

  it("pins the statement and its call site: prepared inside runTasksRetention, before the prune pass", () => {
    expect(STALE_BLOCKED_CLOSE_SQL).toBe(
      "UPDATE tasks SET status = 'cancelled', error = 'stale blocked row, closed by retention', updated_at = ?, completed_at = ? WHERE status = 'blocked' AND updated_at < ?",
    );
    const src = readFileSync(new URL("./retention.ts", import.meta.url), "utf8");
    const fn = src.indexOf("export function runTasksRetention(");
    const call = src.indexOf(".prepare(STALE_BLOCKED_CLOSE_SQL)");
    const prune = src.indexOf(".prepare(RETENTION_CANDIDATES_SQL)");
    expect(fn).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(fn);
    expect(prune).toBeGreaterThan(call);
    expect(src).toContain("const STALE_BLOCKED_DAYS = 7;");
  });
});

describe("rated-case exemption (operator ruling 2026-12-17)", () => {
  function insertCase(
    caseId: string,
    opts: {
      source?: string;
      active?: number;
      minedFrom?: string | null;
      sourceTaskId?: string | null;
    } = {},
  ): void {
    db.prepare(
      `INSERT INTO mined_test_cases (case_id, category, input, expected, source, active, mined_from, source_task_id)
       VALUES (?, 'tool_selection', '{"message":"m"}', '{"tools":["t"]}', ?, ?, ?, ?)`,
    ).run(
      caseId,
      opts.source ?? "flywheel",
      opts.active ?? 1,
      opts.minedFrom === undefined ? null : opts.minedFrom,
      opts.sourceTaskId ?? null,
    );
  }
  function insertTelemetry(taskId: string | null, at: string): void {
    db.prepare(
      "INSERT INTO scope_telemetry (task_id, message, created_at) VALUES (?, 'm', ?)",
    ).run(taskId, at);
  }
  const taskIds = () =>
    db
      .prepare("SELECT task_id FROM tasks ORDER BY task_id")
      .all()
      .map((x) => (x as { task_id: string }).task_id);
  const telemetryTasks = () =>
    db
      .prepare("SELECT task_id FROM scope_telemetry ORDER BY id")
      .all()
      .map((x) => (x as { task_id: string | null }).task_id);

  it("keeps an old finished task of an active rated case, with its telemetry row, and counts it; nothing of it is archived", () => {
    insertTask("task-zz-1", "completed", OLD);
    insertTask("task-zz-2", "completed", OLD);
    insertTelemetry("task-zz-1", OLD);
    insertCase("flywheel-auto-task-zz-1", {
      minedFrom: "flywheel:excelente:task-zz-1",
    });

    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({
      candidates: 2,
      ratedCaseKept: 1,
      tasksDeleted: 1,
      skippedParents: 0,
    });
    expect(taskIds()).toEqual(["task-zz-1"]);
    const archived = gunzipSync(readFileSync(r.archivePath!))
      .toString()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l))
      .filter((l) => l.table === "tasks")
      .map((l) => l.row.task_id as string);
    expect(archived).toEqual(["task-zz-2"]);

    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(0);
    expect(telemetryTasks()).toEqual(["task-zz-1"]);
  });

  it.each([
    ["the rated case is inactive", { source: "flywheel", active: 0 }],
    ["the case is mined, not rated", { source: "mined", active: 1 }],
  ])("deletes the task and its telemetry row as before when %s", (_why, opts) => {
    insertTask("task-zz-1", "completed", OLD);
    insertTelemetry("task-zz-1", OLD);
    insertCase("flywheel-auto-task-zz-1", {
      ...opts,
      minedFrom: "flywheel:excelente:task-zz-1",
      sourceTaskId: "task-zz-1",
    });

    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({ ratedCaseKept: 0, tasksDeleted: 1 });
    expect(taskIds()).toEqual([]);
    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(1);
    expect(telemetryTasks()).toEqual([]);
  });

  it("deletes the task and its telemetry row as before when no case points at it", () => {
    insertTask("task-zz-1", "completed", OLD);
    insertTelemetry("task-zz-1", OLD);
    insertCase("flywheel-auto-task-zz-9", {
      minedFrom: "flywheel:excelente:task-zz-9",
    });

    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({ ratedCaseKept: 0, tasksDeleted: 1 });
    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(1);
  });

  it("a kept task keeps its old parent (parent rule) and loses its old child", () => {
    insertTask("task-zz-p", "completed", OLD);
    insertTask("task-zz-1", "completed", OLD, "task-zz-p");
    insertTask("task-zz-c", "completed", OLD, "task-zz-1");
    insertCase("flywheel-auto-task-zz-1", {
      minedFrom: "flywheel:excelente:task-zz-1",
    });

    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({
      candidates: 3,
      ratedCaseKept: 1,
      skippedParents: 1,
      tasksDeleted: 1,
    });
    expect(taskIds()).toEqual(["task-zz-1", "task-zz-p"]);
  });

  it("counts only the rated task the age rule would have deleted, not a recent one", () => {
    insertTask("task-zz-1", "completed", OLD);
    insertTask("task-zz-2", "completed", RECENT);
    insertCase("flywheel-auto-task-zz-1", {
      minedFrom: "flywheel:excelente:task-zz-1",
    });
    insertCase("flywheel-auto-task-zz-2", {
      minedFrom: "flywheel:excelente:task-zz-2",
    });

    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({
      candidates: 1,
      ratedCaseKept: 1,
      tasksDeleted: 0,
    });
    expect(taskIds()).toEqual(["task-zz-1", "task-zz-2"]);
  });

  it("the telemetry sweep keeps only the rated request's row among old rows", () => {
    insertCase("flywheel-auto-task-zz-1", {
      minedFrom: "flywheel:excelente:task-zz-1",
    });
    insertTelemetry("task-zz-1", OLD);
    insertTelemetry("task-zz-2", OLD);
    insertTelemetry(null, OLD);
    insertTelemetry("task-zz-2", RECENT);

    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(2);
    expect(telemetryTasks()).toEqual(["task-zz-1", "task-zz-2"]);
  });

  it.each([
    ["deleted", "DELETE FROM mined_test_cases"],
    ["set inactive", "UPDATE mined_test_cases SET active = 0"],
  ])("after the case row is %s, the next sweep deletes the task and its telemetry row", (_how, sql) => {
    insertTask("task-zz-1", "completed", OLD);
    insertTelemetry("task-zz-1", OLD);
    insertCase("flywheel-auto-task-zz-1", {
      minedFrom: "flywheel:excelente:task-zz-1",
    });
    expect(runTasksRetention(dataDir, NOW).tasksDeleted).toBe(0);
    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(0);

    db.prepare(sql).run();
    const r = runTasksRetention(dataDir, NOW);
    expect(r).toMatchObject({ ratedCaseKept: 0, tasksDeleted: 1 });
    expect(taskIds()).toEqual([]);
    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(1);
  });

  it.each([
    ["automatic id, automatic origin", "flywheel-auto-task-zz-1", "flywheel:excelente:task-zz-1", true],
    ["automatic id, no origin", "flywheel-auto-task-zz-1", null, true],
    ["hand-made origin", "flywheel-zz-pin", "flywheel:task:task-zz-1", true],
    ["automatic id, unrelated origin", "flywheel-auto-task-zz-1", "flywheel:manual", false],
  ] as const)("resolves the request as the context rebuild does: %s", (_form, caseId, minedFrom, kept) => {
    insertTask("task-zz-1", "completed", OLD);
    insertTelemetry("task-zz-1", OLD);
    insertCase(caseId, { minedFrom });

    const r = runTasksRetention(dataDir, NOW);
    expect(r.ratedCaseKept).toBe(kept ? 1 : 0);
    expect(taskIds()).toEqual(kept ? ["task-zz-1"] : []);
    expect(pruneTelemetry(NOW).scopeTelemetry).toBe(kept ? 0 : 1);
  });
});

describe("pruneTelemetry (design audit D5)", () => {
  it("drops scope_telemetry older than 90 d and recall_audit older than 180 d (all-time mc-ctl readers keep their baseline), nothing else", () => {
    const D120 = "2026-03-07 00:00:00"; // 120 d before NOW: past 90, inside 180
    for (const t of [OLD, D120, RECENT]) {
      db.prepare(
        "INSERT INTO scope_telemetry (message, created_at) VALUES ('m', ?)",
      ).run(t);
      db.prepare(
        "INSERT INTO recall_audit (bank, query, source, created_at) VALUES ('b', 'q', 's', ?)",
      ).run(t);
    }
    const r = pruneTelemetry(NOW);
    expect(r).toEqual({ scopeTelemetry: 2, recallAudit: 1, approvalDetails: 0 });
    expect(db.prepare("SELECT created_at FROM scope_telemetry").all()).toEqual([{ created_at: RECENT }]);
    expect(db.prepare("SELECT created_at FROM recall_audit ORDER BY created_at").all()).toEqual([
      { created_at: D120 },
      { created_at: RECENT },
    ]);
  });
});

describe("pruneTelemetry — details of answered confirmations (operator ruling 2026-12-28)", () => {
  // NOW - 90 d is 2026-04-06T12:00:00.000Z. The rows around it share its date,
  // where a `T` and a space at position 10 sort differently.
  const AT_CUTOFF = "2026-04-06T12:00:00.000Z";
  const ONE_SECOND_OLDER = "2026-04-06T11:59:59.000Z";
  const ONE_SECOND_YOUNGER = "2026-04-06T12:00:01.000Z";
  const ASKED = "2026-01-01T00:00:00.000Z";
  const ARGS = '{"text":"made-up text"}';

  function insertApproval(
    decidedAt: string | null,
    args = ARGS,
    summary: string | null = "made-up summary",
  ): number {
    return Number(
      db
        .prepare(
          `INSERT INTO tool_approvals (thread_key, tool, args_sha256, args_json, summary, requested_at, decided_at, decision, approver, task_id)
           VALUES ('thread-zz', 'tool_zz', 'sha-zz', ?, ?, ?, ?, ?, ?, 'task-zz-1')`,
        )
        .run(
          args,
          summary,
          ASKED,
          decidedAt,
          decidedAt ? "confirmed" : "pending",
          decidedAt ? "approver-zz" : null,
        ).lastInsertRowid,
    );
  }
  const approval = (id: number) =>
    db.prepare("SELECT * FROM tool_approvals WHERE id = ?").get(id) as Record<string, unknown>;

  it("blanks args_json and summary at ninety days and a second, and changes no other column", () => {
    const id = insertApproval(ONE_SECOND_OLDER);
    const before = approval(id);
    expect(before).toMatchObject({ args_json: ARGS, summary: "made-up summary" });
    expect(pruneTelemetry(NOW).approvalDetails).toBe(1);
    expect(approval(id)).toEqual({ ...before, args_json: "{}", summary: null });
  });

  it.each([
    ["ninety days less a second", ONE_SECOND_YOUNGER],
    ["exactly ninety days", AT_CUTOFF],
  ])("keeps the details at %s, however old the question is", (_age, decidedAt) => {
    const id = insertApproval(decidedAt);
    const before = approval(id);
    expect(pruneTelemetry(NOW).approvalDetails).toBe(0);
    expect(approval(id)).toEqual(before);
  });

  it("never touches a pending row, whatever its age", () => {
    const id = insertApproval(null);
    const before = approval(id);
    expect(pruneTelemetry(NOW).approvalDetails).toBe(0);
    expect(approval(id)).toEqual(before);
  });

  it("a second run blanks 0", () => {
    insertApproval(ONE_SECOND_OLDER);
    expect(pruneTelemetry(NOW).approvalDetails).toBe(1);
    expect(pruneTelemetry(NOW).approvalDetails).toBe(0);
  });

  it("counts a row that still holds either detail, not one already blank", () => {
    insertApproval(ONE_SECOND_OLDER, "{}", null);
    const onlySummary = insertApproval(ONE_SECOND_OLDER, "{}");
    const onlyArgs = insertApproval(ONE_SECOND_OLDER, ARGS, null);
    expect(pruneTelemetry(NOW).approvalDetails).toBe(2);
    for (const id of [onlySummary, onlyArgs]) {
      expect(approval(id)).toMatchObject({ args_json: "{}", summary: null });
    }
  });

  it("leaves the two telemetry counts as they were", () => {
    db.prepare("INSERT INTO scope_telemetry (message, created_at) VALUES ('m', ?)").run(OLD);
    db.prepare(
      "INSERT INTO recall_audit (bank, query, source, created_at) VALUES ('b', 'q', 's', ?)",
    ).run(OLD);
    for (let i = 0; i < 3; i++) insertApproval(ONE_SECOND_OLDER);
    expect(pruneTelemetry(NOW)).toEqual({ scopeTelemetry: 1, recallAudit: 1, approvalDetails: 3 });
  });
});
