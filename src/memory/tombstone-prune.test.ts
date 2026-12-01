/**
 * pruneTombstones' witness memo: a candidate kept by a bank row it silences
 * remembers that row, and the next run re-judges only that row instead of
 * scanning the bank. A real in-memory schema behind the mocked getDatabase.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";

vi.mock("../db/index.js", () => ({
  getDatabase: vi.fn(),
  writeWithRetry: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));

import { pruneTombstones } from "./tombstones.js";
import { getDatabase } from "../db/index.js";

type Db = ReturnType<typeof getDatabase>;
let db: Db;
const prevMode = process.env.MEMORY_TOMBSTONES;

const T = "2026-01-10 00:00:00";
const OLD = "2026-01-05 00:00:00";

const insert = (d: Db, createdAt: string, factId: number, terms: string[], newTerms: string[] = []) =>
  Number(
    d
      .prepare("INSERT INTO memory_tombstones (created_at, fact_id, reason, terms, new_terms) VALUES (?, ?, 'expired', ?, ?)")
      .run(createdAt, factId, JSON.stringify(terms), JSON.stringify(newTerms)).lastInsertRowid,
  );
const conv = (d: Db, content: string, createdAt = OLD, bank = "mc-jarvis") =>
  Number(
    d
      .prepare("INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES (?, '[]', ?, 2, 'agent', ?)")
      .run(bank, content, createdAt).lastInsertRowid,
  );
const filler = (d: Db, n: number) => {
  for (let i = 0; i < n; i++) conv(d, `Usuario: tarea ${"abcdefghij"[i % 10]} cerrada`);
};
const left = (d: Db = db) =>
  (d.prepare("SELECT fact_id FROM memory_tombstones ORDER BY fact_id").all() as Array<{ fact_id: number }>).map((r) => r.fact_id);

/** Counts the bank scan: calls of its statement's iterate and the rows it yields. */
function spyScan(d: Db = db) {
  const stats = { iterate: 0, rows: 0 };
  const prepare = d.prepare.bind(d);
  const spy = vi.spyOn(d, "prepare").mockImplementation(((sql: string) => {
    const stmt = prepare(sql);
    if (!sql.includes("created_at < ?")) return stmt;
    const iterate = stmt.iterate.bind(stmt) as (...args: unknown[]) => IterableIterator<unknown>;
    Object.assign(stmt, {
      iterate: (...args: unknown[]) => {
        stats.iterate++;
        return (function* () {
          for (const row of iterate(...args)) {
            stats.rows++;
            yield row;
          }
        })();
      },
    });
    return stmt;
  }) as typeof d.prepare);
  return { stats, restore: () => spy.mockRestore() };
}

beforeAll(async () => {
  const real = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  db = real.initDatabase(":memory:");
});
beforeEach(() => {
  vi.clearAllMocks();
  db.exec("DELETE FROM conversations");
  db.exec("DELETE FROM memory_tombstones");
  db.exec("DELETE FROM jme_facts");
  vi.mocked(getDatabase).mockReturnValue(db);
  process.env.MEMORY_TOMBSTONES = "on";
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  if (prevMode === undefined) delete process.env.MEMORY_TOMBSTONES;
  else process.env.MEMORY_TOMBSTONES = prevMode;
});

describe("pruneTombstones witness memo", () => {
  it("T1 a valid witness keeps the tombstone on the next run without a bank scan", () => {
    insert(db, T, 1, ["5821"]);
    conv(db, "Usuario: el codigo es 5821");
    filler(db, 5);
    const first = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(first.stats.iterate).toBe(1);
    first.restore();
    const second = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(second.stats.iterate).toBe(0);
    second.restore();
    expect(left()).toEqual([1]);
  });

  it("T2 a deleted witness falls back to the scan, which still finds another row; a valid witness beside it holds", () => {
    insert(db, T, 1, ["5821"]);
    insert(db, T, 2, ["5822"]);
    conv(db, "Usuario: el codigo es 5821");
    const witnessB = conv(db, "Usuario: el folio es 5822");
    expect(pruneTombstones()).toBe(0); // both witnessed; B's witness is its only row
    conv(db, "Usuario: otra vez el folio 5822", "2026-01-04 00:00:00");
    db.prepare("DELETE FROM conversations WHERE id = ?").run(witnessB);
    const scan = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(scan.stats.iterate).toBe(1);
    scan.restore();
    expect(left()).toEqual([1, 2]);
  });

  it("T3 a witness whose content no longer silences is judged again: with no other row the tombstone goes", () => {
    insert(db, T, 1, ["5821"]);
    const w = conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    db.prepare("UPDATE conversations SET content = 'Usuario: el codigo cambio' WHERE id = ?").run(w);
    expect(pruneTombstones()).toBe(1);
    expect(left()).toEqual([]);
  });

  it("T4 one row witnesses two tombstones; once it holds B's new term, B goes and A stays on its witness", () => {
    insert(db, T, 1, ["5821"]);
    insert(db, T, 2, ["5822"], ["7395"]);
    const w = conv(db, "Usuario: el codigo 5821 y el folio 5822");
    expect(pruneTombstones()).toBe(0);
    db.prepare("UPDATE conversations SET content = 'Usuario: el codigo 5821 y el folio 5822, ahora 7395' WHERE id = ?").run(w);
    const scan = spyScan();
    expect(pruneTombstones()).toBe(1);
    expect(scan.stats.iterate).toBe(1); // for B
    scan.restore();
    expect(left()).toEqual([1]);
    const after = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(after.stats.iterate).toBe(0); // A needs no scan
    after.restore();
    expect(left()).toEqual([1]);
  });

  it("T5 the scan stops only when no open candidate is left, in whatever order it reads rows", () => {
    insert(db, T, 1, ["5821"]); // A: exactly one row
    insert(db, T, 2, ["5822"]); // B: exactly one other row
    insert(db, T, 3, ["5823"]); // C: none
    filler(db, 3);
    conv(db, "Usuario: el codigo es 5821");
    filler(db, 3);
    conv(db, "Usuario: el folio es 5822");
    filler(db, 3);
    expect(pruneTombstones()).toBe(1);
    expect(left()).toEqual([1, 2]);
  });

  it("T6 a witness row moved to another bank is no witness: with nothing else silencing, the tombstone goes", () => {
    insert(db, T, 1, ["5821"]);
    const w = conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    db.prepare("UPDATE conversations SET bank = 'mc-operational' WHERE id = ?").run(w);
    expect(pruneTombstones()).toBe(1);
    expect(left()).toEqual([]);
  });

  it("T7 a fresh module (a restart) has no memo: it scans and decides as before", async () => {
    insert(db, T, 1, ["5821"]);
    insert(db, T, 2, ["5822"]);
    insert(db, T, 3, ["5823"]);
    conv(db, "Usuario: el codigo es 5821");
    conv(db, "Usuario: el folio es 5822");
    expect(pruneTombstones()).toBe(1);
    expect(left()).toEqual([1, 2]);
    const same = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(same.stats.iterate).toBe(0); // this process holds both witnesses
    same.restore();
    // A second instance of the module (its dependencies stay shared): the state a restart starts from.
    const restarted = "./tombstones.js?restart";
    const fresh = (await import(restarted)) as typeof import("./tombstones.js");
    expect(fresh.pruneTombstones).not.toBe(pruneTombstones);
    const scan = spyScan();
    expect(fresh.pruneTombstones()).toBe(0);
    expect(scan.stats.iterate).toBe(1);
    scan.restore();
    expect(left()).toEqual([1, 2]);
  });

  it("T8 a witness read that throws returns 0 and deletes nothing", () => {
    insert(db, T, 1, ["5821"]);
    conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    insert(db, T, 3, ["5823"]); // would be pruned
    insert(db, T, 4, []); // would be pruned
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("WHERE id = ? AND bank = ?")) throw new Error("witness read failed");
      return prepare(sql);
    }) as typeof db.prepare);
    expect(pruneTombstones()).toBe(0);
    spy.mockRestore();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("tombstone prune failed: witness read failed"));
    expect(left()).toEqual([1, 3, 4]);
  });

  it("T9 a new candidate beside valid witnesses is scanned once, then held by its own witness", () => {
    insert(db, T, 1, ["5821"]);
    conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    insert(db, T, 2, ["5822"]);
    conv(db, "Usuario: el folio es 5822");
    const second = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(second.stats.iterate).toBe(1);
    second.restore();
    const third = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(third.stats.iterate).toBe(0);
    third.restore();
    expect(left()).toEqual([1, 2]);
  });

  it("T10 a candidate without terms is deleted in a run where every other candidate has a valid witness", () => {
    insert(db, T, 1, ["5821"]);
    conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    insert(db, T, 9, []);
    const scan = spyScan();
    expect(pruneTombstones()).toBe(1);
    expect(scan.stats.iterate).toBe(0);
    scan.restore();
    expect(left()).toEqual([1]);
  });

  it("T11 the memo of one database object is not used for another", () => {
    const a = insert(db, T, 1, ["5821"]);
    const w = conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    // A second database holding the same tombstone id and the same row id.
    const other = new Database(":memory:") as unknown as Db;
    other.exec(`
      CREATE TABLE jme_facts (id INTEGER PRIMARY KEY);
      CREATE TABLE memory_tombstones (id INTEGER PRIMARY KEY, created_at TEXT, fact_id INTEGER, reason TEXT, terms TEXT, new_terms TEXT);
      CREATE TABLE conversations (id INTEGER PRIMARY KEY, bank TEXT, tags TEXT, content TEXT, trust_tier INTEGER, source TEXT, created_at TEXT);
    `);
    other
      .prepare("INSERT INTO memory_tombstones (id, created_at, fact_id, reason, terms, new_terms) VALUES (?, ?, 1, 'expired', '[\"5821\"]', '[]')")
      .run(a, T);
    other
      .prepare("INSERT INTO conversations (id, bank, tags, content, trust_tier, source, created_at) VALUES (?, 'mc-jarvis', '[]', 'Usuario: el codigo es 5821', 2, 'agent', ?)")
      .run(w, OLD);
    vi.mocked(getDatabase).mockReturnValue(other);
    const scan = spyScan(other);
    expect(pruneTombstones()).toBe(0);
    expect(scan.stats.iterate).toBe(1);
    scan.restore();
    expect(left(other)).toEqual([1]);
  });

  it("T12 the scan reads only rows older than the newest OPEN candidate", () => {
    insert(db, "2026-01-20 00:00:00", 1, ["5821"]); // A: newer, witnessed
    conv(db, "Usuario: el codigo es 5821", "2026-01-15 00:00:00");
    conv(db, "Usuario: tarea cerrada", "2026-01-12 00:00:00");
    conv(db, "Usuario: tarea abierta", "2026-01-02 00:00:00");
    expect(pruneTombstones()).toBe(0);
    insert(db, T, 2, ["5822"]); // B: older, open, nothing silences it
    const scan = spyScan();
    expect(pruneTombstones()).toBe(1);
    expect(scan.stats.iterate).toBe(1);
    expect(scan.stats.rows).toBe(1); // only the row of 2026-01-02 is older than B
    scan.restore();
    expect(left()).toEqual([1]);
  });

  it("T13 the scan stops once every open candidate is kept", () => {
    insert(db, T, 1, ["5821"]);
    for (let i = 0; i < 6; i++) conv(db, `Usuario: el codigo es 5821 nota ${"abcdef"[i]}`);
    const scan = spyScan();
    expect(pruneTombstones()).toBe(0);
    expect(scan.stats.iterate).toBe(1);
    expect(scan.stats.rows).toBe(1); // every row keeps A: any read order stops after one
    scan.restore();
    expect(left()).toEqual([1]);
  });

  it("T14 a witness whose creation time moved past the tombstone no longer keeps it", () => {
    insert(db, T, 1, ["5821"]);
    const w = conv(db, "Usuario: el codigo es 5821");
    expect(pruneTombstones()).toBe(0);
    db.prepare("UPDATE conversations SET created_at = '2026-01-11 00:00:00' WHERE id = ?").run(w);
    expect(pruneTombstones()).toBe(1);
    expect(left()).toEqual([]);
  });
});
