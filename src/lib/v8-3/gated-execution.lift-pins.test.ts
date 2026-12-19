/**
 * Pins for the decision trigger recordGatedExecution builds: which capability,
 * payload, thread, source, backing tool, prior tools and creation target reach
 * the pipeline, read back from the ledger rows and the annotation lookups.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { recordGatedExecution } from "./gated-execution.js";

function seedCapability(capability: string, level: number): void {
  getDatabase()
    .prepare(
      `INSERT INTO capability_autonomy
         (capability, level, odd_predicate_json, gate_config_json, ux_confirm_flag,
          blast_radius, reversible_default, override_window_start_at, description)
       VALUES (?, ?, '{"op":"eq","field":"ok","value":true}',
               '{"reversible_required":true,"max_level":5}', 0, 'persistent', 0,
               datetime('now'), 'test')`,
    )
    .run(capability, level);
}

function decisionRows() {
  return getDatabase()
    .prepare(
      `SELECT capability, thread_id, payload_json, reversal_op_json FROM decisions ORDER BY id`,
    )
    .all();
}

function proposedSources(): Array<string | null> {
  return (
    getDatabase()
      .prepare(
        `SELECT json_extract(e.payload_json, '$.source') AS source
           FROM decisions d
           JOIN decision_events e ON e.decision_id = d.id AND e.event_kind = 'proposed'
          ORDER BY d.id`,
      )
      .all() as Array<{ source: string | null }>
  ).map((r) => r.source);
}

beforeEach(() => {
  initDatabase(":memory:");
  seedCapability("schedule_task", 2);
  process.env.V83_ENABLED = "true";
  process.env.V83_GATED_CAPABILITIES = "schedule_task";
});
afterEach(() => {
  closeDatabase();
  delete process.env.V83_ENABLED;
  delete process.env.V83_GATED_CAPABILITIES;
});

describe("recordGatedExecution trigger (lift pins)", () => {
  it("a tool whose capability has another name: capability from the map, tool name as the backing tool, no creation target", async () => {
    const looked: string[] = [];
    const out = await recordGatedExecution(
      "delete_schedule",
      { schedule_id: "sched-zz-1" },
      async () => JSON.stringify({ success: true }),
      {
        source: "operator",
        threadId: "thread-zz-1",
        priorToolNames: ["prior_zz_tool"],
        resolveToolAnnotations: (name) => {
          looked.push(name);
          return undefined;
        },
      },
    );
    expect(JSON.parse(out)).toEqual({ success: true });
    expect(decisionRows()).toEqual([
      {
        capability: "schedule_task",
        thread_id: "thread-zz-1",
        payload_json: JSON.stringify({ schedule_id: "sched-zz-1" }),
        reversal_op_json: null,
      },
    ]);
    expect(proposedSources()).toEqual(["operator"]);
    expect(looked).toEqual(["delete_schedule", "prior_zz_tool"]);
  });

  it("a creation tool carries its creation target into the decision", async () => {
    const looked: string[] = [];
    await recordGatedExecution(
      "schedule_task",
      { name: "zz-name" },
      async () => JSON.stringify({ success: true, schedule_id: "sched-zz-2" }),
      {
        source: "background",
        threadId: "background",
        priorToolNames: [],
        resolveToolAnnotations: (name) => {
          looked.push(name);
          return undefined;
        },
      },
    );
    expect(decisionRows()).toEqual([
      {
        capability: "schedule_task",
        thread_id: "background",
        payload_json: JSON.stringify({ name: "zz-name" }),
        reversal_op_json: JSON.stringify({
          kind: "delete_inverse",
          table: "scheduled_tasks",
          pkColumn: "schedule_id",
          pkValue: "sched-zz-2",
        }),
      },
    ]);
    expect(proposedSources()).toEqual(["background"]);
    expect(looked).toEqual(["schedule_task", "schedule_task"]);
  });
});
