import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { revertDecision, type ReversalOp } from "./reversal.js";
import {
  appendDecisionEvent,
  getDecisionForRevert,
  insertDecision,
} from "./decisions-store.js";

function db() {
  return getDatabase();
}

function makeWidgets(): void {
  db().exec(
    `CREATE TABLE widgets (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER)`,
  );
  db()
    .prepare(
      `INSERT INTO widgets (id, name, qty) VALUES (1, 'alpha', 10), (2, 'beta', 20)`,
    )
    .run();
}

function seedCap(capability: string): void {
  db()
    .prepare(
      `INSERT INTO capability_autonomy
         (capability, level, odd_predicate_json, gate_config_json, ux_confirm_flag,
          blast_radius, reversible_default, override_window_start_at, description)
       VALUES (?, 1, '{"op":"eq","field":"ok","value":true}',
               '{"reversible_required":true,"max_level":5}', 0,
               'persistent', 1, datetime('now'), 'test')`,
    )
    .run(capability);
}

function deleteOp(pkValue: number): ReversalOp {
  return { kind: "delete_inverse", table: "widgets", pkColumn: "id", pkValue };
}

function committed(op: ReversalOp): number {
  return insertDecision({
    capability: "cap-zz",
    judgmentId: null,
    autonomyLevel: 1,
    status: "committed",
    capabilityToken: {},
    payload: {},
    reversalOp: op,
    threadId: "thread-zz-1",
  });
}

function decisionRow(id: number) {
  return db()
    .prepare(`SELECT status, reverted_at FROM decisions WHERE id = ?`)
    .get(id) as { status: string; reverted_at: string | null };
}

function events(id: number) {
  return db()
    .prepare(
      `SELECT sequence_no, event_kind, payload_json, occurred_at
         FROM decision_events WHERE decision_id = ? ORDER BY sequence_no`,
    )
    .all(id);
}

beforeEach(() => {
  initDatabase(":memory:");
  makeWidgets();
  seedCap("cap-zz");
});
afterEach(() => {
  closeDatabase();
});

describe("revertDecision delete_inverse path (lift pins)", () => {
  it("records the reverted event at the next sequence number and the given time, on the right decision only", () => {
    const other = committed(deleteOp(1));
    const id = committed(deleteOp(2));
    appendDecisionEvent(
      {
        decisionId: id,
        sequenceNo: 1,
        eventKind: "executed",
        occurredAt: "2026-01-01T00:00:00.000Z",
      },
      db(),
    );
    const out = revertDecision(id, db(), { nowIso: "2026-02-03T04:05:06.000Z" });
    expect(out).toEqual({ ok: true, status: "reverted", restored: true });
    expect(events(id)).toEqual([
      {
        sequence_no: 1,
        event_kind: "executed",
        payload_json: null,
        occurred_at: "2026-01-01T00:00:00.000Z",
      },
      {
        sequence_no: 2,
        event_kind: "reverted",
        payload_json: JSON.stringify({
          reason: "operator_revert",
          restored: true,
        }),
        occurred_at: "2026-02-03T04:05:06.000Z",
      },
    ]);
    expect(decisionRow(id)).toEqual({
      status: "reverted",
      reverted_at: "2026-02-03T04:05:06.000Z",
    });
    expect(decisionRow(other)).toEqual({ status: "committed", reverted_at: null });
    expect(events(other)).toEqual([]);
    expect(db().prepare(`SELECT id FROM widgets ORDER BY id`).all()).toEqual([
      { id: 1 },
    ]);
  });

  it("leaves the decision unchanged when the created row is still present after the replay", () => {
    db().exec(
      `CREATE TRIGGER widgets_back AFTER DELETE ON widgets BEGIN
         INSERT INTO widgets (id, name, qty) VALUES (OLD.id, OLD.name, OLD.qty);
       END`,
    );
    const id = committed(deleteOp(2));
    const out = revertDecision(id, db(), { nowIso: "2026-02-03T04:05:06.000Z" });
    expect(out).toEqual({
      ok: false,
      status: "unchanged",
      restored: false,
      reason: "reversal_failed_state_not_restored",
    });
    expect(events(id)).toEqual([]);
    expect(decisionRow(id)).toEqual({ status: "committed", reverted_at: null });
  });

  it("returns the replay failure reason when the delete itself fails", () => {
    db().exec(
      `CREATE TRIGGER widgets_keep BEFORE DELETE ON widgets BEGIN
         SELECT RAISE(ABORT, 'zz-delete-refused');
       END`,
    );
    const id = committed(deleteOp(2));
    const out = revertDecision(id, db(), { nowIso: "2026-02-03T04:05:06.000Z" });
    expect(out).toEqual({
      ok: false,
      status: "unchanged",
      restored: false,
      reason: "zz-delete-refused",
    });
    expect(events(id)).toEqual([]);
    expect(decisionRow(id)).toEqual({ status: "committed", reverted_at: null });
  });

  it("appends the event before marking reverted: a failing event write leaves the decision committed", () => {
    db().exec(
      `CREATE TRIGGER events_refuse BEFORE INSERT ON decision_events BEGIN
         SELECT RAISE(ABORT, 'zz-event-refused');
       END`,
    );
    const id = committed(deleteOp(2));
    expect(() =>
      revertDecision(id, db(), { nowIso: "2026-02-03T04:05:06.000Z" }),
    ).toThrow(/zz-event-refused/);
    expect(db().prepare(`SELECT 1 FROM widgets WHERE id = 2`).get()).toBe(
      undefined,
    );
    expect(decisionRow(id)).toEqual({ status: "committed", reverted_at: null });
    expect(getDecisionForRevert(id, db())?.status).toBe("committed");
  });
});
