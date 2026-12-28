/**
 * run_schedule — run an EXISTING dynamic schedule now (2026-09-29). Real
 * in-memory DB and the real `executeScheduleNow`; only the dispatcher and the
 * messaging router are mocked, so the in-flight guard is exercised through
 * dynamic.ts's own pending-run tracking.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submitTask: vi.fn(),
  getRouter: vi.fn(() => null),
  stores: [] as unknown[],
}));
vi.mock("../../dispatch/dispatcher.js", () => ({
  submitTask: mocks.submitTask,
}));
vi.mock("../../messaging/index.js", () => ({ getRouter: mocks.getRouter }));

import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
  handleScheduledTaskFailure,
  handleScheduledTaskResult,
  inFlightScheduleRun,
  updateSchedule,
} from "../../rituals/dynamic.js";
import {
  BACKGROUND_ORIGIN,
  enterRunToolContext,
  runToolContext,
} from "../rule-of-two.js";
import {
  TaskExecutionContext,
  runWithExecutionContext,
} from "../../inference/execution-context.js";
import { toolRegistry } from "../registry.js";
import {
  deleteScheduleTool,
  getScheduleTool,
  listSchedulesTool,
  runScheduleTool,
  scheduleTaskTool,
  updateScheduleTool,
} from "./schedule.js";
import { toMexTime } from "../../lib/timezone.js";
import {
  PASSWORD_WITHHELD_PLACEHOLDER,
  passwordFingerprint,
} from "../../lib/v8-4/password-gate.js";
import {
  _resetStoreWithhold,
  setStoreSeenCheck,
} from "../../lib/v8-4/store-withhold.js";

const CHAT_ORIGIN = { source: "operator" as const, threadId: "telegram:1" };

function submitted(taskId: string) {
  return {
    taskId,
    agentType: "fast",
    classification: { score: 1, reason: "", explicit: true },
  };
}

function seed(
  scheduleId: string,
  opts: { delivery?: "telegram" | "email" | "both"; emailTo?: string } = {},
): void {
  createSchedule({
    scheduleId,
    name: "Reporte Diario Pharma",
    description: "Busca noticias de pharma y cáncer.",
    cronExpr: "0 8 * * *",
    tools: ["web_search"],
    delivery: opts.delivery ?? "telegram",
    emailTo: opts.emailTo,
  });
}

/** Run the tool the way a chat task does: inside an operator run context. */
async function runInChat(args: Record<string, unknown>) {
  const raw = await enterRunToolContext(
    "chat-task",
    () => runScheduleTool.execute(args),
    CHAT_ORIGIN,
  );
  return JSON.parse(raw as string) as Record<string, unknown>;
}

let taskSeq = 0;
beforeEach(() => {
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  taskSeq = 0;
  mocks.stores.length = 0;
  mocks.submitTask.mockReset();
  mocks.submitTask.mockImplementation(async () => {
    mocks.stores.push(runToolContext.getStore());
    return submitted(`task-${++taskSeq}`);
  });
});
afterEach(() => {
  // Drain any run a test left pending so the module map starts clean.
  for (const id of ["s1", "s2"]) {
    const t = inFlightScheduleRun(id);
    if (t) handleScheduledTaskFailure(t, "test cleanup");
  }
  closeDatabase();
  vi.restoreAllMocks();
});

describe("run_schedule — definition", () => {
  it("is a confirmed, non-deferred write tool with one required schedule_id", () => {
    expect(runScheduleTool.name).toBe("run_schedule");
    expect(runScheduleTool.definition.function.name).toBe("run_schedule");
    expect(runScheduleTool.readOnlyHint).toBe(false);
    expect(runScheduleTool.destructiveHint).toBe(true);
    expect(runScheduleTool.idempotentHint).toBe(false);
    expect(runScheduleTool.openWorldHint).toBe(true);
    expect(runScheduleTool.requiresConfirmation).toBe(true);
    expect(runScheduleTool.deferred).toBeUndefined();
    expect(runScheduleTool.triggerPhrases).toContain(
      "ejecuta ahora el schedule",
    );
    const params = runScheduleTool.definition.function.parameters as {
      properties: Record<string, { type: string; description: string }>;
      required: string[];
    };
    expect(params.required).toEqual(["schedule_id"]);
    expect(params.properties.schedule_id.type).toBe("string");
    expect(params.properties.schedule_id.description).toMatch(/list_schedules/);
    const desc = runScheduleTool.definition.function.description;
    expect(desc).toContain("USE WHEN:");
    expect(desc).toContain("DO NOT USE WHEN:");
    expect(desc).toContain("schedule_task");
    // Truthful on the claude-sdk path, where no confirmation gate runs.
    expect(desc).not.toMatch(/needs the user's confirmation/i);
    expect(desc).toMatch(/does not re-send the last report/);
  });
});

describe("run_schedule — refusals", () => {
  it.each([
    [{}],
    [{ schedule_id: "" }],
    [{ schedule_id: "   " }],
    [{ schedule_id: 42 }],
  ])(
    "missing or empty schedule_id %j → {error}, nothing submitted",
    async (args) => {
      const out = await runInChat(args);
      expect(out.error).toMatch(/schedule_id/);
      expect(out.success).toBeUndefined();
      expect(mocks.submitTask).not.toHaveBeenCalled();
    },
  );

  it("unknown id → {error}, nothing submitted", async () => {
    const out = await runInChat({ schedule_id: "nope" });
    expect(out.error).toMatch(/No existe el schedule nope/);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("inactive schedule → {error} naming both resume paths, nothing submitted", async () => {
    seed("s1");
    getDatabase()
      .prepare("UPDATE scheduled_tasks SET active = 0 WHERE schedule_id = 's1'")
      .run();
    const out = await runInChat({ schedule_id: "s1" });
    expect(out.error).toMatch(/inactivo/);
    expect(out.error).toContain("/rituales reanuda Reporte Diario Pharma");
    expect(out.error).toContain("./mc-ctl schedule-resume s1");
    expect(mocks.submitTask).not.toHaveBeenCalled();
    expect(getSchedule("s1")!.last_run_at).toBeNull();
  });
});

describe("run_schedule — happy path", () => {
  it("submits the cron-shaped run and returns the spawned task id + delivery", async () => {
    seed("s1", { delivery: "email", emailTo: "ana@example.com" });
    const out = await runInChat({ schedule_id: " s1 " });
    expect(out).toMatchObject({
      success: true,
      schedule_id: "s1",
      task_id: "task-1",
      name: "Reporte Diario Pharma",
      delivery: "email",
      email_to: "ana@example.com",
    });
    expect(out.message).toMatch(/iniciada \(task task-1\)/);
    expect(out.message).toContain("email a ana@example.com");
    expect(out.error).toBeUndefined();

    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
    const sub = mocks.submitTask.mock.calls[0][0];
    expect(sub.title).toMatch(
      /^\[Scheduled\] Reporte Diario Pharma — \d{4}-\d{2}-\d{2}$/,
    );
    expect(sub.description).toContain("Busca noticias de pharma y cáncer.");
    expect(sub.description).toContain("gmail_send a ana@example.com");
    expect(sub.detectionText).toBe("Busca noticias de pharma y cáncer.");
    expect(sub.agentType).toBe("fast");
    expect(sub.interactive).toBe(false);
    expect(sub.tools).toEqual(["web_search", "gmail_send"]);
    expect(sub.tags).toEqual(["scheduled", "immediate", "schedule:s1"]);
    expect(sub.gatesSource).toBe("ritual");
    expect(getSchedule("s1")!.last_run_at).not.toBeNull();
    expect(inFlightScheduleRun("s1")).toBe("task-1");
  });

  it("telegram and both deliveries are described to the user", async () => {
    seed("s1");
    expect((await runInChat({ schedule_id: "s1" })).message).toMatch(
      /llegará por Telegram/,
    );
    seed("s2", { delivery: "both" });
    const both = await runInChat({ schedule_id: "s2" });
    expect(both.message).toContain(
      "Telegram y email a el destinatario por defecto",
    );
    expect(both.email_to).toBeNull();
  });
});

describe("run_schedule — callers (no loops from background runs)", () => {
  it("a background run (cron, ritual, a run it started) is refused, nothing submitted", async () => {
    seed("s1");
    const raw = await enterRunToolContext(
      "scheduled-task",
      () => runScheduleTool.execute({ schedule_id: "s1" }),
      BACKGROUND_ORIGIN,
    );
    const out = JSON.parse(raw as string) as Record<string, unknown>;
    expect(out.error).toMatch(/solo está disponible en una conversación/);
    expect(out.success).toBeUndefined();
    expect(mocks.submitTask).not.toHaveBeenCalled();
    expect(getSchedule("s1")!.last_run_at).toBeNull();
  });

  it("a run with no explicit origin and no parent reads as background → refused", async () => {
    seed("s1");
    const raw = await enterRunToolContext("api-task", () =>
      runScheduleTool.execute({ schedule_id: "s1" }),
    );
    expect(JSON.parse(raw as string).error).toMatch(/segundo plano/);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("an operator chat run starts it", async () => {
    seed("s1");
    expect((await runInChat({ schedule_id: "s1" })).task_id).toBe("task-1");
  });

  it("no run context (the router's confirmed call) starts it", async () => {
    seed("s1");
    const out = JSON.parse(
      (await runScheduleTool.execute({ schedule_id: "s1" })) as string,
    ) as Record<string, unknown>;
    expect(out.success).toBe(true);
    expect(out.task_id).toBe("task-1");
  });
});

describe("run_schedule — run context (item 4)", () => {
  it("submits OUTSIDE the chat run's context — a root task like the cron's", async () => {
    seed("s1");
    await runInChat({ schedule_id: "s1" });
    expect(mocks.stores).toEqual([undefined]);
  });

  it("schedule_task's immediate run is submitted outside the chat context too", async () => {
    const raw = await enterRunToolContext(
      "chat-task",
      () =>
        scheduleTaskTool.execute({
          name: "Nuevo",
          description: "x",
          cron: "0 9 * * *",
          tools: [],
          delivery: "telegram",
        }),
      CHAT_ORIGIN,
    );
    expect(JSON.parse(raw as string).success).toBe(true);
    await vi.waitFor(() => expect(mocks.submitTask).toHaveBeenCalledTimes(1));
    expect(mocks.stores).toEqual([undefined]);
  });
});

describe("run_schedule — in-flight guard", () => {
  it("refuses a second run while the first is pending; released after its result", async () => {
    seed("s1");
    expect((await runInChat({ schedule_id: "s1" })).task_id).toBe("task-1");
    const second = await runInChat({ schedule_id: "s1" });
    expect(second.error).toMatch(/en curso \(task task-1\)/);
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);

    handleScheduledTaskResult("task-1", "reporte", "completed", []);
    const third = await runInChat({ schedule_id: "s1" });
    expect(third.task_id).toBe("task-2");
  });

  it("released after the run fails", async () => {
    seed("s1");
    await runInChat({ schedule_id: "s1" });
    handleScheduledTaskFailure("task-1", "boom");
    expect((await runInChat({ schedule_id: "s1" })).task_id).toBe("task-2");
  });

  it("refuses while the first submission is still being set up", async () => {
    seed("s1");
    let release!: () => void;
    mocks.submitTask.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(submitted("task-slow"));
        }),
    );
    const first = runInChat({ schedule_id: "s1" });
    await vi.waitFor(() => expect(mocks.submitTask).toHaveBeenCalledTimes(1));
    const second = await runInChat({ schedule_id: "s1" });
    expect(second.error).toMatch(/en curso/);
    release();
    expect((await first).task_id).toBe("task-slow");
    expect(mocks.submitTask).toHaveBeenCalledTimes(1);
  });

  it("a rejected submission is logged, returned as {error}, and releases the guard", async () => {
    seed("s1");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.submitTask.mockRejectedValueOnce(new Error("db locked"));
    const out = await runInChat({ schedule_id: "s1" });
    expect(out.error).toBe(
      "No pude iniciar «Reporte Diario Pharma»: db locked",
    );
    expect(out.success).toBeUndefined();
    expect(err).toHaveBeenCalledWith(
      expect.stringMatching(/^\[run_schedule\] Failed to start .*db locked/),
    );
    expect(inFlightScheduleRun("s1")).toBeNull();
    expect((await runInChat({ schedule_id: "s1" })).task_id).toBe("task-1");
  });
});

// Whole-text pins: this description is what the model reads when it chooses
// a tool. No handler is called.
describe("delete_schedule — description text", () => {
  it("the whole description, with its not-for block", () => {
    expect(deleteScheduleTool.definition.function.description).toBe(`Delete a recurring scheduled task by its schedule_id. Use list_schedules when it is among your tools to look up the IDs.

DO NOT USE WHEN:
- The user wants to pause a schedule or stop it for a while: this tool deletes the schedule for good, with no undo; the /rituales pausa command pauses it and keeps it resumable.
- The routine is a built-in ritual: this tool deletes only stored schedules and returns "not found" for any other id.
- A run of the schedule has already started and the user wants it stopped: deleting the schedule does not cancel a run in progress.
- The user wants to change a schedule (its text, cron, tools or delivery): use update_schedule when it is among your tools; it edits the schedule in place.`);
  });

  // The deferred catalog shows the first 120 characters of the whole text:
  // they are exactly the two opening sentences, with no line break.
  it("the catalog cut (first 120 characters) is exactly the two opening sentences", () => {
    expect(deleteScheduleTool.definition.function.description.slice(0, 120)).toBe(
      "Delete a recurring scheduled task by its schedule_id. Use list_schedules when it is among your tools to look up the IDs.",
    );
  });
});

describe("delete_schedule — a schedule with a declared check", () => {
  /** A schedule whose one check passes the store's own validation. */
  function seedWithCheck(): void {
    createSchedule({
      scheduleId: "s1",
      name: "Reporte Pharma",
      description: "Busca noticias de pharma.",
      cronExpr: "0 8 * * *",
      tools: ["web_search"],
      delivery: "telegram",
      gates: [{ criterion: "El reporte se guardó" }],
    });
  }

  /** A schedule holding this raw `gates` value. */
  function seedWithStored(gates: string | null): void {
    seedSteps("s1");
    getDatabase()
      .prepare("UPDATE scheduled_tasks SET gates = ? WHERE schedule_id = 's1'")
      .run(gates);
  }

  async function deleteInChat(scheduleId: string) {
    const raw = await enterRunToolContext(
      "chat-task",
      () => deleteScheduleTool.execute({ schedule_id: scheduleId }),
      CHAT_ORIGIN,
    );
    return JSON.parse(raw as string) as Record<string, unknown>;
  }

  it("a valid one-check list → {error} naming the schedule and update_schedule, row untouched", async () => {
    seedWithCheck();
    const before = row("s1");
    expect(JSON.parse(before.gates as string)).toHaveLength(1);
    const out = await deleteInChat("s1");
    expect(out.error).toContain("«Reporte Pharma»");
    expect(out.error).toContain("update_schedule");
    expect(out.success).toBeUndefined();
    expect(row("s1")).toEqual(before);
  });

  it("a background run is refused too, row untouched", async () => {
    seedWithCheck();
    const before = row("s1");
    const raw = await enterRunToolContext(
      "scheduled-task",
      () => deleteScheduleTool.execute({ schedule_id: "s1" }),
      BACKGROUND_ORIGIN,
    );
    expect(JSON.parse(raw as string).error).toMatch(/comprobación declarada/);
    expect(row("s1")).toEqual(before);
  });

  it("a stored value that cannot be parsed → {error}, row untouched", async () => {
    seedWithStored("not json");
    const before = row("s1");
    expect((await deleteInChat("s1")).error).toMatch(/comprobación declarada/);
    expect(row("s1")).toEqual(before);
  });

  it.each([[null], ["[]"], ["  "]])(
    "gates %j declares no check → deleted",
    async (gates) => {
      seedWithStored(gates);
      expect(await deleteInChat("s1")).toEqual({
        success: true,
        message: "Schedule s1 deleted.",
      });
      expect(row("s1")).toBeUndefined();
    },
  );

  it("unknown id → the not-found {error}", async () => {
    expect(await deleteInChat("nope")).toEqual({
      error: "Schedule nope not found.",
    });
  });

  it("the refusal carries the schedule id in the operator's command line", async () => {
    seedWithCheck();
    expect((await deleteInChat("s1")).error).toContain(
      "./mc-ctl schedule-delete s1",
    );
  });

  it("called with no run context (the confirmed card) → {error}, row untouched", async () => {
    seedWithCheck();
    const before = row("s1");
    const out = JSON.parse(
      (await deleteScheduleTool.execute({ schedule_id: "s1" })) as string,
    ) as Record<string, unknown>;
    expect(out.error).toMatch(/comprobación declarada/);
    expect(row("s1")).toEqual(before);
  });

  it("a paused schedule with a check → {error}, row untouched", async () => {
    seedWithCheck();
    const { gates } = row("s1");
    getDatabase()
      .prepare("UPDATE scheduled_tasks SET active = 0 WHERE schedule_id = 's1'")
      .run();
    expect((await deleteInChat("s1")).error).toMatch(/comprobación declarada/);
    expect(row("s1")).toMatchObject({ gates, active: 0 });
  });

  it("the refusal names the pause command with the schedule's name", async () => {
    seedWithCheck();
    expect((await deleteInChat("s1")).error).toContain(
      "/rituales pausa Reporte Pharma",
    );
  });
});

describe("delete_schedule — callers (a background run removes only its own schedule)", () => {
  const OWN_ONLY = /solo puede borrar el schedule al que pertenece/;

  /** Delete inside a run of the given origin, with no execution context. */
  async function deleteAs(
    scheduleId: string,
    origin: typeof BACKGROUND_ORIGIN | typeof CHAT_ORIGIN,
  ) {
    const raw = await enterRunToolContext(
      "some-task",
      () => deleteScheduleTool.execute({ schedule_id: scheduleId }),
      origin,
    );
    return JSON.parse(raw as string) as Record<string, unknown>;
  }

  /** The same, inside an execution context that came from `originScheduleId`. */
  function deleteFrom(
    originScheduleId: string | undefined,
    scheduleId: string,
    origin: typeof BACKGROUND_ORIGIN | typeof CHAT_ORIGIN = BACKGROUND_ORIGIN,
  ) {
    return runWithExecutionContext(
      new TaskExecutionContext("some-task", origin === CHAT_ORIGIN, {
        originScheduleId,
      }),
      () => deleteAs(scheduleId, origin),
    );
  }

  it("a background run removes the schedule it came from", async () => {
    seedSteps("s1");
    expect(await deleteFrom("s1", "s1")).toEqual({
      success: true,
      message: "Schedule s1 deleted.",
    });
    expect(row("s1")).toBeUndefined();
  });

  it("a background run is refused another schedule, both rows untouched, its id not repeated", async () => {
    seedSteps("s1");
    seedSteps("s2");
    const before = [row("s1"), row("s2")];
    const out = await deleteFrom("s1", "s2");
    expect(out.error).toMatch(OWN_ONLY);
    expect(out.error).not.toContain("s2");
    expect(out.success).toBeUndefined();
    expect([row("s1"), row("s2")]).toEqual(before);
  });

  it.each([
    ["s1", "s10"],
    ["s10", "s1"],
  ])(
    "a background run from %s is refused %s: the ids must be equal, both rows untouched",
    async (own, other) => {
      seedSteps(own);
      seedSteps(other);
      const before = [row(own), row(other)];
      expect((await deleteFrom(own, other)).error).toMatch(OWN_ONLY);
      expect([row(own), row(other)]).toEqual(before);
    },
  );

  it("a background run whose context has no origin schedule is refused, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    expect((await deleteFrom(undefined, "s1")).error).toMatch(OWN_ONLY);
    expect(row("s1")).toEqual(before);
  });

  it("a background run with no execution context is refused, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    expect((await deleteAs("s1", BACKGROUND_ORIGIN)).error).toMatch(OWN_ONLY);
    expect(row("s1")).toEqual(before);
  });

  it("a background run's own schedule with a declared check keeps that refusal, row untouched", async () => {
    seedSteps("s1");
    getDatabase()
      .prepare("UPDATE scheduled_tasks SET gates = ? WHERE schedule_id = 's1'")
      .run(JSON.stringify([{ id: "G1" }]));
    const before = row("s1");
    expect((await deleteFrom("s1", "s1")).error).toMatch(
      /comprobación declarada/,
    );
    expect(row("s1")).toEqual(before);
  });

  it("a conversation run removes a schedule other than its context's origin", async () => {
    seedSteps("s1");
    seedSteps("s2");
    expect((await deleteFrom("s1", "s2", CHAT_ORIGIN)).success).toBe(true);
    expect(row("s2")).toBeUndefined();
    expect(row("s1")).toBeDefined();
  });

  it("no run context (the confirmed card) removes a schedule without a declared check", async () => {
    seedSteps("s1");
    const out = JSON.parse(
      (await deleteScheduleTool.execute({ schedule_id: "s1" })) as string,
    ) as Record<string, unknown>;
    expect(out.success).toBe(true);
    expect(row("s1")).toBeUndefined();
  });
});

// Description pins: each tool's whole description text as registered, and the exact text of the parameters pinned below.
describe("tool description texts", () => {
  it("schedule_task: the whole description", () => {
    expect(scheduleTaskTool.definition.function.description).toBe(`Create a recurring scheduled task that runs automatically on a cron schedule.

DO NOT USE WHEN: the user wants a calendar appointment or an entry on their agenda (a schedule runs Jarvis tasks; it is not a calendar event).
Use this when the user asks for recurring reports, daily summaries, periodic checks, or any task that should repeat on a schedule.

The task will be executed autonomously — you write the task description (what to do), specify the tools needed, and choose the delivery method (telegram, email, or both).

Examples:
- "Send me a daily AI news report at 8am" → cron "0 8 * * *", tools: ["web_search", "gmail_send"], delivery: "email", email_to: the address the user gives
- "Every Monday remind me of my weekly goals" → cron "0 9 * * 1", tools: ["jarvis_file_read"], delivery: "telegram"
- "Check my overdue tasks twice a day" → cron "0 9,18 * * *", tools: ["jarvis_file_read"], delivery: "telegram"

Cron format: minute hour day-of-month month day-of-week
- "0 8 * * *" = every day at 8:00 AM
- "0 8 * * 1-5" = weekdays at 8:00 AM
- "0 9,18 * * *" = twice daily at 9:00 AM and 6:00 PM
- "30 7 * * 1" = every Monday at 7:30 AM

All times are in the user's timezone (Mexico City).

DO NOT schedule tasks that send emails or modify data without explicit user request.
Scheduled tasks run AUTONOMOUSLY — only schedule read/report tasks unless the user specifically asks for write actions.

AFTER CREATING: Report the schedule name, cron in human-readable form, and delivery method.`);
  });

  it("schedule_task: the email_to parameter text", () => {
    const params = scheduleTaskTool.definition.function.parameters as { properties: Record<string, { description: string }> };
    expect(params.properties.email_to.description).toBe("Email recipient (required if delivery is 'email' or 'both').");
  });
  it("list_schedules: the whole description", () => {
    expect(listSchedulesTool.definition.function.description).toBe(`List all active recurring scheduled tasks (reports, monitors, syncs). Shows: name, cron schedule, delivery method, and last run time.

DO NOT USE WHEN:
- The user asks about their agenda, meetings or events → use calendar_list when it is among your tools.

USE WHEN:
- User asks "qué tareas tengo programadas", "mis schedules", "tareas recurrentes"
- User wants to verify a report is scheduled
- Before creating/deleting a schedule — check what already exists

RELATED: schedule_task (create), run_schedule (run now), delete_schedule (remove)
RELATED: get_schedule (one schedule in full, with its task text), update_schedule (edit a schedule)`);
  });
  it("run_schedule: the whole description", () => {
    expect(runScheduleTool.definition.function.description).toBe(`Run an EXISTING recurring schedule now, on demand, outside its cron time. It is the same run the cron starts (same prompt, tools, gates and delivery: Telegram, email or both), marked as a manual run. It starts in the background and this tool returns at once; the report arrives later through the schedule's own delivery, not in this reply.

USE WHEN:
- "ejecuta ahora el schedule X", "corre el reporte ahora", "lanza la rutina de X", "run the daily report now"
- The user wants one extra run of a schedule that already exists

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The schedule does not exist yet → schedule_task (it also runs once on creation)
- The user only wants to see the schedules or their last run → list_schedules
- The user wants to delete a schedule → delete_schedule

Get schedule_id from list_schedules first. If the request does not make clear WHICH schedule, ask the user before calling: the run delivers, possibly an email to a third party. Refused when the id is unknown, the schedule is inactive (paused), a run of it is still in progress (no duplicate deliveries), or the caller is a background task (only a conversation with the user can start a run).

It is an extra run, not a re-send: it leaves out items already sent in earlier runs, and the items it sends count as sent for the next run. It does not re-send the last report.

AFTER STARTING: tell the user the run started and where the result will arrive (delivery, email_to).`);
  });
  it("get_schedule: the whole description", () => {
    expect(getScheduleTool.definition.function.description).toBe(`Show ONE stored recurring schedule in full: its whole task text (the prompt every run receives), cron, tools, delivery, email recipient and subject, whether it is active or paused, last run, creation time and how many acceptance gates it has.

USE WHEN:
- The user wants to see what a schedule does or says: "qué dice la rutina X", "muéstrame el prompt del reporte", "show me that schedule"
- Before update_schedule: to copy the exact passage to replace

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The user wants all the schedules at once → list_schedules
- The user wants to change the schedule → update_schedule
- The user wants a run now → run_schedule

Get schedule_id from list_schedules first.`);
  });
  it("update_schedule: the whole description", () => {
    expect(updateScheduleTool.definition.function.description).toBe(`Edit an EXISTING recurring schedule in place: its task text (the prompt every run receives), name, cron, tools, delivery, email recipient or email subject. Fields left out keep their value. For the text send EITHER description (the whole new text) OR replace_text + with_text (one exact passage of the stored text and what replaces it).

USE WHEN:
- "corrige el paso 2 de la rutina X", "cambia el prompt del reporte", "muévelo a las 9", "change the schedule's recipient"

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The schedule does not exist yet → schedule_task
- The user only wants to read the schedule → get_schedule
- The user wants to delete the schedule → delete_schedule

Get schedule_id from list_schedules and the stored text from get_schedule first, and copy the passage exactly. A paused schedule can be edited and stays paused. Refused when the id is unknown, no field to change is sent, the passage occurs 0 times or more than once, the cron does not have 5 fields, email delivery would have no recipient, or the caller is a background task.

The change applies from the next run. This tool does not start a run and does not touch a run in progress; for an immediate run use run_schedule after the edit.

AFTER EDITING: tell the user which fields changed.`);
  });
});

// ---------------------------------------------------------------------------
// get_schedule / update_schedule (SCH1, 2026-12-21)
// ---------------------------------------------------------------------------

const STEPS =
  "Paso 1: busca noticias de pharma. Paso 2: resume en 5 puntos. Paso 3: envía el resumen.";

function seedSteps(
  scheduleId: string,
  opts: { delivery?: "telegram" | "email" | "both"; emailTo?: string; description?: string } = {},
): void {
  createSchedule({
    scheduleId,
    name: "Reporte Pharma",
    description: opts.description ?? STEPS,
    cronExpr: "0 8 * * *",
    tools: ["web_search", "web_read"],
    delivery: opts.delivery ?? "telegram",
    emailTo: opts.emailTo,
    emailSubject: "Pharma hoy",
  });
}

function row(scheduleId: string): Record<string, unknown> {
  return getDatabase()
    .prepare("SELECT * FROM scheduled_tasks WHERE schedule_id = ?")
    .get(scheduleId) as Record<string, unknown>;
}

/** Run update_schedule the way a chat task does: inside an operator run context. */
async function updateInChat(args: Record<string, unknown>) {
  const raw = await enterRunToolContext(
    "chat-task",
    () => updateScheduleTool.execute(args),
    CHAT_ORIGIN,
  );
  return JSON.parse(raw as string) as Record<string, unknown>;
}

describe("get_schedule / update_schedule — definitions (k)", () => {
  it("update_schedule is a confirmed, non-deferred write tool; get_schedule is a read-only, unconfirmed, non-deferred tool", () => {
    expect(updateScheduleTool.name).toBe("update_schedule");
    expect(updateScheduleTool.definition.function.name).toBe("update_schedule");
    expect(updateScheduleTool.readOnlyHint).toBe(false);
    expect(updateScheduleTool.destructiveHint).toBe(true);
    expect(updateScheduleTool.idempotentHint).toBe(false);
    expect(updateScheduleTool.openWorldHint).toBe(true);
    expect(updateScheduleTool.requiresConfirmation).toBe(true);
    expect(updateScheduleTool.deferred).toBeUndefined();
    const up = updateScheduleTool.definition.function.parameters as {
      properties: Record<string, { type: string; description: string; enum?: string[] }>;
      required: string[];
    };
    expect(up.required).toEqual(["schedule_id"]);
    expect(Object.keys(up.properties)).toEqual([
      "schedule_id", "name", "description", "replace_text", "with_text",
      "cron", "tools", "delivery", "email_to", "email_subject",
    ]);
    for (const p of Object.values(up.properties)) expect(p.description.length).toBeGreaterThan(0);
    expect(up.properties.delivery.enum).toEqual(["telegram", "email", "both"]);

    expect(getScheduleTool.name).toBe("get_schedule");
    expect(getScheduleTool.definition.function.name).toBe("get_schedule");
    expect(getScheduleTool.readOnlyHint).toBe(true);
    expect(getScheduleTool.destructiveHint).toBe(false);
    expect(getScheduleTool.idempotentHint).toBe(true);
    expect(getScheduleTool.openWorldHint).toBe(true);
    expect(getScheduleTool.requiresConfirmation).toBeUndefined();
    expect(getScheduleTool.deferred).toBeUndefined();
    const gp = getScheduleTool.definition.function.parameters as {
      properties: Record<string, { description: string }>;
      required: string[];
    };
    expect(gp.required).toEqual(["schedule_id"]);
    expect(gp.properties.schedule_id.description).toMatch(/list_schedules/);
  });
});

describe("get_schedule (a)", () => {
  it("returns the row in full: the whole stored text, tools as an array, gates as a count", async () => {
    const long = `${"Paso detallado. ".repeat(200)}FIN`;
    seedSteps("s1", { delivery: "email", emailTo: "ana@example.com", description: long });
    getDatabase()
      .prepare("UPDATE scheduled_tasks SET gates = ?, last_run_at = '2026-12-01 14:00:00' WHERE schedule_id = 's1'")
      .run(JSON.stringify([{ id: "G1" }, { id: "G2" }]));
    const out = JSON.parse((await getScheduleTool.execute({ schedule_id: " s1 " })) as string);
    const r = getSchedule("s1")!;
    expect(out).toEqual({
      schedule_id: "s1",
      name: "Reporte Pharma",
      description: long,
      cron: "0 8 * * *",
      tools: ["web_search", "web_read"],
      delivery: "email",
      email_to: "ana@example.com",
      email_subject: "Pharma hoy",
      active: true,
      last_run_at: toMexTime("2026-12-01 14:00:00"),
      created_at: toMexTime(r.created_at),
      gates: 2,
    });
    expect(out.description.length).toBeGreaterThan(3000);
  });

  it("no gates → 0; a background run may read it", async () => {
    seedSteps("s1");
    const raw = await enterRunToolContext(
      "scheduled-task",
      () => getScheduleTool.execute({ schedule_id: "s1" }),
      BACKGROUND_ORIGIN,
    );
    const out = JSON.parse(raw as string);
    expect(out.gates).toBe(0);
    expect(out.description).toBe(STEPS);
  });

  it.each([[{}], [{ schedule_id: "" }], [{ schedule_id: "  " }], [{ schedule_id: 7 }]])(
    "missing or empty schedule_id %j → {error}",
    async (args) => {
      const out = JSON.parse((await getScheduleTool.execute(args)) as string);
      expect(out.error).toMatch(/Falta schedule_id/);
    },
  );

  it("unknown id → {error}", async () => {
    const out = JSON.parse((await getScheduleTool.execute({ schedule_id: "nope" })) as string);
    expect(out.error).toMatch(/No existe el schedule nope/);
  });
});

describe("update_schedule — passage replacement (b, c)", () => {
  it("changes only that passage; every other column is equal; no run is started", async () => {
    seedSteps("s1");
    const before = row("s1");
    const out = await updateInChat({
      schedule_id: "s1",
      replace_text: "resume en 5 puntos",
      with_text: "resume en 3 puntos con fuentes",
    });
    expect(out).toMatchObject({
      success: true,
      schedule_id: "s1",
      name: "Reporte Pharma",
      changed: ["description"],
      previous: { description: { old_passage: "resume en 5 puntos" } },
    });
    expect(out.message).toMatch(/próxima ejecución/);
    expect(out.message).toMatch(/run_schedule/);
    const after = row("s1");
    expect(after.description).toBe(
      "Paso 1: busca noticias de pharma. Paso 2: resume en 3 puntos con fuentes. Paso 3: envía el resumen.",
    );
    expect({ ...after, description: before.description }).toEqual(before);
    expect(mocks.submitTask).not.toHaveBeenCalled();
  });

  it("with two stored schedules, editing one leaves the other row identical", async () => {
    seedSteps("s1");
    seedSteps("s2");
    const other = row("s2");
    expect((await updateInChat({ schedule_id: "s1", description: "Texto nuevo." })).success).toBe(true);
    expect(row("s1").description).toBe("Texto nuevo.");
    expect(row("s2")).toEqual(other);
  });

  it("$& and $1 in with_text are stored literally", async () => {
    seedSteps("s1");
    await updateInChat({ schedule_id: "s1", replace_text: "resume en 5 puntos", with_text: "cobra $& y $1" });
    expect(row("s1").description).toBe(
      "Paso 1: busca noticias de pharma. Paso 2: cobra $& y $1. Paso 3: envía el resumen.",
    );
  });

  it("a passage that overlaps itself counts as more than one hit → {error}, row untouched", async () => {
    seedSteps("s1", { description: "clave aaa fin" });
    const before = row("s1");
    const out = await updateInChat({ schedule_id: "s1", replace_text: "aa", with_text: "b" });
    expect(out.error).toMatch(/más de una vez/);
    expect(row("s1")).toEqual(before);
  });

  it("the result never echoes the new passage: only old_passage, and no raw value the store rule withheld", async () => {
    const pw = "FakeTestPassWordXYZ2345";
    seedSteps("s1");
    setStoreSeenCheck({ size: () => 1, has: (f) => f === passwordFingerprint(pw) });
    try {
      const out = await updateInChat({ schedule_id: "s1", replace_text: "resume en 5 puntos", with_text: `usa ${pw}` });
      expect(out.previous).toEqual({ description: { old_passage: "resume en 5 puntos" } });
      expect(JSON.stringify(out)).not.toContain(pw);
    } finally {
      _resetStoreWithhold();
    }
  });

  it("an empty with_text removes the passage", async () => {
    seedSteps("s1");
    await updateInChat({ schedule_id: "s1", replace_text: " Paso 3: envía el resumen.", with_text: "" });
    expect(row("s1").description).toBe(
      "Paso 1: busca noticias de pharma. Paso 2: resume en 5 puntos.",
    );
  });

  it("a passage found 0 times → {error} pointing to get_schedule, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    const out = await updateInChat({ schedule_id: "s1", replace_text: "resume en 7 puntos", with_text: "x" });
    expect(out.error).toMatch(/no aparece/);
    expect(out.error).toMatch(/get_schedule/);
    expect(out.success).toBeUndefined();
    expect(row("s1")).toEqual(before);
  });

  it("a passage found twice → {error} asking for a longer passage, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    const out = await updateInChat({ schedule_id: "s1", replace_text: "Paso", with_text: "Etapa" });
    expect(out.error).toMatch(/más de una vez/);
    expect(out.error).toMatch(/pasaje más largo/);
    expect(row("s1")).toEqual(before);
  });

  it("replace_text without with_text, or the reverse → {error}, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    for (const args of [
      { schedule_id: "s1", replace_text: "Paso 1" },
      { schedule_id: "s1", with_text: "Etapa 1" },
    ]) {
      expect((await updateInChat(args)).error).toMatch(/van juntos/);
    }
    expect(row("s1")).toEqual(before);
  });

  it("a replacement that leaves the text empty → {error}, row untouched", async () => {
    seedSteps("s1", { description: "solo esto" });
    const before = row("s1");
    const out = await updateInChat({ schedule_id: "s1", replace_text: "solo esto", with_text: "  " });
    expect(out.error).toMatch(/quedaría vacío/);
    expect(row("s1")).toEqual(before);
  });
});

describe("update_schedule — whole text, cron, delivery (d, e, f)", () => {
  it("description replaces the whole text; previous holds the old text", async () => {
    seedSteps("s1");
    const out = await updateInChat({ schedule_id: "s1", description: "Texto nuevo completo." });
    expect(out.changed).toEqual(["description"]);
    expect(out.previous).toEqual({ description: STEPS });
    expect(row("s1").description).toBe("Texto nuevo completo.");
  });

  it("description together with replace_text → {error}, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    const out = await updateInChat({
      schedule_id: "s1",
      description: "Nuevo",
      replace_text: "Paso 1",
      with_text: "Etapa 1",
    });
    expect(out.error).toMatch(/no ambos/);
    expect(row("s1")).toEqual(before);
  });

  it("an empty name or an empty whole text → {error}, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    expect((await updateInChat({ schedule_id: "s1", name: "  " })).error).toMatch(/name debe ser un texto no vacío/);
    expect((await updateInChat({ schedule_id: "s1", description: "" })).error).toMatch(/description debe ser un texto no vacío/);
    expect(row("s1")).toEqual(before);
  });

  it("a cron without 5 fields → {error}, row untouched; a valid cron is stored", async () => {
    seedSteps("s1");
    const before = row("s1");
    for (const cron of ["0 8 * *", "0 8 * * * *", ""]) {
      expect((await updateInChat({ schedule_id: "s1", cron })).error).toBeTruthy();
    }
    expect(row("s1")).toEqual(before);
    const out = await updateInChat({ schedule_id: "s1", cron: " 30 7 * * 1 " });
    expect(out.previous).toEqual({ cron: "0 8 * * *" });
    expect(row("s1").cron_expr).toBe("30 7 * * 1");
  });

  it("delivery email with no recipient anywhere → {error}, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    for (const delivery of ["email", "both"]) {
      const out = await updateInChat({ schedule_id: "s1", delivery });
      expect(out.error).toMatch(/necesita un destinatario/);
    }
    expect(row("s1")).toEqual(before);
  });

  it("a text-only edit of a stored email schedule with no recipient → {error}, row untouched", async () => {
    seedSteps("s1", { delivery: "email" });
    const before = row("s1");
    const out = await updateInChat({ schedule_id: "s1", description: "Texto nuevo." });
    expect(out.error).toMatch(/necesita un destinatario/);
    expect(row("s1")).toEqual(before);
  });

  it("delivery email with the row's own recipient → stored; with email_to in the same call → stored", async () => {
    seedSteps("s1", { emailTo: "ana@example.com" });
    const out = await updateInChat({ schedule_id: "s1", delivery: "email" });
    expect(out.success).toBe(true);
    expect(row("s1")).toMatchObject({ delivery: "email", email_to: "ana@example.com" });
    seedSteps("s2");
    await updateInChat({ schedule_id: "s2", delivery: "both", email_to: " beto@example.com " });
    expect(row("s2")).toMatchObject({ delivery: "both", email_to: "beto@example.com" });
  });

  it("a delivery outside the three → {error}", async () => {
    seedSteps("s1");
    expect((await updateInChat({ schedule_id: "s1", delivery: "sms" })).error).toMatch(/delivery debe ser/);
  });
});

describe("update_schedule — callers (g)", () => {
  it("a background run is refused, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    const raw = await enterRunToolContext(
      "scheduled-task",
      () => updateScheduleTool.execute({ schedule_id: "s1", name: "Otro" }),
      BACKGROUND_ORIGIN,
    );
    expect(JSON.parse(raw as string).error).toMatch(/solo está disponible en una conversación/);
    const noOrigin = await enterRunToolContext("api-task", () =>
      updateScheduleTool.execute({ schedule_id: "s1", name: "Otro" }),
    );
    expect(JSON.parse(noOrigin as string).error).toMatch(/segundo plano/);
    expect(row("s1")).toEqual(before);
  });

  it("an operator chat run and no run context (the router's confirmed call) both edit", async () => {
    seedSteps("s1");
    expect((await updateInChat({ schedule_id: "s1", name: "Uno" })).success).toBe(true);
    expect(row("s1").name).toBe("Uno");
    const out = JSON.parse(
      (await updateScheduleTool.execute({ schedule_id: "s1", name: "Dos" })) as string,
    );
    expect(out.success).toBe(true);
    expect(row("s1").name).toBe("Dos");
  });

  it("unknown or empty id → {error}", async () => {
    expect((await updateInChat({ schedule_id: "nope", name: "x" })).error).toMatch(/No existe el schedule nope/);
    expect((await updateInChat({ name: "x" })).error).toMatch(/Falta schedule_id/);
  });
});

describe("update_schedule — field checks (h)", () => {
  it("no change field → {error}", async () => {
    seedSteps("s1");
    const before = row("s1");
    const out = await updateInChat({ schedule_id: "s1" });
    expect(out.error).toMatch(/ningún cambio/);
    expect(row("s1")).toEqual(before);
  });

  it.each([["web_search"], [[1]], [[""]], [["web_search", "  "]], [{ a: 1 }]])(
    "tools %j is not an array of non-empty strings → {error}, row untouched",
    async (tools) => {
      seedSteps("s1");
      const before = row("s1");
      expect((await updateInChat({ schedule_id: "s1", tools })).error).toMatch(/tools debe ser una lista/);
      expect(row("s1")).toEqual(before);
    },
  );

  it("tools as an array of names is stored; previous holds the old list", async () => {
    toolRegistry.register({ ...getScheduleTool, name: "jarvis_file_read" });
    seedSteps("s1");
    const out = await updateInChat({ schedule_id: "s1", tools: ["jarvis_file_read"] });
    expect(out.previous).toEqual({ tools: ["web_search", "web_read"] });
    expect(JSON.parse(row("s1").tools as string)).toEqual(["jarvis_file_read"]);
  });
});

describe("update_schedule — a store write that fails", () => {
  it("the handler returns {error} with the store's message instead of throwing; nothing is reported as changed, row untouched", async () => {
    seedSteps("s1");
    const before = row("s1");
    getDatabase().exec(
      "CREATE TRIGGER refuse_update BEFORE UPDATE ON scheduled_tasks BEGIN SELECT RAISE(ABORT, 'store is read-only'); END",
    );
    const out = await updateInChat({ schedule_id: "s1", name: "Otro" });
    expect(out).toEqual({
      error: "No pude editar «Reporte Pharma»: store is read-only",
    });
    expect(row("s1")).toEqual(before);
  });
});

describe("update_schedule — store rule (i)", () => {
  afterEach(() => _resetStoreWithhold());
  it("name, description and email subject hold the placeholder after an edit", async () => {
    const pw = "FakeTestPassWordXYZ2345";
    const fp = passwordFingerprint(pw);
    seedSteps("s1");
    setStoreSeenCheck({ size: () => 1, has: (f) => f === fp });
    const out = await updateInChat({
      schedule_id: "s1",
      name: `Revisar ${pw}`,
      description: `entra con la contraseña ${pw}`,
      email_subject: `Acceso ${pw}`,
    });
    expect(out.name).toBe(`Revisar ${PASSWORD_WITHHELD_PLACEHOLDER}`);
    expect(row("s1")).toMatchObject({
      name: `Revisar ${PASSWORD_WITHHELD_PLACEHOLDER}`,
      description: `entra con la contraseña ${PASSWORD_WITHHELD_PLACEHOLDER}`,
      email_subject: `Acceso ${PASSWORD_WITHHELD_PLACEHOLDER}`,
    });
  });

  it("a passage replacement passes the store rule too", async () => {
    const pw = "FakeTestPassWordXYZ2345";
    seedSteps("s1");
    setStoreSeenCheck({ size: () => 1, has: (f) => f === passwordFingerprint(pw) });
    await updateInChat({ schedule_id: "s1", replace_text: "resume en 5 puntos", with_text: `usa ${pw}` });
    expect(row("s1").description).toBe(
      `Paso 1: busca noticias de pharma. Paso 2: usa ${PASSWORD_WITHHELD_PLACEHOLDER}. Paso 3: envía el resumen.`,
    );
  });
});

describe("update_schedule — untouched columns (j)", () => {
  it("gates, active (a paused row stays paused), last run, created and project are equal before and after", async () => {
    toolRegistry.register({ ...getScheduleTool, name: "web_search" });
    seedSteps("s1", { emailTo: "ana@example.com" });
    getDatabase()
      .prepare(
        "UPDATE scheduled_tasks SET gates = ?, active = 0, last_run_at = '2026-12-01 14:00:00', project_slug = 'pharma' WHERE schedule_id = 's1'",
      )
      .run(JSON.stringify([{ id: "G1" }]));
    const before = row("s1");
    const out = await updateInChat({
      schedule_id: "s1",
      name: "Nuevo nombre",
      description: "Nuevo texto",
      cron: "0 9 * * 1-5",
      tools: ["web_search"],
      delivery: "both",
      email_to: "beto@example.com",
      email_subject: "Nuevo asunto",
    });
    expect(out.changed).toEqual([
      "name", "description", "cron", "tools", "delivery", "email_to", "email_subject",
    ]);
    expect(out.previous).toEqual({
      name: "Reporte Pharma",
      description: STEPS,
      cron: "0 8 * * *",
      tools: ["web_search", "web_read"],
      delivery: "telegram",
      email_to: "ana@example.com",
      email_subject: "Pharma hoy",
    });
    const after = row("s1");
    for (const col of ["id", "schedule_id", "gates", "active", "last_run_at", "created_at", "project_slug"]) {
      expect(after[col], col).toEqual(before[col]);
    }
    expect(after).toMatchObject({
      name: "Nuevo nombre",
      description: "Nuevo texto",
      cron_expr: "0 9 * * 1-5",
      tools: JSON.stringify(["web_search"]),
      delivery: "both",
      email_to: "beto@example.com",
      email_subject: "Nuevo asunto",
      active: 0,
    });
  });
});

describe("updateSchedule (store)", () => {
  it("sets only the given columns and returns the stored values; unknown id → null", () => {
    seedSteps("s1");
    const before = row("s1");
    expect(updateSchedule("s1", { cronExpr: "5 5 * * *" })).toEqual({ cron_expr: "5 5 * * *" });
    expect({ ...row("s1"), cron_expr: before.cron_expr }).toEqual(before);
    expect(updateSchedule("nope", { name: "x" })).toBeNull();
  });

  it("no field → throws, nothing written", () => {
    seedSteps("s1");
    const before = row("s1");
    expect(() => updateSchedule("s1", {})).toThrow(/no field/);
    expect(row("s1")).toEqual(before);
  });
});
