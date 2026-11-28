/**
 * Schema migrations v20–v22 — one index each for three scheduled maintenance
 * statements: the evolution-log task count (idx_tasks_status_completed_updated),
 * pruneOldSignals' delete (idx_signals_collected_at) and the KB re-index read
 * of the registry rows (idx_jarvis_files_path_updated).
 *
 * Each statement read its whole table, long text columns included. These tests
 * run the REAL initDatabase (with the production index set from
 * ensureReactionsTable), pin the query plan of the statement each module
 * exports, and show that each function prepares exactly that statement.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase, SCHEMA_MIGRATION_HEAD } from "./index.js";
import { REINDEX_REGISTRY_ROWS_SQL, reindexJarvisKb } from "./jarvis-reindex.js";
import { EVOLUTION_LOG_TASK_COUNT_SQL, createEvolutionLogEntry } from "../rituals/evolution-log.js";
import { PRUNE_OLD_SIGNALS_SQL, getRecentSignals, pruneOldSignals } from "../intel/signal-store.js";
import { ensureReactionsTable } from "../reactions/store.js";

let tmpDbPath: string | null = null;
let tmpKbRoot: string | null = null;

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  if (tmpDbPath) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(tmpDbPath + suffix, { force: true });
    tmpDbPath = null;
  }
  if (tmpKbRoot) {
    rmSync(tmpKbRoot, { recursive: true, force: true });
    tmpKbRoot = null;
  }
});

const indexCols = (db: Database.Database, name: string): string[] =>
  (db.prepare(`PRAGMA index_info(${name})`).all() as Array<{ name: string }>).map(
    (c) => c.name,
  );

const plan = (db: Database.Database, sql: string, ...params: unknown[]): string =>
  (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string;
    }>
  )
    .map((r) => r.detail)
    .join("\n");

/** The SQL texts the open database prepares while `fn` runs. */
const preparedDuring = (fn: () => unknown): string[] => {
  const spy = vi.spyOn(getDatabase(), "prepare");
  fn();
  const texts = spy.mock.calls.map((c) => c[0]);
  spy.mockRestore();
  return texts;
};

/** The statement getRecentSignals prepares with no source and no domain. */
const recentSignalsSql = (): string => {
  const texts = preparedDuring(() => getRecentSignals(24));
  expect(texts).toHaveLength(1);
  return texts[0];
};

const TASKS_COLS = ["status", "completed_at", "updated_at"];
const SIGNALS_COLS = ["collected_at"];
const FILES_COLS = ["path", "updated_at"];
const SINCE = "2026-10-09 06:00:00";

const TASK_COUNT_PLAN = "SCAN tasks USING COVERING INDEX idx_tasks_status_completed_updated";
const PRUNE_PLAN = "SEARCH signals USING INDEX idx_signals_collected_at (collected_at<?)";
const REGISTRY_PLAN = "SCAN jarvis_files USING COVERING INDEX idx_jarvis_files_path_updated";
const RECENT_PLAN = "SEARCH signals USING INDEX idx_signals_collected_at (collected_at>?)";

describe("migrations v20–v22 — maintenance statement indexes", () => {
  it("fresh DB: head is v22 with the three indexes on the expected columns", () => {
    initDatabase(":memory:");
    const db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(22);
    expect(SCHEMA_MIGRATION_HEAD).toBe(22);
    expect(indexCols(db, "idx_tasks_status_completed_updated")).toEqual(TASKS_COLS);
    expect(indexCols(db, "idx_signals_collected_at")).toEqual(SIGNALS_COLS);
    expect(indexCols(db, "idx_jarvis_files_path_updated")).toEqual(FILES_COLS);
  });

  it("fresh DB: the migrations apply as v1..v22, each version once and in order", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    initDatabase(":memory:");
    const applied = log.mock.calls
      .map((c) => /^\[db\] schema migration v(\d+) applied:/.exec(String(c[0])))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
    expect(applied).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
  });

  it("the evolution-log task count is answered from the covering index alone", () => {
    initDatabase(":memory:");
    ensureReactionsTable(getDatabase()); // production index set (idx_tasks_status_started)
    expect(plan(getDatabase(), EVOLUTION_LOG_TASK_COUNT_SQL, SINCE)).toBe(TASK_COUNT_PLAN);
  });

  it("pruneOldSignals' delete searches idx_signals_collected_at", () => {
    initDatabase(":memory:");
    expect(plan(getDatabase(), PRUNE_OLD_SIGNALS_SQL, 30)).toBe(PRUNE_PLAN);
  });

  it("getRecentSignals without a source or domain searches idx_signals_collected_at with no temp b-tree", () => {
    initDatabase(":memory:");
    expect(plan(getDatabase(), recentSignalsSql(), 24, 100)).toBe(RECENT_PLAN);
  });

  it("the KB re-index registry read is answered from the covering index alone", () => {
    initDatabase(":memory:");
    expect(plan(getDatabase(), REINDEX_REGISTRY_ROWS_SQL)).toBe(REGISTRY_PLAN);
  });

  it("the three exported statements have the expected text", () => {
    expect(EVOLUTION_LOG_TASK_COUNT_SQL.replace(/\s+/g, " ")).toBe(
      "SELECT COUNT(*) AS total, COALESCE(SUM(status IN ('completed','completed_with_concerns') AND COALESCE(completed_at, updated_at) >= ?), 0) AS completed FROM tasks",
    );
    expect(PRUNE_OLD_SIGNALS_SQL).toBe(
      "DELETE FROM signals WHERE collected_at < datetime('now', '-' || ? || ' days')",
    );
    expect(REINDEX_REGISTRY_ROWS_SQL).toBe("SELECT path, updated_at FROM jarvis_files");
  });

  it("each function prepares exactly the exported statement", () => {
    initDatabase(":memory:");
    expect(preparedDuring(() => createEvolutionLogEntry("2026-10-09", null))).toContain(
      EVOLUTION_LOG_TASK_COUNT_SQL,
    );
    expect(preparedDuring(() => pruneOldSignals(30))).toEqual([PRUNE_OLD_SIGNALS_SQL]);
    tmpKbRoot = mkdtempSync(join(tmpdir(), "mc-maint-idx-kb-"));
    const root = tmpKbRoot;
    expect(preparedDuring(() => reindexJarvisKb({ kbRoot: root }))).toEqual([
      REINDEX_REGISTRY_ROWS_SQL,
    ]);
  });

  it("the three statements return the same results through the indexes", () => {
    initDatabase(":memory:");
    const db = getDatabase();

    const task = db.prepare(
      `INSERT INTO tasks (task_id, spawn_type, title, description, status, created_at, updated_at, completed_at)
       VALUES (?, 'root', 't', 'd', ?, '2026-10-01 00:00:00', ?, ?)`,
    );
    task.run("done", "completed", "2026-10-09 07:00:00", "2026-10-09 07:00:00");
    task.run("concerns-no-completed-at", "completed_with_concerns", "2026-10-09 08:00:00", null);
    task.run("completed-before", "completed", "2026-10-09 09:00:00", "2026-10-08 23:00:00");
    task.run("pending", "pending", "2026-10-09 10:00:00", null);
    task.run("failed", "failed", "2026-10-09 11:00:00", "2026-10-09 11:00:00");
    expect(db.prepare(EVOLUTION_LOG_TASK_COUNT_SQL).get(SINCE)).toEqual({ total: 5, completed: 2 });

    const signal = db.prepare(
      `INSERT INTO signals (source, domain, signal_type, key, collected_at)
       VALUES ('src', 'dom', 'type', ?, datetime('now', ?))`,
    );
    signal.run("old-a", "-40 days");
    signal.run("old-b", "-31 days");
    signal.run("new-a", "-29 days");
    signal.run("new-b", "-1 days");
    expect(pruneOldSignals(30)).toBe(2);
    expect(
      (db.prepare("SELECT key FROM signals ORDER BY key").all() as Array<{ key: string }>).map(
        (r) => r.key,
      ),
    ).toEqual(["new-a", "new-b"]);

    const file = db.prepare(
      "INSERT INTO jarvis_files (id, path, title, content, updated_at) VALUES (?, ?, 't', 'c', ?)",
    );
    file.run("f1", "zeta.md", "2026-10-03 00:00:00");
    file.run("f2", "alpha.md", "2026-10-01 00:00:00");
    file.run("f3", "mid/beta.md", "2026-10-02 00:00:00");
    const rows = (db.prepare(REINDEX_REGISTRY_ROWS_SQL).all() as Array<{ path: string; updated_at: string }>)
      .map((r) => `${r.path}|${r.updated_at}`)
      .sort();
    const tableRows = (
      db.prepare("SELECT path, updated_at FROM jarvis_files NOT INDEXED").all() as Array<{
        path: string;
        updated_at: string;
      }>
    )
      .map((r) => `${r.path}|${r.updated_at}`)
      .sort();
    expect(rows).toEqual(tableRows);
    expect(rows).toEqual([
      "alpha.md|2026-10-01 00:00:00",
      "mid/beta.md|2026-10-02 00:00:00",
      "zeta.md|2026-10-03 00:00:00",
    ]);
  });

  it("existing v19 DB without the indexes: v20–v22 build them; a re-run pinned to 19 is a no-op", () => {
    initDatabase(":memory:");
    const recentSql = recentSignalsSql();
    closeDatabase();

    tmpDbPath = join(tmpdir(), `mc-maint-idx-${process.pid}-${Date.now()}.db`);
    initDatabase(tmpDbPath);
    closeDatabase();
    const raw = new Database(tmpDbPath);
    raw.exec(`
      DROP INDEX idx_tasks_status_completed_updated;
      DROP INDEX idx_signals_collected_at;
      DROP INDEX idx_jarvis_files_path_updated;
      PRAGMA user_version = 19;
    `);
    ensureReactionsTable(raw);
    // The pre-v20 shapes these migrations fix: each statement reads its whole table.
    expect(plan(raw, EVOLUTION_LOG_TASK_COUNT_SQL, SINCE)).toBe("SCAN tasks");
    expect(plan(raw, PRUNE_OLD_SIGNALS_SQL, 30)).toBe("SCAN signals");
    expect(plan(raw, recentSql, 24, 100)).toBe("SCAN signals\nUSE TEMP B-TREE FOR ORDER BY");
    expect(plan(raw, REINDEX_REGISTRY_ROWS_SQL)).toBe("SCAN jarvis_files");
    raw.close();

    initDatabase(tmpDbPath);
    expect(getDatabase().pragma("user_version", { simple: true })).toBe(22);
    expect(indexCols(getDatabase(), "idx_tasks_status_completed_updated")).toEqual(TASKS_COLS);
    expect(indexCols(getDatabase(), "idx_signals_collected_at")).toEqual(SIGNALS_COLS);
    expect(indexCols(getDatabase(), "idx_jarvis_files_path_updated")).toEqual(FILES_COLS);
    closeDatabase();

    const pin = new Database(tmpDbPath);
    pin.exec("PRAGMA user_version = 19;");
    pin.close();
    expect(() => initDatabase(tmpDbPath!)).not.toThrow();
    expect(getDatabase().pragma("user_version", { simple: true })).toBe(22);
    expect(indexCols(getDatabase(), "idx_tasks_status_completed_updated")).toEqual(TASKS_COLS);
    expect(indexCols(getDatabase(), "idx_signals_collected_at")).toEqual(SIGNALS_COLS);
    expect(indexCols(getDatabase(), "idx_jarvis_files_path_updated")).toEqual(FILES_COLS);
  });
});
