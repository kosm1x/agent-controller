/**
 * Schema migration v24 — mined_test_cases.source_task_id.
 *
 * A mined or rated eval case stores the task it came from. These tests run the
 * REAL initDatabase on a fresh DB (the boot CREATE carries the column), on a
 * v23 DB whose table has the old shape (the migration adds the column, old
 * rows keep their values and read NULL, a re-run is a no-op), and on a v23 DB
 * without the table. Memory and temporary-folder databases only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase, SCHEMA_MIGRATION_HEAD } from "./index.js";

/** The table as it was before v24. */
const OLD_SHAPE = `
  CREATE TABLE mined_test_cases (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    case_id     TEXT UNIQUE NOT NULL,
    category    TEXT NOT NULL,
    input       TEXT NOT NULL,
    expected    TEXT NOT NULL,
    weight      REAL DEFAULT 0.8,
    source      TEXT DEFAULT 'mined',
    active      INTEGER DEFAULT 1,
    mined_from  TEXT,
    created_at  TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_mined_cases_category ON mined_test_cases(category);
`;

type Col = { name: string; type: string; notnull: number; dflt_value: unknown };
const cols = (db: Database.Database): Col[] =>
  db.prepare("PRAGMA table_info(mined_test_cases)").all() as Col[];

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mc-mined-source-task-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** A database set up by the current code, then put back to v23 by `toV23`. */
function v23Db(toV23: string): string {
  const path = join(dir, "v23.db");
  initDatabase(path);
  closeDatabase();
  const raw = new Database(path);
  raw.exec(`${toV23}\nPRAGMA user_version = 23;`);
  raw.close();
  return path;
}

describe("migration v24 — mined_test_cases.source_task_id", () => {
  it("fresh DB: head is v27 and the table has a nullable TEXT source_task_id with no default", () => {
    expect(SCHEMA_MIGRATION_HEAD).toBe(27);
    initDatabase(":memory:");
    const db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(cols(db).find((c) => c.name === "source_task_id")).toEqual(
      expect.objectContaining({ type: "TEXT", notnull: 0, dflt_value: null }),
    );
  });

  it("v23 DB with the old table shape: v24 adds the column, old rows keep their values and read NULL; a re-run pinned to 23 is a no-op", () => {
    const path = v23Db(`DROP TABLE mined_test_cases;\n${OLD_SHAPE}`);
    const raw = new Database(path);
    raw
      .prepare(
        `INSERT INTO mined_test_cases (case_id, category, input, expected, weight, source, active, mined_from, created_at)
         VALUES ('mined-positive-zz1', 'tool_selection', '{"message":"zz invented"}', '{"tools":["web_search"]}', 0.6, 'mined', 1, 'positive_selection:web_search', '2026-01-01 00:00:00')`,
      )
      .run();
    const before = raw.prepare("SELECT * FROM mined_test_cases").all();
    expect(cols(raw).some((c) => c.name === "source_task_id")).toBe(false);
    raw.close();

    initDatabase(path);
    let db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    const after = db.prepare("SELECT * FROM mined_test_cases").all() as Array<Record<string, unknown>>;
    expect(after).toEqual(before.map((r) => ({ ...(r as object), source_task_id: null })));
    // The migrated table ends with the same columns as a fresh one.
    const migrated = cols(db);
    closeDatabase();
    initDatabase(":memory:");
    expect(migrated).toEqual(cols(getDatabase()));
    closeDatabase();

    const pin = new Database(path);
    pin.exec("PRAGMA user_version = 23;");
    pin.close();
    expect(() => initDatabase(path)).not.toThrow();
    db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(cols(db).filter((c) => c.name === "source_task_id")).toHaveLength(1);
    expect(db.prepare("SELECT * FROM mined_test_cases").all()).toEqual(after);
  });

  it("v23 DB without the table: the boot CREATE brings it back with the column and v24 runs clean", () => {
    const path = v23Db("DROP TABLE mined_test_cases;");
    expect(() => initDatabase(path)).not.toThrow();
    const db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(cols(db).filter((c) => c.name === "source_task_id")).toHaveLength(1);
  });
});
