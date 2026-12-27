/**
 * A scheduled run proves its work: a run that declared tools and used none of
 * them is marked and the operator is told, and a mail counts as sent by how the
 * send ended, not by its name being in the list of calls. Real in-memory store
 * and real trace rows; the dispatcher and the messaging router are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submitTask: vi.fn(),
  broadcastToAll: vi.fn(),
  getRouter: vi.fn(),
  logWarn: vi.fn(),
  policyOptions: [] as unknown[],
  scheduleCron: vi.fn(),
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
// The schedule poll is handed to this mock, so a case fires it by hand.
vi.mock("../lib/cron.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/cron.js")>()),
  scheduleCron: mocks.scheduleCron,
}));
// The real delivery policy; the options each call passes are recorded.
vi.mock("./delivery-policy.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./delivery-policy.js")>();
  return {
    ...real,
    applyRitualDeliveryPolicy: (...args: Parameters<typeof real.applyRitualDeliveryPolicy>) => {
      mocks.policyOptions.push(args[3]);
      return real.applyRitualDeliveryPolicy(...args);
    },
  };
});

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { declareGates, recordGateResult, type GateSpec } from "../lib/v8-4/gates.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { PUSH_CAP, applyRitualDeliveryPolicy } from "./delivery-policy.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
  getScheduleRuns,
  handleScheduledTaskFailure,
  handleScheduledTaskResult,
  isScheduledTask,
  mailSendOutcome,
  startDynamicScheduler,
  stopDynamicScheduler,
  usedDeclaredTool,
  watchScheduledTask,
  type CreateScheduleParams,
  type RunTraceRow,
} from "./dynamic.js";

const TASK = "t-run";
const AGAIN = "t-again";
const NAME = "Reporte Faro";
const TEXT = "Marea alta a las seis";
const MAIL = "gmail_send";
const WEB = "web_search";
const TOOL_SEARCH = "ToolSearch";

const UNUSED = /used none of them/;
const SEND_FAILED = /attempted and failed; it was not repeated/;
const MISSED_AGAIN = /Auto-retry also failed/;

interface RunOptions {
  /** The stored `tools` text, when it is not what createSchedule writes. */
  stored?: string;
  retryCount?: number;
  manual?: boolean;
}

/** A schedule with one watched run whose row still reads "running". */
function startRun(
  over: Partial<CreateScheduleParams> = {},
  { stored, retryCount = 0, manual = false }: RunOptions = {},
): void {
  createSchedule({
    scheduleId: "s1",
    name: NAME,
    description: "d",
    cronExpr: "0 0 31 2 *",
    tools: [WEB],
    delivery: "telegram",
    ...over,
  });
  const db = getDatabase();
  if (stored !== undefined) {
    db.prepare("UPDATE scheduled_tasks SET tools = ? WHERE schedule_id = 's1'").run(stored);
  }
  db.prepare("INSERT INTO schedule_runs (schedule_id, task_id) VALUES ('s1', ?)").run(TASK);
  watchScheduledTask(TASK, getSchedule("s1")!, retryCount, null, manual);
}

/** The same run with one declared check that the harness found not met. */
function startRunWithFailedCheck(over: Partial<CreateScheduleParams> = {}): void {
  const check: GateSpec = {
    id: "C1",
    criterion: "El marcador del faro existe",
    check: "test -f /nonexistent/marker",
  };
  startRun({ gates: [check], ...over });
  declareGates(TASK, [check], "ritual");
  recordGateResult(TASK, "C1", { state: "failed", evidence: "sin marcador" });
}

/** One finished call of a tool, as the registry records it. */
const finished = (tool: string, outcome: string) =>
  emitTraceEvent({ taskId: TASK, name: "tool.completed", tool, attrs: { outcome } });

const status = () =>
  (
    getDatabase()
      .prepare("SELECT status FROM schedule_runs WHERE task_id = ?")
      .get(TASK) as { status: string }
  ).status;

const isRaw = (call: unknown[]) => (call[2] as { raw?: boolean } | undefined)?.raw === true;
const sends = () => mocks.broadcastToAll.mock.calls;
const notices = () => sends().filter(isRaw).map((c) => String(c[0]));
const contentSends = () => sends().filter((c) => !isRaw(c));

/** Let the fire-and-forget send chain settle. */
const flush = () => new Promise((r) => setTimeout(r, 0));

async function finish(calls: string[], text = TEXT, taskStatus = "completed"): Promise<void> {
  handleScheduledTaskResult(TASK, text, taskStatus, calls);
  await flush();
}

/** The row word, one notice of this kind naming the schedule and never the result text. */
function expectOneNotice(word: string, says: RegExp): void {
  expect(status()).toBe(word);
  expect(notices()).toEqual([expect.stringMatching(says)]);
  expect(notices()[0]).toContain(`"${NAME}"`);
  expect(notices()[0]).not.toContain(TEXT);
}

function expectNotFlagged(word = "completed"): void {
  expect(status()).toBe(word);
  expect(notices()).toEqual([]);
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
  mocks.policyOptions.length = 0;
  mocks.scheduleCron.mockReset();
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

describe("declared tools, none used", () => {
  it("a declared tool in the list of calls → completed, no notice", async () => {
    startRun();
    await finish([WEB]);
    expectNotFlagged();
  });

  it("an empty list → tools_unused, one notice, the result still delivered", async () => {
    startRun();
    await finish([]);
    expectOneNotice("tools_unused", UNUSED);
    expect(notices()[0]).toMatch(/needs no tool.*list to be emptied/);
    expect(contentSends()).toEqual([[TEXT]]);
  });

  it("a list with only the tool search → flagged", async () => {
    startRun();
    await finish([TOOL_SEARCH]);
    expectOneNotice("tools_unused", UNUSED);
  });

  it.each(["tool.completed", "tool.called"] as const)(
    "an empty list but a %s trace row of the declared tool → not flagged",
    async (name) => {
      startRun();
      emitTraceEvent({ taskId: TASK, name, tool: WEB, attrs: { outcome: "error" } });
      await finish([]);
      expectNotFlagged();
    },
  );

  it("no declared tools → never flagged", async () => {
    startRun({ tools: [] });
    await finish([]);
    expectNotFlagged();
  });

  it.each(["[sin cerrar", '"web_search"', "[1]", "null"])(
    "a stored list that reads %s → not flagged, nothing thrown",
    async (stored) => {
      startRun({}, { stored });
      await finish([]);
      expectNotFlagged();
      expect(contentSends()).toEqual([[TEXT]]);
    },
  );

  it("the Morning Sync, whose content the harness supplies → not flagged", async () => {
    startRun({ name: "Morning Sync — Prueba" });
    await finish([]);
    expectNotFlagged();
  });

  it("completed with concerns → tools_unused", async () => {
    startRun();
    await finish([], TEXT, "completed_with_concerns");
    expectOneNotice("tools_unused", UNUSED);
  });

  it("an empty result → the word stays empty, one notice", async () => {
    startRun();
    await finish([], "");
    expectOneNotice("empty", /nothing to send to the chat/);
  });

  it("the mail was sent and the declared web tool was not used → flagged", async () => {
    startRun({ delivery: "email", emailTo: "ana@example.com" });
    finished(MAIL, "ok");
    await finish([MAIL]);
    expectOneNotice("tools_unused", UNUSED);
  });

  it("a row that lists the mail tool itself → the send is a use", async () => {
    startRun({ tools: [MAIL], delivery: "email", emailTo: "ana@example.com" });
    finished(MAIL, "ok");
    await finish([MAIL]);
    expectNotFlagged();
  });

  it("a manual run → flagged", async () => {
    startRun({}, { manual: true });
    await finish([]);
    expectOneNotice("tools_unused", UNUSED);
  });

  it.each([
    ["zero sends", () => Promise.resolve({ sent: 0, failed: 0 })],
    ["a rejected send", () => Promise.reject(new Error("channel down"))],
  ])("%s → not_delivered wins, one notice", async (_label, send) => {
    mocks.broadcastToAll.mockImplementationOnce(send);
    startRun();
    await finish([]);
    expectOneNotice("not_delivered", /reached no chat channel/);
  });

  it("no router → not_delivered", async () => {
    mocks.getRouter.mockReturnValue(null);
    startRun();
    await finish([]);
    expectNotFlagged("not_delivered");
  });

  it("a result the delivery policy holds → flagged, one notice, no content", async () => {
    const sync = "Morning Sync — Prueba";
    createSchedule({
      scheduleId: "ms",
      name: sync,
      description: "d",
      cronExpr: "0 8 * * *",
      tools: [],
      delivery: "telegram",
    });
    applyRitualDeliveryPolicy("schedule:ms", "a-sync", "Hola", {
      displayName: sync,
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
    await finish([]);
    expectOneNotice("tools_unused", UNUSED);
    expect(contentSends()).toEqual([]);
  });

  it("an unconfirmed declared check wins → failed, one notice", async () => {
    startRunWithFailedCheck();
    await finish([]);
    expectOneNotice("failed", /declared check was not met/);
  });
});

describe("the mail is proven by how the send ended", () => {
  const byMail = { tools: [], delivery: "email", emailTo: "ana@example.com" } as const;
  const startMail = (retryCount = 0) => startRun({ ...byMail, tools: [] }, { retryCount });

  it.each<[string, string[], string[]]>([
    ["an ok row and the name in the list", ["ok"], [MAIL]],
    ["an ok row and the name not in the list", ["ok"], []],
    ["one error row and one ok row", ["error", "ok"], [MAIL]],
    ["no row and the name in the list", [], [MAIL]],
  ])("%s → sent", async (_label, outcomes, calls) => {
    startMail();
    for (const o of outcomes) finished(MAIL, o);
    await finish(calls);
    expectNotFlagged();
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it.each<[string, string, string[], number]>([
    ["an error row, name in the list", "error", [MAIL], 0],
    ["an error row, name not in the list", "error", [], 0],
    ["a thrown row, name not in the list", "thrown", [], 0],
    ["a thrown row, name in the list", "thrown", [MAIL], 0],
    ["an error row on the retry", "error", [], 1],
  ])("%s → failed: no new task, one notice", async (_label, outcome, calls, retryCount) => {
    startMail(retryCount);
    finished(MAIL, outcome);
    await finish(calls);
    expectOneNotice("delivery_miss", SEND_FAILED);
    expect(notices()[0]).not.toMatch(MISSED_AGAIN);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("never called on the first attempt → one new task, no notice", async () => {
    startMail();
    await finish([]);
    expectNotFlagged("delivery_miss");
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
  });

  it("never called on the retry → no new task, the retry-miss notice", async () => {
    startMail(1);
    await finish([]);
    expectOneNotice("delivery_miss", MISSED_AGAIN);
    expect(notices()[0]).not.toMatch(SEND_FAILED);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("a trace that cannot be read → the list of calls decides, one log line", async () => {
    startMail();
    getDatabase().exec("DROP TABLE task_trace_events");
    await finish([MAIL]);
    expectNotFlagged();
    expect(mocks.logWarn.mock.calls).toEqual([[expect.stringContaining("could not be read")]]);
  });
});

describe("a failed mail of a run that also goes to the chat", () => {
  const startBoth = (tools = [WEB]) =>
    startRun({ tools, delivery: "both", emailTo: "ana@example.com" });

  it.each<[string, string[]]>([
    ["a declared tool used", [WEB, MAIL]],
    ["no declared tool used", [MAIL]],
  ])("%s → delivery_miss, one notice, the result once in the chat", async (_label, calls) => {
    startBoth();
    finished(MAIL, "error");
    await finish(calls);
    expectOneNotice("delivery_miss", SEND_FAILED);
    expect(contentSends()).toEqual([[TEXT]]);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("the delivery policy hears that the result was mailed only when the mail was sent", async () => {
    startBoth();
    finished(MAIL, "error");
    await finish([WEB, MAIL]);
    expect(mocks.policyOptions).toEqual([expect.objectContaining({ emailed: false })]);

    // The same run once more, its mail now sent.
    mocks.policyOptions.length = 0;
    finished(MAIL, "ok");
    watchScheduledTask(TASK, getSchedule("s1")!);
    await finish([WEB, MAIL]);
    expect(mocks.policyOptions).toEqual([expect.objectContaining({ emailed: true })]);
  });

  it("an empty result → delivery_miss, only the mail notice", async () => {
    startBoth();
    finished(MAIL, "error");
    await finish([MAIL], "");
    expectOneNotice("delivery_miss", SEND_FAILED);
    expect(contentSends()).toEqual([]);
  });

  it("the chat send reaches nobody → not_delivered, with its own notice after the mail's", async () => {
    mocks.broadcastToAll.mockImplementation((_text: string, ...rest: unknown[]) =>
      Promise.resolve({ sent: rest.length > 0 ? 1 : 0, failed: 0 }),
    );
    startBoth();
    finished(MAIL, "error");
    await finish([WEB, MAIL]);
    expect(status()).toBe("not_delivered");
    expect(notices()).toEqual([
      expect.stringMatching(SEND_FAILED),
      expect.stringMatching(/reached no chat channel/),
    ]);
  });

  it("no router → not_delivered", async () => {
    mocks.getRouter.mockReturnValue(null);
    startBoth();
    finished(MAIL, "error");
    await finish([WEB, MAIL]);
    expectNotFlagged("not_delivered");
  });

  it.each([
    ["email", 0],
    ["both", 1],
  ] as const)(
    "an unconfirmed declared check wins, delivery %s → failed, one notice, the mail failure logged",
    async (delivery, contents) => {
      startRunWithFailedCheck({ delivery, emailTo: "ana@example.com" });
      finished(MAIL, "error");
      await finish([MAIL]);
      expectOneNotice("failed", /declared check was not met/);
      expect(contentSends()).toHaveLength(contents);
      const logged = mocks.logWarn.mock.calls.map((c) => String(c[0]));
      expect(logged).toEqual([expect.stringMatching(/mail send failed/)]);
      expect(logged[0]).not.toContain("ana@example.com");
    },
  );
});

describe("the rows of a schedule's runs", () => {
  it("two rows of the same second → the later row comes first", () => {
    startRun();
    const add = getDatabase().prepare(
      "INSERT INTO schedule_runs (schedule_id, task_id, spawned_at) VALUES ('s2', ?, '2026-01-05 08:00:00')",
    );
    add.run("t-first");
    add.run("t-second");
    expect(getScheduleRuns("s2", 1).map((r) => r.task_id)).toEqual(["t-second"]);
  });

  it("a first run in the same minute as an earlier run gets no second row", async () => {
    startRun({ cronExpr: "* * * * *" });
    startDynamicScheduler();
    try {
      const poll = mocks.scheduleCron.mock.calls[0]![2] as () => Promise<void>;
      await poll();
    } finally {
      stopDynamicScheduler();
    }
    // The poll did start the run: only its row is left out.
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    expect(isScheduledTask(AGAIN)).toBe(true);
    expect(getScheduleRuns("s1", 10).map((r) => r.task_id)).toEqual([TASK]);
  });

  it("a retry started in the same minute gets its own row, and it is the newest", async () => {
    startRun({ tools: [], delivery: "email", emailTo: "ana@example.com" });
    await finish([]);
    handleScheduledTaskResult(AGAIN, TEXT, "completed", [MAIL]);
    await flush();
    expect(getScheduleRuns("s1")).toHaveLength(2);
    expect(getScheduleRuns("s1", 1)).toEqual([
      expect.objectContaining({ task_id: AGAIN, status: "completed" }),
    ]);
  });
});

const traceRow = (name: string, tool: string, attrs: string | null = null) =>
  ({ name, tool, attrs }) as RunTraceRow;

describe("usedDeclaredTool", () => {
  it.each<[string, string[], string[], RunTraceRow[], boolean]>([
    ["a declared name in the list", [WEB, "x"], ["x"], [], true],
    ["only other names", [WEB], [TOOL_SEARCH, MAIL], [], false],
    ["a called row", [WEB], [], [traceRow("tool.called", WEB)], true],
    ["a completed row", [WEB], [], [traceRow("tool.completed", WEB)], true],
    ["a row of another event", [WEB], [], [traceRow("tool.gated", WEB)], false],
    ["a row of another tool", [WEB], [], [traceRow("tool.completed", MAIL)], false],
    ["nothing declared", [], [WEB], [traceRow("tool.called", WEB)], false],
  ])("%s", (_label, declared, calls, trace, expected) => {
    expect(usedDeclaredTool(declared, calls, trace)).toBe(expected);
  });
});

describe("mailSendOutcome", () => {
  const done = (outcome: string) => traceRow("tool.completed", MAIL, JSON.stringify({ outcome }));

  it.each<[string, string[], RunTraceRow[], "sent" | "failed" | "never"]>([
    ["ok", [], [done("ok")], "sent"],
    ["error then ok", [MAIL], [done("error"), done("ok")], "sent"],
    ["error", [MAIL], [done("error")], "failed"],
    ["thrown", [], [done("thrown")], "failed"],
    ["attributes that cannot be parsed", [MAIL], [traceRow("tool.completed", MAIL, "{")], "failed"],
    ["no attributes", [MAIL], [traceRow("tool.completed", MAIL)], "failed"],
    ["no row, name listed", [MAIL], [], "sent"],
    ["no row, name not listed", [WEB], [], "never"],
    ["another tool's ok row", [], [traceRow("tool.completed", WEB, '{"outcome":"ok"}')], "never"],
  ])("%s", (_label, calls, trace, expected) => {
    expect(mailSendOutcome(calls, trace)).toBe(expected);
  });
});
