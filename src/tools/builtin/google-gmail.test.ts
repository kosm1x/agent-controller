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

  it("refuses a line break in the header: no mail is sent and nothing is recorded", async () => {
    m.get.mockReturnValue({ email_to: "a@site.example" });
    const result = await inStoredRoutine({ to: "a@site.example\r\n" });
    expect(JSON.parse(result), "case7-result").toEqual({ error: expect.any(String) });
    expect(events(), "case7-events").toEqual([]);
    expect(m.prepare, "case7-lookup").not.toHaveBeenCalled();
    expect(m.googleFetch).not.toHaveBeenCalled();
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
