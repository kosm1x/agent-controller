/**
 * A mail schedule without its own recipient goes to the `operator.mail`
 * setting, at every place that submits a scheduled run: the immediate run, the
 * cron poll and the retry after a mail that was not sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submitTask: vi.fn(),
  scheduleCron: vi.fn(),
}));
vi.mock("../lib/cron.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/cron.js")>()),
  scheduleCron: mocks.scheduleCron,
}));
vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: mocks.submitTask }));
vi.mock("../messaging/index.js", () => ({ getRouter: () => null }));

import { closeDatabase, initDatabase } from "../db/index.js";
import { setPrivateSettingsForTest } from "../lib/private-settings.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  executeScheduleNow,
  getSchedule,
  handleScheduledTaskResult,
  startDynamicScheduler,
  stopDynamicScheduler,
  watchScheduledTask,
} from "./dynamic.js";
import { OPERATOR_MAIL_ABSENT, OPERATOR_MAIL_ABSENT_WARNING } from "./operator-contact.js";

const ID = "mail-under-test";
const SPANISH = (to: string) =>
  `\n\nEnvía el resultado por email usando gmail_send a ${to} con asunto "Informe — 2026-10-02".`;
const RETRY = (to: string) =>
  `\n\nIMPORTANT: THIS IS A RETRY — the previous attempt failed to send email. You MUST call gmail_send to ${to} with subject "Informe — 2026-10-02". Do NOT skip the email step.`;

const SITES: Array<[string, () => void | Promise<unknown>, (to: string) => string]> = [
  ["the immediate run", () => executeScheduleNow(ID), SPANISH],
  [
    "the cron poll",
    () => {
      startDynamicScheduler();
      (mocks.scheduleCron.mock.calls.at(-1)![2] as () => void)();
    },
    SPANISH,
  ],
  [
    "the retry",
    () => {
      watchScheduledTask("t-miss", getSchedule(ID)!);
      handleScheduledTaskResult("t-miss", "done", "completed", []);
    },
    RETRY,
  ],
];

let warn: ReturnType<typeof vi.spyOn>;

function schedule(emailTo?: string, tools: string[] = ["web_search"]): void {
  createSchedule({
    scheduleId: ID,
    name: "Informe",
    description: "d",
    cronExpr: "0 8 * * *",
    tools,
    delivery: "email",
    emailTo,
  });
}

async function submitted(run: () => void | Promise<unknown>) {
  await run();
  await vi.waitFor(() => expect(mocks.submitTask).toHaveBeenCalledTimes(1));
  return mocks.submitTask.mock.calls[0]![0] as { description: string; tools: string[] };
}

beforeEach(() => {
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  mocks.submitTask.mockReset();
  mocks.submitTask.mockResolvedValue({
    taskId: "task-1",
    agentType: "fast",
    classification: { score: 1, reason: "", explicit: true },
  });
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  // 08:00 CDMX on 2026-10-02.
  vi.setSystemTime(new Date("2026-10-02T14:00:00Z"));
});

afterEach(() => {
  stopDynamicScheduler();
  setPrivateSettingsForTest(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeDatabase();
});

describe.each(SITES)("the recipient of %s", (_site, run, text) => {
  it.each(["first@example.com", "second@example.org"])("is the setting: %s", async (mail) => {
    setPrivateSettingsForTest({ "operator.mail": mail });
    schedule();
    const sub = await submitted(run);
    expect(sub.description).toContain(text(mail));
    expect(sub.tools).toEqual(["web_search", "gmail_send"]);
  });

  it("without the setting: the text says to send no mail, the mail tool is not added, one warning", async () => {
    setPrivateSettingsForTest(null);
    schedule();
    const sub = await submitted(run);
    expect(sub.description).toContain(text(OPERATOR_MAIL_ABSENT));
    expect(sub.tools).toEqual(["web_search"]);
    expect(warn.mock.calls.filter(([m]) => m === OPERATOR_MAIL_ABSENT_WARNING)).toHaveLength(1);
  });

  it("the schedule's own recipient stands with the setting present", async () => {
    setPrivateSettingsForTest({ "operator.mail": "first@example.com" });
    schedule("ana@example.com");
    const sub = await submitted(run);
    expect(sub.description).toContain(text("ana@example.com"));
    expect(sub.description).not.toContain("first@example.com");
    expect(sub.tools).toEqual(["web_search", "gmail_send"]);
  });

  it("the schedule's own recipient stands with the setting absent", async () => {
    setPrivateSettingsForTest(null);
    schedule("ana@example.com");
    const sub = await submitted(run);
    expect(sub.description).toContain(text("ana@example.com"));
    expect(sub.tools).toEqual(["web_search", "gmail_send"]);
    expect(warn).not.toHaveBeenCalledWith(OPERATOR_MAIL_ABSENT_WARNING);
  });

  it("without the setting: a mail tool the schedule already lists stays, once", async () => {
    setPrivateSettingsForTest(null);
    schedule(undefined, ["web_search", "gmail_send"]);
    const sub = await submitted(run);
    expect(sub.description).toContain(text(OPERATOR_MAIL_ABSENT));
    expect(sub.tools).toEqual(["web_search", "gmail_send"]);
  });
});
