/**
 * The row of a scheduled run records what really happened to it: done, done
 * with concerns, empty or not delivered. The operator gets one raw notice for
 * the last two, and the notice never carries the result text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submitTask: vi.fn(),
  broadcastToAll: vi.fn(),
  getRouter: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: mocks.submitTask }));
vi.mock("../messaging/index.js", () => ({ getRouter: mocks.getRouter }));
// The real logger; the warn lines of the module under test are recorded, not printed.
vi.mock("../lib/logger.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/logger.js")>();
  return {
    ...real,
    createLogger: (name: string) => {
      const logger = real.createLogger(name);
      if (name === "dynamic") logger.warn = mocks.logWarn;
      return logger;
    },
  };
});

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { PUSH_CAP, applyRitualDeliveryPolicy } from "./delivery-policy.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
  handleScheduledTaskFailure,
  handleScheduledTaskResult,
  watchScheduledTask,
  type CreateScheduleParams,
} from "./dynamic.js";

const TASK = "t-run";
const NAME = "Reporte Faro";
const TEXT = "Marea alta a las seis";

/** A schedule with one watched run whose row still reads "running". */
function startRun(over: Partial<CreateScheduleParams> = {}): void {
  createSchedule({
    scheduleId: "s1",
    name: NAME,
    description: "d",
    cronExpr: "0 0 31 2 *",
    tools: [],
    delivery: "telegram",
    ...over,
  });
  getDatabase()
    .prepare("INSERT INTO schedule_runs (schedule_id, task_id) VALUES ('s1', ?)")
    .run(TASK);
  watchScheduledTask(TASK, getSchedule("s1")!);
}

const row = () =>
  getDatabase()
    .prepare("SELECT status, result_summary FROM schedule_runs WHERE task_id = ?")
    .get(TASK) as { status: string; result_summary: string | null };

const isRaw = (call: unknown[]) =>
  (call[2] as { raw?: boolean } | undefined)?.raw === true;
const contentSends = () =>
  mocks.broadcastToAll.mock.calls.filter((c) => !isRaw(c));
const notices = () => mocks.broadcastToAll.mock.calls.filter(isRaw);

const EMPTY_NOTICE = /nothing to send to the chat/;
const NOT_DELIVERED_NOTICE = /reached no chat channel/;
const NO_ROUTER_LINE = "no router";

/** Exactly one raw notice, as the last send, naming the schedule. */
function expectOneNotice(says: RegExp): string {
  expect(notices()).toHaveLength(1);
  const last = mocks.broadcastToAll.mock.calls.at(-1)!;
  expect(last).toEqual([expect.stringMatching(says), undefined, { raw: true }]);
  expect(last[0]).toContain(`"${NAME}"`);
  expect(last[0]).not.toContain(TEXT);
  return last[0] as string;
}

/** Let the fire-and-forget send chain settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

/** Make the store refuse the second write of the row. */
function refuseNotDeliveredWrite(): void {
  getDatabase().exec(
    `CREATE TRIGGER refuse BEFORE UPDATE ON schedule_runs
     WHEN NEW.status = 'not_delivered'
     BEGIN SELECT RAISE(ABORT, 'database is locked'); END`,
  );
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
let errorLog: ReturnType<typeof vi.spyOn>;
let syncEnv: string | undefined;

beforeEach(() => {
  syncEnv = process.env.V82_SYNC_SCHEDULE_ID;
  delete process.env.V82_SYNC_SCHEDULE_ID;
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  mocks.submitTask.mockReset();
  mocks.broadcastToAll.mockReset();
  mocks.broadcastToAll.mockResolvedValue({ sent: 1, failed: 0 });
  mocks.logWarn.mockReset();
  mocks.getRouter.mockReset();
  mocks.getRouter.mockReturnValue({ broadcastToAll: mocks.broadcastToAll });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  await flush();
  process.off("unhandledRejection", onUnhandled);
  if (syncEnv !== undefined) process.env.V82_SYNC_SCHEDULE_ID = syncEnv;
  closeDatabase();
  vi.restoreAllMocks();
  expect(unhandled).toEqual([]);
});

describe("a run whose result reaches a channel", () => {
  it.each<[string, string | undefined, string]>([
    ["1. completed", "completed", "completed"],
    ["2. completed with concerns", "completed_with_concerns", "completed_with_concerns"],
    ["3. no status argument", undefined, "completed"],
  ])("%s → the row holds the task's outcome, no notice", async (_label, status, expected) => {
    startRun();
    handleScheduledTaskResult(TASK, TEXT, status, []);
    await flush();
    expect(row()).toEqual({ status: expected, result_summary: TEXT });
    expect(mocks.broadcastToAll.mock.calls).toEqual([[TEXT]]);
  });

  it("7. one channel sent and one failed → still the task's outcome, no notice", async () => {
    mocks.broadcastToAll.mockResolvedValue({ sent: 1, failed: 1 });
    startRun();
    handleScheduledTaskResult(TASK, TEXT, "completed", []);
    await flush();
    expect(row().status).toBe("completed");
    expect(mocks.broadcastToAll.mock.calls).toEqual([[TEXT]]);
  });
});

describe("a run without a result", () => {
  it.each([
    ["empty", ""],
    ["whitespace only", " \n\t "],
  ])("4. %s text → row empty, no content send, one notice", async (_label, text) => {
    startRun();
    handleScheduledTaskResult(TASK, text, "completed", []);
    await flush();
    expect(row()).toEqual({ status: "empty", result_summary: text });
    expect(contentSends()).toEqual([]);
    const said = expectOneNotice(EMPTY_NOTICE);
    if (text) expect(said).not.toContain(text);
  });

  it("10. a mail-only schedule whose mail went out → completed, no notice", async () => {
    startRun({ delivery: "email", emailTo: "ana@example.com" });
    handleScheduledTaskResult(TASK, "", "completed", ["gmail_send"]);
    await flush();
    expect(row().status).toBe("completed");
    expect(mocks.broadcastToAll).not.toHaveBeenCalled();
  });
});

describe("a result that reaches no channel", () => {
  const none = () => Promise.resolve({ sent: 0, failed: 1 });
  const down = () => Promise.reject(new Error("channel down"));

  it.each([
    ["5. zero sends", none],
    ["6. a rejected send", down],
  ])("%s → the task's outcome first, then not_delivered and one notice", async (_label, send) => {
    mocks.broadcastToAll.mockImplementationOnce(send);
    startRun();
    handleScheduledTaskResult(TASK, TEXT, "completed", []);
    expect(row().status).toBe("completed");
    expect(notices()).toEqual([]);
    await flush();
    expect(row()).toEqual({ status: "not_delivered", result_summary: TEXT });
    expect(mocks.broadcastToAll.mock.calls[0]).toEqual([TEXT]);
    expect(contentSends()).toHaveLength(1);
    expectOneNotice(NOT_DELIVERED_NOTICE);
  });

  it("5b. the mail went out and the chat got nothing → the notice does not speak of the mail", async () => {
    // No channel failed either: the delivery filter left nothing of the text.
    mocks.broadcastToAll.mockResolvedValueOnce({ sent: 0, failed: 0 });
    startRun({ delivery: "both", emailTo: "ana@example.com" });
    handleScheduledTaskResult(TASK, TEXT, "completed", ["gmail_send"]);
    await flush();
    expect(row().status).toBe("not_delivered");
    expect(expectOneNotice(NOT_DELIVERED_NOTICE)).not.toMatch(/mail/i);
  });

  it("8. a result the delivery policy holds → the task's outcome, nothing sent", async () => {
    createSchedule({
      scheduleId: "ms",
      name: "Morning Sync — Prueba",
      description: "d",
      cronExpr: "0 8 * * *",
      tools: [],
      delivery: "telegram",
    });
    applyRitualDeliveryPolicy("schedule:ms", "a-sync", "Hola", {
      displayName: "Morning Sync — Prueba",
      scheduleId: "ms",
    });
    applyRitualDeliveryPolicy("nightly-close", "a-close", "Cierre");
    for (let i = 0; i < PUSH_CAP - 2; i++) {
      applyRitualDeliveryPolicy(`schedule:filler-${i}`, `f${i}`, "x", {
        displayName: `Filler ${i}`,
        scheduleId: `filler-${i}`,
      });
    }
    startRun();
    handleScheduledTaskResult(TASK, TEXT, "completed", []);
    await flush();
    expect(row().status).toBe("completed");
    expect(mocks.broadcastToAll).not.toHaveBeenCalled();
  });

  it.each(["completed", "completed_with_concerns"])("9. no router, task %s → not_delivered, nothing thrown, one log line", (status) => {
    mocks.getRouter.mockReturnValue(null);
    startRun();
    expect(() =>
      handleScheduledTaskResult(TASK, TEXT, status, []),
    ).not.toThrow();
    expect(row()).toEqual({ status: "not_delivered", result_summary: TEXT });
    // A notice attempt would add a line of its own.
    expect(mocks.logWarn.mock.calls).toEqual([
      [expect.stringContaining(NO_ROUTER_LINE)],
    ]);
  });

  it.each([
    ["14. zero sends", none, 0],
    ["15. a rejected send", down, 1],
  ])("%s and a refused row write → still one notice", async (_label, send, chainErrors) => {
    mocks.broadcastToAll.mockImplementationOnce(send);
    startRun();
    refuseNotDeliveredWrite();
    handleScheduledTaskResult(TASK, TEXT, "completed", []);
    await flush();
    expect(row().status).toBe("completed");
    expect(contentSends()).toHaveLength(1);
    expectOneNotice(NOT_DELIVERED_NOTICE);
    // Only a rejected send is logged as a failed one.
    expect(errorLog).toHaveBeenCalledTimes(chainErrors);
    expect(unhandled).toEqual([]);
  });
});

describe("the notice's own send rejects", () => {
  it.each([
    ["13a. empty", "", "empty"],
    ["13b. not delivered", TEXT, "not_delivered"],
  ])("%s → nothing thrown, the row keeps its status", async (_label, text, status) => {
    mocks.broadcastToAll.mockRejectedValue(new Error("channel down"));
    startRun();
    handleScheduledTaskResult(TASK, text, "completed", []);
    await flush();
    expect(row().status).toBe(status);
    expect(notices()).toHaveLength(1);
    const failedSends = mocks.logWarn.mock.calls.filter((c) =>
      String(c[0]).includes("channel down"),
    );
    expect(failedSends).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });
});

describe("what the run ended with and where it was due", () => {
  it("16. the mail went out and the final text is empty → empty, one notice about the chat", async () => {
    startRun({ delivery: "both", emailTo: "ana@example.com" });
    handleScheduledTaskResult(TASK, "", "completed", ["gmail_send"]);
    await flush();
    expect(row().status).toBe("empty");
    expect(contentSends()).toEqual([]);
    expect(expectOneNotice(EMPTY_NOTICE)).toMatch(/\bchat\b/);
  });

  it("17. concerns and zero sends → not_delivered, one notice", async () => {
    mocks.broadcastToAll.mockResolvedValueOnce({ sent: 0, failed: 1 });
    startRun();
    handleScheduledTaskResult(TASK, TEXT, "completed_with_concerns", []);
    await flush();
    expect(row().status).toBe("not_delivered");
    expect(contentSends()).toHaveLength(1);
    expectOneNotice(NOT_DELIVERED_NOTICE);
  });

  it("18. concerns and an empty text → empty, one notice, no content send", async () => {
    startRun();
    handleScheduledTaskResult(TASK, "", "completed_with_concerns", []);
    await flush();
    expect(row().status).toBe("empty");
    expect(contentSends()).toEqual([]);
    expect(notices()).toHaveLength(1);
  });

  it("19. no router and an empty text → empty, nothing thrown", () => {
    mocks.getRouter.mockReturnValue(null);
    startRun();
    expect(() =>
      handleScheduledTaskResult(TASK, "", "completed", []),
    ).not.toThrow();
    expect(row().status).toBe("empty");
    // An empty run is not also logged as one that missed its router.
    expect(mocks.logWarn).not.toHaveBeenCalledWith(
      expect.stringContaining(NO_ROUTER_LINE),
    );
  });

  it.each([
    ["an empty run", "", true, "empty"],
    ["a send that reaches nobody", TEXT, true, "not_delivered"],
    ["an empty run with no router", "", false, "empty"],
  ])("20. %s → one log line, also when the notice reaches nobody", async (_label, text, routed, why) => {
    mocks.broadcastToAll.mockResolvedValue({ sent: 0, failed: 1 });
    if (!routed) mocks.getRouter.mockReturnValue(null);
    startRun();
    handleScheduledTaskResult(TASK, text, "completed", []);
    await flush();
    const lines = mocks.logWarn.mock.calls
      .map((c) => String(c[0]))
      .filter((line) => line.includes("brought nothing to the chat"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`"${NAME}"`);
    expect(lines[0]).toContain(`(${why})`);
    expect(lines[0]).not.toContain(TEXT);
  });
});

describe("a failed task", () => {
  it("12. → failed and its own single alert", async () => {
    startRun();
    handleScheduledTaskFailure(TASK, "sin conexión");
    await flush();
    expect(row()).toEqual({ status: "failed", result_summary: "sin conexión" });
    expect(notices()).toHaveLength(1);
    expect(mocks.broadcastToAll.mock.calls).toEqual([
      [expect.stringMatching(/"Reporte Faro" FAILED/), undefined, { raw: true }],
    ]);
  });
});
