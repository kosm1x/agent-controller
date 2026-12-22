/**
 * How a confirmation card of several items shortens its summaries: the closing
 * part of a schedule's summary (the tools its runs use without asking again,
 * and how often) stays on the card, and the text before it is what gets cut.
 * The summary builder hands that part over; the card never looks for its words.
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: vi.fn() }));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import { closeDatabase, initDatabase } from "../db/index.js";
import { safeSlice } from "../lib/unicode-safe.js";
import { createSchedule, ensureScheduledTasksTable } from "../rituals/dynamic.js";
import { defineTool } from "../tools/define-tool.js";
import { toolRegistry } from "../tools/registry.js";
import {
  CONFIRM_CARD_MAX,
  partialReplyRefusal,
  READABLE_CAP,
  READABLE_VALUE_CAP,
  renderConfirmationCard,
  renderReadableLine,
} from "./confirmation-format.js";
import { confirmationSummaryParts, renderConfirmationSummary } from "./confirmations.js";

/** Room per summary on a card of eight items without readable lines. */
const ROOM_8 = 406;
/** The fixed words that open a closing part. */
const WORDS = " · usará sin pedir confirmación: ";
const CLOSING = `${WORDS}gmail_send, wp_publish (cadencia: diario 08:00)`;
const eight = <T>(make: (i: number) => T): T[] => Array.from({ length: 8 }, (_, i) => make(i));
/** An item with a made-up summary of 900 chars before its closing part. */
const longItem = (i: number, closing = CLOSING) => ({
  toolName: "otra_tool",
  args: {},
  summary: `schedule_task(name: tarea-${i}, `.padEnd(900, "y") + closing,
  closing,
});
/** An item as the router builds it: the call and its summary parts. */
const realItem = (toolName: string, args: Record<string, unknown>) => ({
  toolName,
  args,
  ...confirmationSummaryParts(toolName, args),
});
/** The text inside the inline code of a card line. */
const codeOf = (line: string) => line.slice(line.indexOf("`") + 1, -1);
/**
 * Room per summary on a card of eight items, from the card's own lines: what
 * the header, the closing instruction and the readable lines (each with its
 * line break) leave, shared by eight, less 8 for each summary's own frame.
 */
const roomOf8 = (lines: string[], readable: string[]) => {
  const taken = readable.reduce((n, l) => n + l.length + 1, lines[0].length + lines.at(-1)!.length);
  return Math.floor((CONFIRM_CARD_MAX - taken) / 8) - 8;
};
const fake = (name: string, readOnly: boolean) =>
  defineTool({
    name,
    readOnlyHint: readOnly,
    destructiveHint: !readOnly,
    idempotentHint: readOnly,
    openWorldHint: true,
    requiresConfirmation: !readOnly,
    description: "test tool",
    parameters: { type: "object", properties: {} },
    execute: () => Promise.resolve("{}"),
  });

describe("card of several items — a long summary keeps its closing part", () => {
  it("eight long items: each keeps its number, its first 20 characters and its whole closing part", () => {
    const items = eight((i) => longItem(i));
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    expect(lines).toHaveLength(10);
    items.forEach(({ summary }, i) => {
      expect(lines[1 + i].startsWith(`${i + 1}. \`${summary.slice(0, 20)}`)).toBe(true);
      expect(lines[1 + i].endsWith(`y…${CLOSING}\``)).toBe(true);
      expect(codeOf(lines[1 + i])).toHaveLength(ROOM_8);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
    expect(lines.at(-1)).toBe(partialReplyRefusal(8));
  });

  it("eight long items under readable lines at their cap: each keeps its start and its whole closing part", () => {
    const long = "x".repeat(200);
    const items = eight((i) => ({
      ...longItem(i),
      toolName: "gmail_send",
      args: { to: `user${i}-${long}@example.com`, subject: long, body: long },
    }));
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    expect(lines).toHaveLength(18);
    items.forEach((it, i) => {
      const readable = renderReadableLine(it.toolName, it.args)!;
      expect(readable).toHaveLength(READABLE_CAP);
      expect(lines[1 + 2 * i]).toBe(`${i + 1}. \`${readable}\``);
      expect(lines[2 + 2 * i].startsWith(`   \`${it.summary.slice(0, 20)}`)).toBe(true);
      expect(lines[2 + 2 * i].endsWith(`y…${CLOSING}\``)).toBe(true);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
    expect(lines.at(-1)).toBe(partialReplyRefusal(8));
  });

  it("a closing part longer than the room: the first 20 characters and the start of the closing part stay", () => {
    const items = eight((i) => longItem(i, `${WORDS}gmail_send, `.padEnd(600, "z")));
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    items.forEach(({ summary }, i) => {
      const shown = codeOf(lines[1 + i]);
      expect(shown.startsWith(`${summary.slice(0, 20)}…${WORDS}gmail_send, zzz`)).toBe(true);
      expect(shown.endsWith("z…")).toBe(true);
      expect(shown).toHaveLength(ROOM_8 + 1);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
    expect(lines.at(-1)).toBe(partialReplyRefusal(8));
  });

  it("the closing part stays whole up to the longest one that leaves room for a 20-character start", () => {
    const longest = WORDS.padEnd(ROOM_8 - 21, "z");
    const oneMore = WORDS.padEnd(ROOM_8 - 20, "z");
    const shownFor = (closing: string) =>
      codeOf(renderConfirmationCard(eight((i) => longItem(i, closing))).split("\n")[1]);
    const start = longItem(0).summary.slice(0, 20);
    expect(shownFor(longest)).toBe(`${start}…${longest}`);
    expect(shownFor(oneMore)).toBe(`${start}…${oneMore.slice(0, -1)}…`);
  });

  it("a text of under 20 characters before a too-long closing part shows whole, then the closing part's start", () => {
    const closing = WORDS.padEnd(600, "z");
    const items = eight(() => ({ ...longItem(0, closing), summary: `corto${closing}` }));
    const lines = renderConfirmationCard(items).split("\n");
    // Room 406 = 5 of the text + 1 ellipsis + 400 of the closing part.
    expect(codeOf(lines[1])).toBe(`corto…${closing.slice(0, 400)}…`);
  });

  it.each([
    ["a whole closing part", CLOSING, ROOM_8 - CLOSING.length - 1],
    ["a too-long closing part", WORDS.padEnd(600, "z"), 20],
  ])("the start shown before %s ends on a whole character when the cut falls inside an emoji", (_, closing, n) => {
    const before = `${"a".repeat(n - 1)}\u{1f600}`.padEnd(900, "y");
    const items = eight(() => ({ ...longItem(0, closing), summary: before + closing }));
    const shown = codeOf(renderConfirmationCard(items).split("\n")[1]);
    const start = shown.slice(0, shown.indexOf("…"));
    expect(safeSlice(before, n)).not.toBe(before.slice(0, n));
    expect(start).toBe(safeSlice(before, n));
    expect(start).toBe("a".repeat(n - 1));
  });

  it("items without a closing part keep their start up to the room, and one that fits stays whole", () => {
    // Two items: (3500 - 47 header - 137 closing line) / 2 - 8 = 1650 each.
    const expected = [
      "🔐 Si confirmas, se ejecutarán exactamente (2):",
      `1. \`${"a".repeat(1650)}…\``,
      `2. \`${"b".repeat(1650)}\``,
      "Responde exactamente «sí» (o «sí a todo») para ejecutar las 2 acciones, o «no» para ninguna; esta tarjeta no admite respuestas parciales.",
    ].join("\n");
    const summaries = ["a".repeat(3400), "b".repeat(1650)];
    const items = summaries.map((summary) => ({ toolName: "otra_tool", args: {}, summary }));
    expect(renderConfirmationCard(summaries)).toBe(expected);
    expect(renderConfirmationCard(items)).toBe(expected);
    expect(renderConfirmationCard(items.map((it) => ({ ...it, closing: "" })))).toBe(expected);
  });

  it("an item whose closing part is not the end of its summary keeps its start up to the room", () => {
    const items = eight((i) => ({ ...longItem(i), closing: `${WORDS}otra` }));
    const lines = renderConfirmationCard(items).split("\n");
    items.forEach(({ summary }, i) => {
      expect(codeOf(lines[1 + i])).toBe(`${summary.slice(0, ROOM_8)}…`);
    });
  });

  it("a card that fits shows every summary whole, with a closing part or without", () => {
    const summary = `schedule_task(name: Reporte)${CLOSING}`;
    expect(renderConfirmationCard([{ ...longItem(0), summary }, "plain-sum"])).toBe(
      [
        "🔐 Si confirmas, se ejecutarán exactamente (2):",
        `1. \`${summary}\``,
        "2. `plain-sum`",
        partialReplyRefusal(2),
      ].join("\n"),
    );
  });
});

describe("the summary builder hands the closing part to the card", () => {
  const REAL_CLOSING = " · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)";
  const store = (scheduleId: string, tools: string[]) =>
    createSchedule({
      scheduleId,
      name: "Reporte",
      description: "Resume las noticias.",
      cronExpr: "0 8 * * *",
      tools,
      delivery: "telegram",
    });
  const creation = (i: number, tools = ["web_search", "gmail_send"]) => ({
    name: `Reporte ${i}`,
    description: "x".repeat(900),
    cron: "0 8 * * *",
    tools,
    delivery: "telegram",
  });

  beforeEach(() => {
    initDatabase(":memory:");
    ensureScheduledTasksTable();
    toolRegistry.register(fake("web_search", true));
    toolRegistry.register(fake("gmail_send", false));
    store("con", ["web_search", "gmail_send"]);
    store("sin", ["web_search"]);
  });
  afterEach(() => closeDatabase());

  it.each<[string, string, Record<string, unknown>, string]>([
    ["a mail", "gmail_send", { to: "ana@example.com", body: `x${WORDS}y` }, ""],
    ["a Google Workspace call", "google_workspace_cli", { service: "docs", resource: "documents", method: "get" }, ""],
    ["a creation with an approval-needing tool", "schedule_task", creation(0), REAL_CLOSING],
    ["a creation without one", "schedule_task", creation(0, ["web_search"]), ""],
    ["an edit of a schedule with one", "update_schedule", { schedule_id: "con", name: "Otro" }, REAL_CLOSING],
    ["an edit of a schedule without one", "update_schedule", { schedule_id: "sin", name: "Otro" }, ""],
  ])("%s: the parts hold the rendered summary and exactly its closing part", (_, toolName, args, closing) => {
    const parts = confirmationSummaryParts(toolName, args);
    expect(parts.closing).toBe(closing);
    expect(parts.summary).toBe(renderConfirmationSummary(toolName, args));
    expect(parts.summary.endsWith(`)${closing}`)).toBe(true);
  });

  it("eight real schedule creations on one card keep their whole closing parts", () => {
    const items = eight((i) => realItem("schedule_task", creation(i)));
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    expect(lines).toHaveLength(18);
    const room = roomOf8(lines, eight((i) => lines[1 + 2 * i]));
    items.forEach((it, i) => {
      expect(it.summary.length).toBeGreaterThan(room);
      expect(lines[1 + 2 * i]).toBe(`${i + 1}. \`${renderReadableLine(it.toolName, it.args)}\``);
      expect(lines[2 + 2 * i].startsWith(`   \`schedule_task(name: Reporte ${i}, `)).toBe(true);
      expect(lines[2 + 2 * i].endsWith(`x…${REAL_CLOSING}\``)).toBe(true);
      expect(codeOf(lines[2 + 2 * i])).toHaveLength(room);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
  });

  it("eight real schedule edits on one card keep their whole closing parts", () => {
    const items = eight(() => realItem("update_schedule", { schedule_id: "con", description: "x".repeat(900) }));
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    items.forEach((_, i) => {
      expect(lines[2 + 2 * i].startsWith("   `update_schedule(schedule_id: con, ")).toBe(true);
      expect(lines[2 + 2 * i].endsWith(`x…${REAL_CLOSING}\``)).toBe(true);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
  });

  it("eight schedules whose tool name and task text hold the fixed words keep the closing part from its real start", () => {
    const items = eight((i) =>
      realItem("schedule_task", {
        ...creation(i, ["gmail_send", `falsa${WORDS}nada`]),
        description: `${WORDS}nada `.padEnd(900, "x"),
      }),
    );
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    const room = roomOf8(lines, eight((i) => lines[1 + 2 * i]));
    items.forEach(({ summary, closing }, i) => {
      expect(closing.startsWith(`${WORDS}gmail_send, falsa${WORDS}nada`)).toBe(true);
      expect(closing.endsWith(" (cadencia: diario 08:00)")).toBe(true);
      expect(summary.length).toBeGreaterThan(room);
      const start = summary.slice(0, room - closing.length - 1);
      expect(codeOf(lines[2 + 2 * i])).toBe(`${start}…${closing}`);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
  });

  it("another tool's call whose argument holds the fixed words keeps its start up to the room", () => {
    const args = {
      to: "ana@example.com",
      cc: `${WORDS}gmail_send`,
      bcc: "b".repeat(120),
      subject: "s".repeat(120),
      path: "p".repeat(120),
    };
    const lines = renderConfirmationCard(eight(() => realItem("otra_tool", args))).split("\n");
    // 344 characters before the p's, then 62 of them: 406.
    expect(lines[1]).toBe(
      `1. \`otra_tool(to: ana@example.com, cc:  · usará sin pedir confirmación: gmail_send, bcc: ${"b".repeat(120)}, subject: ${"s".repeat(120)}, path: ${"p".repeat(62)}…\``,
    );
  });

  it("on a mixed card each schedule keeps its own closing part and another tool's call keeps its start", () => {
    const mail = { to: "ana@example.com", bcc: "b".repeat(120), subject: "s".repeat(120), path: "p".repeat(120), id: "i".repeat(120) };
    const items = eight((i) =>
      i === 0
        ? realItem("otra_tool", mail)
        : realItem("schedule_task", { ...creation(i), cron: `0 ${8 + i} * * *` }),
    );
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    // Line 1 is the other tool's only line; each schedule then has two.
    const schedules = items.slice(1);
    const room = roomOf8(lines, schedules.map((_, i) => lines[2 + 2 * i]));
    for (const { summary } of items) expect(summary.length).toBeGreaterThan(room);
    expect(items[0].closing).toBe("");
    expect(codeOf(lines[1])).toBe(`${safeSlice(items[0].summary, room)}…`);
    expect(new Set(schedules.map((it) => it.closing)).size).toBe(7);
    schedules.forEach(({ closing }, i) => {
      expect(closing.startsWith(`${WORDS}gmail_send (cadencia: `)).toBe(true);
      expect(lines[3 + 2 * i].endsWith(`x…${closing}\``)).toBe(true);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
    expect(lines.at(-1)).toBe(partialReplyRefusal(8));
  });

  it("the router builds each card item from the summary parts", () => {
    const router = readFileSync(new URL("./router.ts", import.meta.url), "utf8");
    // As booleans, so a failure does not print the file.
    expect({
      spreadsParts: router.includes("\n              ...confirmationSummaryParts(c.toolName, c.args),\n"),
      summaryOnly: router.includes("summary: renderConfirmationSummary("),
    }).toEqual({ spreadsParts: true, summaryOnly: false });
  });
});

describe("the readable line of a new schedule", () => {
  const VERB = "Crear una tarea programada";
  const READ_ONLY = ["web_search", "web_read", "rss_read", "kb_search", "news_search"];
  const base = {
    name: "Reporte",
    description: "Resume las noticias.",
    cron: "0 8 * * *",
    tools: ["web_search", "gmail_send"],
  };
  const lineOf = (args: Record<string, unknown>) => renderReadableLine("schedule_task", args)!;

  beforeEach(() => {
    for (const name of READ_ONLY) toolRegistry.register(fake(name, true));
    toolRegistry.register(fake("gmail_send", false));
  });

  it("a single card shows recipient, delivery, cron, name and tools above the summary line", () => {
    const item = realItem("schedule_task", { ...base, delivery: "email", email_to: "ana@example.com" });
    expect(renderConfirmationCard([item]).split("\n")).toEqual([
      `\`${VERB} · para: ana@example.com · vía: email · horario: 0 8 * * * · nombre: Reporte · herramientas: web_search, gmail_send\``,
      `🔐 Si confirmas, se ejecutará exactamente: \`${item.summary}\``,
    ]);
  });

  it("a schedule delivered by chat shows the delivery right after the verb and no recipient", () => {
    const line = lineOf({ ...base, delivery: "telegram" });
    expect(line.startsWith(`${VERB} · vía: telegram · `)).toBe(true);
    expect(line).not.toContain("para:");
  });

  it("a schedule delivered by both routes shows the recipient first and then the delivery", () => {
    expect(lineOf({ ...base, delivery: "both", email_to: "ana@example.com" })).toBe(
      `${VERB} · para: ana@example.com · vía: both · horario: 0 8 * * * · nombre: Reporte · herramientas: web_search, gmail_send`,
    );
  });

  it("a long string of recipients shows its total and whole addresses, and the delivery after it", () => {
    const ten = Array.from({ length: 10 }, (_, i) => `persona-${i}@example.com`);
    const line = lineOf({ ...base, delivery: "email", email_to: ten.join(", ") });
    const shown = ten.slice(0, 4).join(", ");
    expect(line.startsWith(`${VERB} · para: (10 en total) ${shown}… · vía: email`)).toBe(true);
    expect(line).toHaveLength(READABLE_CAP);
    expect(line.endsWith("…")).toBe(true);
  });

  it("a recipient of ordinary length and short values show all six labels in order", () => {
    expect(
      lineOf({
        tools: ["web_search"],
        email_subject: "Hoy",
        name: "Ventas",
        cron: "0 8 * * *",
        delivery: "email",
        email_to: "ana.lopez.ventas@example.com",
      }),
    ).toBe(
      `${VERB} · para: ana.lopez.ventas@example.com · vía: email · horario: 0 8 * * * · nombre: Ventas · asunto: Hoy · herramientas: web_search`,
    );
  });

  it("a recipient longer than the value cap shows its start, and the line ends at its own cap", () => {
    const to = `${"r".repeat(READABLE_VALUE_CAP)}@example.com`;
    const line = lineOf({ ...base, delivery: "email", email_to: to });
    expect(line.startsWith(`${VERB} · para: ${to.slice(0, READABLE_VALUE_CAP - 1)}…`)).toBe(true);
    expect(line).toHaveLength(READABLE_CAP);
    expect(line.endsWith("…")).toBe(true);
  });

  it("the task text shows on the summary line and not on the readable line", () => {
    const item = realItem("schedule_task", { ...base, delivery: "telegram", description: "MARCA" });
    const [readable, summary] = renderConfirmationCard([item]).split("\n");
    expect(readable).not.toContain("MARCA");
    expect(summary).toContain("MARCA");
  });

  it("eight long schedules on one card each show their own recipient whole and their closing part, whole or from its start", () => {
    const upTo = (n: number) => Array.from({ length: n }, (_, k) => k).join(",");
    const to = (i: number) => `persona-${i}@example.com`;
    const items = eight((i) =>
      realItem("schedule_task", {
        name: `Tarea ${i} `.padEnd(119, "n"),
        description: "x".repeat(900),
        // Odd items spell out the hours; even ones the minutes too, which
        // makes their closing part longer than the room.
        cron: `${i % 2 ? "0" : upTo(60)} ${upTo(24)} * * *`,
        tools: [...READ_ONLY, "gmail_send"],
        delivery: "email",
        email_to: to(i),
      }),
    );
    const card = renderConfirmationCard(items);
    const lines = card.split("\n");
    expect(lines).toHaveLength(18);
    const room = roomOf8(lines, eight((i) => lines[1 + 2 * i]));
    expect(eight((i) => codeOf(lines[1 + 2 * i]).length)).toEqual(eight(() => READABLE_CAP));
    items.forEach(({ summary, closing }, i) => {
      expect(lines[1 + 2 * i].startsWith(`${i + 1}. \`${VERB} · para: ${to(i)} · vía: email · horario: `)).toBe(true);
      expect(closing.startsWith(`${WORDS}gmail_send (cadencia: `)).toBe(true);
      expect(closing.length > room).toBe(i % 2 === 0);
      const shown = codeOf(lines[2 + 2 * i]);
      expect(shown.startsWith(summary.slice(0, 20))).toBe(true);
      if (i % 2) expect(shown.endsWith(`…${closing}`)).toBe(true);
      // The room holds the 20-character start, one ellipsis and the rest.
      else expect(shown).toBe(`${summary.slice(0, 20)}…${closing.slice(0, room - 21)}…`);
    });
    expect(card.length).toBeLessThanOrEqual(CONFIRM_CARD_MAX);
    expect(lines.at(-1)).toBe(partialReplyRefusal(8));
  });
});
