/**
 * Schema migration v25 — jme_facts_archive.
 *
 * The nightly prune copies a fact here before it leaves jme_facts. These tests
 * run the REAL initDatabase: the table and its CHECK on a fresh DB, and the
 * migration on an existing v24 DB.
 */
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SCHEMA_MIGRATION_HEAD, closeDatabase, getDatabase, initDatabase } from "./index.js";

let tmpDbPath: string | null = null;

afterEach(() => {
  closeDatabase();
  if (tmpDbPath) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        if (existsSync(tmpDbPath + suffix)) unlinkSync(tmpDbPath + suffix);
      } catch {
        /* best-effort cleanup */
      }
    }
    tmpDbPath = null;
  }
});

/** [name, type, NOT NULL] of each column, in order. */
const COLUMNS = [
  ["id", "INTEGER", 0],
  ["fact_id", "INTEGER", 1],
  ["source_task", "TEXT", 1],
  ["ts", "INTEGER", 1],
  ["fact_text", "TEXT", 1],
  ["category", "TEXT", 1],
  ["embedding", "BLOB", 0],
  ["expires_at", "INTEGER", 0],
  ["confidence", "REAL", 1],
  ["archived_at", "INTEGER", 1],
  ["reason", "TEXT", 1],
];
const columns = (db: Database.Database) =>
  (
    db.prepare("PRAGMA table_info(jme_facts_archive)").all() as Array<{ name: string; type: string; notnull: number }>
  ).map((c) => [c.name, c.type, c.notnull]);

const insert = (db: Database.Database, reason: string) =>
  db
    .prepare(
      "INSERT INTO jme_facts_archive (fact_id, source_task, ts, fact_text, category, confidence, archived_at, reason) VALUES (7, 't1', 1, 'a fact', 'event', 0.9, 2, ?)",
    )
    .run(reason);

const listing = (db: Database.Database) =>
  db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

describe("migration v25 — jme_facts_archive", () => {
  it("fresh DB: head is v25 with the table and its eleven columns, no index and no trigger", () => {
    initDatabase(":memory:");
    const db = getDatabase();
    expect(SCHEMA_MIGRATION_HEAD).toBe(25);
    expect(db.pragma("user_version", { simple: true })).toBe(25);
    expect(columns(db)).toEqual(COLUMNS);
    expect(db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'jme_facts_archive'").all()).toEqual([
      { type: "table", name: "jme_facts_archive" },
    ]);
  });

  it("reason takes expired | weak | superseded only", () => {
    initDatabase(":memory:");
    const db = getDatabase();
    for (const reason of ["expired", "weak", "superseded"]) expect(() => insert(db, reason)).not.toThrow();
    expect(() => insert(db, "reworded")).toThrow(/CHECK/);
  });

  it("existing v24 DB without the table: v25 creates it and keeps the facts; a second set-up changes nothing", () => {
    tmpDbPath = join(tmpdir(), `mc-jme-facts-archive-${process.pid}-${Date.now()}.db`);
    initDatabase(tmpDbPath);
    closeDatabase();
    const raw = new Database(tmpDbPath);
    raw.exec("DROP TABLE jme_facts_archive; PRAGMA user_version = 24;");
    raw.prepare("INSERT INTO jme_facts (source_task, ts, fact_text, category) VALUES ('t1', 1, 'a fact', 'event')").run();
    raw.close();

    initDatabase(tmpDbPath);
    let db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(25);
    expect(columns(db)).toEqual(COLUMNS);
    expect(db.prepare("SELECT COUNT(*) AS n FROM jme_facts").get()).toEqual({ n: 1 });
    insert(db, "weak");
    const rows = db.prepare("SELECT * FROM jme_facts_archive").all();
    const shape = listing(db);

    closeDatabase();
    initDatabase(tmpDbPath);
    db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(25);
    expect(listing(db)).toEqual(shape);
    expect(db.prepare("SELECT * FROM jme_facts_archive").all()).toEqual(rows);
  });
});
