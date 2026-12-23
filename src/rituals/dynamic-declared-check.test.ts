/**
 * A scheduled run whose declared check the harness did not confirm reads as
 * failed in its run row and the operator gets one raw notice, ahead of the
 * run's own content. The content is delivered under the usual rules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submitTask: vi.fn(),
  broadcastToAll: vi.fn(),
  getRouter: vi.fn(),
  logWarn: vi.fn(),
  gateRead: vi.fn(),
}));
vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: mocks.submitTask }));
vi.mock("../messaging/index.js", () => ({ getRouter: mocks.getRouter }));
// The real gates module; each read of a run's gates is recorded first.
vi.mock("../lib/v8-4/gates.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/v8-4/gates.js")>();
  return {
    ...real,
    listGates: (...args: Parameters<typeof real.listGates>) => {
      mocks.gateRead(args[0]);
      return real.listGates(...args);
    },
  };
});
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
import { declareGates, recordGateResult, type GateSpec } from "../lib/v8-4/gates.js";
import { PAUSE_SCHEDULE_TAG } from "../messaging/deliverable-filter.js";
import { PUSH_CAP, applyRitualDeliveryPolicy } from "./delivery-policy.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
  handleScheduledTaskFailure,
  handleScheduledTaskResult,
  isScheduledTask,
  watchScheduledTask,
  type CreateScheduleParams,
} from "./dynamic.js";

const TASK = "t-run";
const AGAIN = "t-again";
const NAME = "Reporte Faro";
const TEXT = "Marea alta a las seis";
const EVIDENCE = "salida de prueba: sin marcador";

const CHECK: GateSpec = {
  id: "C1",
  criterion: "El marcador del faro existe",
  check: "test -f /nonexistent/marker",
};
const SECOND: GateSpec = {
  id: "C2",
  criterion: "El segundo marcador existe",
  check: "test -f /nonexistent/second",
};
const BY_HAND: GateSpec = { id: "M1", criterion: "Una persona aprueba el texto" };

const NOT_MET = /declared check was not met/;
const UNVERIFIED = /declared check could not be verified/;
const FAILED_ROW = {
  status: "failed",
  result_summary: "its declared check was not met",
};
const UNVERIFIED_ROW = {
  status: "failed",
  result_summary: "its declared check could not be verified",
};
const DONE_ROW = { status: "completed", result_summary: TEXT };

interface RunOptions {
  /** The stored `gates` text, when it is not what createSchedule writes. */
  stored?: string;
  retryCount?: number;
}

/** A schedule with one watched run whose row still reads "running". */
function startRun(
  over: Partial<CreateScheduleParams> = {},
  { stored, retryCount = 0 }: RunOptions = {},
): void {
  createSchedule({
    scheduleId: "s1",
    name: NAME,
    description: "d",
    cronExpr: "0 0 31 2 *",
    tools: [],
    delivery: "telegram",
    ...over,
  });
  const db = getDatabase();
  if (stored !== undefined) {
    db.prepare("UPDATE scheduled_tasks SET gates = ? WHERE schedule_id = 's1'").run(stored);
  }
  db.prepare("INSERT INTO schedule_runs (schedule_id, task_id) VALUES ('s1', ?)").run(TASK);
  watchScheduledTask(TASK, getSchedule("s1")!, retryCount);
}

/** The run's gate rows as the submit writes them. */
const declare = (...specs: GateSpec[]) => declareGates(TASK, specs, "ritual");
const fail = (id = "C1") =>
  recordGateResult(TASK, id, { state: "failed", evidence: EVIDENCE });
const meet = (id = "C1") =>
  recordGateResult(TASK, id, { state: "met", evidence: EVIDENCE });
const abandon = (id = "C1") =>
  recordGateResult(TASK, id, { state: "abandoned", reason: "motivo inventado" });

/** A run of a schedule with one check that the harness found not met. */
function startFailedCheck(
  over: Partial<CreateScheduleParams> = {},
  options: RunOptions = {},
): void {
  startRun({ gates: [CHECK], ...over }, options);
  declare(CHECK);
  fail();
}

const row = () =>
  getDatabase()
    .prepare("SELECT status, result_summary FROM schedule_runs WHERE task_id = ?")
    .get(TASK) as { status: string; result_summary: string | null };

const sends = () => mocks.broadcastToAll.mock.calls;
const isRaw = (call: unknown[]) =>
  (call[2] as { raw?: boolean } | undefined)?.raw === true;
const contentSends = () => sends().filter((c) => !isRaw(c));

/** Exactly one raw notice, as the FIRST send, naming the schedule. */
function expectNoticeFirst(says: RegExp): string {
  expect(sends().filter(isRaw)).toHaveLength(1);
  const first = sends()[0]!;
  expect(first).toEqual([expect.stringMatching(says), undefined, { raw: true }]);
  expect(first[0]).toContain(`"${NAME}"`);
  return first[0] as string;
}

/** The notice first, then the content once. */
function expectNoticeThenContent(says: RegExp): void {
  expectNoticeFirst(says);
  expect(sends().slice(1)).toEqual([[TEXT]]);
}

/** Let the fire-and-forget send chain settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

async function finish(text = TEXT, toolCalls: string[] = []): Promise<void> {
  handleScheduledTaskResult(TASK, text, "completed", toolCalls);
  await flush();
}

/** Uses up the day's pushes, the two reserved ones included. */
function useUpBudget(): void {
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
}

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => void unhandled.push(reason);
let syncEnv: string | undefined;

beforeEach(() => {
  syncEnv = process.env.V82_SYNC_SCHEDULE_ID;
  delete process.env.V82_SYNC_SCHEDULE_ID;
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  mocks.submitTask.mockReset();
  mocks.submitTask.mockResolvedValue({ taskId: AGAIN });
  mocks.broadcastToAll.mockReset();
  mocks.broadcastToAll.mockResolvedValue({ sent: 1, failed: 0 });
  mocks.logWarn.mockReset();
  mocks.gateRead.mockReset();
  mocks.getRouter.mockReset();
  mocks.getRouter.mockReturnValue({ broadcastToAll: mocks.broadcastToAll });
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  await flush();
  // The module's map outlives a case: an entry a case left is drained.
  for (const id of [TASK, AGAIN]) {
    if (isScheduledTask(id)) handleScheduledTaskFailure(id, "test cleanup");
  }
  await flush();
  process.off("unhandledRejection", onUnhandled);
  if (syncEnv !== undefined) process.env.V82_SYNC_SCHEDULE_ID = syncEnv;
  closeDatabase();
  vi.restoreAllMocks();
  expect(unhandled).toEqual([]);
});

describe("the harness's verdict on a run's declared checks", () => {
  it("1. a failed check: the row reads failed and one notice goes first", async () => {
    startFailedCheck();
    await finish();
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeThenContent(NOT_MET);
  });

  it("2. a met check changes nothing", async () => {
    startRun({ gates: [CHECK] });
    declare(CHECK);
    meet();
    await finish();
    // The same row and sends as case 7, a run without a check.
    expect(row()).toEqual(DONE_ROW);
    expect(sends()).toEqual([[TEXT]]);
  });

  it("3. a failed check with the day's budget used up", async () => {
    useUpBudget();
    startFailedCheck();
    await finish();
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeFirst(NOT_MET);
    expect(contentSends()).toEqual([]);
  });

  it("4. a check still pending reads as not verified", async () => {
    startRun({ gates: [CHECK] });
    declare(CHECK);
    await finish();
    expect(row()).toEqual(UNVERIFIED_ROW);
    expectNoticeThenContent(UNVERIFIED);
  });

  it("5. an abandoned check reads as not verified", async () => {
    startRun({ gates: [CHECK] });
    declare(CHECK);
    abandon();
    await finish();
    expect(row()).toEqual(UNVERIFIED_ROW);
    expectNoticeThenContent(UNVERIFIED);
  });

  it("6. one met and one abandoned check read as not verified", async () => {
    startRun({ gates: [CHECK, SECOND] });
    declare(CHECK, SECOND);
    meet("C1");
    abandon("C2");
    await finish();
    expect(row()).toEqual(UNVERIFIED_ROW);
    expectNoticeThenContent(UNVERIFIED);
  });

  it("22. one met and one failed check read as not met", async () => {
    startRun({ gates: [CHECK, SECOND] });
    declare(CHECK, SECOND);
    meet("C1");
    fail("C2");
    await finish();
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeThenContent(NOT_MET);
  });

  it("7. a schedule without checks never reads the gate table", async () => {
    startRun();
    await finish();
    expect(mocks.gateRead).not.toHaveBeenCalled();
    expect(row()).toEqual(DONE_ROW);
    expect(sends()).toEqual([[TEXT]]);
  });

  it("8a. declared checks with no row for the run read as not verified", async () => {
    startRun({ gates: [CHECK] });
    await finish();
    expect(row()).toEqual(UNVERIFIED_ROW);
    expectNoticeThenContent(UNVERIFIED);
  });

  it("8b. an empty list is no check", async () => {
    startRun({}, { stored: "[]" });
    await finish();
    expect(row()).toEqual(DONE_ROW);
    expect(sends()).toEqual([[TEXT]]);
  });

  it("23. a stored value of blanks only is no check", async () => {
    startRun({}, { stored: "   " });
    await finish();
    expect(row()).toEqual(DONE_ROW);
    expect(sends()).toEqual([[TEXT]]);
  });

  it("9. a row from another source does not decide", async () => {
    startRun({ gates: [CHECK] });
    declare(CHECK);
    meet();
    declareGates(TASK, [{ ...SECOND, id: "H1" }], "harness");
    fail("H1");
    await finish();
    expect(row()).toEqual(DONE_ROW);
    expect(sends()).toEqual([[TEXT]]);
  });

  it("10. checks only a person can settle change nothing", async () => {
    startRun({ gates: [BY_HAND] });
    declare(BY_HAND);
    await finish();
    expect(row()).toEqual(DONE_ROW);
    expect(sends()).toEqual([[TEXT]]);
  });

  it("11. a gate table that cannot be read reads as not verified", async () => {
    startRun({ gates: [CHECK] });
    declare(CHECK);
    meet();
    mocks.gateRead.mockImplementation(() => {
      throw new Error("database is locked");
    });
    await finish();
    expect(row()).toEqual(UNVERIFIED_ROW);
    expectNoticeThenContent(UNVERIFIED);
  });

  it("21. a stored value that cannot be parsed reads as not verified", async () => {
    startRun({}, { stored: "[{ sin cerrar" });
    await finish();
    expect(row()).toEqual(UNVERIFIED_ROW);
    expectNoticeThenContent(UNVERIFIED);
  });
});

describe("an unconfirmed check beside another trouble of the run", () => {
  const byMail = { delivery: "email", emailTo: "ana@example.com" } as const;

  it("12. a first mail miss keeps the failed row and still retries", async () => {
    startFailedCheck(byMail);
    await finish(TEXT, ["web_search"]);
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeFirst(NOT_MET);
    expect(sends()).toHaveLength(1);
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    expect(isScheduledTask(AGAIN)).toBe(true);
  });

  it("13. a mail miss after the retry sends one notice only", async () => {
    startFailedCheck(byMail, { retryCount: 1 });
    await finish(TEXT, ["web_search"]);
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeFirst(NOT_MET);
    expect(sends()).toHaveLength(1);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("14. an empty result sends one notice only", async () => {
    startFailedCheck();
    await finish("");
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeFirst(NOT_MET);
    expect(sends()).toHaveLength(1);
  });

  it("24. a result with the pause tag still deactivates the schedule", async () => {
    const tagged = `${TEXT}\n${PAUSE_SCHEDULE_TAG}`;
    startFailedCheck();
    expect(getSchedule("s1")!.active).toBe(1);
    await finish(tagged);
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeFirst(NOT_MET);
    // The tag is stripped past this seam, by the router's filter.
    expect(sends().slice(1)).toEqual([[tagged]]);
    expect(getSchedule("s1")!.active).toBe(0);
  });

  it.each([
    ["15a", "zero sends", () => Promise.resolve({ sent: 0, failed: 1 }), 1],
    ["15b", "a rejected send", () => Promise.reject(new Error("channel down")), 0],
  ])("%s. content that reaches no channel leaves the row failed: %s", async (_id, _label, send, lines) => {
    mocks.broadcastToAll.mockImplementation((...call: unknown[]) =>
      isRaw(call) ? Promise.resolve({ sent: 1, failed: 0 }) : send(),
    );
    startFailedCheck();
    await finish();
    expect(row()).toEqual(FAILED_ROW);
    expectNoticeThenContent(NOT_MET);
    const said = mocks.logWarn.mock.calls.filter((c) =>
      String(c[0]).includes("content reached no channel"),
    );
    expect(said).toHaveLength(lines);
    expect(unhandled).toEqual([]);
  });

  it("16. no router: nothing is thrown and the row reads failed", () => {
    mocks.getRouter.mockReturnValue(null);
    startFailedCheck();
    expect(() =>
      handleScheduledTaskResult(TASK, TEXT, "completed", []),
    ).not.toThrow();
    expect(row()).toEqual(FAILED_ROW);
  });

  it("17. a refused row write still sends the notice and the content", async () => {
    startFailedCheck();
    getDatabase().exec(
      `CREATE TRIGGER refuse BEFORE UPDATE ON schedule_runs
       WHEN NEW.status = 'failed'
       BEGIN SELECT RAISE(ABORT, 'database is locked'); END`,
    );
    await finish();
    expect(row().status).toBe("running");
    expectNoticeThenContent(NOT_MET);
  });

  it("18. the notice carries the reason only", async () => {
    startFailedCheck();
    await finish();
    const said = expectNoticeFirst(NOT_MET);
    for (const kept of [CHECK.criterion, CHECK.check!, EVIDENCE, TEXT]) {
      expect(said).not.toContain(kept);
    }
  });
});
