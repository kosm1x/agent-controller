/**
 * How an earlier long reply reads in a history: its opening, its trailing
 * ledger lines and one pointer line; and how a copied pointer line leaves a
 * reply. Pure functions, no store.
 */

import { describe, expect, it } from "vitest";
import { sanitizeDeliverable } from "../messaging/deliverable-filter.js";
import { capThreadReply, storedThreadTask, threadTaskTags, withoutThreadTask } from "./thread-reply.js";
import { pointerLine, shownTurn, turnLines, withoutPointerLines } from "./turn-text.js";
import { isLedgerLine } from "./v8-4/ledger-lines.js";

const ID = "0a1b2c3d-1111-4222-8333-abcdefabcdef";
const POINTER = `[Esto es solo el inicio de un resultado más largo; el texto completo se lee con ritual_read, task_id "${ID}"]`;
const LEDGER = "✔ Verificado: zz-uno\nGates: zz-dos";

/** The turns the conversation reader hands over: a long reply cut at 3,000, then a later exchange. */
const history = (stored: string, turn: Record<string, unknown> = { taskId: ID }) => {
  const content = capThreadReply(stored, 3000);
  return [
    { role: "user", content: "zz-q1" },
    { role: "assistant", content, ...(content === stored ? {} : { replyCut: true }), ...turn },
    { role: "user", content: "zz-q2" },
    { role: "assistant", content: "zz-a2" },
    { role: "user", content: "zz-now" },
  ];
};
const shown = (stored: string, turn?: Record<string, unknown>) => shownTurn(history(stored, turn), 1);
const today = (stored: string) => capThreadReply(stored, 3000);

describe("an earlier long reply in a history", () => {
  it("without a paragraph break is its first 1,200 characters, its ledger lines and the pointer", () => {
    expect(shown(`${"a".repeat(5000)}\n\n${LEDGER}`)).toBe(`${"a".repeat(1200)}…\n\n${LEDGER}\n\n${POINTER}`);
  });

  it("keeps the ledger's Spanish check line whole after the cut", () => {
    const line = "📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: no pasó la revisión. Falló la comprobación de: «zz-tres».";
    expect(shown(`${"a".repeat(5000)}\n\n${line}`)).toBe(`${"a".repeat(1200)}…\n\n${line}\n\n${POINTER}`);
    expect(today(`${"a".repeat(5000)}\n\n${line}`)).toBe(`${"a".repeat(3000)}…\n\n${line}`);
  });

  it("without ledger lines is its opening and the pointer", () => {
    expect(shown("a".repeat(5000))).toBe(`${"a".repeat(1200)}…\n\n${POINTER}`);
  });

  it.each([600, 900, 1200])("ends at the last paragraph break, here after %i characters", (n) => {
    const stored = `${"a".repeat(200)}\n\n${"b".repeat(n - 202)}\n\n${"c".repeat(4000)}`;
    expect(shown(stored)).toBe(`${"a".repeat(200)}\n\n${"b".repeat(n - 202)}…\n\n${POINTER}`);
  });

  it("does not end at a paragraph break before 600 characters", () => {
    const stored = `${"a".repeat(599)}\n\n${"b".repeat(4000)}`;
    expect(shown(stored)).toBe(`${"a".repeat(599)}\n\n${"b".repeat(599)}…\n\n${POINTER}`);
  });

  it("keeps a character pair at the border whole", () => {
    expect(shown(`${"a".repeat(1199)}😀${"b".repeat(4000)}`)).toBe(`${"a".repeat(1199)}…\n\n${POINTER}`);
  });

  it("is at most 2,006 characters plus the pointer", () => {
    const tail = Array.from({ length: 40 }, (_, i) => `✔ Verificado: ${"z".repeat(60)}${i}`).join("\n");
    const text = shown(`${"a".repeat(9000)}\n\n${tail}`);
    expect(text.length).toBe(2006 + POINTER.length);
    expect(text.endsWith(POINTER)).toBe(true);
  });

  it.each([
    ["a backtick fence", "zz\n```ts\n", "```"],
    ["a tilde fence", "zz\n~~~\n", "~~~"],
    ["an indented fence of four marks", "zz\n  ````\n", "````"],
    ["a second fence after a closed one", "```\nzz\n```\n~~~\n", "~~~"],
    ["a fence of four marks that holds a line of three", "````\nzz\n```\nzz-b\n", "````"],
  ])("closes %s that is open where it ends, before the pointer", (_name, start, mark) => {
    const opening = (start + "a".repeat(5000)).slice(0, 1200);
    expect(shown(start + "a".repeat(5000))).toBe(`${opening}…\n${mark}\n\n${POINTER}`);
  });

  it.each([
    ["a fence closed before the end", "zz\n```ts\nzz-b\n```\n"],
    ["two closed fences", "```\nzz\n```\n~~~\nzz-b\n~~~\n"],
    ["three marks within a line", "zz ``` zz\n"],
    ["a closed backtick fence that holds a tilde line", "```\nzz\n~~~\nzz-b\n```\n"],
    ["three marks indented by four spaces", "zz\n    ```\n"],
    ["a line that starts with a span in three marks", "``` zz ``` zz-b\n"],
  ])("adds no fence line after %s", (_name, start) => {
    const opening = (start + "a".repeat(5000)).slice(0, 1200);
    expect(shown(start + "a".repeat(5000))).toBe(`${opening}…\n\n${POINTER}`);
  });

  it("closes the fence again when it ends right after the closing line, which the cut mark joins", () => {
    const opening = `\`\`\`\n${"b".repeat(700)}\n\`\`\``;
    expect(shown(`${opening}\n\n${"a".repeat(5000)}`)).toBe(`${opening}…\n\`\`\`\n\n${POINTER}`);
  });

  it("is not in the lines of a flattened prompt, which hold every reply as it is", () => {
    const stored = `${"a".repeat(5000)}\n\n${LEDGER}`;
    expect(turnLines(history(stored))).toEqual([
      "Usuario: zz-q1",
      `Jarvis: ${today(stored)}`,
      "Usuario: zz-q2",
      "Jarvis: zz-a2",
      "Usuario: zz-now",
    ]);
  });

  it("states no character count", () => {
    expect(pointerLine(ID)).toBe(POINTER);
    expect(POINTER.replace(ID, "")).not.toMatch(/\d/);
  });
});

describe("a reply that reads as it does today", () => {
  const long = `${"a".repeat(5000)}\n\n${LEDGER}`;

  it("the newest one", () => {
    const turns = history(long).slice(0, 3);
    expect(shownTurn(turns, 1)).toBe(today(long));
    expect(turnLines(turns)[1]).toBe(`Jarvis: ${today(long)}`);
  });

  it.each([
    ["no id", {}],
    ["a malformed id", { taskId: `${ID}"] zz` }],
    ["an id that is not text", { taskId: 7 }],
    ["a cut mark that is not true", { taskId: ID, replyCut: "true" }],
  ])("one with %s", (_name, turn) => {
    expect(shown(long, turn)).toBe(today(long));
  });

  it("one of exactly 3,000 characters", () => {
    expect(shown("a".repeat(3000))).toBe("a".repeat(3000));
    expect(shown("a".repeat(3001))).toContain(POINTER);
  });

  it("one whose text before the ledger lines is not longer than the opening", () => {
    const stored = `${"a".repeat(1200)}\n\n${LEDGER}`;
    expect(shown(stored, { taskId: ID, replyCut: true })).toBe(stored);
  });

  it("an operator's turn with the same fields", () => {
    const turns = [{ role: "user", content: "a".repeat(3000), taskId: ID, replyCut: true }, ...history(long)];
    expect(shownTurn(turns, 0)).toBe("a".repeat(3000));
  });
});

describe("a pointer line copied into a reply", () => {
  it("is not a ledger line", () => {
    expect(isLedgerLine(POINTER)).toBe(false);
  });

  it.each([
    ["a line of its own", POINTER],
    ["with another id", POINTER.replace(ID, "zz-otro")],
    ["quoted and emphasised", `> **${POINTER}**`],
    ["in capitals", POINTER.toUpperCase()],
  ])("%s is removed by the deliverable filter", (_name, line) => {
    const r = sanitizeDeliverable(`zz-antes\n\n${line}\n\nzz-despues`);
    expect(r.text).toBe("zz-antes\n\nzz-despues");
    expect(r.stripped).toEqual(["pointer_line"]);
    expect(r.failureKind).toBeUndefined();
  });

  it("is removed inside a code block and within a line, whose other text stays", () => {
    expect(sanitizeDeliverable(`zz-a\n\`\`\`\nzz-b\n${POINTER}\n\`\`\``).text).not.toContain("Esto es solo");
    expect(withoutPointerLines(`zz-a ${POINTER} zz-b`)).toBe("zz-a  zz-b");
  });

  it("a line of 2,000 openings without a closing bracket stays as it is", () => {
    const opening = POINTER.slice(0, POINTER.indexOf(";") + 1);
    const line = `${opening} zz `.repeat(2000);
    expect(withoutPointerLines(line)).toBe(line);
    expect(withoutPointerLines(`${line}${POINTER}`)).toBe(line);
  });

  it("alone gives the filter's own line for an empty reply", () => {
    const r = sanitizeDeliverable(POINTER);
    expect(r.text).not.toBe("");
    expect(r.text).not.toContain("Esto es solo");
  });

  it("an ordinary line that names the tool stays, byte for byte", () => {
    const text = `Lo leí con ritual_read, task_id "${ID}".\n\nEsto es solo el inicio de un resultado más largo; sigue.`;
    expect(withoutPointerLines(text)).toBe(text);
    expect(sanitizeDeliverable(text)).toMatchObject({ text, stripped: [] });
  });
});

describe("the stored tag of a task id", () => {
  it("goes there and back, and no id is no tag and no field", () => {
    expect(threadTaskTags(ID)).toEqual([`thread-task:${ID}`]);
    expect(threadTaskTags(undefined)).toEqual([]);
    expect(storedThreadTask(JSON.stringify(["telegram", ...threadTaskTags(ID)]))).toStrictEqual({ taskId: ID });
    for (const tags of [undefined, null, '["telegram"]', '["thread-task:zz"]'])
      expect(storedThreadTask(tags)).toStrictEqual({});
    expect(withoutThreadTask(["telegram", ...threadTaskTags(ID), "zz"])).toEqual(["telegram", "zz"]);
  });

  it.each([
    ["a text that is not JSON", "zz"],
    ["a list only SQLite's JSON functions read", `['thread-task:${ID}',]`],
    ["a JSON object", `{"0":"thread-task:${ID}"}`],
    ["a JSON string", `"thread-task:${ID}"`],
    ["a JSON null", "null"],
    ["null", null],
  ])("%s gives no id", (_name, tags) => {
    expect(storedThreadTask(tags)).toStrictEqual({});
  });
});
