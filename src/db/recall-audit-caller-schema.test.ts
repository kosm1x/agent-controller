/**
 * Schema migration v27 — recall_audit.caller.
 *
 * Every recall row can name who asked for it. These tests run the REAL
 * initDatabase on a fresh DB (it ends with the column) and on a v26 DB whose
 * table has no such column (it gets the column, old rows keep their values and
 * read NULL, a second start changes nothing). Memory and temporary-folder
 * databases only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase, SCHEMA_MIGRATION_HEAD } from "./index.js";

type Col = { name: string; type: string; notnull: number; dflt_value: unknown };
const cols = (db: Database.Database): Col[] =>
  db.prepare("PRAGMA table_info(recall_audit)").all() as Col[];
const names = (db: Database.Database): string[] => cols(db).map((c) => c.name).sort();

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "mc-recall-caller-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("migration v27 — recall_audit.caller", () => {
  it("fresh DB: head is v27 and the table has a nullable TEXT caller with no default", () => {
    expect(SCHEMA_MIGRATION_HEAD).toBe(27);
    initDatabase(":memory:");
    const db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(cols(db).find((c) => c.name === "caller")).toEqual(
      expect.objectContaining({ type: "TEXT", notnull: 0, dflt_value: null }),
    );
  });

  it("v26 DB without the column: v27 adds it, old rows keep their values and read NULL; a re-run pinned to 26 is a no-op", () => {
    const path = join(dir, "v26.db");
    initDatabase(path);
    closeDatabase();
    const raw = new Database(path);
    raw.exec("ALTER TABLE recall_audit DROP COLUMN caller; PRAGMA user_version = 26;");
    raw
      .prepare(
        `INSERT INTO recall_audit (created_at, bank, query, source, result_count, latency_ms, mode)
         VALUES ('2026-01-01 00:00:00', 'mc-jarvis', 'zz invented', 'sqlite-primary', 2, 7, 'coherence')`,
      )
      .run();
    const before = raw.prepare("SELECT * FROM recall_audit").all();
    expect(names(raw)).not.toContain("caller");
    raw.close();

    initDatabase(path);
    let db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    const after = db.prepare("SELECT * FROM recall_audit").all();
    expect(after).toEqual(before.map((r) => ({ ...(r as object), caller: null })));
    // The migrated table ends with the same column names as a fresh one.
    const migrated = names(db);
    closeDatabase();
    initDatabase(":memory:");
    expect(migrated).toEqual(names(getDatabase()));
    closeDatabase();

    const pin = new Database(path);
    pin.exec("PRAGMA user_version = 26;");
    pin.close();
    expect(() => initDatabase(path)).not.toThrow();
    db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(names(db).filter((n) => n === "caller")).toHaveLength(1);
    expect(db.prepare("SELECT * FROM recall_audit").all()).toEqual(after);
  });
});
