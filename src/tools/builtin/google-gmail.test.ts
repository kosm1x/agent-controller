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
import { setPrivateSettingsForTest } from "../../lib/private-settings.js";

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

const refusedEvent = (attrs: Record<string, unknown>) => ({
  ...event(attrs),
  name: "mail.unattended_refused",
});

const REFUSAL = JSON.stringify({
  error:
    "A scheduled run may mail only the recipients saved with it (its recipient field or an address written in its own instructions) and the operator; send again without the other recipients.",
});

/** Asserts a refused call: the fixed result, no request, and one refused event with these attrs. */
function expectRefused(result: string, attrs: Record<string, unknown>): void {
  expect(result, "refused-result").toBe(REFUSAL);
  expect(m.googleFetch, "refused-request").not.toHaveBeenCalled();
  expect(events(), "refused-events").toEqual([refusedEvent(attrs)]);
}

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
      "SELECT email_to, description FROM scheduled_tasks WHERE schedule_id = ?",
    );
    expect(m.get).toHaveBeenCalledWith("sched-1");
  });

  it("counts a Cc recipient outside the stored routine's saved one", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example" });
    const result = await inStoredRoutine({ to: "a@site.example", cc: "b@other.example" });
    expectRefused(result, {
      kind: "stored",
      routine: "sched-1",
      recipients: 2,
      outside: 1,
      addresses: ["b@other.example"],
      reason: "not_saved",
    });
  });

  it("names a built-in routine by its ritual id and looks nothing up", async () => {
    const result = await inBuiltinRoutine({ to: "b@other.example" });
    expectRefused(result, {
      kind: "builtin",
      routine: "ritual-1",
      recipients: 1,
      outside: 1,
      addresses: ["b@other.example"],
      reason: "not_saved",
    });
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

  it("refuses a line break in the header: no mail is sent and nothing is recorded", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example" });
    const result = await inStoredRoutine({ to: "a@site.example\r\n" });
    expect(JSON.parse(result), "case7-result").toEqual({ error: expect.any(String) });
    expect(events(), "case7-events").toEqual([]);
    expect(m.prepare, "case7-lookup").not.toHaveBeenCalled();
    expect(m.googleFetch).not.toHaveBeenCalled();
  });

  it("records a failed lookup without addresses and refuses the mail", async () => {
    m.prepare.mockImplementation(() => {
      throw new Error("synthetic lookup failure");
    });
    const result = await inStoredRoutine({ to: "b@other.example" });
    expectRefused(result, {
      kind: "stored",
      routine: "sched-1",
      recipients: 1,
      reason: "lookup_failed",
    });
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
    const result = await inStoredRoutine({ to: "a@site.example" });
    expectRefused(result, {
      kind: "stored",
      routine: "sched-1",
      recipients: 1,
      outside: 1,
      addresses: ["a@site.example"],
      reason: "not_saved",
    });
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
    const result = await inBuiltinRoutine({ to: "a@site.example" });
    expectRefused(result, {
      kind: "builtin",
      routine: "ritual-1",
      recipients: 1,
      outside: 1,
      addresses: ["a@site.example"],
      reason: "not_saved",
    });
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

describe("gmail_send from a scheduled run mails only the saved recipients and the operator", () => {
  const saved = "saved@example.org";
  const written = "written@example.org";
  const operator = "owner@longsite.example.org";
  const stranger = "stranger@example.com";

  beforeEach(() => {
    setPrivateSettingsForTest({ "operator.mail": operator });
    m.get.mockReturnValue({ email_to: saved, description: `Send the report to ${written} too` });
  });
  afterEach(() => setPrivateSettingsForTest(null));

  const stored = { kind: "stored", routine: "sched-1" };
  const builtin = { kind: "builtin", routine: "ritual-1" };

  /** Asserts one sent mail and one send event with nothing outside. */
  function expectSent(result: string, run: typeof stored, recipients = 1): void {
    expect(JSON.parse(result), "sent-result").toMatchObject({ sent: true });
    expect(m.googleFetch, "sent-request").toHaveBeenCalledTimes(1);
    expect(events(), "sent-events").toEqual([
      event({ ...run, recipients, outside: 0, addresses: [], breakInHeader: false }),
    ]);
  }
  const notSaved = (run: typeof stored, addresses: string[], recipients = 1) => ({
    ...run,
    recipients,
    outside: addresses.length,
    addresses,
    reason: "not_saved",
  });

  it("stored: sends to the saved recipient", async () => {
    expectSent(await inStoredRoutine({ to: saved }), stored);
  });

  it("stored: sends with a Cc address written in the instruction text", async () => {
    expectSent(await inStoredRoutine({ to: saved, cc: written }), stored, 2);
  });

  it.each<[string, string]>([
    ["in angle brackets", "Mail it to <name@example.org> daily"],
    ["in round brackets", "Mail it to the team (name@example.org) daily"],
    ["followed by a full stop", "Mail it to name@example.org."],
    ["followed by a comma", "Mail name@example.org, then stop"],
    ["in upper case", "Mail Name@Example.ORG, then stop"],
    ["in double quotes", 'Mail "name@example.org" daily'],
    ["in single quotes", "Mail 'name@example.org' daily"],
    ["in backticks", "Mail `name@example.org` daily"],
    ["between double asterisks", "Mail **name@example.org** daily"],
    ["followed by a semicolon", "Mail name@example.org; then stop"],
    ["followed by a colon", "Mail name@example.org: the report"],
    ["followed by an exclamation mark", "Mail name@example.org! Then stop"],
    ["followed by a question mark", "Did you mail name@example.org? Then stop"],
    ["after mailto:", "Mail MailTo:name@example.org daily"],
  ])("stored: allows an address written %s", async (_name, description) => {
    m.get.mockReturnValue({ email_to: null, description });
    expectSent(await inStoredRoutine({ to: "name@example.org" }), stored);
  });

  it.each<[string, string, string]>([
    ["after an apostrophe", "o'name@example.org", "name@example.org"],
    ["after an accented letter", "mu\u00f1oz@example.org", "oz@example.org"],
    ["before a second at-sign", "a@x.example@other.example", "a@x.example"],
    ["inside a link", "https://user@host.example/p", "user@host.example"],
    ["before an accented letter", "name@example.org\u00e9.example", "name@example.org"],
    ["with a Kelvin sign read as a k", "des\u212a@example.org", "desk@example.org"],
  ])("stored: refuses a part of a longer word: %s", async (_name, word, to) => {
    m.get.mockReturnValue({ email_to: null, description: `Mail ${word} daily` });
    expectRefused(await inStoredRoutine({ to }), notSaved(stored, [to]));
  });

  it("stored: refuses a written address with an apostrophe, which is no plain address", async () => {
    const to = "o'name@example.org";
    m.get.mockReturnValue({ email_to: null, description: `Mail ${to} daily` });
    expectRefused(await inStoredRoutine({ to }), notSaved(stored, [to]));
  });

  it.each<[string, string]>([
    ["between underscores", "_name@example.org_"],
    ["after a hyphen", "-name@example.org"],
    ["before a hyphen", "name@example.org-"],
    ["before a full stop and a word", "name@example.org.Then"],
  ])("stored: does not find an address written %s", async (_name, word) => {
    m.get.mockReturnValue({ email_to: null, description: `Mail ${word} daily` });
    const to = "name@example.org";
    expectRefused(await inStoredRoutine({ to }), notSaved(stored, [to]));
  });

  describe("stored, two addresses far apart in the instruction text", () => {
    const second = "second@example.com";
    beforeEach(() => {
      const description = `Mail ${written} first. ${"Read the feeds. ".repeat(100)}Then mail ${second}.`;
      m.get.mockReturnValue({ email_to: null, description });
    });

    it("sends one mail to both", async () => {
      expectSent(await inStoredRoutine({ to: `${written}, ${second}` }), stored, 2);
    });
    it("refuses a third address", async () => {
      expectRefused(await inStoredRoutine({ to: stranger }), notSaved(stored, [stranger]));
    });
  });

  describe("a Kelvin sign, which is lower-cased to a plain k", () => {
    const desk = "desk@example.org";
    const kelvin = "des\u212a@example.org";
    beforeEach(() => void m.get.mockReturnValue({ email_to: desk, description: null }));

    it("stored: refuses it in to", async () => {
      expectRefused(await inStoredRoutine({ to: kelvin }), notSaved(stored, []));
    });
    it("stored: refuses it in cc", async () => {
      expectRefused(await inStoredRoutine({ to: desk, cc: kelvin }), notSaved(stored, [], 2));
    });
    it("other: sends", async () => {
      const result = await inRun(unattended(), { to: kelvin });
      expect(JSON.parse(result)).toMatchObject({ sent: true });
      expect(m.googleFetch).toHaveBeenCalledTimes(1);
    });

    // The operator's address has a k here, so only the sign itself can refuse the mail.
    const deskOperator = "desk@longsite.example.org";
    const kelvinOperator = "des\u212a@longsite.example.org";
    it("built-in: refuses it in to after the operator", async () => {
      setPrivateSettingsForTest({ "operator.mail": deskOperator });
      const result = await inBuiltinRoutine({ to: `${deskOperator}, ${kelvinOperator}` });
      expectRefused(result, notSaved(builtin, [], 2));
    });
    it("built-in: refuses it in cc beside the operator", async () => {
      setPrivateSettingsForTest({ "operator.mail": deskOperator });
      const result = await inBuiltinRoutine({ to: deskOperator, cc: kelvinOperator });
      expectRefused(result, notSaved(builtin, [], 2));
    });
  });

  it("stored: sends to the operator", async () => {
    expectSent(await inStoredRoutine({ to: operator }), stored);
  });

  it("compares the operator setting trimmed and without letter case", async () => {
    setPrivateSettingsForTest({ "operator.mail": ` ${operator.toUpperCase()} ` });
    expectSent(await inBuiltinRoutine({ to: operator }), builtin);
  });

  it("stored: refuses an address that is in no list", async () => {
    expectRefused(await inStoredRoutine({ to: stranger }), notSaved(stored, [stranger]));
  });

  it("stored: refuses a Cc address that is in no list", async () => {
    expectRefused(
      await inStoredRoutine({ to: saved, cc: stranger }),
      notSaved(stored, [stranger], 2),
    );
  });

  describe.each<[string, string | null]>([
    ["null", null],
    ["empty", ""],
  ])("stored, instruction text %s", (_name, description) => {
    beforeEach(() => void m.get.mockReturnValue({ email_to: saved, description }));

    it("sends to the saved recipient", async () => {
      expectSent(await inStoredRoutine({ to: saved }), stored);
    });
    it("refuses another address", async () => {
      expectRefused(await inStoredRoutine({ to: written }), notSaved(stored, [written]));
    });
  });

  it("stored without a row: sends to the operator", async () => {
    m.get.mockReturnValue(undefined);
    expectSent(await inStoredRoutine({ to: operator }), stored);
  });

  it("stored without a row: refuses another address", async () => {
    m.get.mockReturnValue(undefined);
    expectRefused(await inStoredRoutine({ to: saved }), notSaved(stored, [saved]));
  });

  it("stored without the operator setting: refuses the operator's address", async () => {
    setPrivateSettingsForTest(null);
    expectRefused(await inStoredRoutine({ to: operator }), notSaved(stored, [operator]));
  });

  it("stored without the operator setting: sends to the saved recipient", async () => {
    setPrivateSettingsForTest(null);
    expectSent(await inStoredRoutine({ to: saved }), stored);
  });

  it("built-in: sends to the operator", async () => {
    expectSent(await inBuiltinRoutine({ to: operator }), builtin);
  });

  it("built-in: refuses another address", async () => {
    expectRefused(await inBuiltinRoutine({ to: stranger }), notSaved(builtin, [stranger]));
  });

  it("built-in: refuses the operator with another Cc address", async () => {
    expectRefused(
      await inBuiltinRoutine({ to: operator, cc: stranger }),
      notSaved(builtin, [stranger], 2),
    );
  });

  it("built-in without the operator setting: refuses the operator's address", async () => {
    setPrivateSettingsForTest(null);
    expectRefused(await inBuiltinRoutine({ to: operator }), notSaved(builtin, [operator]));
  });

  it("built-in: refuses an address written in an instruction text and looks nothing up", async () => {
    expectRefused(await inBuiltinRoutine({ to: written }), notSaved(builtin, [written]));
    expect(m.prepare).not.toHaveBeenCalled();
  });

  it("other: sends to any address and counts every recipient, the operator too", async () => {
    const result = await inRun(unattended(), { to: stranger, cc: operator });
    expect(JSON.parse(result)).toMatchObject({ sent: true });
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
    expect(events()).toEqual([
      event({
        kind: "other",
        routine: null,
        recipients: 2,
        outside: 2,
        addresses: [stranger, operator],
        breakInHeader: false,
      }),
    ]);
  });

  it("refuses even the operator when the lookup throws", async () => {
    m.get.mockImplementation(() => {
      throw new Error("synthetic lookup failure");
    });
    expectRefused(await inStoredRoutine({ to: operator }), {
      ...stored,
      recipients: 1,
      reason: "lookup_failed",
    });
  });

  it("returns the refusal when the trace writer throws", async () => {
    m.emitTraceEvent.mockImplementation(() => {
      throw new Error("synthetic record failure");
    });
    expectRefused(await inStoredRoutine({ to: stranger }), notSaved(stored, [stranger]));
  });

  it.each(["@home", "a@b", "user@host."])(
    "refuses %s: a word with an at-sign that is no address allows nothing",
    async (word) => {
      m.get.mockReturnValue({ email_to: null, description: `Write to ${word} daily` });
      expectRefused(await inStoredRoutine({ to: word }), notSaved(stored, [word]));
    },
  );

  it("keeps the refused event under 1,800 characters and counts every address", async () => {
    const parts = [1, 2, 3, 4].map((n) => `${"\u0001".repeat(95)}b${n}@example.com`);
    const result = await inStoredRoutine({ to: parts.join(",") });
    expect(result).toBe(REFUSAL);
    const attrs = recorded();
    expect(attrs).toMatchObject({ recipients: 4, outside: 4, addresses: parts.slice(0, 2) });
    expect(stringifyRedacted(attrs).length).toBeLessThanOrEqual(1800);
  });

  it("sends to 50 parts that are all the saved recipient", async () => {
    expectSent(await inStoredRoutine({ to: Array(50).fill(saved).join(",") }), stored, 50);
  });

  it.each<[string, string]>([
    ["an address in no list", stranger],
    ["the saved recipient again", saved],
    ["blank", ""],
  ])("refuses 51 parts, the last one %s", async (_name, last) => {
    const to = [...Array(50).fill(saved), last].join(",");
    expectRefused(await inStoredRoutine({ to }), notSaved(stored, [], 50));
  });

  it("counts the parts of to and cc together", async () => {
    const cc = Array(50).fill(saved).join(";");
    expectRefused(await inStoredRoutine({ to: saved, cc }), notSaved(stored, [], 50));
  });

  it("other: sends to 51 parts", async () => {
    const result = await inRun(unattended(), { to: Array(51).fill(stranger).join(",") });
    expect(JSON.parse(result)).toMatchObject({ sent: true });
  });

  it("refuses an address before an empty pair of angle brackets", async () => {
    const result = await inStoredRoutine({ to: `${saved}, ${stranger} <>` });
    expectRefused(result, notSaved(stored, []));
  });

  it("refuses a name before an empty pair of angle brackets", async () => {
    const result = await inStoredRoutine({ to: `${saved}, Name <>` });
    expectRefused(result, notSaved(stored, []));
  });

  it.each<[string, string]>([
    ["another address", `${stranger} <${saved}>`],
    ["another address in angle brackets", `<${stranger}> <${saved}>`],
    ["another address in angle brackets without a blank", `<${stranger}><${saved}>`],
    ["an opening angle bracket", `Name < <${saved}>`],
    ["a closing angle bracket", `Name > <${saved}>`],
  ])("refuses the saved address after %s", async (_name, to) => {
    expectRefused(await inStoredRoutine({ to }), notSaved(stored, []));
  });

  it("refuses a Cc part with another address before the saved one", async () => {
    const result = await inStoredRoutine({ to: saved, cc: `${stranger} <${saved}>` });
    expectRefused(result, notSaved(stored, [], 2));
  });

  it("built-in: refuses the operator's address after another address", async () => {
    const result = await inBuiltinRoutine({ to: `${stranger} <${operator}>` });
    expectRefused(result, notSaved(builtin, []));
  });

  it("sends to the saved address after a plain display name", async () => {
    expectSent(await inStoredRoutine({ to: `Name Surname <${saved}>` }), stored);
  });

  it("refuses a quoted display name with a comma, which is split into two parts", async () => {
    const result = await inStoredRoutine({ to: `"Name, Surname" <${saved}>` });
    expectRefused(result, notSaved(stored, ['"name'], 2));
  });

  it("other: sends to an address after another address and records it", async () => {
    const result = await inRun(unattended(), { to: `${stranger} <${saved}>` });
    expect(JSON.parse(result)).toMatchObject({ sent: true });
    expect(m.googleFetch).toHaveBeenCalledTimes(1);
    expect(events()).toEqual([
      event({
        kind: "other",
        routine: null,
        recipients: 1,
        outside: 1,
        addresses: [saved],
        breakInHeader: false,
      }),
    ]);
  });

  it("does not take a blank part for a recipient", async () => {
    expectSent(await inStoredRoutine({ to: `${saved}, ,` }), stored);
  });

  it.each<[string, string]>([
    ["letters without an at-sign", "a".repeat(200_000)],
    ["a repeated a@", "a@".repeat(100_000)],
    ["letters with one at-sign at the end", `${"a".repeat(199_999)}@`],
    ["full stops before an address", `${".".repeat(200_000)}a@x.example`],
    ["full stops between an address and a letter", `a@x.example${".".repeat(200_000)}b`],
    ["apostrophes before a letter", `${"'".repeat(200_000)}a`],
    ["apostrophes before an address", `${"'".repeat(200_000)}a@x.example`],
  ])("reads an instruction text of 200,000 characters fast: %s", async (_name, description) => {
    m.get.mockReturnValue({ email_to: saved, description });
    const start = performance.now();
    const result = await inStoredRoutine({ to: saved });
    const elapsed = performance.now() - start;
    expectSent(result, stored);
    expect(elapsed).toBeLessThan(1500);
  });

  it("corrects a mistyped operator address before the check", async () => {
    setPrivateSettingsForTest({ "operator.mail": "owner@longsite.example" });
    vi.spyOn(console, "log").mockImplementation(() => {});
    expectSent(await inBuiltinRoutine({ to: "owner@longsiet.example" }), builtin);
    expect(sentMail().headerLines).toContain("To: owner@longsite.example");
  });
});

/** The one mail handed to the request stand-in: its header lines and its decoded body. */
function sentMail(): { headerLines: string[]; body: string } {
  expect(m.googleFetch).toHaveBeenCalledTimes(1);
  const encoded = /\braw\W+([\w+/=-]+)/.exec(JSON.stringify(m.googleFetch.mock.calls[0]))?.[1];
  const raw = Buffer.from(encoded ?? "", "base64").toString("utf8");
  const end = raw.indexOf("\r\n\r\n");
  return {
    headerLines: raw.slice(0, end).split("\r\n"),
    body: Buffer.from(raw.slice(end + 4), "base64").toString("utf8"),
  };
}

describe("gmail_send cleans the body to plain text", () => {
  it.each<[string, string, string]>([
    [
      "turns entities into characters",
      "&quot;Q&quot; &apos;a&apos; &#39;b&#39; 5 &lt; 10 &gt; 2&nbsp;x &#233;&#xE9;",
      "\"Q\" 'a' 'b' 5 < 10 > 2 x éé",
    ],
    [
      "decodes the ampersand entity last, so nothing is decoded twice",
      "A &amp; B, &amp;lt; and &amp;#65;",
      "A & B, &lt; and &#65;",
    ],
    [
      "removes comment, script and style blocks with their content",
      'one<!-- hidden\nnote --> two<script type="x">let a = 1;</script> three<style>p{}</style> four',
      "one two three four",
    ],
    [
      "removes plain and encoded tags but keeps other angle brackets",
      '<p class="x">Hello <b>you</b></p><br/> &lt;i&gt;there&lt;/i&gt; 5 < 10 Map<K,V>',
      "Hello you there 5 < 10 Map<K,V>",
    ],
    [
      "folds three or more line breaks and trims the outer blanks",
      "  \r\n\r\na\r\n\r\n\r\n\r\nb\rc\n\nd \n ",
      "a\n\nb\nc\n\nd",
    ],
  ])("%s", async (_name, body, expected) => {
    await send({ to: "a@site.example", body } as Args);
    expect(sentMail().body).toBe(expected);
  });
});

describe("gmail_send refuses an address field that could add header lines", () => {
  const good = "a@site.example";
  const smuggled = (lineBreak: string) => `${good}${lineBreak}Bcc: b@other.example`;

  it.each<[string, "to" | "cc", unknown]>([
    ["to with a carriage return and line feed", "to", smuggled("\r\n")],
    ["to with a lone line feed", "to", smuggled("\n")],
    ["to with a lone carriage return", "to", smuggled("\r")],
    ["to as a number", "to", 12345],
    ["to as undefined", "to", undefined],
    ["to as an array whose item holds a line break", "to", [smuggled("\r\n")]],
    ["cc with a carriage return and line feed", "cc", smuggled("\r\n")],
    ["cc with a lone line feed", "cc", smuggled("\n")],
    ["cc with a lone carriage return", "cc", smuggled("\r")],
    ["cc as an array whose item holds a line break", "cc", [smuggled("\r\n")]],
  ])("%s", async (_name, field, value) => {
    const args = { to: good, [field]: value } as unknown as Args;
    for (const result of [await send(args), await inRun(unattended(), args)]) {
      const { error, ...rest } = JSON.parse(result) as { error: string };
      expect(rest).toEqual({});
      expect(error).toMatch(new RegExp(`\\b${field}\\b`));
      expect(error).not.toMatch(field === "to" ? /\bcc\b/ : /\bto\b/);
      expect(error).not.toContain(String(value));
      expect(error).not.toMatch(/Bcc|@|[\r\n]/);
    }
    expect(m.googleFetch).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
    expect(m.prepare).not.toHaveBeenCalled();
  });

  const pair = "a@site.example, b@other.example";
  const named = "Owner <a@site.example>";
  it.each<[string, Record<string, unknown>, string[]]>([
    ["a bare address", { to: good }, []],
    ["two addresses with a comma", { to: pair }, []],
    ["a display name with an address in angle brackets", { to: named }, []],
    ["cc undefined", { to: good, cc: undefined }, []],
    ["cc null", { to: good, cc: null }, []],
    ["cc as the empty string", { to: good, cc: "" }, []],
    ["a valid cc", { to: good, cc: pair }, [`Cc: ${pair}`]],
  ])("still sends %s with the same header lines", async (_name, args, ccLines) => {
    const result = await send(args as Args);
    expect(JSON.parse(result)).not.toHaveProperty("error");
    expect(sentMail().headerLines).toEqual([
      "MIME-Version: 1.0",
      `To: ${args.to as string}`,
      "Subject: Synthetic subject",
      "Content-Type: text/plain; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      ...ccLines,
    ]);
  });
});

describe("gmail_send corrects a mistyped domain of the operator's address", () => {
  const operator = "owner@longsite.example";
  const mistyped = "owner@longsiet.example";

  afterEach(() => setPrivateSettingsForTest(null));

  /** Sends to `to` with the setting as given; the To header and the lines logged. */
  async function sendWith(setting: string | null, to: unknown) {
    setPrivateSettingsForTest(setting === null ? null : { "operator.mail": setting });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await send({ to } as Args);
    expect(JSON.parse(result)).not.toHaveProperty("error");
    const header = sentMail().headerLines.find((line) => line.startsWith("To: "));
    return { header, logged: log.mock.calls, warned: warn.mock.calls };
  }

  const corrected = (to: string, setting = operator) => ({
    header: `To: ${setting}`,
    logged: [[`[gmail_send] Email corrected: "${to}" → "${setting}"`]],
    warned: [],
  });
  const unchanged = (to: string) => ({ header: `To: ${to}`, logged: [], warned: [] });

  it.each<[string, string]>([
    ["two other characters at the end of the name", mistyped],
    ["three other characters", "owner@longsidex.example"],
    ["one other character", "owner@longsix.example"],
    ["other letter case", "OWNER@LongSIET.Example"],
    ["the configured address in other letter case", "OWNER@LongSite.Example"],
    ["a display name around it", `Owner <${mistyped}>`],
    ["a second recipient after it", `${mistyped}, b@other.example`],
  ])("replaces all of to: %s", async (_name, to) => {
    expect(await sendWith(operator, to)).toEqual(corrected(to));
  });

  it("replaces a list whose only item is the mistyped address", async () => {
    expect(await sendWith(operator, [mistyped])).toEqual(corrected(mistyped));
  });

  it.each<[string, string]>([
    ["exactly the configured address", operator],
    ["another local part", "guest@longsiet.example"],
    ["an unrelated domain", "owner@other.example"],
    ["another ending", "owner@longsiet.test"],
  ])("leaves to as written: %s", async (_name, to) => {
    expect(await sendWith(operator, to)).toEqual(unchanged(to));
  });

  it.each<[string, string, string]>([
    ["a neighbouring domain", "owner@mail.ab.example", "owner@mail.other.example"],
    ["other last characters of the second label", "owner@mail.ab.example", "owner@mail.ax.example"],
    ["a long second label", "owner@mail.longsite.example", "owner@longsite.example"],
  ])("corrects nothing when the configured domain has three labels: %s", async (_name, setting, to) => {
    expect(await sendWith(setting, to)).toEqual(unchanged(to));
  });

  it("corrects nothing and logs nothing when the setting is not set", async () => {
    expect(await sendWith(null, mistyped)).toEqual(unchanged(mistyped));
  });

  it("corrects from a domain name of six characters on, not with five", async () => {
    expect(await sendWith("owner@mails.example", "owner@maixx.example")).toEqual(
      unchanged("owner@maixx.example"),
    );
    m.googleFetch.mockClear();
    vi.mocked(console.log).mockClear();
    expect(await sendWith("owner@mailer.example", "owner@mailxx.example")).toEqual(
      corrected("owner@mailxx.example", "owner@mailer.example"),
    );
  });

  it("takes a dot and a plus sign in the local part literally", async () => {
    const setting = "own.er+tag@longsite.example";
    for (const to of ["ownxer+tag@longsiet.example", "ownxertag@longsiet.example"]) {
      expect(await sendWith(setting, to)).toEqual(unchanged(to));
      m.googleFetch.mockClear();
    }
    const to = "own.er+tag@longsiet.example";
    expect(await sendWith(setting, to)).toEqual(corrected(to, setting));
  });

  it.each<[string, string]>([
    ["no at-sign", "owner.longsite.example"],
    ["no dot in the domain", "owner@longsite"],
  ])("corrects nothing when the configured address has %s", async (_name, setting) => {
    expect(await sendWith(setting, mistyped)).toEqual(unchanged(mistyped));
  });

  it("corrects before the record of an unattended send is made", async () => {
    setPrivateSettingsForTest({ "operator.mail": operator });
    m.get.mockReturnValue({ email_to: operator });
    await inStoredRoutine({ to: operator });
    await inStoredRoutine({ to: mistyped });
    const own = event({
      kind: "stored",
      routine: "sched-1",
      recipients: 1,
      outside: 0,
      addresses: [],
      breakInHeader: false,
    });
    expect(events()).toEqual([own, own]);
  });
});
