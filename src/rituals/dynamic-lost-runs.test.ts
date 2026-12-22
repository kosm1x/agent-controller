/**
 * The schedule poll closes run rows that nothing can settle any more, sends one
 * notice for all of them, and records its own failures as events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const broadcastToAll = vi.fn();
  return {
    submitTask: vi.fn(),
    broadcastToAll,
    getRouter: () => ({ broadcastToAll }),
    scheduleCron: vi.fn(),
    recordRitualFailure: vi.fn(),
  };
});
vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: mocks.submitTask }));
vi.mock("../messaging/index.js", () => ({ getRouter: mocks.getRouter }));
vi.mock("../lib/cron.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/cron.js")>()),
  scheduleCron: mocks.scheduleCron,
}));
vi.mock("./ritual-failure.js", () => ({
  recordRitualFailure: mocks.recordRitualFailure,
}));

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
  handleScheduledTaskFailure,
  handleScheduledTaskResult,
  isScheduledTask,
  setScheduleActive,
  startDynamicScheduler,
  stopDynamicScheduler,
  watchScheduledTask,
  type CreateScheduleParams,
} from "./dynamic.js";

/** A cron that no date matches: the schedule is active but never due. */
const NEVER = "0 0 31 2 *";

/** Task ids that may sit in the module's map when a case ends. */
const watched: string[] = [];

function schedule(
  scheduleId: string,
  name: string,
  over: Partial<CreateScheduleParams> = {},
): void {
  createSchedule({
    scheduleId,
    name,
    description: "d",
    cronExpr: NEVER,
    tools: [],
    delivery: "telegram",
    ...over,
  });
}

function seedRun(scheduleId: string, taskId: string, spawnedAgo: number): void {
  getDatabase()
    .prepare(
      "INSERT INTO schedule_runs (schedule_id, task_id, spawned_at) VALUES (?, ?, datetime('now', ?))",
    )
    .run(scheduleId, taskId, `-${spawnedAgo} seconds`);
}

function seedTask(taskId: string, status: string, endedAgo: number | null): void {
  getDatabase()
    .prepare(
      `INSERT INTO tasks (task_id, title, description, status, completed_at)
       VALUES (?, 't', 'd', ?, CASE WHEN ? IS NULL THEN NULL ELSE datetime('now', ?) END)`,
    )
    .run(taskId, status, endedAgo, `-${endedAgo ?? 0} seconds`);
}

function watch(taskId: string, scheduleId: string, retryCount = 0): void {
  watchScheduledTask(taskId, getSchedule(scheduleId)!, retryCount);
  watched.push(taskId);
}

const run = (taskId: string) =>
  getDatabase()
    .prepare("SELECT status, result_summary FROM schedule_runs WHERE task_id = ?")
    .get(taskId) as { status: string; result_summary: string | null };

const STILL_RUNNING = { status: "running", result_summary: null };

/** The arguments of one failure notice as the router receives them. */
const notice = (names: string, text: string) => [
  `⚠️ Scheduled task "${names}" FAILED: ${text}`,
  undefined,
  { raw: true },
];

/** Fire the real poll through the callback handed to the cron module. */
const tick = () =>
  (mocks.scheduleCron.mock.calls[0]![2] as () => Promise<void>)();

/** Make the store throw for the one statement that contains `fragment`. */
function breakStatement(fragment: string, error: Error): void {
  const db = getDatabase();
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    if (sql.includes(fragment)) throw error;
    return prepare(sql);
  }) as never);
}

beforeEach(() => {
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  mocks.submitTask.mockReset();
  mocks.submitTask.mockImplementation(async () => {
    watched.push("t-submitted");
    return {
      taskId: "t-submitted",
      agentType: "fast",
      classification: { score: 1, reason: "", explicit: true },
    };
  });
  mocks.broadcastToAll.mockReset();
  mocks.broadcastToAll.mockResolvedValue({ sent: 1, failed: 0 });
  mocks.recordRitualFailure.mockReset();
  mocks.scheduleCron.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  startDynamicScheduler();
});

afterEach(() => {
  stopDynamicScheduler();
  // The module's map outlives a case: every entry a case left is drained.
  for (const taskId of watched.splice(0)) {
    handleScheduledTaskFailure(taskId, "test cleanup");
  }
  closeDatabase();
  vi.restoreAllMocks();
});

describe("the poll closes lost runs", () => {
  it("1. a run whose task does not exist → failed, one notice naming the schedule", async () => {
    schedule("s1", "Reporte");
    seedRun("s1", "t-gone", 130);
    await tick();
    expect(run("t-gone")).toEqual({
      status: "failed",
      result_summary: "lost: no result was recorded for this run (task not found)",
    });
    expect(mocks.broadcastToAll.mock.calls).toEqual([
      notice("Reporte", "1 run(s) ended without a recorded result"),
    ]);
    expect(mocks.recordRitualFailure).not.toHaveBeenCalled();
    // A second poll finds nothing left to close.
    await tick();
    expect(mocks.broadcastToAll).toHaveBeenCalledTimes(1);
  });

  it("1b. a run of a schedule that no longer exists is announced by the schedule's id", async () => {
    seedRun("s-deleted", "t-orphan", 130);
    await tick();
    expect(run("t-orphan").status).toBe("failed");
    expect(mocks.broadcastToAll.mock.calls).toEqual([
      notice("s-deleted", "1 run(s) ended without a recorded result"),
    ]);
  });

  it.each(["completed", "completed_with_concerns", "failed", "cancelled"])(
    "2. an unwatched run whose task is %s for longer than the grace → failed, one notice",
    async (status) => {
      schedule("s1", "Reporte");
      seedRun("s1", "t-ended", 600);
      seedTask("t-ended", status, 130);
      await tick();
      expect(run("t-ended")).toEqual({
        status: "failed",
        result_summary: `lost: no result was recorded for this run (task ${status})`,
      });
      expect(mocks.broadcastToAll.mock.calls).toEqual([
        notice("Reporte", "1 run(s) ended without a recorded result"),
      ]);
    },
  );

  it.each<[string, number, string | null, number | null]>([
    ["3a. task ended inside the grace", 600, "completed", 90],
    ["3b. task still running", 600, "running", null],
    ["3b. task not terminal, with an old end time", 600, "needs_context", 600],
    ["3c. no task row, run younger than the grace", 90, null, null],
  ])("%s → row untouched, no notice", async (_label, spawnedAgo, status, endedAgo) => {
    schedule("s1", "Reporte");
    seedRun("s1", "t-open", spawnedAgo);
    if (status) seedTask("t-open", status, endedAgo);
    await tick();
    expect(run("t-open")).toEqual(STILL_RUNNING);
    expect(mocks.broadcastToAll.mock.calls).toEqual([]);
    expect(mocks.recordRitualFailure).not.toHaveBeenCalled();
  });

  it("4. three lost runs of two schedules → all failed, one notice with both names once", async () => {
    schedule("s1", "Alfa");
    schedule("s2", "Beta");
    seedRun("s1", "t-1", 900);
    seedRun("s2", "t-2", 800);
    seedRun("s1", "t-3", 700);
    await tick();
    expect(["t-1", "t-2", "t-3"].map((t) => run(t).status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
    expect(mocks.broadcastToAll.mock.calls).toEqual([
      notice("Alfa, Beta", "3 run(s) ended without a recorded result"),
    ]);
  });

  it.each([
    [7, "R1, R2, R3, R4, R5 +2 more"],
    [5, "R1, R2, R3, R4, R5"],
  ])("5. %i lost runs of as many schedules → one notice naming %s", async (count, names) => {
    for (let i = 1; i <= count; i++) {
      schedule(`s${i}`, `R${i}`);
      seedRun(`s${i}`, `t-${i}`, 600);
    }
    await tick();
    for (let i = 1; i <= count; i++) expect(run(`t-${i}`).status).toBe("failed");
    expect(mocks.broadcastToAll.mock.calls).toEqual([
      notice(names, `${count} run(s) ended without a recorded result`),
    ]);
  });

  it("6. a watched run whose task ended past the grace → entry dropped, closed and announced once", async () => {
    schedule("s1", "Reporte");
    seedRun("s1", "t-dead", 600);
    seedTask("t-dead", "failed", 130);
    watch("t-dead", "s1");
    await tick();
    const reason = "lost: task failed but its result never reached the scheduler";
    expect(isScheduledTask("t-dead")).toBe(false);
    expect(run("t-dead")).toEqual({ status: "failed", result_summary: reason });
    expect(mocks.broadcastToAll.mock.calls).toEqual([notice("Reporte", reason)]);
  });

  it.each<[string, string | null]>([
    ["7. still in flight", "running"],
    ["7b. not in the store", null],
  ])("a watched run whose task is %s → entry kept, row untouched, no notice", async (_label, status) => {
    schedule("s1", "Reporte");
    seedRun("s1", "t-live", 600);
    if (status) seedTask("t-live", status, null);
    watch("t-live", "s1");
    await tick();
    expect(isScheduledTask("t-live")).toBe(true);
    expect(run("t-live")).toEqual(STILL_RUNNING);
    expect(mocks.broadcastToAll.mock.calls).toEqual([]);
  });

  it("8. with no active schedule a lost run is still closed", async () => {
    schedule("s1", "Pausado");
    setScheduleActive("s1", false);
    seedRun("s1", "t-gone", 600);
    await tick();
    expect(run("t-gone").status).toBe("failed");
    expect(mocks.broadcastToAll.mock.calls).toEqual([
      notice("Pausado", "1 run(s) ended without a recorded result"),
    ]);
  });
});

describe("the poll records its own failures", () => {
  it("9. a clean-up whose query throws is recorded and a due schedule is still submitted", async () => {
    schedule("s1", "Cada minuto", { cronExpr: "* * * * *" });
    seedRun("s-other", "t-gone", 600);
    const error = new Error("database is locked");
    breakStatement("LEFT JOIN tasks", error);
    await tick();
    expect(mocks.recordRitualFailure.mock.calls).toEqual([
      ["dynamic-schedules-lost-runs", error, "execute"],
    ]);
    expect(run("t-gone")).toEqual(STILL_RUNNING);
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    expect(mocks.submitTask.mock.calls[0]![0]).toMatchObject({
      title: expect.stringMatching(/^\[Scheduled\] Cada minuto/),
    });
    expect(run("t-submitted").status).toBe("running");
  });

  it("10. a poll that throws is recorded and nothing is rejected out of the tick", async () => {
    schedule("s1", "Cada minuto", { cronExpr: "* * * * *" });
    const error = new Error("disk I/O error");
    breakStatement("FROM scheduled_tasks WHERE active = 1", error);
    await expect(tick()).resolves.toBeUndefined();
    expect(mocks.recordRitualFailure.mock.calls).toEqual([
      ["dynamic-schedules-poller", error, "execute"],
    ]);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });
});

describe("a mail that was not sent", () => {
  beforeEach(() => {
    schedule("s1", "Correo", { delivery: "email", emailTo: "ana@example.com" });
    seedRun("s1", "t-mail", 600);
    seedTask("t-mail", "completed", 130);
  });

  it("11. the retry's miss settles its own row; a later poll neither closes nor announces it", async () => {
    watch("t-mail", "s1", 1);
    handleScheduledTaskResult("t-mail", "listo", "completed", ["web_search"]);
    const settled = { status: "delivery_miss", result_summary: "listo" };
    const exhausted = [
      '⚠️ Scheduled task "Correo" completed but email was NOT sent (to: ana@example.com). Auto-retry also failed.',
      undefined,
      { raw: true },
    ];
    expect(run("t-mail")).toEqual(settled);
    expect(mocks.broadcastToAll.mock.calls).toEqual([exhausted]);
    await tick();
    expect(run("t-mail")).toEqual(settled);
    expect(mocks.broadcastToAll.mock.calls).toEqual([exhausted]);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("12. the first miss settles its row and submits one retry, with no notice", async () => {
    watch("t-mail", "s1");
    handleScheduledTaskResult("t-mail", "listo", "completed", []);
    await vi.waitFor(() => expect(isScheduledTask("t-submitted")).toBe(true));
    expect(run("t-mail")).toEqual({ status: "delivery_miss", result_summary: "listo" });
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    expect(mocks.submitTask.mock.calls[0]![0]).toMatchObject({
      tags: ["scheduled", "retry", "schedule:s1"],
    });
    expect(run("t-submitted").status).toBe("running");
    expect(mocks.broadcastToAll.mock.calls).toEqual([]);
  });
});
