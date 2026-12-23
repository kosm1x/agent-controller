/**
 * Pins for ReactionManager.handleTaskFailed: the order of submitted tasks,
 * store writes and emitted events per reaction, the exact values each
 * reaction records and emits, and where a throw inside a reaction leaves.
 *
 * Same set-up as manager.test.ts (real schema on initDatabase(":memory:"),
 * mocked dispatcher, event bus, reflector reader and tool registry). The
 * store is the real one wrapped so every write is logged in one call list and
 * a write can be made to throw.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import type Database from "better-sqlite3";
import { initDatabase, closeDatabase } from "../db/index.js";
import { ReactionManager } from "./manager.js";
import { getReactionsBySourceTask } from "./store.js";
import {
  suppressionRule,
  transientRetryRule,
  adjustedRetryRule,
  escalateRule,
} from "./rules.js";
import type { ReactionContext, ReactionRule } from "./types.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// One list of every observable step, in the order it happened.
const calls = vi.hoisted(() => [] as string[]);
// The store reads of one failure, in the order they happened.
const reads = vi.hoisted(() => [] as string[]);
const fault = vi.hoisted(() => ({
  recordThrows: false,
  statusThrows: false,
  notifyThrows: false,
}));

let capturedHandlers: Map<string, (event: any) => void>;

vi.mock("../tools/registry.js", () => ({
  toolRegistry: {
    getEffectiveRiskTier: (name: string) =>
      name === "gmail_send" ? "high" : "low",
  },
}));

const mockEmitEvent = vi.hoisted(() => vi.fn());
vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    subscribe: vi.fn((pattern: string, handler: (event: any) => void) => {
      capturedHandlers.set(pattern, handler);
      return { id: "sub-zz", pattern, unsubscribe: vi.fn() };
    }),
    emitEvent: mockEmitEvent,
  }),
}));

vi.mock("./store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store.js")>();
  return {
    ...actual,
    recordReaction: (...args: Parameters<typeof actual.recordReaction>) => {
      calls.push(`record:${args[1].action}`);
      if (fault.recordThrows) throw new Error("zz-record-fault");
      return actual.recordReaction(...args);
    },
    updateReactionStatus: (
      ...args: Parameters<typeof actual.updateReactionStatus>
    ) => {
      calls.push(`status:${args[2]}`);
      if (fault.statusThrows) throw new Error("zz-status-fault");
      return actual.updateReactionStatus(...args);
    },
    getLatestReaction: (...args: Parameters<typeof actual.getLatestReaction>) => {
      reads.push("read:latest");
      return actual.getLatestReaction(...args);
    },
    countReactionChainLength: (
      ...args: Parameters<typeof actual.countReactionChainLength>
    ) => {
      reads.push("read:chain");
      return actual.countReactionChainLength(...args);
    },
    countRecentClassificationFailures: (
      ...args: Parameters<typeof actual.countRecentClassificationFailures>
    ) => {
      reads.push("read:classification");
      return actual.countRecentClassificationFailures(...args);
    },
  };
});

const mockSubmitTask = vi.hoisted(() => vi.fn());

const mockGoalSnapshot = vi.hoisted(() => vi.fn());
vi.mock("../db/reflector-gap.js", () => ({
  getLatestGoalSnapshot: (...args: unknown[]) => {
    reads.push("read:snapshot");
    return mockGoalSnapshot(...args);
  },
}));

vi.mock("../dispatch/dispatcher.js", () => ({
  endHungRun: vi.fn(() => false),
  getTask: vi.fn((taskId: string) => {
    // Every forwarded field set, thread id and ritual id different.
    if (taskId === "task-zz-fwd") {
      return {
        task_id: "task-zz-fwd",
        spawn_type: "root",
        title: "zz forward title",
        description: "zz forward description",
        priority: "critical",
        status: "failed",
        error: "zz",
        classification: JSON.stringify({ agentType: "heavy" }),
        agent_type: "heavy",
        metadata: JSON.stringify({
          tags: ["zz-tag-a", "zz-tag-b"],
          tools: ["zz_tool_one", "zz_tool_two"],
          ritualId: "zz-ritual-7",
          threadId: "zz-thread-3",
        }),
      };
    }
    if (taskId === "task-zz-sched") {
      return {
        task_id: "task-zz-sched",
        spawn_type: "root",
        title: "zz scheduled title",
        description: "zz scheduled description",
        priority: "low",
        status: "failed",
        error: "zz",
        classification: JSON.stringify({ agentType: "fast" }),
        agent_type: "fast",
        metadata: JSON.stringify({
          tags: ["scheduled", "schedule:zz"],
          tools: ["zz_read", "gmail_send"],
        }),
      };
    }
    return {
      task_id: taskId,
      spawn_type: "root",
      title: "zz title",
      description: "zz description",
      priority: "high",
      status: "failed",
      error: "zz",
      classification: JSON.stringify({ agentType: "fast" }),
      agent_type: "fast",
      metadata: null,
    };
  }),
  submitTask: (...args: unknown[]) => mockSubmitTask(...args),
}));

vi.mock("../messaging/index.js", () => ({ getRouter: () => null }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TRANSIENT = "zz timeout";
const PLAIN = "zz broken step";

/** The decision a rule returns for the given context values. */
function reasonOf(
  rule: ReactionRule,
  fields: Partial<ReactionContext>,
): string {
  const decision = rule.evaluate({
    error: null,
    previousAttempts: 0,
    classificationFailures24h: 0,
    goalsTotal: null,
    goalsFailed: null,
    ...fields,
  } as ReactionContext);
  if (!decision) throw new Error("zz rule did not fire");
  return decision.reason;
}

describe("ReactionManager.handleTaskFailed — lift pins", () => {
  let db: Database.Database;
  let manager: ReactionManager;
  let errSpy: MockInstance<typeof console.error>;

  beforeEach(() => {
    capturedHandlers = new Map();
    calls.length = 0;
    reads.length = 0;
    fault.recordThrows = false;
    fault.statusThrows = false;
    fault.notifyThrows = false;
    db = initDatabase(":memory:");

    mockSubmitTask.mockReset();
    mockSubmitTask.mockImplementation(async () => {
      calls.push("submit");
      return { taskId: "spawned-zz-1", agentType: "fast" };
    });
    mockEmitEvent.mockReset();
    mockEmitEvent.mockImplementation((type: string) => {
      calls.push(`emit:${type}`);
      if (fault.notifyThrows && type === "notification.warning")
        throw new Error("zz-notify-fault");
    });
    mockGoalSnapshot.mockReset();
    mockGoalSnapshot.mockReturnValue(null);
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    manager = new ReactionManager(db);
    manager.start();
  });

  afterEach(() => {
    manager.stop();
    closeDatabase();
    vi.restoreAllMocks();
  });

  /** Fire task.failed and let every pending step of the handler finish. */
  async function fail(taskId: string, error: string): Promise<void> {
    const handler = capturedHandlers.get("task.failed");
    expect(handler).toBeDefined();
    handler!({
      id: "evt-zz",
      type: "task.failed",
      category: "task",
      timestamp: new Date().toISOString(),
      workspace_id: "default",
      correlation_id: "corr-zz",
      data: { task_id: taskId, error },
    });
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  }

  /** One earlier retry link ending at `taskId` (chain length 1). */
  function priorAttempt(taskId: string): void {
    db.prepare(
      `INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES ('r-zz-0', 'task_failed', 'task-zz-root', ?, 'retry', 1, datetime('now', '-5 minutes'))`,
    ).run(taskId);
  }

  function classificationFailures(n: number): void {
    for (let i = 0; i < n; i++) {
      db.prepare(
        `INSERT INTO task_outcomes (task_id, classified_as, ran_on, tools_used, duration_ms, success, tags) VALUES (?, 'fast', 'fast', '[]', 100, 0, '[]')`,
      ).run(`t-zz-fail-${i}`);
    }
  }

  function payloadOf(type: string): any {
    return mockEmitEvent.mock.calls.find((c) => c[0] === type)?.[1];
  }

  /** console.error lines raised by the reaction's own catch. */
  function executeErrors(): unknown[][] {
    return errSpy.mock.calls.filter(
      (c) => typeof c[0] === "string" && c[0].includes("Failed to execute"),
    );
  }

  function outerErrors(): unknown[][] {
    return errSpy.mock.calls.filter(
      (c) =>
        typeof c[0] === "string" && c[0].includes("Error handling task.failed"),
    );
  }

  // -------------------------------------------------------------------------
  // retry
  // -------------------------------------------------------------------------

  it("retry: submit, record, status, event in that order with the chain's attempt and the rule's reason", async () => {
    priorAttempt("task-zz-1");
    await fail("task-zz-1", TRANSIENT);

    expect(calls).toEqual([
      "submit",
      "record:retry",
      "status:completed",
      "emit:reaction.triggered",
    ]);
    const sub = mockSubmitTask.mock.calls[0][0];
    expect(sub.title).toBe("zz title");
    expect(sub.description).toBe("zz description");
    expect(sub.priority).toBe("high");
    expect(sub.agentType).toBe("fast");

    const rows = getReactionsBySourceTask(db, "task-zz-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trigger_type: "task_failed",
      spawned_task_id: "spawned-zz-1",
      action: "retry",
      status: "completed",
      attempt: 2,
    });
    expect(JSON.parse(rows[0].metadata)).toEqual({
      error: TRANSIENT,
      rule: "transient_retry",
    });
    expect(payloadOf("reaction.triggered")).toEqual({
      reaction_id: rows[0].reaction_id,
      trigger: "task_failed",
      source_task_id: "task-zz-1",
      spawned_task_id: "spawned-zz-1",
      action: "retry",
      attempt: 2,
      reason: reasonOf(transientRetryRule, {
        error: TRANSIENT,
        previousAttempts: 1,
      }),
    });
    expect(executeErrors()).toEqual([]);
  });

  it("retry: a rejected submit is caught by the reaction's own catch (nothing recorded, nothing emitted)", async () => {
    mockSubmitTask.mockImplementation(async () => {
      calls.push("submit");
      throw new Error("zz-submit-fault");
    });
    await fail("task-zz-1", TRANSIENT);

    expect(calls).toEqual(["submit"]);
    expect(getReactionsBySourceTask(db, "task-zz-1")).toHaveLength(0);
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(executeErrors()).toHaveLength(1);
    expect(executeErrors()[0][0]).toBe(
      "[reactions] Failed to execute retry for task task-zz-1:",
    );
    expect(outerErrors()).toEqual([]);
  });

  it("retry: a throwing record after the submit stops before the status write and the event", async () => {
    fault.recordThrows = true;
    await fail("task-zz-1", TRANSIENT);

    expect(calls).toEqual(["submit", "record:retry"]);
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(executeErrors()).toHaveLength(1);
    expect(outerErrors()).toEqual([]);
  });

  it("retry: a throwing status write leaves the record in place and emits nothing", async () => {
    fault.statusThrows = true;
    await fail("task-zz-1", TRANSIENT);

    expect(calls).toEqual(["submit", "record:retry", "status:completed"]);
    const rows = getReactionsBySourceTask(db, "task-zz-1");
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("executing");
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(executeErrors()).toHaveLength(1);
    expect(outerErrors()).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // retry_adjusted
  // -------------------------------------------------------------------------

  it("retry_adjusted: submit, record, status, event in that order with the error carried into the retry", async () => {
    await fail("task-zz-1", PLAIN);

    expect(calls).toEqual([
      "submit",
      "record:retry_adjusted",
      "status:completed",
      "emit:reaction.triggered",
    ]);
    const sub = mockSubmitTask.mock.calls[0][0];
    expect(sub.title).toBe("zz title");
    expect(sub.description).toContain("[Auto-retry]");
    expect(sub.description).toContain(PLAIN);
    expect(sub.description).toContain("zz description");
    expect(sub.priority).toBe("high");

    const rows = getReactionsBySourceTask(db, "task-zz-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trigger_type: "task_failed",
      spawned_task_id: "spawned-zz-1",
      action: "retry_adjusted",
      status: "completed",
      attempt: 1,
    });
    expect(JSON.parse(rows[0].metadata)).toEqual({
      error: PLAIN,
      rule: "adjusted_retry",
    });
    expect(payloadOf("reaction.triggered")).toEqual({
      reaction_id: rows[0].reaction_id,
      trigger: "task_failed",
      source_task_id: "task-zz-1",
      spawned_task_id: "spawned-zz-1",
      action: "retry_adjusted",
      attempt: 1,
      reason: reasonOf(adjustedRetryRule, { error: PLAIN }),
    });
  });

  it("retry_adjusted: a rejected submit is caught by the reaction's own catch", async () => {
    mockSubmitTask.mockImplementation(async () => {
      calls.push("submit");
      throw new Error("zz-submit-fault");
    });
    await fail("task-zz-1", PLAIN);

    expect(calls).toEqual(["submit"]);
    expect(getReactionsBySourceTask(db, "task-zz-1")).toHaveLength(0);
    expect(executeErrors()).toHaveLength(1);
    expect(executeErrors()[0][0]).toBe(
      "[reactions] Failed to execute retry_adjusted for task task-zz-1:",
    );
    expect(outerErrors()).toEqual([]);
  });

  it("retry_adjusted: a throwing status write leaves the record in place and emits nothing", async () => {
    fault.statusThrows = true;
    await fail("task-zz-1", PLAIN);

    expect(calls).toEqual([
      "submit",
      "record:retry_adjusted",
      "status:completed",
    ]);
    expect(getReactionsBySourceTask(db, "task-zz-1")[0].status).toBe(
      "executing",
    );
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(executeErrors()).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // suppress
  // -------------------------------------------------------------------------

  it("suppress: record, status, event in that order; attempt and failure count kept apart", async () => {
    priorAttempt("task-zz-1");
    classificationFailures(3);
    await fail("task-zz-1", TRANSIENT);

    expect(calls).toEqual([
      "record:suppress",
      "status:suppressed",
      "emit:reaction.suppressed",
    ]);
    expect(mockSubmitTask).not.toHaveBeenCalled();
    const rows = getReactionsBySourceTask(db, "task-zz-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trigger_type: "repeated_failure",
      spawned_task_id: null,
      action: "suppress",
      status: "suppressed",
      attempt: 2,
    });
    expect(JSON.parse(rows[0].metadata)).toEqual({
      error: TRANSIENT,
      rule: "suppression",
      classificationFailures24h: 3,
    });
    expect(payloadOf("reaction.suppressed")).toEqual({
      reaction_id: rows[0].reaction_id,
      trigger: "repeated_failure",
      source_task_id: "task-zz-1",
      spawned_task_id: null,
      action: "suppress",
      attempt: 2,
      reason: reasonOf(suppressionRule, { classificationFailures24h: 3 }),
    });
  });

  it("suppress: a throwing status write leaves the record in place and emits nothing", async () => {
    classificationFailures(3);
    fault.statusThrows = true;
    await fail("task-zz-1", TRANSIENT);

    expect(calls).toEqual(["record:suppress", "status:suppressed"]);
    expect(getReactionsBySourceTask(db, "task-zz-1")[0].status).toBe(
      "executing",
    );
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(executeErrors()).toHaveLength(1);
    expect(executeErrors()[0][0]).toBe(
      "[reactions] Failed to execute suppress for task task-zz-1:",
    );
    expect(outerErrors()).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // escalate
  // -------------------------------------------------------------------------

  it("escalate: record, status, reaction event, then the notification; values from the chain and the rule", async () => {
    priorAttempt("task-zz-1");
    await fail("task-zz-1", PLAIN);

    expect(calls).toEqual([
      "record:escalate",
      "status:completed",
      "emit:reaction.escalated",
      "emit:notification.warning",
    ]);
    expect(mockSubmitTask).not.toHaveBeenCalled();
    const reason = reasonOf(escalateRule, { error: PLAIN, previousAttempts: 1 });
    const rows = getReactionsBySourceTask(db, "task-zz-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      trigger_type: "task_failed",
      spawned_task_id: null,
      action: "escalate",
      status: "completed",
      attempt: 2,
    });
    expect(JSON.parse(rows[0].metadata)).toEqual({
      error: PLAIN,
      rule: "escalate",
      reason,
    });
    expect(payloadOf("reaction.escalated")).toEqual({
      reaction_id: rows[0].reaction_id,
      trigger: "task_failed",
      source_task_id: "task-zz-1",
      spawned_task_id: null,
      action: "escalate",
      attempt: 2,
      reason,
    });
    const note = payloadOf("notification.warning");
    expect(note.title).toBe("Task escalated");
    expect(note.source).toBe("reaction-engine");
    expect(note.message).toBe(
      `Task "zz title" failed after 1 retries: ${PLAIN}`,
    );
    expect(note.context).toEqual({ taskId: "task-zz-1", error: PLAIN });
  });

  it("escalate after dedup: the matched rule's name stays, the dedup reason reaches record, event and notification", async () => {
    db.prepare(
      "INSERT INTO tasks (task_id, title, description, status) VALUES ('task-zz-sched', 't', 'd', 'failed')",
    ).run();
    db.prepare(
      "INSERT INTO runs (run_id, task_id, agent_type, input, status, tool_calls) VALUES ('run-zz-sched', 'task-zz-sched', 'fast', 'in', 'failed', ?)",
    ).run(JSON.stringify(["zz_read", "gmail_send"]));
    await fail("task-zz-sched", TRANSIENT);

    expect(calls).toEqual([
      "record:escalate",
      "status:completed",
      "emit:reaction.escalated",
      "emit:notification.warning",
    ]);
    expect(mockSubmitTask).not.toHaveBeenCalled();
    const rows = getReactionsBySourceTask(db, "task-zz-sched");
    expect(rows).toHaveLength(1);
    expect(rows[0].attempt).toBe(1);
    const meta = JSON.parse(rows[0].metadata);
    expect(meta.error).toBe(TRANSIENT);
    expect(meta.rule).toBe("transient_retry");
    expect(meta.reason).toContain("gmail_send");
    const ev = payloadOf("reaction.escalated");
    expect(ev.reason).toBe(meta.reason);
    expect(ev.attempt).toBe(1);
    const note = payloadOf("notification.warning");
    expect(note.message).toContain('Task "zz scheduled title" failed after 0 retries');
    expect(note.message).toContain(meta.reason);
    expect(note.context).toEqual({
      taskId: "task-zz-sched",
      error: TRANSIENT,
      reason: meta.reason,
    });
  });

  it("escalate: a throwing status write leaves the record in place and sends neither event", async () => {
    priorAttempt("task-zz-1");
    fault.statusThrows = true;
    await fail("task-zz-1", PLAIN);

    expect(calls).toEqual(["record:escalate", "status:completed"]);
    expect(getReactionsBySourceTask(db, "task-zz-1")[0].status).toBe(
      "executing",
    );
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(executeErrors()).toHaveLength(1);
    expect(executeErrors()[0][0]).toBe(
      "[reactions] Failed to execute escalate for task task-zz-1:",
    );
    expect(outerErrors()).toEqual([]);
  });

  it("escalate: a throwing notification stays best effort (no reaction error, record completed)", async () => {
    priorAttempt("task-zz-1");
    fault.notifyThrows = true;
    await fail("task-zz-1", PLAIN);

    expect(calls).toEqual([
      "record:escalate",
      "status:completed",
      "emit:reaction.escalated",
      "emit:notification.warning",
    ]);
    expect(getReactionsBySourceTask(db, "task-zz-1")[0].status).toBe(
      "completed",
    );
    expect(executeErrors()).toEqual([]);
    expect(outerErrors()).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // forwarding and the cooldown
  // -------------------------------------------------------------------------

  /** Every field a retry forwards from the failed task and its metadata. */
  const FORWARDED = {
    title: "zz forward title",
    priority: "critical",
    tags: ["zz-tag-a", "zz-tag-b"],
    tools: ["zz_tool_one", "zz_tool_two"],
    agentType: "heavy",
    ritualId: "zz-ritual-7",
    threadId: "zz-thread-3",
    interactive: false,
    detectionText: "zz forward title",
  };

  it("retry forwards every task and metadata field exactly (thread id and ritual id kept apart)", async () => {
    await fail("task-zz-fwd", TRANSIENT);

    expect(calls).toEqual([
      "submit",
      "record:retry",
      "status:completed",
      "emit:reaction.triggered",
    ]);
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const sub = mockSubmitTask.mock.calls[0][0];
    expect(Object.keys(sub).sort()).toEqual(
      [...Object.keys(FORWARDED), "description"].sort(),
    );
    expect(sub).toEqual({
      ...FORWARDED,
      description: "zz forward description",
    });
    // The cooldown read comes first, then the context reads in their order.
    expect(reads).toEqual([
      "read:latest",
      "read:chain",
      "read:classification",
      "read:snapshot",
    ]);
  });

  it("retry_adjusted forwards every task and metadata field exactly (thread id and ritual id kept apart)", async () => {
    await fail("task-zz-fwd", PLAIN);

    expect(calls).toEqual([
      "submit",
      "record:retry_adjusted",
      "status:completed",
      "emit:reaction.triggered",
    ]);
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const { description, ...rest } = mockSubmitTask.mock.calls[0][0];
    expect(Object.keys(rest).sort()).toEqual(Object.keys(FORWARDED).sort());
    expect(rest).toEqual(FORWARDED);
    expect(description).toContain("[Auto-retry]");
    expect(description).toContain(PLAIN);
    expect(description).toContain("zz forward description");
  });

  it("inside the cooldown nothing past the cooldown read runs: no context read, no reaction", async () => {
    db.prepare(
      `INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES ('r-zz-cool', 'task_failed', 'task-zz-1', 'spawned-zz-0', 'retry', 1, datetime('now', '-5 seconds'))`,
    ).run();
    await fail("task-zz-1", TRANSIENT);

    expect(reads).toEqual(["read:latest"]);
    expect(mockGoalSnapshot).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-zz-1")).toHaveLength(1);
  });
});
