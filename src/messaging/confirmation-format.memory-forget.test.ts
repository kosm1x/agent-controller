/**
 * The confirmation card of the forget tool: every argument it takes is named on
 * the readable line, and a refused id call is a failure. Invented text only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { memoryForgetTool } from "../tools/builtin/memory.js";
import { confirmedActionFailure, READABLE_CAP, READABLE_FIELDS, renderReadableLine } from "./confirmation-format.js";

beforeEach(() => {
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
});

describe("the forget tool's card", () => {
  it("every parameter of the tool has its own label", () => {
    const { properties } = memoryForgetTool.definition.function.parameters as { properties: Record<string, unknown> };
    const fields = READABLE_FIELDS.memory_forget!;
    expect(fields.map(([name]) => name).sort()).toEqual(Object.keys(properties).sort());
    expect(new Set(fields.map(([, label]) => label)).size).toBe(fields.length);
  });

  it("an id call shows its store, its id and the topic", () => {
    expect(renderReadableLine("memory_forget", { reason: "ya no aplica", topic: "vivero", fact_id: 12 })).toBe(
      "Olvidar recuerdos · hecho: 12 · sobre: vivero · motivo: ya no aplica",
    );
    expect(renderReadableLine("memory_forget", { reason: "ya no aplica", topic: "vivero", exchange_id: 12 })).toBe(
      "Olvidar recuerdos · conversación: 12 · sobre: vivero · motivo: ya no aplica",
    );
  });

  it("a long topic and a long reason never push the id out of the line", () => {
    const line = renderReadableLine("memory_forget", {
      exchange_id: 123_456_789_012_345,
      topic: "vivero ".repeat(60),
      reason: "motivo ".repeat(60),
    })!;
    expect(line.length).toBeLessThanOrEqual(READABLE_CAP);
    expect(line).toContain("conversación: 123456789012345 · sobre: vivero");
  });
});

describe("a confirmed id call", () => {
  const add = (content: string, bank: string): number =>
    Number(
      getDatabase()
        .prepare("INSERT INTO conversations (bank, tags, content, trust_tier, source) VALUES (?, '[]', ?, 2, 'agent')")
        .run(bank, content).lastInsertRowid,
    );
  const forget = (id: number): Promise<string> =>
    memoryForgetTool.execute({ exchange_id: id, topic: "vivero", reason: "ya no aplica" });

  it("is a failure for each of the three refusals and a success when the row went", async () => {
    const other = add("taller uno", "mc-jarvis");
    const kept = add("vivero uno", "mc-system");
    const row = add("vivero dos", "mc-jarvis");
    for (const id of [77, kept, other]) {
      const result = await forget(id);
      expect(confirmedActionFailure("memory_forget", result), `id ${id}`).toBe(JSON.parse(result).error);
      expect(confirmedActionFailure("memory_forget", result)).toContain("nothing was deleted");
    }
    expect(confirmedActionFailure("memory_forget", await forget(row))).toBeNull();
  });
});
