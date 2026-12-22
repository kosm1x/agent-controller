/**
 * Background-seam tests (2026-08-08 gate-validity assessment): the REAL
 * `ToolRegistry.execute` chokepoint must record gated-capability executions in
 * the V8.3 decision ledger — the traffic §14's shadow previously never saw —
 * without double-recording the interactive seam and without ever blocking or
 * re-running a tool.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { withAttributedTask } from "../../projects/capabilities.js";
import { ToolRegistry, toolRegistry } from "../../tools/registry.js";
import type { Tool } from "../../tools/types.js";
import type { GateConfig } from "./types.js";
import { recordGatedExecution } from "./gated-execution.js";
import { executeGatedCapability } from "./trigger.js";
import { confirmedActionFailure } from "../../messaging/confirmation-format.js";
import {
  currentRunTaskId,
  enterRunToolContext,
  outsideRunToolContext,
} from "../../tools/rule-of-two.js";
import { getTrace } from "../../observability/task-trace.js";

/** Seed one capability_autonomy row (mirrors trigger.test.ts). */
function seedCapability(capability: string, level: number, gate: GateConfig) {
  getDatabase()
    .prepare(
      `INSERT INTO capability_autonomy
         (capability, level, odd_predicate_json, gate_config_json, ux_confirm_flag,
          blast_radius, reversible_default, override_window_start_at, description)
       VALUES (?, ?, ?, ?, 0, 'persistent', 0, datetime('now'), ?)`,
    )
    .run(
      capability,
      level,
      JSON.stringify({ op: "eq", field: "ok", value: true }),
      JSON.stringify(gate),
      `test ${capability}`,
    );
}

function fakeTool(name: string, result: () => string, calls: string[]): Tool {
  return {
    name,
    definition: {
      type: "function",
      function: { name, description: "t", parameters: { type: "object" } },
    },
    execute: async () => {
      calls.push(name);
      return result();
    },
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  } as unknown as Tool;
}

function decisionRows(): Array<{
  capability: string;
  thread_id: string;
  status: string;
  payload_json: string;
  reversal_op_json: string | null;
}> {
  return getDatabase()
    .prepare(
      `SELECT capability, thread_id, status, payload_json, reversal_op_json FROM decisions`,
    )
    .all() as never;
}

/** The `source` persisted on each decision's `proposed` event (2026-08-17). */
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

let registry: ToolRegistry;
let calls: string[];

beforeEach(() => {
  initDatabase(":memory:");
  seedCapability("schedule_task", 1, {
    reversible_required: true,
    max_level: 5,
  });
  seedCapability("gmail_send", 1, { reversible_required: true, max_level: 2 });
  registry = new ToolRegistry();
  calls = [];
  delete process.env.V83_ENABLED;
  delete process.env.V83_GATED_CAPABILITIES;
});
afterEach(() => {
  closeDatabase();
  delete process.env.V83_ENABLED;
  delete process.env.V83_GATED_CAPABILITIES;
});

describe("ToolRegistry.execute — V8.3 background seam", () => {
  it("dormant (V83_ENABLED unset): gated tool executes with ZERO ledger writes", async () => {
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    const out = await registry.execute("gmail_send", { to: "a@b.c" });
    expect(out).toBe("sent");
    expect(calls).toEqual(["gmail_send"]);
    expect(decisionRows()).toEqual([]);
  });

  it("armed: a background execution of a gated tool writes ONE decision with source=background", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    const out = await registry.execute("gmail_send", { to: "a@b.c" });
    expect(out).toBe("sent"); // output fidelity through the wrapper
    expect(calls).toEqual(["gmail_send"]); // at-most-once
    const rows = decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].capability).toBe("gmail_send");
    expect(rows[0].thread_id).toBe("background");
    expect(rows[0].status).toBe("committed");
    expect(proposedSources()).toEqual(["background"]); // persisted, not just ODD-context
  });

  // Seam origin (2026-08-17, docs/planning/v8-3-seam-origin-plan.md §2): the
  // SAME chokepoint labels by who initiated the run. An operator chat turn that
  // calls a gated tool without a confirmation gate is captured (it always was)
  // but must ledger as `operator` on its thread key, not the background literal.
  it("armed: the same execution INSIDE an operator-originated run ledgers source=operator on the thread key", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    const out = await enterRunToolContext(
      "task-op",
      () => registry.execute("gmail_send", { to: "a@b.c" }),
      { source: "operator", threadId: "telegram:123" },
    );
    expect(out).toBe("sent");
    expect(calls).toEqual(["gmail_send"]);
    const rows = decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].thread_id).toBe("telegram:123");
    expect(rows[0].status).toBe("committed");
    expect(proposedSources()).toEqual(["operator"]);
  });

  it("a gated call that commits inside a run writes exactly ONE tool.completed trace row, outcome ok (PF8)", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    const out = await enterRunToolContext("task-pf8-commit", () =>
      registry.execute("gmail_send", { to: "a@b.c" }),
    );
    expect(out).toBe("sent");
    expect(calls).toEqual(["gmail_send"]);
    expect(decisionRows().map((r) => r.status)).toEqual(["committed"]);
    const done = getTrace("task-pf8-commit").filter((r) => r.name === "tool.completed");
    expect(done).toHaveLength(1);
    expect(done[0].tool).toBe("gmail_send");
    expect(JSON.parse(done[0].attrs ?? "null")).toEqual({ outcome: "ok", result_chars: 4 });
  });

  it("with a run context present, the confirmed (skip) path adds no second tool.completed trace row", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    const args = { to: "a@b.c" };
    const out = await enterRunToolContext("task-pf8-confirmed", () =>
      recordGatedExecution(
        "gmail_send",
        args,
        () => registry.execute("gmail_send", args, { v83: "skip" }),
        { source: "interactive", threadId: "t1" },
      ),
    );
    expect(out).toBe("sent");
    expect(calls).toEqual(["gmail_send"]);
    expect(decisionRows().map((r) => r.status)).toEqual(["committed"]);
    const done = getTrace("task-pf8-confirmed").filter(
      (r) => r.name === "tool.completed" && r.tool === "gmail_send",
    );
    expect(done).toHaveLength(1);
  });

  it("a confirmed call attributed to its task, with no run context, commits and writes exactly ONE tool.completed trace row keyed to that task", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    // The confirmed entry point executes through the registry singleton.
    toolRegistry.register(fakeTool("gmail_send", () => "sent", calls));
    let runTaskId: string | undefined = "unset";
    const out = await withAttributedTask("task-attributed", () => {
      runTaskId = currentRunTaskId();
      return executeGatedCapability("gmail_send", { to: "a@b.c" }, { threadId: "t1" });
    });
    expect(runTaskId).toBeUndefined();
    expect(out).toBe("sent");
    expect(calls).toEqual(["gmail_send"]);
    expect(decisionRows().map((r) => r.status)).toEqual(["committed"]);
    const done = getDatabase()
      .prepare("SELECT task_id, tool FROM task_trace_events WHERE name = 'tool.completed'")
      .all();
    expect(done).toEqual([{ task_id: "task-attributed", tool: "gmail_send" }]);
  });

  it("a nested dispatch under an operator run INHERITS operator origin; a plain run and a queue-drained run stay background", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    await enterRunToolContext(
      "parent-op",
      async () => {
        // swarm child of a chat turn — no explicit origin, inherits the parent's
        await enterRunToolContext("child", () =>
          registry.execute("gmail_send", { to: "child@x" }),
        );
        // container-queue drain: exits the ambient store, so an unrelated
        // dequeued task never inherits the operator thread (qa W-A class)
        await outsideRunToolContext(() =>
          enterRunToolContext("dequeued", () =>
            registry.execute("gmail_send", { to: "dequeued@x" }),
          ),
        );
      },
      { source: "operator", threadId: "telegram:123" },
    );
    // plain run without an origin (scheduled/ritual submission)
    await enterRunToolContext("ritual", () =>
      registry.execute("gmail_send", { to: "ritual@x" }),
    );
    const rows = decisionRows();
    expect(rows.map((r) => r.thread_id)).toEqual([
      "telegram:123",
      "background",
      "background",
    ]);
    expect(proposedSources()).toEqual(["operator", "background", "background"]);
  });

  it("a schedule_task creation through the background seam lands a COMPLETED delete_inverse op", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "schedule_task";
    registry.register(
      fakeTool(
        "schedule_task",
        () => JSON.stringify({ success: true, schedule_id: "sched-9" }),
        calls,
      ),
    );
    await registry.execute("schedule_task", { name: "n" });
    const rows = decisionRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].reversal_op_json ?? "null")).toEqual({
      kind: "delete_inverse",
      table: "scheduled_tasks",
      pkColumn: "schedule_id",
      pkValue: "sched-9",
    });
  });

  it("{v83:'skip'} bypasses the seam — the interactive wrapper's double-record guard", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    const out = await registry.execute(
      "gmail_send",
      { to: "a@b.c" },
      { v83: "skip" },
    );
    expect(out).toBe("sent");
    expect(decisionRows()).toEqual([]);
  });

  it("an ungated tool never touches the ledger even when armed", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    registry.register(fakeTool("echo_tool", () => "ok", calls));
    const out = await registry.execute("echo_tool", {});
    expect(out).toBe("ok");
    expect(decisionRows()).toEqual([]);
  });

  it("pipeline failure (armed but UNSEEDED capability) degrades to a single direct execute", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "skill_run"; // not seeded here
    registry.register(fakeTool("skill_run", () => "synced", calls));
    const out = await registry.execute("skill_run", { do: "x" });
    expect(out).toBe("synced"); // never blocks
    expect(calls).toEqual(["skill_run"]); // at-most-once across the degrade
    expect(decisionRows()).toEqual([]);
  });
});

describe("recordGatedExecution — shared wrapper contract", () => {
  it("background: a thunk that THROWS is recorded, then the ORIGINAL error re-throws (qa W2 — the registry's failure channel is preserved)", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    let ran = 0;
    const boom = new Error("smtp down");
    await expect(
      recordGatedExecution(
        "gmail_send",
        { to: "a@b.c" },
        async () => {
          ran++;
          throw boom;
        },
        { source: "background", threadId: "background" },
      ),
    ).rejects.toThrow(boom);
    expect(ran).toBe(1); // at-most-once even on the throw path
    const rows = decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("pending"); // executed-with-failure, not committed
  });

  it("operator: a thunk that THROWS re-throws like background — an operator chat run reaches the seam through task-executor, a registry caller", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    const boom = new Error("smtp down");
    await expect(
      recordGatedExecution(
        "gmail_send",
        { to: "a@b.c" },
        async () => {
          throw boom;
        },
        { source: "operator", threadId: "telegram:123" },
      ),
    ).rejects.toThrow(boom);
    const rows = decisionRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].thread_id).toBe("telegram:123");
    expect(rows[0].status).toBe("pending");
    expect(proposedSources()).toEqual(["operator"]);
  });

  it("interactive: a thunk that THROWS keeps the pre-existing JSON-error contract (router expects a string)", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    const out = await recordGatedExecution(
      "gmail_send",
      { to: "a@b.c" },
      async () => {
        throw new Error("smtp down");
      },
      { source: "interactive", threadId: "t1" },
    );
    expect(JSON.parse(out)).toEqual({ error: "smtp down" });
    expect(decisionRows()[0].status).toBe("pending");
  });

  // An empty `error` reads as success to a reader that tests the field by
  // truth, so a throw without a message still returns a non-empty text.
  it.each([
    ["an Error without a message", () => new Error()],
    ["a thrown empty string", () => ""],
  ])("interactive: %s returns the error helper's sentence and the decision stays pending", async (_label, thrown) => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    const out = await recordGatedExecution(
      "gmail_send",
      { to: "a@b.c" },
      async () => {
        throw thrown();
      },
      { source: "interactive", threadId: "t1" },
    );
    expect(JSON.parse(out)).toEqual({ error: "unknown error (no message given)" });
    expect(decisionRows().map((r) => r.status)).toEqual(["pending"]);
  });

  it("interactive: an Error whose message is undefined returns the error helper's sentence and the decision stays pending", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    const out = await recordGatedExecution(
      "gmail_send",
      { to: "a@b.c" },
      async () => {
        throw Object.assign(new Error("x"), { message: undefined });
      },
      { source: "interactive", threadId: "t1" },
    );
    expect(JSON.parse(out)).toEqual({ error: "unknown error (no message given)" });
    expect(decisionRows().map((r) => r.status)).toEqual(["pending"]);
  });

  // The router reads the interactive output with confirmedActionFailure: a
  // thrown call reads as a failure whose text is not blank, and runs once.
  it.each([
    ["an Error without a message", () => new Error()],
    ["an Error whose message is spaces", () => new Error("   ")],
    ["an Error whose message is a symbol", () => Object.assign(new Error("x"), { message: Symbol("s") })],
    ["an Error whose message is a bigint", () => Object.assign(new Error("x"), { message: 5n })],
    ["a thrown value whose text form throws", () => Object.create(null)],
  ])("interactive: %s reads as a failure with a text to the confirmed-action reader", async (_label, thrown) => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    let ran = 0;
    const out: unknown = await recordGatedExecution(
      "gmail_send",
      { to: "a@b.c" },
      async () => {
        ran++;
        throw thrown();
      },
      { source: "interactive", threadId: "t1" },
    ).catch((e: unknown) => e);
    expect(ran).toBe(1);
    expect(typeof out).toBe("string");
    expect(confirmedActionFailure("gmail_send", out as string)?.trim()).toBeTruthy();
  });

  it.each(["background", "operator"] as const)(
    "%s: a thrown Error without a message re-throws the ORIGINAL error, not the fallback text",
    async (source) => {
      process.env.V83_ENABLED = "true";
      process.env.V83_GATED_CAPABILITIES = "gmail_send";
      const boom = new Error();
      const caught = await recordGatedExecution(
        "gmail_send",
        { to: "a@b.c" },
        async () => {
          throw boom;
        },
        { source, threadId: "t1" },
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(caught).toBe(boom);
      expect(boom.message).toBe("");
      expect(decisionRows().map((r) => r.status)).toEqual(["pending"]);
    },
  );

  it("a batch partial-error envelope ({success:false}) grades as not-committed (qa R3 — matches task-executor)", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    const out = await recordGatedExecution(
      "gmail_send",
      { to: "a@b.c" },
      async () => JSON.stringify({ success: false, results: [] }),
      { source: "background", threadId: "background" },
    );
    expect(JSON.parse(out)).toEqual({ success: false, results: [] }); // output fidelity
    expect(decisionRows()[0].status).toBe("pending");
  });
});

describe("background seam — Rule of Two composition end-to-end (V8.5 Phase 5.2)", () => {
  const demotionReasons = (): string[] =>
    (
      getDatabase()
        .prepare(
          "SELECT payload_json FROM decision_events WHERE event_kind = 'autonomy_demoted' ORDER BY id",
        )
        .all() as Array<{ payload_json: string }>
    ).map((r) => (JSON.parse(r.payload_json) as { reason: string }).reason);
  const levels = (): number[] =>
    (
      getDatabase()
        .prepare("SELECT autonomy_level FROM decisions ORDER BY id")
        .all() as Array<{ autonomy_level: number }>
    ).map((r) => r.autonomy_level);

  it("registry ALS → seam priorToolNames → pipeline: gmail_read then gmail_send at L2 ⇒ demoted to L1 (rule_of_two)", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    // Re-seed gmail_send at L2 (the shared beforeEach seeds L1).
    getDatabase().prepare("DELETE FROM capability_autonomy WHERE capability = 'gmail_send'").run();
    seedCapability("gmail_send", 2, { reversible_required: true, max_level: 2 });
    const calls: string[] = [];
    // Real names ⇒ the real classification applies (gmail_read = A+B, gmail_send = B+C).
    const readTool = fakeTool("gmail_read", () => "mail body", calls);
    (readTool as { readOnlyHint: boolean }).readOnlyHint = true;
    registry.register(readTool);
    registry.register(fakeTool("gmail_send", () => "sent", calls));

    await enterRunToolContext("task-r2", async () => {
      await registry.execute("gmail_read", { id: "1" });
      await registry.execute("gmail_send", { to: "a@b.c" });
    });
    expect(calls).toEqual(["gmail_read", "gmail_send"]); // never blocks, at-most-once
    expect(levels()).toEqual([1]);
    expect(demotionReasons()).toEqual(["rule_of_two"]);
  });

  it("control: gmail_send alone at L2 inside a run ⇒ stays L2, no demotion (mutation-verify)", async () => {
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    getDatabase().prepare("DELETE FROM capability_autonomy WHERE capability = 'gmail_send'").run();
    seedCapability("gmail_send", 2, { reversible_required: true, max_level: 2 });
    const calls: string[] = [];
    registry.register(fakeTool("gmail_send", () => "sent", calls));
    await enterRunToolContext("task-r2b", async () => {
      await registry.execute("gmail_send", { to: "a@b.c" });
    });
    expect(levels()).toEqual([2]);
    expect(demotionReasons()).toEqual([]);
  });
});
