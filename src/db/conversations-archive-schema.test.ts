/**
 * Schema migration v26 — conversations_archive.
 *
 * The age prune copies a conversation row here, with its vector, before it
 * leaves conversations. These tests run the REAL initDatabase: the table on a
 * fresh DB, and the migration on an existing v25 DB.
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
  ["conversation_id", "INTEGER", 1],
  ["bank", "TEXT", 1],
  ["tags", "TEXT", 0],
  ["content", "TEXT", 1],
  ["trust_tier", "INTEGER", 1],
  ["source", "TEXT", 0],
  ["created_at", "TEXT", 0],
  ["embedding", "BLOB", 0],
  ["archived_at", "TEXT", 1],
  ["max_age_days", "INTEGER", 1],
];
const columns = (db: Database.Database) =>
  (
    db.prepare("PRAGMA table_info(conversations_archive)").all() as Array<{ name: string; type: string; notnull: number }>
  ).map((c) => [c.name, c.type, c.notnull]);

const listing = (db: Database.Database) =>
  db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();

describe("migration v26 — conversations_archive", () => {
  it("fresh DB: head is v27 with the table and its eleven columns, no index and no trigger", () => {
    initDatabase(":memory:");
    const db = getDatabase();
    expect(SCHEMA_MIGRATION_HEAD).toBe(27);
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(columns(db)).toEqual(COLUMNS);
    expect(db.prepare("SELECT type, name FROM sqlite_master WHERE tbl_name = 'conversations_archive'").all()).toEqual([
      { type: "table", name: "conversations_archive" },
    ]);
  });

  it("existing v25 DB without the table: v26 creates it and keeps the conversations; a second set-up changes nothing", () => {
    tmpDbPath = join(tmpdir(), `mc-conversations-archive-${process.pid}-${Date.now()}.db`);
    initDatabase(tmpDbPath);
    closeDatabase();
    const raw = new Database(tmpDbPath);
    raw.exec("DROP TABLE conversations_archive; PRAGMA user_version = 25;");
    raw.prepare("INSERT INTO conversations (bank, content) VALUES ('b1', 'a row')").run();
    raw.close();

    initDatabase(tmpDbPath);
    let db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(columns(db)).toEqual(COLUMNS);
    expect(db.prepare("SELECT COUNT(*) AS n FROM conversations").get()).toEqual({ n: 1 });
    db.prepare(
      "INSERT INTO conversations_archive (conversation_id, bank, content, trust_tier, max_age_days) VALUES (7, 'b1', 'a row', 3, 180)",
    ).run();
    const rows = db.prepare("SELECT * FROM conversations_archive").all();
    expect(rows).toMatchObject([{ conversation_id: 7, archived_at: expect.stringMatching(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/) }]);
    const shape = listing(db);

    closeDatabase();
    initDatabase(tmpDbPath);
    db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(27);
    expect(listing(db)).toEqual(shape);
    expect(db.prepare("SELECT * FROM conversations_archive").all()).toEqual(rows);
  });
});
