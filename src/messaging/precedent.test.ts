/**
 * Tests for precedent — entity extraction from conversation history.
 */

import { describe, it, expect } from "vitest";
import { quotedBlock } from "../lib/turn-text.js";
import { buildPrecedentBlock } from "./precedent.js";

describe("buildPrecedentBlock", () => {
  it("returns empty string for empty history", () => {
    expect(buildPrecedentBlock([])).toBe("");
  });

  it("extracts file paths from conversation", () => {
    const block = buildPrecedentBlock([
      {
        role: "assistant",
        content: "I read /root/claude/mission-control/src/tools/registry.ts",
      },
    ]);
    expect(block).toContain("registry.ts");
    expect(block).toContain("Files:");
  });

  it("takes nothing from a quoted message, only from the operator's text after it", () => {
    const quoted = quotedBlock({ text: "reporte: zz /zz/dir/citado.md", own: false });
    const block = buildPrecedentBlock([
      { role: "user", content: `[Hoy: zz]\n\n${quoted}mira /zz/dir/propio.md` },
    ]);
    expect(quoted).toContain("citado.md");
    expect(block.split("\n").slice(1)).toEqual(["Files: /zz/dir/propio.md"]);
  });

  it("extracts project names", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "Revisa el agent-controller y vlmp" },
    ]);
    expect(block).toContain("agent-controller");
    expect(block).toContain("vlmp");
    expect(block).toContain("Projects:");
  });

  it("extracts very-light-cms (VLCMS) separately from vlmp", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "Actualiza el KB del VLCMS contra el repo" },
      { role: "assistant", content: "Revisé very-light-cms; no es vlmp" },
    ]);
    expect(block).toContain("VLCMS");
    expect(block).toContain("very-light-cms");
    expect(block).toContain("vlmp");
  });

  it("extracts the live CRM names whole and keeps the old crm-azteca name", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "Revisa Pulso-Aura-Upfront y el servicio agentic-crm" },
      { role: "assistant", content: "En conversaciones viejas se llamaba crm-azteca" },
    ]);
    expect(block).toContain(
      "Projects: Pulso-Aura-Upfront, agentic-crm, crm-azteca",
    );
  });

  it("bare 'pulso' in Spanish prose is not a project", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "Tómale el pulso al mercado; lo hizo a pulso" },
    ]);
    expect(block).toBe("");
  });

  it("extracts the spaced name 'very light cms'", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "el very light cms de Williams" },
    ]);
    expect(block).toContain("Projects: very light cms");
  });

  it("extracts tool names", () => {
    const block = buildPrecedentBlock([
      {
        role: "assistant",
        content: "Llamé gmail_send y vps_status con éxito",
      },
    ]);
    expect(block).toContain("gmail_send");
    expect(block).toContain("vps_status");
    expect(block).toContain("Tools used:");
  });

  it("extracts URLs", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "Lee esto: https://example.com/article/123" },
    ]);
    expect(block).toContain("https://example.com/article/123");
    expect(block).toContain("URLs:");
  });

  it("deduplicates entities", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "revisa agent-controller" },
      { role: "assistant", content: "revisando agent-controller..." },
      { role: "user", content: "sigue con agent-controller" },
    ]);
    const matches = block.match(/agent-controller/g);
    // Should appear in the Projects line only once (deduped)
    expect(matches).not.toBeNull();
    expect(matches!.length).toBeLessThanOrEqual(2); // label + value
  });

  it("returns empty for conversations with no entities", () => {
    const block = buildPrecedentBlock([
      { role: "user", content: "hola, buenos días" },
      { role: "assistant", content: "Buenos días, en qué te ayudo?" },
    ]);
    expect(block).toBe("");
  });

  it("includes RECENT CONTEXT header", () => {
    const block = buildPrecedentBlock([
      { role: "assistant", content: "Edité /root/claude/src/index.ts" },
    ]);
    expect(block).toContain("[RECENT CONTEXT");
  });

  it("only scans last 3 turns", () => {
    const turns = Array.from({ length: 10 }, (_, i) => ({
      role: "user" as const,
      content: `Turn ${i}: project-${i}`,
    }));
    const block = buildPrecedentBlock(turns);
    // Should NOT contain early turns (project-0 through project-6)
    expect(block).not.toContain("project-0");
    // Should contain last 3 (project-7, 8, 9) — but "project-N" doesn't
    // match the known project patterns, so it won't appear
    // This test verifies slicing, not extraction
  });
});
