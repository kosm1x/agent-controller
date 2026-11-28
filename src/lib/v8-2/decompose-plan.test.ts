/**
 * The decompose task retrieval statement (schema step 23,
 * idx_tasks_status_created_cover). These tests run the REAL initDatabase (with
 * the production index set from ensureReactionsTable), take the statement from
 * buildTaskRetrieval — the function retrieveTasksForBoundaries prepares from —
 * and pin its text, its query plan for every boundary shape, and the rows it
 * returns.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { ensureReactionsTable } from "../../reactions/store.js";
import {
  buildTaskRetrieval,
  NON_TERMINAL_TASK_STATUSES,
  retrieveTasksForBoundaries,
  TERMINAL_TASK_STATUSES,
} from "./decompose.js";
import type { AngleBoundaries } from "./types.js";

vi.mock("../../inference/claude-sdk.js", async () => {
  const actual = await vi.importActual<
    typeof import("../../inference/claude-sdk.js")
  >("../../inference/claude-sdk.js");
  return { ...actual, queryClaudeSdk: vi.fn() };
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
});

const planLines = (
  db: Database.Database,
  sql: string,
  params: unknown[],
): string[] =>
  (
    db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string;
    }>
  ).map((r) => r.detail);

const COVER = "idx_tasks_status_created_cover";
const DATE_FROM = "2026-10-02 11:00:00";
const DATE_TO = "2026-10-05 16:00:00";

type StatusVariant = "none" | "rare" | "common" | "multi";
const STATUS_LISTS: Record<StatusVariant, string[] | undefined> = {
  none: undefined,
  rare: ["blocked"],
  common: ["completed"],
  multi: ["pending", "running", "failed"],
};

/** The 32 boundary shapes: 4 status lists x date_from x date_to x the flag. */
const SHAPES: Array<{ name: string; variant: StatusVariant; b: AngleBoundaries }> = [];
for (const variant of ["none", "rare", "common", "multi"] as const) {
  for (const from of [false, true]) {
    for (const to of [false, true]) {
      for (const flag of [false, true]) {
        const b: AngleBoundaries = {};
        if (STATUS_LISTS[variant]) b.status_in = STATUS_LISTS[variant];
        if (from) b.date_from = DATE_FROM;
        if (to) b.date_to = DATE_TO;
        if (flag) b.exclude_completed = true;
        SHAPES.push({
          name: `status=${variant} from=${from} to=${to} flag=${flag}`,
          variant,
          b,
        });
      }
    }
  }
}

const freshDb = (): Database.Database => {
  initDatabase(":memory:");
  const db = getDatabase();
  ensureReactionsTable(db); // production index set (idx_tasks_status_started)
  return db;
};

const ALL_STATUSES: Array<string | null> = [
  "pending",
  "classifying",
  "queued",
  "running",
  "completed",
  "completed_with_concerns",
  "needs_context",
  "blocked",
  "failed",
  "cancelled",
  null,
];
const PRIORITIES = ["critical", "high", "medium", "low"];

type Seed = { id: string; status: string | null; created_at: string };

/** 33 rows, distinct creation times 7 h apart, every status (and NULL) three times. */
const SEEDS: Seed[] = Array.from({ length: 33 }, (_, i) => ({
  id: `t${String(i).padStart(2, "0")}`,
  status: ALL_STATUSES[i % ALL_STATUSES.length],
  created_at: new Date(Date.UTC(2026, 9, 1) + i * 7 * 3600_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19),
}));

const seed = (db: Database.Database): void => {
  const ins = db.prepare(
    `INSERT INTO tasks (task_id, spawn_type, title, description, status, priority, created_at, updated_at)
     VALUES (?, 'root', ?, 'd', ?, ?, ?, ?)`,
  );
  // Inserted newest first, so insertion order is not creation order.
  [...SEEDS].reverse().forEach((s, i) =>
    ins.run(s.id, `title ${s.id}`, s.status, PRIORITIES[i % 4], s.created_at, s.created_at),
  );
};

/** The flag's excluded values as the old negated form spelled them. */
const OLD_TERMINAL = ["completed", "completed_with_concerns", "cancelled", "failed"];

/** What the boundaries select, computed here: filter, newest first, cut. */
const reference = (b: AngleBoundaries): string[] => {
  const terminal = OLD_TERMINAL;
  const limit = Math.min(b.limit ?? 20, 50);
  return SEEDS.filter((s) => {
    if (b.status_in && b.status_in.length > 0 && !(s.status !== null && b.status_in.includes(s.status)))
      return false;
    if (b.date_from && !(s.created_at >= b.date_from)) return false;
    if (b.date_to && !(s.created_at <= b.date_to)) return false;
    if (b.exclude_completed && !(s.status !== null && !terminal.includes(s.status))) return false;
    return true;
  })
    .sort((x, y) => (x.created_at < y.created_at ? 1 : -1))
    .slice(0, limit)
    .map((s) => s.id);
};

describe("decompose task retrieval — statement, plans and rows (schema step 23)", () => {
  it("the two status lists are disjoint and together equal the tasks status rule", () => {
    const db = freshDb();
    const { sql } = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tasks'")
      .get() as { sql: string };
    const m = /\bstatus\s+TEXT\b[^\n]*?CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i.exec(sql);
    expect(m).not.toBeNull();
    const rule = m![1].split(",").map((v) => v.trim().replace(/^'|'$/g, ""));
    const terminal: readonly string[] = TERMINAL_TASK_STATUSES;
    const nonTerminal: readonly string[] = NON_TERMINAL_TASK_STATUSES;
    expect(terminal.filter((v) => nonTerminal.includes(v))).toEqual([]);
    expect([...terminal, ...nonTerminal].sort()).toEqual([...rule].sort());
  });

  it("the statement text and parameters for five shapes", () => {
    const SELECT = "SELECT task_id, title, status, priority, created_at FROM tasks";
    const ORDER = " ORDER BY created_at DESC LIMIT ?";
    expect(buildTaskRetrieval({})).toEqual({
      sql: "SELECT task_id, title, status, priority, created_at FROM tasks ORDER BY created_at DESC LIMIT ?",
      params: [],
      limit: 20,
    });
    expect(buildTaskRetrieval({ exclude_completed: true })).toEqual({
      sql: `${SELECT} WHERE status IN (?,?,?,?,?,?)${ORDER}`,
      params: ["pending", "classifying", "queued", "running", "needs_context", "blocked"],
      limit: 20,
    });
    expect(buildTaskRetrieval({ status_in: ["blocked", "failed"] })).toEqual({
      sql: `${SELECT} WHERE status IN (?,?)${ORDER}`,
      params: ["blocked", "failed"],
      limit: 20,
    });
    expect(buildTaskRetrieval({ date_from: DATE_FROM, date_to: DATE_TO })).toEqual({
      sql: `${SELECT} WHERE created_at >= ? AND created_at <= ?${ORDER}`,
      params: [DATE_FROM, DATE_TO],
      limit: 20,
    });
    expect(
      buildTaskRetrieval({
        status_in: ["blocked", "failed"],
        date_from: DATE_FROM,
        date_to: DATE_TO,
        exclude_completed: true,
        limit: 99,
      }),
    ).toEqual({
      sql: `${SELECT} WHERE status IN (?,?) AND created_at >= ? AND created_at <= ? AND status IN (?,?,?,?,?,?)${ORDER}`,
      params: [
        "blocked",
        "failed",
        DATE_FROM,
        DATE_TO,
        "pending",
        "classifying",
        "queued",
        "running",
        "needs_context",
        "blocked",
      ],
      limit: 50,
    });
  });

  it.each(SHAPES)("plan of $name", ({ variant, b }) => {
    const db = freshDb();
    const { sql, params, limit } = buildTaskRetrieval(b);
    const lines = planLines(db, sql, [...params, limit]);
    const reads = lines.filter((l) => /^(SCAN|SEARCH) tasks\b/.test(l));
    expect(reads).toHaveLength(1);
    const read = reads[0];
    if (variant === "rare" || variant === "common") {
      expect(read).toMatch(new RegExp(`^SEARCH tasks USING COVERING INDEX ${COVER} \\(status=\\?`));
      expect(lines.join("\n")).not.toContain("TEMP B-TREE");
    } else if (variant === "multi" || b.exclude_completed) {
      expect(read).toMatch(/^(SCAN|SEARCH) tasks USING COVERING INDEX /);
    } else {
      expect(read).toMatch(/^(SCAN|SEARCH) tasks USING INDEX idx_tasks_created_at\b/);
      expect(lines.join("\n")).not.toContain("TEMP B-TREE");
    }
  });

  it("retrieveTasksForBoundaries prepares exactly the built statement and binds its parameters", () => {
    const db = freshDb();
    for (const { b } of SHAPES) {
      const built = buildTaskRetrieval(b);
      const realPrepare = db.prepare.bind(db);
      const bound: unknown[][] = [];
      const spy = vi.spyOn(db, "prepare").mockImplementation(((text: string) => {
        const stmt = realPrepare(text);
        const realAll = stmt.all.bind(stmt);
        vi.spyOn(stmt, "all").mockImplementation(((...args: unknown[]) => {
          bound.push(args);
          return realAll(...args);
        }) as unknown as typeof stmt.all);
        return stmt;
      }) as unknown as typeof db.prepare);
      retrieveTasksForBoundaries(b, { db, nowIso: "2026-10-09T00:00:00.000Z" });
      expect(spy.mock.calls.map((c) => c[0])).toEqual([built.sql]);
      expect(bound).toEqual([[...built.params, built.limit]]);
      spy.mockRestore();
    }
  });

  it("returns the reference rows for every shape and limit, the date bounds inclusive", () => {
    const db = freshDb();
    seed(db);
    // Rows exactly AT each date bound exist and are selected by the dates-only shape.
    expect(SEEDS.map((s) => s.created_at)).toContain(DATE_FROM);
    expect(SEEDS.map((s) => s.created_at)).toContain(DATE_TO);
    const atFrom = SEEDS.find((s) => s.created_at === DATE_FROM)!.id;
    const atTo = SEEDS.find((s) => s.created_at === DATE_TO)!.id;
    const dated = retrieveTasksForBoundaries(
      { date_from: DATE_FROM, date_to: DATE_TO, limit: 50 },
      { db },
    ).map((r) => r.id);
    expect(dated).toContain(atFrom);
    expect(dated).toContain(atTo);

    for (const { name, b } of SHAPES) {
      for (const limit of [undefined, 3, 50]) {
        const shaped: AngleBoundaries = limit === undefined ? b : { ...b, limit };
        const ids = retrieveTasksForBoundaries(shaped, { db }).map((r) => r.id);
        expect(ids, `${name} limit=${limit}`).toEqual(reference(shaped));
      }
    }
  });

  it("the flag returns the same set as the old negated form", () => {
    const db = freshDb();
    seed(db);
    const terminal = OLD_TERMINAL;
    const old = (
      db
        .prepare(
          `SELECT task_id FROM tasks WHERE status NOT IN (${terminal.map(() => "?").join(",")})`,
        )
        .all(...terminal) as Array<{ task_id: string }>
    )
      .map((r) => r.task_id)
      .sort();
    const now = retrieveTasksForBoundaries({ exclude_completed: true, limit: 50 }, { db })
      .map((r) => r.id)
      .sort();
    expect(old.length).toBeGreaterThan(0);
    expect(now).toEqual(old);
  });
});
