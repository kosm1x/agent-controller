/**
 * Tests for ReactionManager.
 *
 * The database is the real schema (initDatabase(":memory:")): the watchdog
 * and progress statements run against the real tasks/runs CHECK, NOT NULL
 * and FK constraints, so a run row needs its task row first.
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  onTestFinished,
} from "vitest";
import type Database from "better-sqlite3";
import { initDatabase, closeDatabase } from "../db/index.js";
import { ReactionManager } from "./manager.js";
import { getReactionsBySourceTask } from "./store.js";
import { toolRegistry } from "../tools/registry.js";

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Track event subscriptions so we can trigger them in tests
let capturedHandlers: Map<string, (event: any) => void>;

// Risk tier: gmail_send is the one high-risk tool in these fixtures.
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
      return {
        id: "sub-1",
        pattern,
        unsubscribe: vi.fn(),
      };
    }),
    emitEvent: mockEmitEvent,
  }),
}));

const mockSubmitTask = vi.fn().mockResolvedValue({
  taskId: "spawned-1",
  agentType: "fast",
  classification: { score: 1, reason: "auto", explicit: false },
});

// Mock the reflector-gap reader so we can inject the goal snapshot per test.
// Default: no reflector data → preserves legacy retry behavior. Override per
// test via mockGoalSnapshot.mockReturnValueOnce(...).
const mockGoalSnapshot = vi.fn();
vi.mock("../db/reflector-gap.js", () => ({
  getLatestGoalSnapshot: (...args: unknown[]) => mockGoalSnapshot(...args),
}));

const mockEndHungRun = vi.hoisted(() => vi.fn((_taskId: string) => false));
vi.mock("../dispatch/dispatcher.js", () => ({
  endHungRun: mockEndHungRun,
  getTask: vi.fn((taskId: string) => {
    if (taskId === "task-jarvis-pull") {
      return {
        task_id: "task-jarvis-pull",
        spawn_type: "root",
        title: "CRM jarvis-pull: q",
        description: "persona",
        priority: "medium",
        status: "failed",
        error: "Request timeout after 30s",
        classification: null,
        agent_type: "fast",
        metadata: JSON.stringify({ tags: ["jarvis-pull", "crm"] }),
      };
    }
    if (taskId === "task-subtask") {
      return {
        task_id: "task-subtask",
        spawn_type: "subtask",
        title: "Sub task",
        description: "Child of swarm",
        priority: "medium",
        status: "failed",
        error: "Failed",
        classification: null,
        agent_type: null,
        metadata: null,
      };
    }
    // Skill-evolution-style ritual task: explicit agentType=heavy, curated
    // tools list, ritualId tag. Used to verify retry forwarding (queue P3).
    if (taskId === "task-ritual") {
      return {
        task_id: "task-ritual",
        spawn_type: "root",
        title: "Skill evolution — 2026-05-24",
        description: "Ritual description",
        priority: "medium",
        status: "failed",
        error: "Planning failed: LLM plan response missing 'goals' array",
        classification: JSON.stringify({
          agentType: "heavy",
          score: -1,
          explicit: true,
        }),
        agent_type: "heavy",
        metadata: JSON.stringify({
          tools: [
            "evolution_get_data",
            "evolution_deactivate_skill",
            "memory_store",
          ],
          ritualId: "skill-evolution",
        }),
      };
    }
    // Dynamic scheduled task: persisted tags only (no ritualId).
    if (taskId === "task-scheduled") {
      return {
        task_id: "task-scheduled",
        spawn_type: "root",
        title: "[Scheduled] Reporte — 2026-09-29",
        description: "Schedule description",
        priority: "medium",
        status: "failed",
        error: "Unknown error",
        classification: JSON.stringify({ agentType: "fast" }),
        agent_type: "fast",
        metadata: JSON.stringify({
          tags: ["scheduled", "schedule:abc"],
          tools: ["web_search", "gmail_send"],
        }),
      };
    }
    return {
      task_id: taskId,
      spawn_type: "root",
      title: "Test task",
      description: "Do something",
      priority: "medium",
      status: "failed",
      error: "Something went wrong",
      classification: JSON.stringify({ agentType: "fast" }),
      agent_type: "fast",
      metadata: null,
    };
  }),
  submitTask: (...args: unknown[]) => mockSubmitTask(...args),
}));

// The message router: only the lookup is replaced, no channel starts.
const mockWatchRitualTask = vi.hoisted(() => vi.fn());
const mockGetRouter = vi.hoisted(() => vi.fn());
vi.mock("../messaging/index.js", () => ({
  getRouter: () => mockGetRouter(),
}));

// The schedule layer: only the watch of a retried run is replaced.
const mockWatchScheduleRetry = vi.hoisted(() => vi.fn(() => false));
vi.mock("../rituals/dynamic.js", () => ({
  watchScheduleRetry: mockWatchScheduleRetry,
}));

// The real store, with each recorded reaction noted for call-order checks.
const mockRecordReaction = vi.hoisted(() => vi.fn());
vi.mock("./store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store.js")>();
  return {
    ...actual,
    recordReaction: (...args: Parameters<typeof actual.recordReaction>) => {
      mockRecordReaction(args[1]);
      return actual.recordReaction(...args);
    },
  };
});

// The config holds only the one field read on the manager's behalf, by the container
// helper it imports: the real getConfig() needs environment variables that a test does not set.
const heavyInContainer = vi.hoisted(() => ({ on: false }));
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getConfig: () => ({ heavyRunnerContainerized: heavyInContainer.on }),
}));

// The real logger, with each warning of the manager noted.
const mockLogWarn = vi.hoisted(() => vi.fn());
vi.mock("../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args);
      if (args[0] === "manager")
        vi.spyOn(logger, "warn").mockImplementation(mockLogWarn);
      return logger;
    },
  };
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ReactionManager", () => {
  let db: Database.Database;
  let manager: ReactionManager;

  beforeEach(() => {
    capturedHandlers = new Map();
    db = initDatabase(":memory:");

    mockSubmitTask.mockClear();
    mockEmitEvent.mockClear();
    mockGoalSnapshot.mockReset();
    mockGoalSnapshot.mockReturnValue(null); // default: no reflector data
    manager = new ReactionManager(db);
    manager.start();
  });

  afterEach(() => {
    manager.stop();
    closeDatabase();
  });

  async function triggerTaskFailed(
    taskId: string,
    error: string,
  ): Promise<void> {
    const handler = capturedHandlers.get("task.failed");
    expect(handler).toBeDefined();
    await Promise.resolve(handler!({
      id: "evt-1",
      type: "task.failed",
      category: "task",
      timestamp: new Date().toISOString(),
      workspace_id: "default",
      correlation_id: "corr-1",
      data: { task_id: taskId, error },
    }));
  }

  it("retries on transient error (timeout)", async () => {
    await triggerTaskFailed("task-1", "Request timeout after 30s");

    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const call = mockSubmitTask.mock.calls[0][0];
    expect(call.title).toBe("Test task");
    expect(call.description).toBe("Do something"); // Identical retry

    const reactions = getReactionsBySourceTask(db, "task-1");
    expect(reactions).toHaveLength(1);
    expect(reactions[0].action).toBe("retry");
    expect(reactions[0].spawned_task_id).toBe("spawned-1");
  });

  it("performs adjusted retry on first non-transient error", async () => {
    await triggerTaskFailed("task-1", "Tool xyz not found");

    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const call = mockSubmitTask.mock.calls[0][0];
    expect(call.description).toContain("[Auto-retry]");
    expect(call.description).toContain("Tool xyz not found");
    expect(call.description).toContain("Do something"); // Original description

    const reactions = getReactionsBySourceTask(db, "task-1");
    expect(reactions).toHaveLength(1);
    expect(reactions[0].action).toBe("retry_adjusted");
  });

  // S3 deterministic-retry-gate: when the reflector recorded goals_failed=0
  // AND goals_total>0 for a real heavy run, adjusted_retry must NOT fire —
  // the failure is score-only (criteriaMet=false discount) and retrying
  // burns tokens on a deterministic same-prompt rerun. Live source of this
  // test: 2026-05-27 23:00 MX skill-evolution burn loop (tasks 9ea36c4f +
  // e4a60c0f, both 4/4 goals completed, 0 failed, score 0.72, retried).
  it("does NOT retry when reflector snapshot is {goalsTotal>0, goalsFailed=0} (score-only failure)", async () => {
    mockGoalSnapshot.mockReturnValue({ goalsTotal: 4, goalsFailed: 0 });
    await triggerTaskFailed("task-1", "criteriaMet=false on g-4");

    expect(mockSubmitTask).not.toHaveBeenCalled();
    const reactions = getReactionsBySourceTask(db, "task-1");
    expect(reactions).toHaveLength(0);
  });

  it("DOES retry when reflector snapshot is {goalsTotal>0, goalsFailed>0} (real goal failure)", async () => {
    mockGoalSnapshot.mockReturnValue({ goalsTotal: 4, goalsFailed: 2 });
    await triggerTaskFailed("task-1", "Tool xyz not found");

    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const reactions = getReactionsBySourceTask(db, "task-1");
    expect(reactions[0].action).toBe("retry_adjusted");
  });

  it("escalates after 2 previous attempts", async () => {
    // Construct a 2-step retry chain ending at task-1:
    //   root-A → retry → intermediate-B → retry → task-1 (current failure)
    // countReactionChainLength walks backward via spawned_task_id links,
    // so the chain must be modeled with real parent→child edges.
    db.prepare(
      `INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now', '-5 minutes'))`,
    ).run("r1", "task_failed", "root-A", "intermediate-B", "retry", 1);
    db.prepare(
      `INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now', '-2 minutes'))`,
    ).run("r2", "task_failed", "intermediate-B", "task-1", "retry_adjusted", 2);

    await triggerTaskFailed("task-1", "Still broken");

    expect(mockSubmitTask).not.toHaveBeenCalled(); // No retry
    // The escalate reaction is recorded against source_task_id=task-1
    const reactions = getReactionsBySourceTask(db, "task-1");
    expect(reactions).toHaveLength(1);
    expect(reactions[0].action).toBe("escalate");
    const note = mockEmitEvent.mock.calls.find(
      (c) => c[0] === "notification.warning",
    )?.[1];
    expect(note.message).toBe('Task "Test task" failed after 2 retries: Still broken');
    expect(note.context).toEqual({ taskId: "task-1", error: "Still broken" });
  });

  it("suppresses when 3+ classification failures in 24h", async () => {
    // Insert 3 failures with same classification
    for (let i = 0; i < 3; i++) {
      db.prepare(
        `INSERT INTO task_outcomes (task_id, classified_as, ran_on, tools_used, duration_ms, success, tags) VALUES (?, ?, ?, '[]', 100, 0, '[]')`,
      ).run(`t-fail-${i}`, "fast", "fast");
    }

    await triggerTaskFailed("task-1", "Something failed");

    expect(mockSubmitTask).not.toHaveBeenCalled();
    const reactions = getReactionsBySourceTask(db, "task-1");
    expect(reactions).toHaveLength(1);
    expect(reactions[0].action).toBe("suppress");
    expect(reactions[0].status).toBe("suppressed");
  });

  it("retry forwards agent_type + tools + ritualId from the failed ritual task (P3 cascade fix)", async () => {
    // task-ritual is the failed Skill-evolution-style mock with explicit
    // agentType=heavy, curated tools, ritualId. Before this fix the retry
    // submission dropped these and the classifier re-routed to nanoclaw
    // (which can't handle the workload). Verify all three are forwarded.
    await triggerTaskFailed("task-ritual", "Request timeout after 30s");

    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const call = mockSubmitTask.mock.calls[0][0];
    expect(call.agentType).toBe("heavy");
    expect(call.tools).toEqual([
      "evolution_get_data",
      "evolution_deactivate_skill",
      "memory_store",
    ]);
    expect(call.ritualId).toBe("skill-evolution");
    // DENUE guard detects on the title, never the log-bearing description.
    expect(call.detectionText).toBe("Skill evolution — 2026-05-24");
  });

  it("retry_adjusted forwards agent_type + tools + ritualId from the failed ritual task", async () => {
    await triggerTaskFailed("task-ritual", "Tool xyz not found");

    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const call = mockSubmitTask.mock.calls[0][0];
    expect(call.description).toContain("[Auto-retry]");
    expect(call.detectionText).toBe("Skill evolution — 2026-05-24");
    expect(call.agentType).toBe("heavy");
    expect(call.tools).toEqual([
      "evolution_get_data",
      "evolution_deactivate_skill",
      "memory_store",
    ]);
    expect(call.ritualId).toBe("skill-evolution");
  });

  it("retry of a non-ritual task with null metadata still forwards agent_type (no crash on missing tools/ritualId)", async () => {
    // task-1 mock has metadata=null. Forwarding logic must default safely.
    await triggerTaskFailed("task-1", "Request timeout after 30s");

    const call = mockSubmitTask.mock.calls[0][0];
    expect(call.agentType).toBe("fast");
    expect(call.tools).toBeUndefined();
    expect(call.ritualId).toBeUndefined();
    expect(call.detectionText).toBeUndefined();
    expect(call.tags).toBeUndefined();
    expect(call.interactive).toBeUndefined();
  });

  it("retry of a ritual task stays non-interactive (ritualId in metadata)", async () => {
    await triggerTaskFailed("task-ritual", "Request timeout after 30s");
    expect(mockSubmitTask.mock.calls[0][0].interactive).toBe(false);
  });

  it("retry of a scheduled task stays non-interactive ('scheduled' tag)", async () => {
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask.mock.calls[0][0].interactive).toBe(false);
  });

  // A non-interactive retry skips the confirm gate, so a send the failed
  // attempt already made would go out twice (round-2 audit W2, 2026-09-29).
  // getTask is mocked, but the runs FK still needs the task row.
  const recordRun = (taskId: string, toolCalls: string[] | null) => {
    db.prepare(
      "INSERT INTO tasks (task_id, title, description, status) VALUES (?, 't', 'd', 'failed')",
    ).run(taskId);
    db.prepare(
      "INSERT INTO runs (run_id, task_id, agent_type, input, status, tool_calls) VALUES (?, ?, 'fast', 'in', 'failed', ?)",
    ).run(`run-${taskId}`, taskId, toolCalls ? JSON.stringify(toolCalls) : null);
  };

  it("scheduled task whose attempt called a high-risk tool escalates instead of retrying", async () => {
    recordRun("task-scheduled", ["web_search", "gmail_send"]);
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    const reactions = getReactionsBySourceTask(db, "task-scheduled");
    expect(reactions).toHaveLength(1);
    expect(reactions[0].action).toBe("escalate");
    expect(JSON.parse(reactions[0].metadata).reason).toBe(
      "attempt already called gmail_send — not retrying an irreversible action",
    );
    // The operator is told the tool already ran (a manual re-run duplicates it).
    const note = mockEmitEvent.mock.calls.find(
      (c) => c[0] === "notification.warning",
    )?.[1];
    expect(note.message).toContain("attempt already called gmail_send");
    expect(note.context.reason).toContain("gmail_send");
  });

  it("the newest run of the task decides: an earlier low-risk run does not hide the latest attempt's send", async () => {
    db.prepare(
      "INSERT INTO tasks (task_id, title, description, status) VALUES ('task-scheduled', 't', 'd', 'failed')",
    ).run();
    const run = db.prepare(
      "INSERT INTO runs (run_id, task_id, agent_type, input, status, tool_calls, created_at) VALUES (?, 'task-scheduled', 'fast', 'in', 'failed', ?, ?)",
    );
    // Inserted newest first, so insertion order cannot stand in for created_at.
    run.run("run-new", JSON.stringify(["gmail_send"]), "2026-01-01 00:00:05");
    run.run("run-old", JSON.stringify(["web_search"]), "2026-01-01 00:00:00");
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-scheduled")[0].action).toBe("escalate");
  });

  it("a recorded mcp__jarvis__ name is normalized before the tier lookup", async () => {
    recordRun("task-scheduled", ["mcp__jarvis__gmail_send"]);
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-scheduled")[0].action).toBe("escalate");
  });

  it("a ritualId-only task (no 'scheduled' tag) that already sent escalates", async () => {
    recordRun("task-ritual", ["gmail_send"]);
    await triggerTaskFailed("task-ritual", "Request timeout after 30s");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-ritual")[0].action).toBe("escalate");
  });

  it("retry_adjusted of a scheduled task that already sent also escalates", async () => {
    recordRun("task-scheduled", ["gmail_send"]);
    await triggerTaskFailed("task-scheduled", "Tool xyz not found");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-scheduled")[0].action).toBe("escalate");
  });

  it("a tool.called trace row counts when the run's tool_calls is still NULL (watchdog kill)", async () => {
    recordRun("task-scheduled", null);
    db.prepare(
      "INSERT INTO task_trace_events (task_id, name, tool) VALUES ('task-scheduled', 'tool.called', 'gmail_send')",
    ).run();
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-scheduled")[0].action).toBe("escalate");
  });

  it("an ordinary failure with an unparsable run record is decided as before", async () => {
    recordRun("task-scheduled", null);
    db.prepare("UPDATE runs SET tool_calls = ? WHERE task_id = ?").run(
      "{not json",
      "task-scheduled",
    );
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    expect(mockSubmitTask.mock.calls[0][0].interactive).toBe(false);
    expect(
      getReactionsBySourceTask(db, "task-scheduled").map((r) => r.action),
    ).toEqual(["retry"]);
  });

  it("a high-risk trace row still counts when the run record is unparsable", async () => {
    recordRun("task-scheduled", null);
    db.prepare("UPDATE runs SET tool_calls = ? WHERE task_id = ?").run(
      "{not json",
      "task-scheduled",
    );
    db.prepare(
      "INSERT INTO task_trace_events (task_id, name, tool) VALUES ('task-scheduled', 'tool.called', 'gmail_send')",
    ).run();
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-scheduled")[0].action).toBe("escalate");
  });

  it("scheduled task with only low-risk calls still retries non-interactive", async () => {
    recordRun("task-scheduled", ["web_search", "web_read"]);
    await triggerTaskFailed("task-scheduled", "Request timeout after 30s");
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    expect(mockSubmitTask.mock.calls[0][0].interactive).toBe(false);
  });

  it("interactive task with a high-risk call retries unchanged (confirm gate still applies)", async () => {
    recordRun("task-1", ["gmail_send"]);
    await triggerTaskFailed("task-1", "Request timeout after 30s");
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    expect(mockSubmitTask.mock.calls[0][0].interactive).toBeUndefined();
  });

  it("retry_adjusted of a scheduled task stays non-interactive ('scheduled' tag)", async () => {
    // 2026-09-29: the Pharma schedule's retry_adjusted ran as interactive and
    // got the chat-only DENUE advisory.
    await triggerTaskFailed("task-scheduled", "Tool xyz not found");
    const call = mockSubmitTask.mock.calls[0][0];
    expect(call.description).toContain("[Auto-retry]");
    expect(call.interactive).toBe(false);
  });

  it("skips subtask failures (managed by swarm runner)", async () => {
    await triggerTaskFailed("task-subtask", "Sub task failed");

    expect(mockSubmitTask).not.toHaveBeenCalled();
    const reactions = getReactionsBySourceTask(db, "task-subtask");
    expect(reactions).toHaveLength(0);
  });

  it("skips a failed jarvis-pull task: the route already answered via its fallback", async () => {
    await triggerTaskFailed("task-jarvis-pull", "Request timeout after 30s");

    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(mockEmitEvent).not.toHaveBeenCalled();
    expect(getReactionsBySourceTask(db, "task-jarvis-pull")).toHaveLength(0);
  });

  // reactions.created_at is SQLite datetime('now') text: UTC with no zone
  // marker. The 30 s cooldown must read it as UTC whatever the process time
  // zone, so each case runs in a zone west of UTC and one east of it.
  describe.each(["America/Mexico_City", "Asia/Tokyo"])(
    "cooldown in process time zone %s",
    (zone) => {
      let prevTz: string | undefined;
      beforeEach(() => {
        prevTz = process.env.TZ;
        process.env.TZ = zone;
      });
      afterEach(() => {
        if (prevTz === undefined) delete process.env.TZ;
        else process.env.TZ = prevTz;
      });

      it("respects cooldown (no rapid-fire reactions)", async () => {
        // First reaction goes through
        await triggerTaskFailed("task-1", "ECONNRESET");
        expect(mockSubmitTask).toHaveBeenCalledTimes(1);

        // Second reaction within cooldown should be skipped
        await triggerTaskFailed("task-1", "ECONNRESET again");
        expect(mockSubmitTask).toHaveBeenCalledTimes(1); // Still 1
      });

      it("starts no second retry once the 30 s window since the retry has passed", async () => {
        await triggerTaskFailed("task-1", "ECONNRESET");
        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        db.prepare(
          "UPDATE reactions SET created_at = datetime('now', '-60 seconds') WHERE source_task_id = ?",
        ).run("task-1");

        await triggerTaskFailed("task-1", "ECONNRESET again");
        await new Promise((r) => setImmediate(r));
        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        const reactions = getReactionsBySourceTask(db, "task-1");
        expect(reactions).toHaveLength(1);
        expect(reactions[0]).toMatchObject({
          action: "retry",
          spawned_task_id: "spawned-1",
        });
      });

      it("after a reaction that spawned nothing, reacts again only once the 30 s window has passed", async () => {
        // One earlier retry link ending at task-1: a plain failure escalates.
        db.prepare(
          "INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES ('r-link', 'task_failed', 'root-A', 'task-1', 'retry', 1, datetime('now', '-5 minutes'))",
        ).run();
        const rows = () =>
          getReactionsBySourceTask(db, "task-1").map((r) => ({
            action: r.action,
            spawned: r.spawned_task_id,
          }));
        const escalated = { action: "escalate", spawned: null };

        await triggerTaskFailed("task-1", "Still broken");
        expect(rows()).toEqual([escalated]);

        await triggerTaskFailed("task-1", "Still broken");
        expect(rows()).toEqual([escalated]);

        db.prepare(
          "UPDATE reactions SET created_at = datetime('now', '-60 seconds') WHERE source_task_id = ?",
        ).run("task-1");
        await triggerTaskFailed("task-1", "Still broken");
        expect(rows()).toEqual([escalated, escalated]);
        expect(mockSubmitTask).not.toHaveBeenCalled();
      });
    },
  );

  it("checkStuckTasks cascades ONLY the stuck task's run to failed (scoped, not blanket)", () => {
    // Stuck task: started 20 min ago and never reported progress since
    // (updated_at = started_at > 15 min threshold), still running.
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, started_at, updated_at) VALUES (?, 'd', 'running', ?, datetime('now','-20 minutes'), datetime('now','-20 minutes'))`,
    ).run("stuck-1", "Stuck one");
    db.prepare(
      `INSERT INTO runs (run_id, task_id, agent_type, input, status) VALUES ('run-stuck', 'stuck-1', 'fast', 'in', 'running')`,
    ).run();
    // A different, healthy task whose run is live — must be left alone. A
    // blanket `WHERE status='running'` cascade would wrongly fail this too.
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, started_at) VALUES (?, 'd', 'running', ?, datetime('now'))`,
    ).run("live-1", "Live one");
    db.prepare(
      `INSERT INTO runs (run_id, task_id, agent_type, input, status) VALUES ('run-live', 'live-1', 'fast', 'in', 'running')`,
    ).run();

    // Invoke the private poll handler directly.
    (manager as unknown as { checkStuckTasks(): void }).checkStuckTasks();

    const stuckRun = db
      .prepare("SELECT status, completed_at FROM runs WHERE run_id='run-stuck'")
      .get() as { status: string; completed_at: string | null };
    const liveRun = db
      .prepare("SELECT status FROM runs WHERE run_id='run-live'")
      .get() as { status: string };

    expect(stuckRun.status).toBe("failed");
    expect(stuckRun.completed_at).not.toBeNull();
    expect(liveRun.status).toBe("running"); // scoped — untouched
    // The task row itself flips to failed with the watchdog's reason, and the
    // kill leaves its own terminal row in the task trace.
    expect(
      db
        .prepare(
          "SELECT status, error, completed_at IS NOT NULL AS done FROM tasks WHERE task_id='stuck-1'",
        )
        .get(),
    ).toEqual({
      status: "failed",
      error: "Stuck task detected (no progress for 15 minutes)",
      done: 1,
    });
    expect(
      db
        .prepare("SELECT task_id, name FROM task_trace_events ORDER BY id")
        .all(),
    ).toEqual([{ task_id: "stuck-1", name: "task.watchdog_failed" }]);
  });

  it('a /loop task (tag "loop" in metadata) is NEVER marked stuck — operator-instructed unbounded run', () => {
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, started_at, updated_at, metadata) VALUES (?, 'd', 'running', ?, datetime('now','-3 hours'), datetime('now','-3 hours'), ?)`,
    ).run(
      "loop-1",
      "Loop one",
      JSON.stringify({ tags: ["messaging", "telegram", "loop"] }),
    );
    db.prepare(
      `INSERT INTO runs (run_id, task_id, agent_type, input, status) VALUES ('run-loop', 'loop-1', 'fast', 'in', 'running')`,
    ).run();

    (manager as unknown as { checkStuckTasks(): void }).checkStuckTasks();

    const task = db
      .prepare("SELECT status FROM tasks WHERE task_id='loop-1'")
      .get() as { status: string };
    const run = db
      .prepare("SELECT status FROM runs WHERE run_id='run-loop'")
      .get() as { status: string };
    expect(task.status).toBe("running");
    expect(run.status).toBe("running");
  });

  it("a long-running task that keeps reporting progress is NOT stuck — liveness is updated_at, not started_at (2026-09-03 swarm roots 9036/9043)", () => {
    // Swarm root: started 25 min ago, last progress report 1 min ago.
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, started_at, updated_at) VALUES (?, 'd', 'running', ?, datetime('now','-25 minutes'), datetime('now','-1 minute'))`,
    ).run("live-long", "Swarm root");
    // Same age, but silent for 16 min — that one IS stuck.
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, started_at, updated_at) VALUES (?, 'd', 'running', ?, datetime('now','-25 minutes'), datetime('now','-16 minutes'))`,
    ).run("silent-long", "Silent");

    (manager as unknown as { checkStuckTasks(): void }).checkStuckTasks();

    const status = (id: string) =>
      (
        db.prepare("SELECT status FROM tasks WHERE task_id=?").get(id) as {
          status: string;
        }
      ).status;
    expect(status("live-long")).toBe("running");
    expect(status("silent-long")).toBe("failed");
  });

  describe("a stuck task's run is ended by the check that marks it", () => {
    beforeEach(() => {
      mockEndHungRun.mockReset().mockReturnValue(false);
      mockEmitEvent.mockReset();
    });
    afterEach(() => {
      mockEndHungRun.mockReset().mockReturnValue(false);
      mockEmitEvent.mockReset();
    });

    const addRunning = (id: string, idleMinutes: number) => {
      db.prepare(
        `INSERT INTO tasks (task_id, description, status, title, started_at, updated_at) VALUES (?, 'd', 'running', ?, datetime('now','-40 minutes'), datetime('now', ?))`,
      ).run(id, `Title ${id}`, `-${idleMinutes} minutes`);
      db.prepare(
        `INSERT INTO runs (run_id, task_id, agent_type, input, status) VALUES (?, ?, 'fast', 'in', 'running')`,
      ).run(`run-${id}`, id);
    };
    const statuses = (id: string) =>
      db
        .prepare(
          "SELECT t.status AS task, r.status AS run FROM tasks t JOIN runs r ON r.task_id = t.task_id WHERE t.task_id = ?",
        )
        .get(id);
    const check = () =>
      (manager as unknown as { checkStuckTasks(): void }).checkStuckTasks();
    const failedEvents = () =>
      mockEmitEvent.mock.calls
        .filter((c) => c[0] === "task.failed")
        .map((c) => (c[1] as { task_id: string }).task_id);

    it("a stuck task's run is ended before the task is marked failed", () => {
      addRunning("hung-1", 20);
      const steps: unknown[] = [];
      mockEndHungRun.mockImplementation((id: string) => {
        steps.push(["end", id, statuses(id)]);
        return true;
      });
      mockEmitEvent.mockImplementation((type: string) => {
        steps.push([type, "hung-1", statuses("hung-1")]);
      });

      check();

      expect(steps).toEqual([
        ["end", "hung-1", { task: "running", run: "running" }],
        ["task.failed", "hung-1", { task: "failed", run: "failed" }],
      ]);
    });

    it("a stuck task with no run in flight is still marked and reported", () => {
      addRunning("hung-1", 20);

      check();

      expect(statuses("hung-1")).toEqual({ task: "failed", run: "failed" });
      expect(failedEvents()).toEqual(["hung-1"]);
    });

    it("a throw while ending the run does not stop the marking, the event, or the next stuck task", () => {
      addRunning("hung-1", 20);
      addRunning("hung-2", 20);
      mockEndHungRun.mockImplementationOnce(() => {
        throw new Error("end refused");
      });

      check();

      expect(mockEndHungRun).toHaveBeenCalledTimes(2);
      expect(statuses("hung-1")).toEqual({ task: "failed", run: "failed" });
      expect(statuses("hung-2")).toEqual({ task: "failed", run: "failed" });
      expect(failedEvents().sort()).toEqual(["hung-1", "hung-2"]);
    });

    it("a task that an earlier task of the same pass already ended is skipped", () => {
      addRunning("hung-1", 20);
      addRunning("hung-2", 20);
      // The list has no order: whichever comes first ends the other one.
      const otherOf = (id: string) => (id === "hung-1" ? "hung-2" : "hung-1");
      mockEndHungRun.mockImplementationOnce((id: string) => {
        db.prepare("UPDATE tasks SET status = 'cancelled' WHERE task_id = ?").run(
          otherOf(id),
        );
        return true;
      });

      check();

      expect(mockEndHungRun).toHaveBeenCalledTimes(1);
      const first = mockEndHungRun.mock.calls[0][0];
      expect(failedEvents()).toEqual([first]);
      expect(
        db.prepare("SELECT task_id, name FROM task_trace_events ORDER BY id").all(),
      ).toEqual([{ task_id: first, name: "task.watchdog_failed" }]);
      expect(statuses(otherOf(first))).toMatchObject({ task: "cancelled" });
      expect(statuses(first)).toMatchObject({ task: "failed" });
    });

    it("a healthy task's run is not ended", () => {
      addRunning("healthy-1", 1);

      check();

      expect(mockEndHungRun).not.toHaveBeenCalled();
      expect(statuses("healthy-1")).toEqual({ task: "running", run: "running" });
      expect(failedEvents()).toEqual([]);
    });
  });

  describe("a hung task whose run may already have acted is not retried automatically", () => {
    const HUNG = "Stuck task detected (no progress for 15 minutes)";
    const SENT = "it called gmail_send";

    /** The private parts these cases reach. */
    type Inner = {
      checkStuckTasks(): void;
      handleTaskFailed(taskId: string, error: string): Promise<void>;
    };
    const spyOnHandling = () =>
      vi.spyOn(manager as unknown as Inner, "handleTaskFailed");
    let handling: ReturnType<typeof spyOnHandling>;

    beforeEach(() => {
      heavyInContainer.on = false;
      mockLogWarn.mockReset();
      mockEndHungRun.mockReset().mockReturnValue(false);
      // The event bus hands an event to its subscribers inside emitEvent.
      mockEmitEvent.mockReset().mockImplementation((type: string, data) => {
        if (type === "task.failed") capturedHandlers.get(type)!({ type, data });
      });
      // Passes through; only the promises of the handling are collected.
      handling = spyOnHandling();
    });
    afterEach(() => {
      handling.mockRestore();
      mockEmitEvent.mockReset();
      mockEndHungRun.mockReset().mockReturnValue(false);
      mockLogWarn.mockReset();
      heavyInContainer.on = false;
    });

    type Row = {
      parent?: string;
      runner?: string;
      calls?: string[] | null;
    };
    const addTask = (id: string, status: string, idle: number, row: Row) => {
      db.prepare(
        `INSERT INTO tasks (task_id, parent_task_id, description, status, title, started_at, updated_at) VALUES (?, ?, 'd', ?, 't', datetime('now','-40 minutes'), datetime('now', ?))`,
      ).run(id, row.parent ?? null, status, `-${idle} minutes`);
      db.prepare(
        "INSERT INTO runs (run_id, task_id, agent_type, input, status, tool_calls) VALUES (?, ?, ?, 'in', ?, ?)",
      ).run(
        `run-${id}`,
        id,
        row.runner ?? "fast",
        status,
        row.calls ? JSON.stringify(row.calls) : null,
      );
    };
    /** A running task that has reported nothing for 20 minutes. */
    const addHung = (id: string, row: Row = {}) =>
      addTask(id, "running", 20, row);
    /** A finished task below another one. */
    const addChild = (id: string, parent: string, row: Row = {}) =>
      addTask(id, "completed", 1, { ...row, parent });

    /** The real check, then the end of every failure handling it started. */
    async function check(): Promise<void> {
      (manager as unknown as Inner).checkStuckTasks();
      await Promise.all(handling.mock.results.map((r) => r.value));
    }

    const newReason = (what: string) =>
      `the hung run may already have acted (${what}); not retried automatically`;
    const notes = (taskId: string) =>
      mockEmitEvent.mock.calls
        .filter(
          (c) =>
            c[0] === "notification.warning" && c[1].context.taskId === taskId,
        )
        .map((c) => c[1]);

    /** One escalation row with this reason, and a notification that carries it. */
    function expectEscalationOf(taskId: string, reason: string): void {
      const reactions = getReactionsBySourceTask(db, taskId);
      expect(reactions.map((r) => r.action)).toEqual(["escalate"]);
      expect(JSON.parse(reactions[0].metadata).reason).toBe(reason);
      expect(notes(taskId)).toHaveLength(1);
      expect(notes(taskId)[0].message).toContain(reason);
      expect(notes(taskId)[0].context.reason).toBe(reason);
    }
    function expectEscalated(taskId: string, what: string): void {
      expect(mockSubmitTask).not.toHaveBeenCalled();
      expectEscalationOf(taskId, newReason(what));
    }
    function expectRetried(taskId: string): void {
      expect(mockSubmitTask).toHaveBeenCalledTimes(1);
      expect(
        getReactionsBySourceTask(db, taskId).map((r) => r.action),
      ).toEqual(["retry_adjusted"]);
      expect(notes(taskId)).toEqual([]);
    }

    it("a hung interactive task whose run made a high-risk call is escalated", async () => {
      addHung("task-1", { calls: ["web_search", "gmail_send"] });
      await check();
      expectEscalated("task-1", SENT);
    });

    it("a high-risk call that exists only as a trace row counts too", async () => {
      addHung("task-1");
      db.prepare(
        "INSERT INTO task_trace_events (task_id, name, tool) VALUES ('task-1', 'tool.called', 'gmail_send')",
      ).run();
      await check();
      expectEscalated("task-1", SENT);
    });

    it("a high-risk call made by a child task counts", async () => {
      addHung("task-1", { calls: ["web_search"] });
      addChild("child-1", "task-1", { calls: ["gmail_send"] });
      await check();
      expectEscalated("task-1", SENT);
    });

    it("a high-risk call made by a child of a child counts", async () => {
      addHung("task-1", { calls: ["web_search"] });
      addChild("child-1", "task-1", { calls: ["web_search"] });
      addChild("grandchild-1", "child-1", { calls: ["gmail_send"] });
      await check();
      expectEscalated("task-1", SENT);
    });

    it.each(["nanoclaw", "a2a"])(
      "a hung run in a runner whose calls cannot be read is escalated (%s)",
      async (runner) => {
        addHung("task-1", { runner });
        await check();
        expectEscalated("task-1", `a ${runner} run whose calls cannot be read`);
      },
    );

    it("a child that ran in such a runner counts", async () => {
      addHung("task-1", { calls: ["web_search"] });
      addChild("child-1", "task-1", { runner: "nanoclaw" });
      await check();
      expectEscalated("task-1", "a nanoclaw run whose calls cannot be read");
    });

    describe("a hung heavy run counts only when heavy runs in a container", () => {
      it("in a container: escalated", async () => {
        heavyInContainer.on = true;
        addHung("task-1", { runner: "heavy", calls: ["web_search"] });
        await check();
        expectEscalated("task-1", "a heavy run whose calls cannot be read");
      });

      it("in this process without a high-risk call: retried", async () => {
        addHung("task-1", { runner: "heavy", calls: ["web_search"] });
        await check();
        expectRetried("task-1");
      });
    });

    it("records that cannot be read count as may have acted", async () => {
      addHung("task-1", { calls: ["web_search"] });
      const prepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes("WITH RECURSIVE family"))
          throw new Error("database is locked");
        return prepare(sql);
      }) as never);
      onTestFinished(() => spy.mockRestore());
      await check();
      expectEscalated("task-1", "its records could not be read");
      expect(mockLogWarn.mock.calls).toEqual([
        [
          "[reactions] hung task task-1: its records could not be read: database is locked",
        ],
      ]);
    });

    it("a hung task with only low-risk calls is retried as before", async () => {
      addHung("task-1", { calls: ["web_search", "web_read"] });
      await check();
      expectRetried("task-1");
      expect(mockLogWarn).not.toHaveBeenCalled();
    });

    it("a hung task with a low-risk call and a finished child with low-risk calls is retried", async () => {
      addHung("task-1", { calls: ["web_search"] });
      addChild("child-1", "task-1", { calls: ["web_read"] });
      await check();
      expectRetried("task-1");
    });

    it("an ordinary failure of an interactive task with a high-risk call is retried as before", async () => {
      addHung("task-1", { calls: ["web_search", "gmail_send"] });
      await triggerTaskFailed("task-1", HUNG);
      await Promise.all(handling.mock.results.map((r) => r.value));
      expectRetried("task-1");
    });

    it("a hung task is forgotten once the check has reported it", async () => {
      addHung("task-1", { calls: ["gmail_send"] });
      mockEmitEvent.mockImplementation((type: string) => {
        if (type === "task.failed") throw new Error("bus down");
      });
      await check();
      expect(mockEmitEvent.mock.calls.map((c) => c[0])).toEqual([
        "task.failed",
      ]);
      expect(handling).not.toHaveBeenCalled();
      expect(getReactionsBySourceTask(db, "task-1")).toEqual([]);

      await triggerTaskFailed("task-1", HUNG);
      await Promise.all(handling.mock.results.map((r) => r.value));
      expect(handling).toHaveBeenCalledTimes(1);
      expectRetried("task-1");
    });

    it("a hung task that runs without a person keeps the existing reason", async () => {
      addHung("task-scheduled", { calls: ["gmail_send"] });
      await check();
      expect(mockSubmitTask).not.toHaveBeenCalled();
      expectEscalationOf(
        "task-scheduled",
        "attempt already called gmail_send — not retrying an irreversible action",
      );
    });

    it("a hung task whose rule decides against a retry keeps that decision", async () => {
      addHung("task-1", { calls: ["gmail_send"] });
      // One earlier retry link ending at task-1: a plain failure escalates.
      db.prepare(
        "INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES ('r-link', 'task_failed', 'root-A', 'task-1', 'retry', 1, datetime('now', '-5 minutes'))",
      ).run();
      await check();
      expect(mockSubmitTask).not.toHaveBeenCalled();
      const reactions = getReactionsBySourceTask(db, "task-1");
      expect(reactions.map((r) => r.action)).toEqual(["escalate"]);
      expect(JSON.parse(reactions[0].metadata)).toEqual({
        error: HUNG,
        rule: "escalate",
        reason:
          "retry 1 failed again (non-transient) — escalating to human",
      });
      expect(notes("task-1").map((n) => n.context)).toEqual([
        { taskId: "task-1", error: HUNG },
      ]);
    });

    it("two hung tasks in one pass are each decided on their own records", async () => {
      addHung("task-1", { calls: ["gmail_send"] });
      addHung("task-2", { calls: ["web_search"] });
      await check();
      expectEscalationOf("task-1", newReason(SENT));
      expectRetried("task-2");
    });

    it("a hung task that the rules suppress stays suppressed", async () => {
      for (let i = 0; i < 3; i++) {
        db.prepare(
          `INSERT INTO task_outcomes (task_id, classified_as, ran_on, tools_used, duration_ms, success, tags) VALUES (?, ?, ?, '[]', 100, 0, '[]')`,
        ).run(`t-fail-${i}`, "fast", "fast");
      }
      addHung("task-1", { calls: ["gmail_send"] });
      await check();
      expect(mockSubmitTask).not.toHaveBeenCalled();
      const reactions = getReactionsBySourceTask(db, "task-1");
      expect(reactions.map((r) => r.action)).toEqual(["suppress"]);
      expect(reactions[0].status).toBe("suppressed");
      expect(notes("task-1")).toEqual([]);
    });

    const UNREAD = "a record of its calls could not be read";
    /** Puts a raw text in the run record of a task. */
    const setRawCalls = (taskId: string, raw: string) =>
      db
        .prepare("UPDATE runs SET tool_calls = ? WHERE task_id = ?")
        .run(raw, taskId);

    it("a hung task whose run record cannot be parsed is escalated", async () => {
      addHung("task-1");
      setRawCalls("task-1", "{not json");
      await check();
      expectEscalated("task-1", UNREAD);
    });

    it("a run record that is not a list of names is escalated", async () => {
      addHung("task-1");
      setRawCalls("task-1", '{"a":1}');
      await check();
      expectEscalated("task-1", UNREAD);
    });

    it("a failing read of the trace rows is escalated", async () => {
      addHung("task-1", { calls: ["web_search"] });
      const prepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes("FROM task_trace_events WHERE task_id"))
          throw new Error("database is locked");
        return prepare(sql);
      }) as never);
      onTestFinished(() => spy.mockRestore());
      await check();
      expectEscalated("task-1", UNREAD);
      expect(mockLogWarn).not.toHaveBeenCalled();
    });

    it("an unreadable record of a task below the hung one counts too", async () => {
      addHung("task-1", { calls: ["web_search"] });
      addChild("child-1", "task-1");
      setRawCalls("child-1", "{not json");
      await check();
      expectEscalated("task-1", UNREAD);
    });

    it("a high-risk call found in the family is named even when another record is unreadable", async () => {
      addHung("task-1");
      setRawCalls("task-1", "{not json");
      addChild("child-1", "task-1", { calls: ["gmail_send"] });
      await check();
      expectEscalated("task-1", SENT);
    });

    it("a hung task whose run record is still empty is retried", async () => {
      addHung("task-1");
      await check();
      expectRetried("task-1");
    });

    it("a hung task with no run row is retried", async () => {
      addHung("task-1");
      db.prepare("DELETE FROM runs WHERE task_id = ?").run("task-1");
      await check();
      expectRetried("task-1");
    });

    it("an unreadable record of the hung task counts when the task below it is clean", async () => {
      addHung("task-1");
      setRawCalls("task-1", "{not json");
      addChild("child-1", "task-1", { calls: ["web_search"] });
      await check();
      expectEscalated("task-1", UNREAD);
    });
  });

  it("task.progress persists progress and refreshes the liveness stamp — only while running", () => {
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, progress, started_at, updated_at) VALUES (?, 'd', 'running', ?, 0, datetime('now','-20 minutes'), datetime('now','-20 minutes'))`,
    ).run("prog-1", "Running");
    db.prepare(
      `INSERT INTO tasks (task_id, description, status, title, progress, started_at, updated_at, completed_at) VALUES (?, 'd', 'completed', ?, 100, datetime('now','-20 minutes'), datetime('now','-20 minutes'), datetime('now','-20 minutes'))`,
    ).run("done-1", "Done");

    const handler = capturedHandlers.get("task.progress");
    expect(handler).toBeDefined();
    const emit = (task_id: string, progress: number) =>
      handler!({
        id: "evt-p",
        type: "task.progress",
        data: {
          task_id,
          agent_id: "swarm",
          progress,
          phase: "execute",
          message: "x",
        },
      });
    const row = (id: string) =>
      db
        .prepare(
          "SELECT progress, (updated_at > datetime('now','-1 minute')) AS fresh FROM tasks WHERE task_id=?",
        )
        .get(id) as { progress: number; fresh: number };

    emit("prog-1", 42.6); // rounded — the column is INTEGER
    expect(row("prog-1")).toEqual({ progress: 43, fresh: 1 });
    emit("prog-1", -5); // clamped low
    expect(row("prog-1").progress).toBe(0);
    emit("prog-1", 250); // clamped high, never violates the 0..100 CHECK
    expect(row("prog-1").progress).toBe(100);
    // A heartbeat without a percentage (container sentinel) refreshes
    // liveness and keeps the last progress.
    db.prepare(
      "UPDATE tasks SET updated_at = datetime('now','-20 minutes') WHERE task_id='prog-1'",
    ).run();
    emit("prog-1", Number.NaN);
    expect(row("prog-1")).toEqual({ progress: 100, fresh: 1 });
    // Terminal row untouched by a late event.
    emit("done-1", 5);
    expect(row("done-1")).toEqual({ progress: 100, fresh: 0 });

    // The refreshed task is no longer a watchdog candidate.
    (manager as unknown as { checkStuckTasks(): void }).checkStuckTasks();
    expect(
      (
        db.prepare("SELECT status FROM tasks WHERE task_id='prog-1'").get() as {
          status: string;
        }
      ).status,
    ).toBe("running");
  });

  describe("delivery watch of a retried ritual", () => {
    const RETRIES = [
      { action: "retry", error: "Request timeout after 30s" },
      { action: "retry_adjusted", error: "Tool xyz not found" },
    ];

    beforeEach(() => {
      mockWatchRitualTask.mockReset();
      mockWatchScheduleRetry.mockClear();
      mockRecordReaction.mockReset();
      mockGetRouter.mockReset();
      mockGetRouter.mockReturnValue({ watchRitualTask: mockWatchRitualTask });
    });

    /** Fire task.failed and let every pending step of the handler finish. */
    async function failAndSettle(taskId: string, error: string): Promise<void> {
      await triggerTaskFailed(taskId, error);
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
    }

    it("retry watches the new task under the same ritual id", async () => {
      await failAndSettle("task-ritual", "Request timeout after 30s");

      expect(mockWatchRitualTask).toHaveBeenCalledTimes(1);
      expect(mockWatchRitualTask).toHaveBeenCalledWith(
        "spawned-1",
        "skill-evolution",
      );
      expect(mockWatchRitualTask.mock.calls[0][0]).not.toBe("task-ritual");
      expect(getReactionsBySourceTask(db, "task-ritual")[0].action).toBe(
        "retry",
      );
    });

    it("retry_adjusted watches the new task under the same ritual id", async () => {
      await failAndSettle("task-ritual", "Tool xyz not found");

      expect(mockWatchRitualTask).toHaveBeenCalledTimes(1);
      expect(mockWatchRitualTask).toHaveBeenCalledWith(
        "spawned-1",
        "skill-evolution",
      );
      expect(mockWatchRitualTask.mock.calls[0][0]).not.toBe("task-ritual");
      expect(getReactionsBySourceTask(db, "task-ritual")[0].action).toBe(
        "retry_adjusted",
      );
    });

    it.each(RETRIES)(
      "$action of a task without a ritual id registers no watch",
      async ({ action, error }) => {
        await failAndSettle("task-1", error);

        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        expect(mockSubmitTask.mock.calls[0][0].title).toBe("Test task");
        expect(mockSubmitTask.mock.calls[0][0].ritualId).toBeUndefined();
        expect(mockWatchRitualTask).not.toHaveBeenCalled();
        const reactions = getReactionsBySourceTask(db, "task-1");
        expect(reactions).toHaveLength(1);
        expect(reactions[0]).toMatchObject({
          action,
          status: "completed",
          spawned_task_id: "spawned-1",
        });
      },
    );

    it.each(RETRIES)(
      "$action without a router is submitted and recorded as usual",
      async ({ action, error }) => {
        mockGetRouter.mockReturnValue(null);
        await failAndSettle("task-ritual", error);

        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        expect(mockSubmitTask.mock.calls[0][0].ritualId).toBe(
          "skill-evolution",
        );
        const reactions = getReactionsBySourceTask(db, "task-ritual");
        expect(reactions).toHaveLength(1);
        expect(reactions[0]).toMatchObject({
          action,
          status: "completed",
          spawned_task_id: "spawned-1",
        });
        expect(mockEmitEvent).toHaveBeenCalledTimes(1);
        expect(mockEmitEvent).toHaveBeenCalledWith(
          "reaction.triggered",
          expect.objectContaining({
            action,
            spawned_task_id: "spawned-1",
          }),
        );
      },
    );

    it.each(RETRIES)(
      "$action with a rejected submit registers no watch and records nothing",
      async ({ error }) => {
        mockSubmitTask.mockRejectedValueOnce(new Error("submit rejected"));
        await failAndSettle("task-ritual", error);

        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        expect(mockSubmitTask.mock.calls[0][0].ritualId).toBe(
          "skill-evolution",
        );
        expect(mockWatchRitualTask).not.toHaveBeenCalled();
        expect(getReactionsBySourceTask(db, "task-ritual")).toHaveLength(0);
        expect(mockEmitEvent).not.toHaveBeenCalled();
      },
    );

    it.each(RETRIES)(
      "$action registers the watch before the reaction is recorded",
      async ({ action, error }) => {
        await failAndSettle("task-ritual", error);

        expect(mockWatchRitualTask).toHaveBeenCalledTimes(1);
        expect(mockWatchRitualTask).toHaveBeenCalledWith(
          "spawned-1",
          "skill-evolution",
        );
        expect(mockRecordReaction).toHaveBeenCalledTimes(1);
        expect(mockRecordReaction).toHaveBeenCalledWith(
          expect.objectContaining({
            action,
            spawnedTaskId: "spawned-1",
          }),
        );
        expect(mockWatchRitualTask.mock.invocationCallOrder[0]).toBeLessThan(
          mockRecordReaction.mock.invocationCallOrder[0],
        );
      },
    );

    /** Move the task's reactions out of the 30 s cooldown window. */
    function passCooldown(taskId: string): void {
      db.prepare(
        "UPDATE reactions SET created_at = datetime('now', '-60 seconds') WHERE source_task_id = ?",
      ).run(taskId);
    }

    it.each(RETRIES)(
      "$action of a ritual is submitted and watched once when the same task fails again later",
      async ({ action, error }) => {
        await failAndSettle("task-ritual", error);
        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        expect(mockWatchRitualTask).toHaveBeenCalledTimes(1);
        passCooldown("task-ritual");
        const before = getReactionsBySourceTask(db, "task-ritual");
        expect(before).toHaveLength(1);
        expect(before[0]).toMatchObject({
          action,
          status: "completed",
          spawned_task_id: "spawned-1",
        });

        await failAndSettle("task-ritual", error);

        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        expect(mockWatchRitualTask).toHaveBeenCalledTimes(1);
        expect(mockWatchRitualTask).toHaveBeenCalledWith(
          "spawned-1",
          "skill-evolution",
        );
        expect(getReactionsBySourceTask(db, "task-ritual")).toEqual(before);
      },
    );

    it.each(RETRIES)(
      "$action of a task without a ritual id is submitted once when the same task fails again later",
      async ({ action, error }) => {
        await failAndSettle("task-1", error);
        passCooldown("task-1");
        await failAndSettle("task-1", error);

        expect(mockSubmitTask).toHaveBeenCalledTimes(1);
        expect(mockSubmitTask.mock.calls[0][0].title).toBe("Test task");
        const reactions = getReactionsBySourceTask(db, "task-1");
        expect(reactions).toHaveLength(1);
        expect(reactions[0]).toMatchObject({
          action,
          spawned_task_id: "spawned-1",
        });
      },
    );

    it("a failed retry of a ritual is retried once more and the newest task is watched", async () => {
      db.prepare(
        "INSERT INTO reactions (reaction_id, trigger_type, source_task_id, spawned_task_id, action, attempt, created_at) VALUES ('r-first', 'task_failed', 'task-ritual-root', 'task-ritual', 'retry', 1, datetime('now', '-5 minutes'))",
      ).run();
      mockSubmitTask.mockResolvedValueOnce({
        taskId: "spawned-2",
        agentType: "heavy",
      });
      await failAndSettle("task-ritual", "Request timeout after 30s");

      expect(mockSubmitTask).toHaveBeenCalledTimes(1);
      expect(mockSubmitTask.mock.calls[0][0].ritualId).toBe("skill-evolution");
      expect(mockWatchRitualTask).toHaveBeenCalledTimes(1);
      expect(mockWatchRitualTask).toHaveBeenCalledWith(
        "spawned-2",
        "skill-evolution",
      );
      const reactions = getReactionsBySourceTask(db, "task-ritual");
      expect(reactions).toHaveLength(1);
      expect(reactions[0]).toMatchObject({
        action: "retry",
        attempt: 2,
        spawned_task_id: "spawned-2",
      });
    });

    it.each(RETRIES)(
      "$action of a task without a ritual id hands both task ids to the schedule layer once",
      async ({ action, error }) => {
        await failAndSettle("task-scheduled", error);

        expect(mockWatchScheduleRetry.mock.calls).toEqual([
          ["task-scheduled", "spawned-1"],
        ]);
        expect(mockWatchRitualTask).not.toHaveBeenCalled();
        expect(getReactionsBySourceTask(db, "task-scheduled")[0].action).toBe(
          action,
        );
      },
    );

    it.each(RETRIES)(
      "$action of a ritual is watched by the router only, never by the schedule layer",
      async ({ error }) => {
        await failAndSettle("task-ritual", error);

        expect(mockWatchRitualTask.mock.calls).toEqual([
          ["spawned-1", "skill-evolution"],
        ]);
        expect(mockWatchScheduleRetry).not.toHaveBeenCalled();
      },
    );

    it.each(RETRIES)(
      "$action reaches the schedule layer before the reaction is recorded",
      async ({ error }) => {
        await failAndSettle("task-scheduled", error);

        expect(mockWatchScheduleRetry).toHaveBeenCalledTimes(1);
        expect(mockRecordReaction).toHaveBeenCalledTimes(1);
        expect(
          mockWatchScheduleRetry.mock.invocationCallOrder[0],
        ).toBeLessThan(mockRecordReaction.mock.invocationCallOrder[0]);
      },
    );
  });

  describe("a failure that arrives after its retry started", () => {
    const LATE = "Container timed out";

    afterEach(() => {
      mockEmitEvent.mockReset();
    });

    /** Run the handler itself, so a rejection reaches the test. */
    const fail = (taskId: string, error: string) =>
      (
        manager as unknown as {
          handleTaskFailed(taskId: string, error: string): Promise<void>;
        }
      ).handleTaskFailed(taskId, error);

    /** One failure that starts a retry, then the attempt's calls on record. */
    async function retried(taskId: string, toolCalls: string[]): Promise<void> {
      await fail(taskId, "Request timeout after 30s");
      expect(getReactionsBySourceTask(db, taskId)).toMatchObject([
        { action: "retry", spawned_task_id: "spawned-1" },
      ]);
      recordRun(taskId, toolCalls);
      mockSubmitTask.mockClear();
      mockEmitEvent.mockClear();
    }

    /** No task started and no reaction row beyond the first retry's. */
    function expectNothingStarted(taskId: string): void {
      expect(mockSubmitTask).not.toHaveBeenCalled();
      expect(getReactionsBySourceTask(db, taskId)).toHaveLength(1);
    }

    const warning = (taskId: string, title: string) => [
      "notification.warning",
      {
        title: "Retry may repeat an action",
        message: `Task "${title}" failed after its retry had started: the failed attempt already called gmail_send. The retry has no confirmation step and may repeat that call.`,
        source: "reaction-engine",
        context: {
          taskId,
          error: LATE,
          retryTaskId: "spawned-1",
          reason:
            "attempt already called gmail_send — a retry has already started",
        },
      },
    ];
    const SCHEDULED = warning(
      "task-scheduled",
      "[Scheduled] Reporte — 2026-09-29",
    );

    it("warns once when the attempt had made a high-risk call; starts and records nothing", async () => {
      await retried("task-scheduled", ["web_search", "gmail_send"]);
      await fail("task-scheduled", LATE);

      expect(mockEmitEvent.mock.calls).toEqual([SCHEDULED]);
      expectNothingStarted("task-scheduled");
    });

    it("a further failure of the same task adds no second warning", async () => {
      await retried("task-scheduled", ["gmail_send"]);
      await fail("task-scheduled", LATE);
      await fail("task-scheduled", LATE);

      expect(mockEmitEvent.mock.calls).toEqual([SCHEDULED]);
      expectNothingStarted("task-scheduled");
    });

    it("stays silent without a high-risk call on record", async () => {
      await retried("task-scheduled", ["web_search"]);
      await fail("task-scheduled", LATE);

      expect(mockEmitEvent).not.toHaveBeenCalled();
      expectNothingStarted("task-scheduled");
    });

    it("stays silent for an interactive task: its retry keeps the confirmation step", async () => {
      await retried("task-1", ["gmail_send"]);
      await fail("task-1", LATE);

      expect(mockEmitEvent).not.toHaveBeenCalled();
      expectNothingStarted("task-1");
    });

    it("warns for each task on its own", async () => {
      await retried("task-scheduled", ["gmail_send"]);
      await fail("task-scheduled", LATE);
      expect(mockEmitEvent.mock.calls).toEqual([SCHEDULED]);

      await retried("task-ritual", ["gmail_send"]);
      await fail("task-ritual", LATE);
      expect(mockEmitEvent.mock.calls).toEqual([
        warning("task-ritual", "Skill evolution — 2026-05-24"),
      ]);
      expectNothingStarted("task-ritual");
    });

    it("a throwing event bus does not reject the handler", async () => {
      await retried("task-scheduled", ["gmail_send"]);
      mockEmitEvent.mockImplementation(() => {
        throw new Error("bus down");
      });
      await expect(fail("task-scheduled", LATE)).resolves.toBeUndefined();
      await expect(fail("task-scheduled", LATE)).resolves.toBeUndefined();

      expect(mockEmitEvent.mock.calls).toEqual([SCHEDULED]);
      expectNothingStarted("task-scheduled");
    });

    it("a store that throws for the run record does not reject the handler and warns of nothing", async () => {
      await retried("task-scheduled", ["gmail_send"]);
      const prepare = db.prepare.bind(db);
      const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        if (sql.includes("SELECT tool_calls FROM runs"))
          throw new Error("database is locked");
        return prepare(sql);
      }) as never);
      onTestFinished(() => spy.mockRestore());
      await expect(fail("task-scheduled", LATE)).resolves.toBeUndefined();

      expect(mockEmitEvent).not.toHaveBeenCalled();
      expectNothingStarted("task-scheduled");
    });

    it("a tier look-up that throws does not reject the handler and warns of nothing", async () => {
      await retried("task-scheduled", ["gmail_send"]);
      const tier = vi
        .spyOn(toolRegistry, "getEffectiveRiskTier")
        .mockImplementation(() => {
          throw new Error("registry down");
        });
      onTestFinished(() => tier.mockRestore());
      await expect(fail("task-scheduled", LATE)).resolves.toBeUndefined();

      expect(tier).toHaveBeenCalledTimes(1);
      expect(mockEmitEvent).not.toHaveBeenCalled();
      expectNothingStarted("task-scheduled");
    });
  });
});
