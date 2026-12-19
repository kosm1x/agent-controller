/**
 * Lift pins for detectRecurringBlockers' persistence step (upsert every
 * surfaced cluster, then auto-resolve stale detection-owned rows, in one
 * transaction). Fixtures use invented error text and fake signatures.
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { detectRecurringBlockers } from "./recurring-blockers.js";

beforeEach(() => {
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
});

/** Insert one failed task `ageDays` old; returns its id. */
function insertFailed(error: string, ageDays: number): string {
  const id = `t-zz-${crypto.randomUUID()}`;
  getDatabase()
    .prepare(
      `INSERT INTO tasks (task_id, title, description, status, error, updated_at)
       VALUES (?, 'zz task', 'zz desc', 'failed', ?, datetime('now', ?))`,
    )
    .run(id, error, `-${ageDays} days`);
  return id;
}

const updatedAt = (id: string): string =>
  (
    getDatabase()
      .prepare("SELECT updated_at FROM tasks WHERE task_id = ?")
      .get(id) as { updated_at: string }
  ).updated_at;

/** Insert a recurring_blockers row directly (another producer, or a prior run). */
function insertRow(signature: string, lastSeenSql: string): void {
  getDatabase()
    .prepare(
      `INSERT INTO recurring_blockers
         (blocker_signature, first_seen_at, last_seen_at, task_count, task_ids_json)
       VALUES (?, '2020-01-01 00:00:00', ${lastSeenSql}, 1, '[]')`,
    )
    .run(signature);
}

interface RbRow {
  blocker_signature: string;
  first_seen_at: string;
  last_seen_at: string;
  task_count: number;
  task_ids_json: string;
  resolved_at: string | null;
  resolution_signal: string | null;
}

const allRows = (): RbRow[] =>
  getDatabase()
    .prepare(
      `SELECT blocker_signature, first_seen_at, last_seen_at, task_count,
              task_ids_json, resolved_at, resolution_signal
         FROM recurring_blockers ORDER BY blocker_signature`,
    )
    .all() as RbRow[];

const rowFor = (signature: string): RbRow | undefined =>
  allRows().find((r) => r.blocker_signature === signature);

const sigOf = (normalized: string): string =>
  createHash("sha256").update(normalized).digest("hex");

describe("detectRecurringBlockers persistence (lift pins)", () => {
  it("writes exactly the clusters meeting minTasks, with the full row and signal", () => {
    const id2 = insertFailed("ZZ Pin Timeout  alpha", 2);
    const id1 = insertFailed("zz pin timeout alpha", 1);
    const id0 = insertFailed("zz pin TIMEOUT\nalpha", 0);
    insertFailed("zz pin beta", 0);
    insertFailed("zz pin beta", 0);

    const signals = detectRecurringBlockers();

    const sig = sigOf("zz pin timeout alpha");
    expect(allRows()).toEqual([
      {
        blocker_signature: sig,
        first_seen_at: updatedAt(id2),
        last_seen_at: updatedAt(id0),
        task_count: 3,
        task_ids_json: JSON.stringify([id2, id1, id0]),
        resolved_at: null,
        resolution_signal: null,
      },
    ]);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      kind: "recurring_blocker",
      severity: "at_risk",
      blockerSignature: sig,
      taskCount: 3,
      taskIds: [id2, id1, id0],
      firstSeenAt: updatedAt(id2),
      lastSeenAt: updatedAt(id0),
    });
  });

  it("keeps an existing row's older first_seen_at on re-upsert and reports it", () => {
    for (let i = 0; i < 3; i++) insertFailed("zz pin gamma", 0);
    detectRecurringBlockers();
    const sig = sigOf("zz pin gamma");
    getDatabase()
      .prepare(
        "UPDATE recurring_blockers SET first_seen_at = '2020-01-02 03:04:05' WHERE blocker_signature = ?",
      )
      .run(sig);
    insertFailed("zz pin gamma", 0);

    const signals = detectRecurringBlockers();

    expect(rowFor(sig)).toMatchObject({
      first_seen_at: "2020-01-02 03:04:05",
      task_count: 4,
    });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.firstSeenAt).toBe("2020-01-02 03:04:05");
    expect(signals[0]!.taskCount).toBe(4);
  });

  it("auto-resolves only stale detection-owned rows, never v8-2 rows or fresh ones", () => {
    insertRow("v8-2-zz-drift", "'2020-01-01 00:00:00'");
    insertRow("zz-stale-sig", "'2020-01-01 00:00:00'");
    insertRow("zz-fresh-sig", "datetime('now')");

    expect(detectRecurringBlockers()).toEqual([]);

    expect(rowFor("v8-2-zz-drift")).toMatchObject({
      resolved_at: null,
      resolution_signal: null,
    });
    expect(rowFor("zz-fresh-sig")).toMatchObject({
      resolved_at: null,
      resolution_signal: null,
    });
    const stale = rowFor("zz-stale-sig")!;
    expect(stale.resolved_at).not.toBeNull();
    expect(stale.resolution_signal).toBe("auto-stale");
  });

  it("auto-resolves after the upsert: a cluster whose failures are all stale ends resolved and unsurfaced", () => {
    for (let i = 0; i < 3; i++) insertFailed("zz pin epsilon", 5);

    expect(detectRecurringBlockers()).toEqual([]);

    const row = rowFor(sigOf("zz pin epsilon"))!;
    expect(row.task_count).toBe(3);
    expect(row.resolved_at).not.toBeNull();
    expect(row.resolution_signal).toBe("auto-stale");
  });

  it("the same stale cluster with one fresh failure ends unresolved and surfaced", () => {
    insertFailed("zz pin epsilon", 5);
    insertFailed("zz pin epsilon", 5);
    insertFailed("zz pin epsilon", 0);

    const signals = detectRecurringBlockers();

    expect(signals).toHaveLength(1);
    expect(signals[0]!.taskCount).toBe(3);
    expect(rowFor(sigOf("zz pin epsilon"))).toMatchObject({
      task_count: 3,
      resolved_at: null,
      resolution_signal: null,
    });
  });

  it("rolls the upserts back when the auto-resolve fails in the same transaction", () => {
    insertRow("zz-stale-sig", "'2020-01-01 00:00:00'");
    for (let i = 0; i < 3; i++) insertFailed("zz pin delta", 0);
    getDatabase().exec(
      `CREATE TRIGGER zz_block_resolve BEFORE UPDATE OF resolution_signal ON recurring_blockers
       WHEN NEW.resolution_signal IS NOT NULL
       BEGIN SELECT RAISE(ABORT, 'zz pin abort'); END`,
    );

    expect(() => detectRecurringBlockers()).toThrow(/zz pin abort/);

    expect(rowFor(sigOf("zz pin delta"))).toBeUndefined();
    expect(rowFor("zz-stale-sig")).toMatchObject({
      resolved_at: null,
      resolution_signal: null,
    });
  });
});
