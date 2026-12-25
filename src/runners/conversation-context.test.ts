import { describe, it, expect } from "vitest";
import { turnTagNote } from "../lib/turn-text.js";
import { renderConversationContext } from "./conversation-context.js";

describe("renderConversationContext", () => {
  it("renders empty string for absent or empty history (non-chat prompts stay byte-identical)", () => {
    expect(renderConversationContext(undefined)).toBe("");
    expect(renderConversationContext([])).toBe("");
  });

  it("renders turns with roles and flags the last user message as the live instruction", () => {
    const out = renderConversationContext([
      { role: "user", content: "Ya lo tienes. Cada archivo .md que generas" },
      { role: "assistant", content: "Sí — el mirror va a jarvis-kb." },
      {
        role: "user",
        content:
          "Primero establece el protocolo como debe ser, después haz un pase completo del KB",
      },
    ]);
    expect(out).toContain("## Conversación del hilo");
    expect(out).toContain("instrucción vigente");
    expect(out).toContain(
      "Usuario: Primero establece el protocolo como debe ser",
    );
    expect(out).toContain("Jarvis: Sí — el mirror va a jarvis-kb.");
    // The full instruction survives past any 60-char title truncation.
    expect(out).toContain("después haz un pase completo del KB");
  });

  it("opens the operator's earlier turn with its Mexico-City time, before the label; no other line has one", () => {
    // 2026-03-15 03:07 UTC is still 2026-03-14 in Mexico City.
    const exchangeAt = Date.UTC(2026, 2, 15, 3, 7);
    const out = renderConversationContext([
      { role: "user", content: "zz-dated", exchangeAt },
      { role: "assistant", content: "zz-reply", exchangeAt },
      { role: "user", content: "zz-undated" },
      { role: "assistant", content: "zz-reply-two" },
      { role: "user", content: "zz-current" },
    ]);
    expect(out.split("\n").slice(-5)).toEqual([
      "[2026-03-14 21:07] Usuario: zz-dated",
      "Jarvis: zz-reply",
      "Usuario: zz-undated",
      "Jarvis: zz-reply-two",
      "Usuario: zz-current",
    ]);
  });

  it("explains the times once, directly before the turns, and only when a turn shows one", () => {
    const first = { role: "user" as const, content: "zz-first" };
    const exchangeAt = Date.UTC(2026, 2, 15, 3, 7);
    const current = { role: "user" as const, content: "zz-current", exchangeAt };
    const dated = [{ ...first, exchangeAt }, current];
    const note = turnTagNote(dated);
    const out = renderConversationContext(dated);
    expect(out.split(note)).toHaveLength(2);
    expect(out).toContain(`\n${note}\n\n[2026-03-14 21:07] Usuario: zz-first\n`);
    const plain = renderConversationContext([first, current]);
    expect(out.replace(`${note}\n`, "").replace("[2026-03-14 21:07] ", "")).toBe(plain);
    for (const history of [[current], [first, current], [{ ...first, exchangeAt: 1 }, current]]) {
      expect(renderConversationContext(history)).not.toContain("HH:MM");
    }
  });
});
