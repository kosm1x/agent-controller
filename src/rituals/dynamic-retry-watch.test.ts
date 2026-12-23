/**
 * A retry of a scheduled run is recorded as a run of the same schedule and
 * watched, so its result or its failure settles its own row and is announced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const broadcastToAll = vi.fn();
  return {
    submitTask: vi.fn(),
    broadcastToAll,
    getRouter: () => ({ broadcastToAll }),
    recordRitualFailure: vi.fn(),
  };
});
vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: mocks.submitTask }));
vi.mock("../messaging/index.js", () => ({ getRouter: mocks.getRouter }));
vi.mock("./ritual-failure.js", () => ({
  recordRitualFailure: mocks.recordRitualFailure,
}));

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { listGates } from "../lib/v8-4/gates.js";
import {
  createSchedule,
  deleteSchedule,
  ensureScheduledTasksTable,
  handleScheduledTaskFailure,
  handleScheduledTaskResult,
  isScheduledTask,
  watchScheduleRetry,
  type CreateScheduleParams,
} from "./dynamic.js";

const SOURCE = "t-source";
const RETRY = "t-retry";
const CHECK = {
  id: "C1",
  criterion: "El marcador del faro existe",
  check: "test -f /nonexistent/marker",
};
/** The gate row of CHECK. */
const DECLARED = {
  gate_id: CHECK.id,
  criterion: CHECK.criterion,
  check_kind: "shell",
  check_cmd: CHECK.check,
};

function schedule(
  scheduleId: string,
  name: string,
  over: Partial<CreateScheduleParams> = {},
): void {
  createSchedule({
    scheduleId,
    name,
    description: "d",
    cronExpr: "0 0 31 2 *",
    tools: [],
    delivery: "telegram",
    ...over,
  });
}

function seedRun(scheduleId: string, taskId: string, spawnedAgo: number): void {
  getDatabase()
    .prepare(
      "INSERT INTO schedule_runs (schedule_id, task_id, spawned_at, status) VALUES (?, ?, datetime('now', ?), 'failed')",
    )
    .run(scheduleId, taskId, `-${spawnedAgo} seconds`);
}

const runs = () =>
  getDatabase()
    .prepare("SELECT schedule_id, task_id, status FROM schedule_runs ORDER BY id")
    .all();

const sourceRun = (scheduleId: string) => ({
  schedule_id: scheduleId,
  task_id: SOURCE,
  status: "failed",
});
const retryRun = (scheduleId: string, status: string) => ({
  schedule_id: scheduleId,
  task_id: RETRY,
  status,
});

beforeEach(() => {
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  mocks.submitTask.mockReset();
  mocks.broadcastToAll.mockReset();
  mocks.broadcastToAll.mockResolvedValue({ sent: 1, failed: 0 });
  mocks.recordRitualFailure.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  // The module's map outlives a case: an entry a case left is drained.
  if (isScheduledTask(RETRY)) {
    ensureScheduledTasksTable();
    handleScheduledTaskFailure(RETRY, "test cleanup");
  }
  closeDatabase();
  vi.restoreAllMocks();
});

describe("watchScheduleRetry", () => {
  it("1. the retry of a scheduled run gets a running row of the same schedule and is watched", () => {
    schedule("s1", "Reporte");
    seedRun("s1", SOURCE, 600);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(true);
    expect(runs()).toEqual([sourceRun("s1"), retryRun("s1", "running")]);
    expect(isScheduledTask(RETRY)).toBe(true);
    expect(isScheduledTask(SOURCE)).toBe(false);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("1b. the newest row of the source task names the schedule", () => {
    schedule("s1", "Alfa");
    schedule("s2", "Beta");
    seedRun("s1", SOURCE, 900);
    seedRun("s2", SOURCE, 600);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(true);
    expect(runs()).toEqual([
      sourceRun("s1"),
      sourceRun("s2"),
      retryRun("s2", "running"),
    ]);
  });

  it("2. the row is written when the source run started seconds ago", () => {
    schedule("s1", "Reporte");
    seedRun("s1", SOURCE, 5);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(true);
    expect(runs()).toEqual([sourceRun("s1"), retryRun("s1", "running")]);
  });

  it("3. a source task that is no scheduled run → false, no row, not watched", () => {
    schedule("s1", "Reporte");
    seedRun("s1", "t-other", 600);
    const before = runs();
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(false);
    expect(runs()).toEqual(before);
    expect(isScheduledTask(RETRY)).toBe(false);
  });

  it("4. a run of a deleted schedule → false, no row, not watched", () => {
    schedule("s1", "Reporte");
    seedRun("s1", SOURCE, 600);
    deleteSchedule("s1");
    expect(runs()).toEqual([sourceRun("s1")]);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(false);
    expect(runs()).toEqual([sourceRun("s1")]);
    expect(isScheduledTask(RETRY)).toBe(false);
  });

  it("5. a store without the runs table → false, nothing thrown, not watched", () => {
    schedule("s1", "Reporte");
    getDatabase().exec("DROP TABLE schedule_runs");
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(false);
    expect(isScheduledTask(RETRY)).toBe(false);
  });

  it("5b. a row that cannot be written → false, nothing thrown, not watched", () => {
    schedule("s1", "Reporte");
    seedRun("s1", SOURCE, 600);
    const db = getDatabase();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("INSERT INTO schedule_runs"))
        throw new Error("database is locked");
      return prepare(sql);
    }) as never);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(false);
    expect(runs()).toEqual([sourceRun("s1")]);
    expect(isScheduledTask(RETRY)).toBe(false);
  });

  it("19. a retry of a schedule with checks carries them", () => {
    schedule("s1", "Reporte", { gates: [CHECK] });
    seedRun("s1", SOURCE, 600);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(true);
    expect(listGates(RETRY)).toEqual([
      expect.objectContaining({ ...DECLARED, source: "ritual", state: "pending" }),
    ]);
  });

  it("20. a declaration that throws still watches the retry", () => {
    schedule("s1", "Reporte", { gates: [CHECK] });
    seedRun("s1", SOURCE, 600);
    const db = getDatabase();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("INTO task_gates")) throw new Error("database is locked");
      return prepare(sql);
    }) as never);
    expect(watchScheduleRetry(SOURCE, RETRY)).toBe(true);
    expect(runs()).toEqual([sourceRun("s1"), retryRun("s1", "running")]);
    expect(isScheduledTask(RETRY)).toBe(true);
    expect(listGates(RETRY)).toEqual([]);
  });
});

describe("the end of a watched retry", () => {
  it("6. a failure sets the retry's row to failed and sends one alert", () => {
    schedule("s1", "Reporte");
    seedRun("s1", SOURCE, 600);
    watchScheduleRetry(SOURCE, RETRY);
    handleScheduledTaskFailure(RETRY, "x");
    expect(runs()).toEqual([sourceRun("s1"), retryRun("s1", "failed")]);
    expect(mocks.broadcastToAll).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastToAll.mock.calls[0]![0]).toContain('"Reporte" FAILED');
    expect(isScheduledTask(RETRY)).toBe(false);
  });

  it("7. a result is delivered once and sets the retry's row to completed", async () => {
    schedule("s1", "Reporte");
    seedRun("s1", SOURCE, 600);
    watchScheduleRetry(SOURCE, RETRY);
    handleScheduledTaskResult(RETRY, "Ventas del día: 42", "completed", []);
    await vi.waitFor(() =>
      expect(runs()).toEqual([sourceRun("s1"), retryRun("s1", "completed")]),
    );
    expect(mocks.broadcastToAll).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastToAll.mock.calls[0]![0]).toContain("Ventas del día: 42");
    expect(isScheduledTask(RETRY)).toBe(false);
  });

  it("7b. a mail the retry did not send settles its row with one alert and starts no further run", async () => {
    schedule("s1", "Correo", { delivery: "email", emailTo: "ana@example.com" });
    seedRun("s1", SOURCE, 600);
    watchScheduleRetry(SOURCE, RETRY);
    handleScheduledTaskResult(RETRY, "listo", "completed", ["web_search"]);
    await new Promise((r) => setImmediate(r));
    expect(runs()).toEqual([sourceRun("s1"), retryRun("s1", "delivery_miss")]);
    expect(mocks.submitTask).not.toHaveBeenCalled();
    expect(mocks.broadcastToAll).toHaveBeenCalledTimes(1);
    expect(mocks.broadcastToAll.mock.calls[0]![0]).toContain("email was NOT sent");
  });
});
