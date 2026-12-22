/**
 * What the confirmation card's readable line shows for a value with runs of
 * blanks, invisible characters, look-alikes of the field separator or a long
 * string of addresses. Odd characters are built from their code points.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: vi.fn() }));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import {
  READABLE_CAP,
  READABLE_VALUE_CAP,
  renderConfirmationCard,
  renderReadableLine,
} from "./confirmation-format.js";
import { confirmationSummaryParts } from "./confirmations.js";

const cp = (code: number) => String.fromCodePoint(code);
const escaped = (code: number) => `\\u${code.toString(16).padStart(4, "0")}`;
const hex = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
const SEP = ` ${cp(0xb7)} `;
const VERB = "Crear una tarea programada";
const NBSP = cp(0xa0);
const EM_SPACE = cp(0x2003);
const FILLER = cp(0x3164);
const SELECTOR = cp(0xfe0f);
const CHECK_MARK = cp(0x2714);
const FIRST = "ana@example.com";
const SECOND = "beto@example.com";

const lineOf = (args: Record<string, unknown>) => renderReadableLine("schedule_task", args)!;
const withName = (name: string) => `${VERB}${SEP}nombre: ${name}`;
/** The value the line shows for the recipient, its only field. */
const recipientShown = (emailTo: string) => {
  const label = `${VERB}${SEP}para: `;
  const line = lineOf({ email_to: emailTo });
  expect(line.startsWith(label)).toBe(true);
  return line.slice(label.length);
};

describe("readable line: blanks", () => {
  it("two recipients 110 spaces apart both show, with one space between", () => {
    expect(recipientShown(`${FIRST}${" ".repeat(110)}${SECOND}`)).toBe(`${FIRST} ${SECOND}`);
  });

  it("a run of spaces, a tab, a line break, a no-break space and a wide space shows as one space", () => {
    expect(lineOf({ name: `uno  \t\n${NBSP}${EM_SPACE} dos` })).toBe(withName("uno dos"));
  });

  it.each([0x3000, 0x1680, 0x205f, 0x2028].map((c) => [hex(c), c] as const))(
    "%s alone between two words shows as one plain space",
    (_, code) => {
      expect(lineOf({ name: `uno${cp(code)}dos` })).toBe(withName("uno dos"));
    },
  );

  it("one ordinary space between two words stays one space", () => {
    expect(lineOf({ name: "uno dos" })).toBe(withName("uno dos"));
  });

  it("a value made only of blanks shows as (en blanco)", () => {
    expect(lineOf({ name: `  \t${NBSP} ` })).toBe(withName("(en blanco)"));
  });

  it("an empty string shows no field", () => {
    expect(lineOf({ email_to: "", name: "Reporte" })).toBe(withName("Reporte"));
  });
});

describe("readable line: invisible characters", () => {
  // Neither a space nor a control or format character.
  it.each([0x3164, 0x2800, 0x34f, 0x115f, 0x1160, 0xffa0].map((c) => [hex(c), c] as const))(
    "%s shows as its code",
    (_, code) => {
      expect(lineOf({ name: `uno${cp(code)}dos` })).toBe(withName(`uno${escaped(code)}dos`));
    },
  );

  it.each([0xad, 0x180e].map((c) => [hex(c), c] as const))(
    "the format character %s shows as its code",
    (_, code) => {
      expect(lineOf({ name: `uno${cp(code)}dos` })).toBe(withName(`uno${escaped(code)}dos`));
    },
  );

  it("U+E0100, above U+FFFF and neither a control nor a format character, shows as its five-digit code", () => {
    const line = lineOf({ name: `uno${cp(0xe0100)}dos` });
    expect(line).toBe(withName("uno\\ue0100dos"));
    expect(line.includes(cp(0xe0100))).toBe(false);
  });

  it("a value made only of an invisible character shows its code", () => {
    expect(lineOf({ name: FILLER })).toBe(withName(escaped(0x3164)));
  });

  it("an emoji with its variation selector stays as it is", () => {
    const name = `Listo ${CHECK_MARK}${SELECTOR} hoy`;
    expect(lineOf({ name })).toBe(withName(name));
  });

  it("a variation selector after a letter shows as its code", () => {
    expect(lineOf({ name: `a${SELECTOR}b` })).toBe(withName(`a${escaped(0xfe0f)}b`));
  });

  it("of two variation selectors after an emoji the first stays and the second shows as its code", () => {
    expect(lineOf({ name: `${CHECK_MARK}${SELECTOR}${SELECTOR}` })).toBe(
      withName(`${CHECK_MARK}${SELECTOR}${escaped(0xfe0f)}`),
    );
  });

  it("of twenty variation selectors after an emoji only the first stays", () => {
    const shown = `${CHECK_MARK}${SELECTOR}${escaped(0xfe0f).repeat(19)}`;
    expect(shown.length).toBeLessThanOrEqual(READABLE_VALUE_CAP);
    expect(lineOf({ name: `${CHECK_MARK}${SELECTOR.repeat(20)}` })).toBe(withName(shown));
  });
});

describe("readable line: look-alikes of the separator", () => {
  it.each([0x2027, 0x1427, 0x2e31, 0xa78f, 0x16eb, 0x10101].map((c) => [hex(c), c] as const))(
    "%s shows as its code and the line holds one separator per field",
    (_, code) => {
      const line = lineOf({ email_to: FIRST, name: `uno ${cp(code)} asunto: dos` });
      expect(line).toBe(`${VERB}${SEP}para: ${FIRST}${SEP}nombre: uno ${escaped(code)} asunto: dos`);
      expect(line.includes(cp(code))).toBe(false);
      expect(line.split(SEP)).toHaveLength(3);
    },
  );
});

describe("readable line: a string of addresses", () => {
  const twelve = Array.from({ length: 12 }, (_, i) => `persona-${i}@example.com`);

  it.each([", ", "; ", ",", ";"])(
    "twelve addresses separated by '%s' show their total and the whole addresses that fit",
    (separator) => {
      const value = recipientShown(twelve.join(separator));
      const total = "(12 en total) ";
      expect(value.startsWith(total)).toBe(true);
      expect(value.endsWith("…")).toBe(true);
      expect(value.length).toBeLessThanOrEqual(READABLE_VALUE_CAP);
      const shown = value.slice(total.length, -1).split(", ");
      expect(shown).toEqual(twelve.slice(0, shown.length));
      expect(shown).toHaveLength(4);
    },
  );

  it.each([", ", ",", "; "])("two short addresses separated by '%s' show exactly as given", (separator) => {
    const given = `${FIRST}${separator}${SECOND}`;
    expect(recipientShown(given)).toBe(given);
  });

  it("a padded string past the cap whose addresses fit once joined shows every address, with no ellipsis", () => {
    const five = Array.from({ length: 5 }, (_, i) => `persona${i}@example.com`);
    const given = five.join(" ; ").padEnd(READABLE_VALUE_CAP + 1, " ;");
    expect(given.length).toBeGreaterThan(READABLE_VALUE_CAP);
    const value = recipientShown(given);
    expect(value).toBe(five.join(", "));
    expect(value).not.toContain("…");
  });

  it("a long text with commas and a part without an at sign is cut at the cap, with no total", () => {
    const text = [...twelve.slice(0, 3), "sin arroba", ...twelve.slice(3)].join(", ");
    expect(recipientShown(text)).toBe(`${text.slice(0, READABLE_VALUE_CAP - 1)}…`);
  });

  /** A value longer than the cap, cut at the cap with no total. */
  const expectPlainCut = (text: string) => {
    expect(text.length).toBeGreaterThan(READABLE_VALUE_CAP);
    const value = recipientShown(text);
    expect(value).toBe(`${text.slice(0, READABLE_VALUE_CAP - 1)}…`);
    expect(value).toHaveLength(READABLE_VALUE_CAP);
    expect(value).not.toContain("en total");
  };

  it("one address longer than the cap is cut at the cap, with no total", () => {
    expectPlainCut(`${"r".repeat(READABLE_VALUE_CAP)}@example.com`);
  });

  it("addresses that pass the cap only once their invisible characters show as codes have their total", () => {
    const five = (invisible: string) =>
      Array.from({ length: 5 }, (_, i) => `persona${invisible}-${i}@example.com`);
    const given = five(FILLER).join(", ");
    const shown = five(escaped(0x3164));
    expect(given.length).toBeLessThanOrEqual(READABLE_VALUE_CAP);
    expect(shown.join(", ").length).toBeGreaterThan(READABLE_VALUE_CAP);
    expect(recipientShown(given)).toBe(`(5 en total) ${shown.slice(0, 3).join(", ")}…`);
  });

  it("addresses that pass the cap only through blanks show whole, with one space and no total", () => {
    const given = `${FIRST};${" ".repeat(110)}${SECOND}`;
    expect(given.length).toBeGreaterThan(READABLE_VALUE_CAP);
    expect(recipientShown(given)).toBe(`${FIRST}; ${SECOND}`);
  });

  it("ten addresses with one comma and then only spaces between them are cut at the cap, with no total", () => {
    expectPlainCut(`${twelve[0]}, ${twelve.slice(1, 10).join(" ")}`);
  });

  it("a long text whose comma parts each mention someone is cut at the cap, with no total", () => {
    expectPlainCut(
      [
        "pide a @ana el reporte de ventas",
        "dile a @beto que lo revise hoy",
        "avisa a @carla del cambio de fecha",
        "manda a @dario el resumen final",
      ].join(", "),
    );
  });

  it("addresses written after a display name are cut at the cap, with no total", () => {
    expectPlainCut(twelve.slice(0, 6).map((address, i) => `Persona ${i} <${address}>`).join(", "));
  });

  it("comma parts that each hold two addresses joined by a slash are cut at the cap, with no total", () => {
    expectPlainCut(
      Array.from({ length: 4 }, (_, i) => `ana-${i}@example.com/beto-${i}@example.com`).join(", "),
    );
  });

  it("a long list of bare handles is cut at the cap, with no total", () => {
    expectPlainCut(Array.from({ length: 12 }, (_, i) => `@nombre-${i}`).join(", "));
  });
});

describe("readable line: the first field stays first", () => {
  it("a recipient of 40 backticks shows as codes cut at the value cap, right after the verb", () => {
    const backtick = cp(0x60);
    const line = lineOf({ email_to: `${backtick.repeat(40)}@example.com`, name: "Reporte" });
    const shown = `${escaped(0x60).repeat(40)}@example.com`.slice(0, READABLE_VALUE_CAP - 1);
    expect(shown).toHaveLength(119);
    expect(line.startsWith(`${VERB}${SEP}para: ${shown}…${SEP}`)).toBe(true);
    expect(line.includes(backtick)).toBe(false);
    expect(line.length).toBeLessThanOrEqual(READABLE_CAP);
  });
});

describe("readable line: a list of strings", () => {
  it("each item shows its odd characters as codes and its blanks as one space", () => {
    const attendees = [`a${cp(0x60)}b${FILLER}c`, `d${" ".repeat(200)}e`];
    expect(renderReadableLine("calendar_create", { attendees })).toBe(
      `Crear un evento${SEP}invitados: a${escaped(0x60)}b${escaped(0x3164)}c, d e`,
    );
  });
});

describe("the summary line of the card", () => {
  it("shows the stored value as it is, blanks and invisible characters included", () => {
    const name = `uno${" ".repeat(5)}dos${FILLER}tres`;
    const args = { name, cron: "0 8 * * *" };
    const parts = confirmationSummaryParts("schedule_task", args);
    expect(parts.summary).toContain(name);
    expect(renderConfirmationCard([{ toolName: "schedule_task", args, ...parts }]).split("\n")).toEqual([
      `\`${VERB}${SEP}horario: 0 8 * * *${SEP}nombre: uno dos${escaped(0x3164)}tres\``,
      `🔐 Si confirmas, se ejecutará exactamente: \`${parts.summary}\``,
    ]);
  });
});
