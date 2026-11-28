/**
 * Schema migration v23 — idx_tasks_status_created_cover (the decompose task
 * retrieval).
 *
 * The retrieval's statement with a status list searched a status index, read
 * each matching row past the long text columns, and sorted the rows in a temp
 * b-tree. These tests run the REAL initDatabase and show the index exists on a
 * fresh database and is built on an older one; the statement's plans are pinned
 * in src/lib/v8-2/decompose-plan.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase, SCHEMA_MIGRATION_HEAD } from "./index.js";
import { buildTaskRetrieval } from "../lib/v8-2/decompose.js";
import { ensureReactionsTable } from "../reactions/store.js";

vi.mock("../inference/claude-sdk.js", async () => {
  const actual = await vi.importActual<typeof import("../inference/claude-sdk.js")>(
    "../inference/claude-sdk.js",
  );
  return { ...actual, queryClaudeSdk: vi.fn() };
});

let tmpDbPath: string | null = null;

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
  if (tmpDbPath) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(tmpDbPath + suffix, { force: true });
    tmpDbPath = null;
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

const COVER_COLS = ["status", "created_at", "priority", "title", "task_id"];

describe("migration v23 — idx_tasks_status_created_cover (decompose task retrieval)", () => {
  it("fresh DB: head is v23 with the index on (status, created_at, priority, title, task_id)", () => {
    initDatabase(":memory:");
    const db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(23);
    expect(SCHEMA_MIGRATION_HEAD).toBe(23);
    expect(indexCols(db, "idx_tasks_status_created_cover")).toEqual(COVER_COLS);
  });

  it("fresh DB: the migrations apply as v1..v23, each version once and in order", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    initDatabase(":memory:");
    const applied = log.mock.calls
      .map((c) => /^\[db\] schema migration v(\d+) applied:/.exec(String(c[0])))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
    expect(applied).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  });

  it("existing v22 DB without the index: v23 builds it; a re-run pinned to 22 is a no-op", () => {
    const { sql, params, limit } = buildTaskRetrieval({ status_in: ["running"] });
    tmpDbPath = join(tmpdir(), `mc-tasks-status-cover-${process.pid}-${Date.now()}.db`);
    initDatabase(tmpDbPath);
    closeDatabase();
    const raw = new Database(tmpDbPath);
    raw.exec(`
      DROP INDEX idx_tasks_status_created_cover;
      PRAGMA user_version = 22;
    `);
    ensureReactionsTable(raw);
    // The pre-v23 shape this migration fixes: the rows are read and sorted in a temp b-tree.
    const before = plan(raw, sql, ...params, limit);
    expect(before).not.toContain("idx_tasks_status_created_cover");
    expect(before).toContain("USE TEMP B-TREE FOR ORDER BY");
    raw.close();

    initDatabase(tmpDbPath);
    expect(indexCols(getDatabase(), "idx_tasks_status_created_cover")).toEqual(COVER_COLS);
    expect(getDatabase().pragma("user_version", { simple: true })).toBe(23);
    closeDatabase();

    const pin = new Database(tmpDbPath);
    pin.exec("PRAGMA user_version = 22;");
    pin.close();
    expect(() => initDatabase(tmpDbPath!)).not.toThrow();
    expect(getDatabase().pragma("user_version", { simple: true })).toBe(23);
    expect(indexCols(getDatabase(), "idx_tasks_status_created_cover")).toEqual(COVER_COLS);
  });
});
