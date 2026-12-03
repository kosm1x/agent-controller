import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Stand-ins: the Google request client, the database handle (its prepared
// statement) and the trace writer. The execution context, the ritual context
// and the credential redaction are the real modules.
const m = vi.hoisted(() => ({
  googleFetch: vi.fn(),
  emitTraceEvent: vi.fn(),
  prepare: vi.fn(),
  get: vi.fn(),
}));
vi.mock("../../google/client.js", () => ({ googleFetch: m.googleFetch }));
vi.mock("../../observability/task-trace.js", () => ({
  emitTraceEvent: m.emitTraceEvent,
}));
vi.mock("../../db/index.js", () => ({
  getDatabase: () => ({ prepare: m.prepare }),
}));

import { gmailSendTool } from "./google-gmail.js";
import {
  TaskExecutionContext,
  runWithExecutionContext,
  type ConfirmationFacts,
} from "../../inference/execution-context.js";
import { ritualContext } from "../flailing-guard.js";
import { stringifyRedacted } from "../../api/mcp-server/redact.js";

type Args = { to: string; cc?: string };

const send = (args: Args): Promise<string> =>
  gmailSendTool.execute({
    subject: "Synthetic subject",
    body: "Synthetic body text for this test.",
    ...args,
  });

const unattended = (facts: ConfirmationFacts = {}): TaskExecutionContext =>
  new TaskExecutionContext("task-1", false, facts);

const inRun = (ctx: TaskExecutionContext, args: Args): Promise<string> =>
  runWithExecutionContext(ctx, () => send(args));

const inStoredRoutine = (args: Args): Promise<string> =>
  inRun(unattended({ originScheduleId: "sched-1" }), args);

const inBuiltinRoutine = (args: Args): Promise<string> =>
  ritualContext.run({ ritualId: "ritual-1" }, () =>
    inRun(unattended({ originScheduleId: "ritual-1" }), args),
  );

/** The result the same call gives outside any run; the counters are cleared after. */
async function baseline(args: Args): Promise<string> {
  const result = await send(args);
  m.googleFetch.mockClear();
  m.emitTraceEvent.mockClear();
  return result;
}

const event = (attrs: Record<string, unknown>) => ({
  taskId: "task-1",
  name: "mail.unattended_send",
  tool: "gmail_send",
  attrs,
});

const events = (): unknown[] => m.emitTraceEvent.mock.calls.map((c) => c[0]);

type Recorded = { kind: string; routine: string | null; outside: number; addresses: string[] };
const recorded = (): Recorded => (events()[0] as { attrs: Recorded }).attrs;

beforeEach(() => {
  m.googleFetch.mockResolvedValue({ id: "msg-1", threadId: "thr-1" });
  m.prepare.mockImplementation(() => ({ get: m.get }));
  m.get.mockReturnValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("gmail_send records a mail sent from a non-interactive run", () => {
  it("records nothing in an interactive run", async () => {
    const args = { to: "b@other.example" };
    const expected = await baseline(args);
    const result = await inRun(new TaskExecutionContext("task-1", true), args);
    expect(events(), "case1-events").toEqual([]);
    expect(result).toBe(expected);
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
  });

  it("records nothing outside a run", async () => {
    await send({ to: "b@other.example" });
    expect(events(), "case2-events").toEqual([]);
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
  });

  it("compares a stored routine's recipient by address, ignoring case, blanks and display name", async () => {
    m.get.mockReturnValue({ email_to: "Owner <a@site.example>" });
    const args = { to: "A@Site.example " };
    const expected = await baseline(args);
    const result = await inStoredRoutine(args);
    expect(events(), "case3-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 1,
        outside: 0,
        addresses: [],
        breakInHeader: false,
      }),
    ]);
    expect(result).toBe(expected);
    expect(m.prepare).toHaveBeenCalledWith(
      "SELECT email_to FROM scheduled_tasks WHERE schedule_id = ?",
    );
    expect(m.get).toHaveBeenCalledWith("sched-1");
  });

  it("counts a Cc recipient outside the stored routine's saved one", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example" });
    await inStoredRoutine({ to: "a@site.example", cc: "b@other.example" });
    expect(events(), "case4-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 2,
        outside: 1,
        addresses: ["b@other.example"],
        breakInHeader: false,
      }),
    ]);
  });

  it("names a built-in routine by its ritual id and looks nothing up", async () => {
    await inBuiltinRoutine({ to: "b@other.example" });
    expect(events(), "case5-events").toEqual([
      event({
        kind: "builtin",
        routine: "ritual-1",
        recipients: 1,
        outside: 1,
        addresses: ["b@other.example"],
        breakInHeader: false,
      }),
    ]);
    expect(m.prepare, "case5-lookup").not.toHaveBeenCalled();
  });

  it("records a run with neither a routine nor a schedule as other", async () => {
    await inRun(unattended(), { to: "b@other.example" });
    expect(events(), "case6-events").toEqual([
      event({
        kind: "other",
        routine: null,
        recipients: 1,
        outside: 1,
        addresses: ["b@other.example"],
        breakInHeader: false,
      }),
    ]);
  });

  it("marks a line break in the header and still sends the mail", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example" });
    await inStoredRoutine({ to: "a@site.example\r\n" });
    expect(events(), "case7-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 1,
        outside: 0,
        addresses: [],
        breakInHeader: true,
      }),
    ]);
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
  });

  it("records a failed lookup without addresses and still sends the mail", async () => {
    const args = { to: "b@other.example" };
    const expected = await baseline(args);
    m.prepare.mockImplementation(() => {
      throw new Error("synthetic lookup failure");
    });
    const result = await inStoredRoutine(args);
    expect(events(), "case8-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 1,
        error: "lookup_failed",
      }),
    ]);
    expect(result).toBe(expected);
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
  });

  it("records nothing when the send fails, and the error text is unchanged", async () => {
    m.googleFetch.mockRejectedValue(new Error("synthetic send failure"));
    const result = await inRun(unattended(), { to: "b@other.example" });
    expect(events(), "case9-events").toEqual([]);
    expect(result).toBe(
      JSON.stringify({ error: "Failed to send email: synthetic send failure" }),
    );
  });

  it("lists at most three outside addresses and counts them all", async () => {
    const to = [1, 2, 3, 4, 5].map((n) => `b${n}@other.example`).join(", ");
    await inRun(unattended(), { to });
    expect(events(), "case10-events").toEqual([
      event({
        kind: "other",
        routine: null,
        recipients: 5,
        outside: 5,
        addresses: ["b1@other.example", "b2@other.example", "b3@other.example"],
        breakInHeader: false,
      }),
    ]);
  });

  it("counts every recipient outside when the stored routine saved none", async () => {
    m.get.mockReturnValue({ email_to: null });
    await inStoredRoutine({ to: "a@site.example" });
    expect(events(), "case11-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 1,
        outside: 1,
        addresses: ["a@site.example"],
        breakInHeader: false,
      }),
    ]);
  });

  it("records a mail whose recipients are all the saved ones, once, with none outside", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example, b@site.example" });
    await inStoredRoutine({ to: "a@site.example", cc: "b@site.example" });
    expect(events(), "case12-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 2,
        outside: 0,
        addresses: [],
        breakInHeader: false,
      }),
    ]);
  });

  it("allows no recipient for a built-in routine", async () => {
    await inBuiltinRoutine({ to: "a@site.example" });
    expect(events(), "case13-events").toEqual([
      event({
        kind: "builtin",
        routine: "ritual-1",
        recipients: 1,
        outside: 1,
        addresses: ["a@site.example"],
        breakInHeader: false,
      }),
    ]);
  });

  it("returns the unchanged result when the record call throws", async () => {
    const args = { to: "b@other.example" };
    const expected = await baseline(args);
    m.emitTraceEvent.mockImplementation(() => {
      throw new Error("synthetic record failure");
    });
    const result = await inRun(unattended(), args);
    expect(result, "case14-result").toBe(expected);
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
  });

  it("drops listed addresses until the record, as the trace writer serializes it, is at most 1,800 characters", async () => {
    // About 590 escaped characters each: three fit a bound on the address
    // list alone, only two fit the bound on the whole record.
    const long = (n: number) => `${"\u0001".repeat(95)}b${n}@other.example`;
    const parts = [1, 2, 3].map(long);
    expect(JSON.stringify(parts).length, "case15-fixture").toBeLessThanOrEqual(1800);
    await inRun(unattended(), { to: parts.join(",") });
    const attrs = recorded();
    expect(attrs.outside).toBe(3);
    expect(attrs.addresses, "case15-kept").toEqual(parts.slice(0, 2));
    expect(stringifyRedacted(attrs).length, "case15-size").toBeLessThanOrEqual(1800);
  });

  it("measures the size bound on the redacted record the trace writer stores", async () => {
    // A short secret-named assignment grows when redacted, so the plain record
    // fits under 1,800 characters while the redacted one does not.
    const unit = "demo_token=x ";
    const part = (n: number) => `${"\u0001".repeat(70)}${unit.repeat(8)}b${n}@site.example`;
    const parts = [1, 2, 3].map(part);
    const whole = {
      kind: "other",
      routine: null,
      recipients: 3,
      outside: 3,
      addresses: parts,
      breakInHeader: false,
    };
    expect(JSON.stringify(whole).length, "case16-fixture").toBeLessThanOrEqual(1800);
    expect(stringifyRedacted(whole).length, "case16-fixture").toBeGreaterThan(1800);
    await inRun(unattended(), { to: parts.join(",") });
    const attrs = recorded();
    expect(attrs.addresses.length, "case16-kept").toBeLessThan(3);
    expect(stringifyRedacted(attrs).length, "case16-size").toBeLessThanOrEqual(1800);
  });

  it("counts a run as stored when the routine store and the origin id disagree", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example" });
    await ritualContext.run({ ritualId: "ritual-1" }, () =>
      inRun(unattended({ originScheduleId: "sched-1" }), { to: "a@site.example" }),
    );
    expect(events(), "case17-events").toEqual([
      event({
        kind: "stored",
        routine: "sched-1",
        recipients: 1,
        outside: 0,
        addresses: [],
        breakInHeader: false,
      }),
    ]);
    expect(m.get).toHaveBeenCalledWith("sched-1");
  });

  it("counts a run as other when the routine store is set but the run has no origin id", async () => {
    await ritualContext.run({ ritualId: "ritual-1" }, () =>
      inRun(unattended(), { to: "b@other.example" }),
    );
    expect(events(), "case18-events").toEqual([
      event({
        kind: "other",
        routine: null,
        recipients: 1,
        outside: 1,
        addresses: ["b@other.example"],
        breakInHeader: false,
      }),
    ]);
  });

  it("cuts the routine id to 64 characters and a listed address to 200", async () => {
    const id = `ritual-${"r".repeat(73)}`;
    const to = `${"long.".repeat(57)}bb@site.example`;
    expect([id.length, to.length]).toEqual([80, 300]);
    await ritualContext.run({ ritualId: id }, () =>
      inRun(unattended({ originScheduleId: id }), { to }),
    );
    const attrs = recorded();
    expect(attrs.kind).toBe("builtin");
    expect(attrs.routine, "case19-routine").toBe(id.slice(0, 64));
    expect(attrs.addresses, "case19-address").toEqual([to.slice(0, 200)]);
  });
});
