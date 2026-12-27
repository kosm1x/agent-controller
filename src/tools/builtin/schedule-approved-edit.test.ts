/**
 * A schedule edit approved on a card runs outside any task run, attributed to
 * the task that asked for it: its read-back is declared under that task and
 * settled at once. Real in-memory store; only the dispatcher and the messaging
 * router are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../dispatch/dispatcher.js", () => ({ submitTask: vi.fn() }));
vi.mock("../../messaging/index.js", () => ({ getRouter: vi.fn(() => null) }));

import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { isReservedReason, NOT_REREAD_REASON } from "../../lib/v8-4/ledger-lines.js";
import { listGates } from "../../lib/v8-4/gates.js";
import {
  _resetReadbacks,
  declareReadbackGate,
  readbackGateId,
  registerReadback,
} from "../../lib/v8-4/readback.js";
import { registerReadbackVerifiers } from "../../lib/v8-4/readback-verifiers.js";
import { withAttributedTask } from "../../projects/capabilities.js";
import {
  createSchedule,
  ensureScheduledTasksTable,
  getSchedule,
} from "../../rituals/dynamic.js";
import { enterRunToolContext } from "../rule-of-two.js";
import { deleteScheduleTool, updateScheduleTool } from "./schedule.js";

const TASK = "asked-task";
const ID = "sched-1";
const GATE = readbackGateId(`schedule:${ID}`);
const NEW_CRON = "15 6 * * *";

const edit = () =>
  updateScheduleTool.execute({ schedule_id: ID, cron: NEW_CRON }) as Promise<string>;
const editApproved = async (taskId: string | null = TASK) =>
  JSON.parse(await withAttributedTask(taskId, edit)) as Record<string, unknown>;
const gate = (taskId = TASK) => listGates(taskId).find((r) => r.gate_id === GATE);
const allRows = () =>
  (getDatabase().prepare("SELECT COUNT(*) AS n FROM task_gates").get() as { n: number }).n;

/** The shape of the not-confirmed result; its wording is not pinned. */
function expectNotConfirmed(out: Record<string, unknown>): void {
  expect(Object.keys(out)[0]).toBe("error");
  expect(out.error).toEqual(expect.stringContaining("Water the plants"));
  expect(out.success).toBeUndefined();
  expect(out).toMatchObject({
    schedule_id: ID,
    name: "Water the plants",
    changed: ["cron"],
    previous: { cron: "0 7 * * *" },
  });
  expect(getSchedule(ID)!.cron_expr).toBe(NEW_CRON);
}

beforeEach(() => {
  vi.stubEnv("TASK_GATES_MODE", "enforce");
  initDatabase(":memory:");
  ensureScheduledTasksTable();
  _resetReadbacks();
  registerReadbackVerifiers();
  createSchedule({
    scheduleId: ID,
    name: "Water the plants",
    description: "Say which plants need water.",
    cronExpr: "0 7 * * *",
    tools: [],
    delivery: "telegram",
  });
});
afterEach(() => {
  _resetReadbacks();
  closeDatabase();
  vi.unstubAllEnvs();
});

describe("update_schedule under an approval's attribution", () => {
  it("writes the edit, ends its read-back met on that task and returns the success result", async () => {
    const out = await editApproved();
    expect(out).toMatchObject({ success: true, schedule_id: ID, changed: ["cron"] });
    expect(out.error).toBeUndefined();
    expect(getSchedule(ID)!.cron_expr).toBe(NEW_CRON);
    expect(listGates(TASK)).toHaveLength(1);
    expect(gate()!.state).toBe("met");
    expect(gate()!.evidence).toBeTruthy();
  });

  it("a read-back that does not match: error result naming the schedule, row failed, edit kept", async () => {
    registerReadback("update_schedule", async () => ({ ok: false, evidence: "old value seen" }));
    const out = await editApproved();
    expectNotConfirmed(out);
    expect(out.error).toContain("old value seen");
    expect(gate()).toMatchObject({ state: "failed", evidence: "old value seen" });
  });

  it("a read-back that throws: error result, row closed as not re-read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    registerReadback("update_schedule", async () => {
      throw new Error("down");
    });
    const out = await editApproved();
    expectNotConfirmed(out);
    expect(out.error).not.toContain(NOT_REREAD_REASON);
    expect(gate()).toMatchObject({ state: "abandoned", abandon_reason: "not re-read: error" });
    expect(isReservedReason(gate()!.abandon_reason)).toBe(true);
    vi.restoreAllMocks();
  });

  it("settles its own row alone: another open read-back of the task stays pending", async () => {
    const other = vi.fn(async () => ({ ok: true, evidence: "seen" }));
    registerReadback("other_write", other);
    declareReadbackGate(TASK, "other_write", "note:1", "wrote a note", {});
    expect((await editApproved()).success).toBe(true);
    expect(gate()!.state).toBe("met");
    expect(listGates(TASK).find((r) => r.criterion === "wrote a note")!.state).toBe("pending");
    expect(other).not.toHaveBeenCalled();
  });

  it("under the gates mode off: success result, row left pending, nothing read back", async () => {
    vi.stubEnv("TASK_GATES_MODE", "off");
    const verifier = vi.fn(async () => ({ ok: false, evidence: "never asked" }));
    registerReadback("update_schedule", verifier);
    expect((await editApproved()).success).toBe(true);
    expect(gate()!.state).toBe("pending");
    expect(verifier).not.toHaveBeenCalled();
  });

  it("with no run and no attributed task: success result, no row", async () => {
    expect(JSON.parse(await edit()).success).toBe(true);
    expect((await editApproved(null)).success).toBe(true);
    expect(allRows()).toBe(0);
  });

  it("inside a run, also an attributed one: success result, row left pending, nothing read back", async () => {
    const verifier = vi.fn(async () => ({ ok: false, evidence: "never asked" }));
    registerReadback("update_schedule", verifier);
    const chat = { source: "operator" as const, threadId: "telegram:1" };
    const raw = await withAttributedTask(TASK, () =>
      enterRunToolContext("run-task", edit, chat),
    );
    expect(JSON.parse(raw as string).success).toBe(true);
    expect(gate("run-task")!.state).toBe("pending");
    expect(listGates(TASK)).toHaveLength(0);
    expect(verifier).not.toHaveBeenCalled();
  });
});

describe("delete_schedule under an approval's attribution", () => {
  it("withdraws the schedule's read-back on that task", async () => {
    await editApproved();
    const raw = await withAttributedTask(TASK, () =>
      deleteScheduleTool.execute({ schedule_id: ID }),
    );
    expect(JSON.parse(raw as string).success).toBe(true);
    expect(gate()!.state).toBe("abandoned");
    expect(gate()!.abandon_reason).toMatch(/^harness:/);
  });
});
