/**
 * The schedule tools refuse a tool name nothing is registered under, and the
 * list says how each schedule's last run ended. Real in-memory store and the
 * real registry, whose stand-ins carry names only this file uses; the
 * dispatcher and the messaging router are mocked.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  submitTask: vi.fn(),
  getRouter: vi.fn(() => null),
}));
vi.mock("../../dispatch/dispatcher.js", () => ({ submitTask: mocks.submitTask }));
vi.mock("../../messaging/index.js", () => ({ getRouter: mocks.getRouter }));

import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
  handleScheduledTaskFailure,
  inFlightScheduleRun,
  listSchedules,
} from "../../rituals/dynamic.js";
import { toolRegistry } from "../registry.js";
import { enterRunToolContext } from "../rule-of-two.js";
import {
  getScheduleTool,
  listSchedulesTool,
  scheduleTaskTool,
  updateScheduleTool,
} from "./schedule.js";

const LOOKUP = "zz_names_lookup";
const REPORT = "zz_names_report";
const UNKNOWN = "herramienta_inventada";
/** A server of which nothing is registered here, and one of which one tool is. */
const OFFLINE_NAME = "browser__zz_goto";
const ONLINE_TOOL = "xpoz__zz_present";
const ONLINE_MISSING = "xpoz__absent_from_this_server";

const NOT_CONNECTED = /no está conectado/;
const NO_SUCH_TOOL = /No existe ninguna herramienta/;

type Reply = Record<string, unknown>;

async function create(tools: unknown): Promise<Reply> {
  const raw = await scheduleTaskTool.execute({
    name: "Reporte Faro",
    description: "d",
    cron: "0 0 31 2 *",
    tools,
    delivery: "telegram",
  });
  return JSON.parse(raw as string) as Reply;
}

/** The edit tool the way a chat task calls it. */
async function edit(args: Reply): Promise<Reply> {
  const raw = await enterRunToolContext(
    "chat-task",
    () => updateScheduleTool.execute({ schedule_id: "s1", ...args }),
    { source: "operator" as const, threadId: "telegram:1" },
  );
  return JSON.parse(raw as string) as Reply;
}

function seed(tools: string[]): void {
  createSchedule({
    scheduleId: "s1",
    name: "Reporte Faro",
    description: "d",
    cronExpr: "0 0 31 2 *",
    tools,
    delivery: "telegram",
  });
}

const storedTools = (scheduleId: string) =>
  JSON.parse(getSchedule(scheduleId)!.tools) as string[];

/** A refusal is one `error` field and nothing is stored. */
function expectCreateRefused(out: Reply): string {
  expect(Object.keys(out)).toEqual(["error"]);
  expect(listSchedules(false)).toEqual([]);
  expect(mocks.submitTask).not.toHaveBeenCalled();
  return out.error as string;
}

beforeAll(() => {
  for (const name of [LOOKUP, REPORT, ONLINE_TOOL]) {
    toolRegistry.register({ ...getScheduleTool, name });
  }
});

let taskSeq = 0;
beforeEach(() => {
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  mocks.submitTask.mockReset();
  mocks.submitTask.mockImplementation(async () => ({ taskId: `task-${++taskSeq}` }));
});

afterEach(async () => {
  // A stored schedule starts its first run at once: let it be watched, then drain it.
  await new Promise((r) => setTimeout(r, 0));
  for (const s of listSchedules(false)) {
    const pending = inFlightScheduleRun(s.schedule_id);
    if (pending) handleScheduledTaskFailure(pending, "test cleanup");
  }
  closeDatabase();
  vi.restoreAllMocks();
});

describe("schedule_task — tool names", () => {
  it("an unregistered name → a refusal naming only it, nothing stored", async () => {
    const error = expectCreateRefused(await create([LOOKUP, UNKNOWN]));
    expect(error).toMatch(NO_SUCH_TOOL);
    expect(error).toContain(UNKNOWN);
    expect(error).not.toContain(LOOKUP);
  });

  it("registered names → stored", async () => {
    const out = await create([LOOKUP, REPORT]);
    expect(out.success).toBe(true);
    expect(storedTools(out.schedule_id as string)).toEqual([LOOKUP, REPORT]);
  });

  it("names with spaces around them → stored trimmed", async () => {
    const out = await create([` ${LOOKUP} `, `${REPORT}\n`]);
    expect(out.success).toBe(true);
    expect(storedTools(out.schedule_id as string)).toEqual([LOOKUP, REPORT]);
  });

  it("an empty list → stored", async () => {
    const out = await create([]);
    expect(out.success).toBe(true);
    expect(storedTools(out.schedule_id as string)).toEqual([]);
  });

  it.each([[undefined], [LOOKUP], [[1]], [["  "]]])(
    "%j is no list of names → a refusal, nothing stored",
    async (tools) => {
      expect(expectCreateRefused(await create(tools))).toMatch(/tools debe ser una lista/);
    },
  );

  it("a server prefix with none of its tools registered → not connected, not unknown", async () => {
    const error = expectCreateRefused(await create([OFFLINE_NAME]));
    expect(error).toMatch(NOT_CONNECTED);
    expect(error).toContain(OFFLINE_NAME);
    expect(error).not.toMatch(NO_SUCH_TOOL);
  });

  it("the prefix of a server that has a registered tool → unknown name", async () => {
    const error = expectCreateRefused(await create([ONLINE_MISSING]));
    expect(error).toMatch(NO_SUCH_TOOL);
    expect(error).toContain(ONLINE_MISSING);
    expect(error).not.toMatch(NOT_CONNECTED);
  });

  it("an unknown name beside one of a server not connected → only the first is called unknown", async () => {
    const error = expectCreateRefused(await create([OFFLINE_NAME, UNKNOWN]));
    expect(error).toMatch(NO_SUCH_TOOL);
    expect(error).toContain(UNKNOWN);
    expect(error).not.toContain(OFFLINE_NAME);
  });

  it("a close misspelling → the refusal carries the registered name", async () => {
    const error = expectCreateRefused(await create(["zz_names_lokup"]));
    expect(error).toContain("zz_names_lokup");
    expect(error).toContain(LOOKUP);
  });
});

describe("update_schedule — tool names", () => {
  it.each([
    [UNKNOWN, NO_SUCH_TOOL],
    [OFFLINE_NAME, NOT_CONNECTED],
  ])("%s → a refusal, the row unchanged", async (name, says) => {
    seed([LOOKUP]);
    const before = getSchedule("s1");
    const out = await edit({ tools: [name], name: "Otro" });
    expect(Object.keys(out)).toEqual(["error"]);
    expect(out.error).toMatch(says);
    expect(out.error).toContain(name);
    expect(getSchedule("s1")).toEqual(before);
  });

  it("registered names → stored trimmed", async () => {
    seed([LOOKUP]);
    expect((await edit({ tools: [` ${REPORT} `] })).success).toBe(true);
    expect(storedTools("s1")).toEqual([REPORT]);
  });

  it("another field of a schedule that holds an unknown name → edited", async () => {
    seed([UNKNOWN]);
    expect((await edit({ name: "Otro" })).success).toBe(true);
    expect(getSchedule("s1")!.name).toBe("Otro");
    expect(storedTools("s1")).toEqual([UNKNOWN]);
  });
});

describe("list_schedules — how the last run ended", () => {
  async function listed(): Promise<Reply> {
    const out = JSON.parse((await listSchedulesTool.execute({})) as string) as {
      schedules: Reply[];
    };
    expect(out.schedules).toHaveLength(1);
    return out.schedules[0]!;
  }

  it("no run → null", async () => {
    seed([]);
    expect((await listed()).last_run_status).toBeNull();
  });

  it("two runs → the newer one's word", async () => {
    seed([]);
    const add = getDatabase().prepare(
      "INSERT INTO schedule_runs (schedule_id, task_id, spawned_at, status) VALUES ('s1', ?, ?, ?)",
    );
    // The newer row goes in first, so insertion order cannot pass for age.
    add.run("t-new", "2026-12-02 14:00:00", "tools_unused");
    add.run("t-old", "2026-12-01 14:00:00", "completed");
    expect((await listed()).last_run_status).toBe("tools_unused");
  });
});
