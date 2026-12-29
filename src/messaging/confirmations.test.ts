/**
 * Tests for pending tool confirmation system.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  storePendingConfirmation,
  getPendingConfirmation,
  clearPendingConfirmation,
  detectConfirmationResponse,
  isPlainYes,
  voiceTranscript,
} from "./confirmations.js";
import {
  CONFIRM_CARD_MAX,
  READABLE_CAP,
  READABLE_FIELDS,
  READABLE_VALUE_CAP,
  READABLE_VERB,
  partialReplyRefusal,
  renderConfirmationCard,
  renderReadableLine,
} from "./confirmation-format.js";

describe("pendingConfirmations", () => {
  const tk = "whatsapp:group@g.us:sender@s.whatsapp.net";

  afterEach(() => {
    clearPendingConfirmation(tk);
  });

  it("stores and retrieves a pending confirmation", () => {
    storePendingConfirmation(tk, "gmail_send", { to: "user27@example.net" }, "send email");
    const pending = getPendingConfirmation(tk);
    expect(pending).not.toBeNull();
    expect(pending!.toolName).toBe("gmail_send");
    expect(pending!.args.to).toBe("user27@example.net");
    expect(pending!.summary).toBe("send email");
  });

  it("returns null when no pending exists", () => {
    expect(getPendingConfirmation("nonexistent")).toBeNull();
  });

  it("clears a pending confirmation", () => {
    storePendingConfirmation(tk, "gmail_send", {}, "test");
    clearPendingConfirmation(tk);
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it("overwrites existing pending for same thread", () => {
    storePendingConfirmation(tk, "gmail_send", { to: "user27@example.net" }, "first");
    storePendingConfirmation(tk, "gdrive_delete", { id: "xyz" }, "second");
    const pending = getPendingConfirmation(tk);
    expect(pending!.toolName).toBe("gdrive_delete");
    expect(pending!.summary).toBe("second");
  });
});

describe("detectConfirmationResponse", () => {
  // --- Confirmations (lax mode = default) ---
  it.each([
    "sí",
    "si",
    "dale",
    "hazlo",
    "procede",
    "adelante",
    "ok",
    "confirmo",
    "envíalo",
    "mándalo",
    "yes",
    "go ahead",
    "confirm",
    "send it",
    "claro",
    "por favor",
    // F5 fix — imperative-clitic forms previously missing
    "súbelo",
    "súbela",
    "súbelos",
    "súbelas",
    "créalo",
    "créala",
    "lánzalo",
    "lánzala",
    "tráelo",
    "tráela",
    "guárdalo",
    "guárdala",
    "agrégalo",
    "agrégala",
    "añádelo",
    "cámbialo",
    "modifícalo",
    "escríbelo",
    "actualízalo",
    "prográmalo",
    "descárgalo",
    "compártelo",
    "publícalo",
    "notifícalo",
    "bórralo", // borrar (already in fast-runner regex; now covered here too)
    "elimínalo",
    "actívalo",
    "desactívalo",
  ])("detects '%s' as confirm (lax)", (text) => {
    expect(detectConfirmationResponse(text)).toBe("confirm");
  });

  // --- Declines ---
  it.each([
    "no",
    "cancela",
    "cancelado",
    "alto",
    "para ya",
    "detente",
    "stop",
    "nope",
    "nel",
    "mejor no",
    "olvídalo",
    "don't",
    "never mind",
  ])("detects '%s' as decline", (text) => {
    expect(detectConfirmationResponse(text)).toBe("decline");
  });

  // C4 fix (round 2): bare `para` is the Spanish preposition, not a decline.
  // Regression-guard so a future "let's add common words back" doesn't
  // resurrect the false-decline class.
  it.each(["para mí", "para allá", "para que veas", "para él"])(
    "rejects '%s' as decline (C4 — Spanish preposition)",
    (text) => {
      expect(detectConfirmationResponse(text)).toBeNull();
    },
  );

  // --- Neither ---
  it("returns null for ambiguous/unrelated messages", () => {
    expect(detectConfirmationResponse("qué hora es")).toBeNull();
    expect(detectConfirmationResponse("busca en google algo")).toBeNull();
  });

  it("returns null for long messages (>60 chars)", () => {
    expect(
      detectConfirmationResponse(
        "sí pero antes quiero que revises el contenido del correo porque no estoy seguro de que esté bien redactado",
      ),
    ).toBeNull();
  });

  it("strips WhatsApp group prefix before matching", () => {
    expect(
      detectConfirmationResponse(
        "[Grupo: 120363406840386770, De: 11274322710552]\nsí",
      ),
    ).toBe("confirm");
  });

  it("strips WhatsApp group prefix for decline", () => {
    expect(
      detectConfirmationResponse(
        "[Grupo: 120363406840386770, De: 11274322710552]\nno",
      ),
    ).toBe("decline");
  });

  // --- F5 audit fix: strict mode for destructive ops ---
  describe("strict mode (destructive-hint carve-out)", () => {
    it.each([
      "sí",
      "si",
      "claro",
      "ok",
      "yes",
      "confirmo",
      "confirm",
      "approved",
    ])("detects '%s' as confirm in strict mode", (text) => {
      expect(detectConfirmationResponse(text, { strict: true })).toBe(
        "confirm",
      );
    });

    // C2 fix: destructive-aligned clitics MUST confirm in strict mode.
    // The reply verb matches the op type (e.g. "Bórralo" → delete tool).
    it.each([
      "bórralo",
      "bórrala",
      "bórralos",
      "bórralas",
      "elimínalo",
      "elimínala",
      "elimínalos",
      "elimínalas",
      "quítalo",
      "quítala",
      "remuévelo",
      "desactívalo",
      "deshabilítalo",
    ])("destructive clitic '%s' confirms in strict mode", (text) => {
      expect(detectConfirmationResponse(text, { strict: true })).toBe(
        "confirm",
      );
    });

    // Op-indifferent action verbs DO confirm in strict mode — they mean
    // "go ahead with whatever you proposed" regardless of op type. Refined
    // round-2 audit: dropping them was a regression on the deletion two-step
    // where users naturally reply "Dale" to "¿Confirmo la eliminación?".
    it.each(["dale", "hazlo", "procede", "adelante", "ejecuta"])(
      "op-indifferent action verb '%s' confirms in strict mode",
      (text) => {
        expect(detectConfirmationResponse(text, { strict: true })).toBe(
          "confirm",
        );
      },
    );

    it.each([
      // Non-destructive clitic forms must NOT confirm a destructive op —
      // verb/op-type mismatch (e.g. "Súbelo" replying to a delete prompt).
      "súbelo", // upload verb to delete op = mismatch
      "lánzalo", // launch verb to delete op = mismatch
      "créalo", // create verb to delete op = mismatch
      "envíalo", // send verb to delete op = mismatch
      "guárdalo", // save verb to delete op = mismatch
    ])(
      "rejects non-destructive clitic '%s' in strict mode (verb/op mismatch)",
      (text) => {
        expect(detectConfirmationResponse(text, { strict: true })).toBeNull();
      },
    );

    // C1 fix: bare `va` and `go` were removed from GENERIC_CONFIRM_SRC.
    // These over-fired on common incidental utterances. Cover the regression
    // explicitly so a future loosening doesn't quietly bring them back.
    it.each(["va para allá", "va a casa", "go away", "go to hell", "go home"])(
      "rejects incidental '%s' in strict mode (C1 regression guard)",
      (text) => {
        expect(detectConfirmationResponse(text, { strict: true })).toBeNull();
      },
    );

    // Note: "si quieres" still passes strict because `s[ií]` is followed by
    // whitespace — that's a definitional ambiguity ("yes, if you want" vs
    // "if you want"). Acceptable false-positive: declines via "no" still
    // win, and the user's "si quieres" reads as conditional consent in any
    // confirmation flow context.

    it("declines still match in strict mode (declines are conservative)", () => {
      expect(detectConfirmationResponse("no", { strict: true })).toBe(
        "decline",
      );
      expect(detectConfirmationResponse("cancela", { strict: true })).toBe(
        "decline",
      );
    });

    it("strict mode tightens length threshold (30 chars)", () => {
      // 29 chars — passes
      expect(
        detectConfirmationResponse("sí adelante con la operación", {
          strict: true,
        }),
      ).toBe("confirm");
      // 50+ chars — rejected even with leading "sí"
      expect(
        detectConfirmationResponse(
          "sí pero antes verifica que no haya errores en el archivo",
          { strict: true },
        ),
      ).toBeNull();
    });
  });

  // --- F5 audit fix: reply vocabulary by op family ---
  // W1 round-2 audit fix: this is NOT a true producer/consumer coupling test
  // (it doesn't run the LLM-side prompts through any producer code path).
  // It pins a representative reply corpus per op family so the consumer regex
  // stays comprehensive. A real coupling test would extract LLM-prompt strings
  // from tool descriptions and assert each elicits at least one matching reply.
  // Tracked as W1 in `docs/audit/v7.6-gatekeepers.md`.
  describe("reply vocabulary by op family", () => {
    const cases: Array<{ llmPrompt: string; replies: string[] }> = [
      {
        llmPrompt: "¿Subo el archivo?",
        replies: ["sí", "súbelo", "dale", "adelante", "hazlo"],
      },
      {
        llmPrompt: "¿Creo el evento?",
        replies: ["sí", "créalo", "ok", "dale"],
      },
      {
        llmPrompt: "¿Lanzo el experimento?",
        replies: ["sí", "lánzalo", "adelante", "procede"],
      },
      {
        llmPrompt: "¿Envío el correo?",
        replies: ["sí", "envíalo", "mándalo", "ok", "dale"],
      },
      {
        llmPrompt: "¿Guardo la nota?",
        replies: ["sí", "guárdalo", "guárdala", "dale"],
      },
      {
        llmPrompt: "¿Publico el post?",
        replies: ["sí", "publícalo", "dale"],
      },
      {
        llmPrompt: "¿Borro la tarea?",
        replies: ["sí", "bórrala", "elimínalas", "dale"],
      },
      {
        llmPrompt: "¿Actualizo el status?",
        replies: ["sí", "actualízalo", "dale"],
      },
    ];

    for (const { llmPrompt, replies } of cases) {
      for (const reply of replies) {
        it(`'${llmPrompt}' → '${reply}' confirms`, () => {
          expect(detectConfirmationResponse(reply)).toBe("confirm");
        });
      }
    }
  });

  // --- R2 round-2 audit fix: syntactic guards on regex source ---
  // Trip CI if a future "just add the verb back" diff re-introduces the
  // bugs the round-2 audit caught.
  describe("regex source syntactic guards (round-2 audit R2)", () => {
    it("strict mode does NOT contain non-destructive clitic stems", async () => {
      const { buildConfirmRegex } = await import("./confirmation-verbs.js");
      const src = buildConfirmRegex("strict").source;
      // Non-destructive clitic stems that must NOT appear in strict mode.
      // If any future diff adds them back, this test fails.
      const nonDestructiveStems = [
        "s[uú]b", // subir
        "cr[eé]", // crear
        "l[aá]nz", // lanzar
        "tr[aá]", // traer
        "gu[aá]rd", // guardar
        "agr[eé]g", // agregar
        "modif[ií]c", // modificar
        "escr[ií]b", // escribir
        "actual[ií]z", // actualizar
        "env[ií]", // enviar
        "m[aá]nd", // mandar
      ];
      for (const stem of nonDestructiveStems) {
        expect(src).not.toContain(stem);
      }
    });

    it("strict mode DOES contain destructive-aligned clitic stems", async () => {
      const { buildConfirmRegex } = await import("./confirmation-verbs.js");
      const src = buildConfirmRegex("strict").source;
      const destructiveStems = ["b[oó]rr", "elim[ií]n", "qu[ií]t"];
      for (const stem of destructiveStems) {
        expect(src).toContain(stem);
      }
    });

    it("decline regex does NOT contain bare 'para' (C4 — Spanish preposition)", async () => {
      const { buildDeclineRegex } = await import("./confirmation-verbs.js");
      const src = buildDeclineRegex().source;
      // Bare `para` would be `|para|` (alternation-bounded); the compound
      // `para\s+ya` is allowed.
      expect(src).not.toMatch(/\|para\|/);
      expect(src).toMatch(/para\\s\+ya/);
    });
  });
});

describe("isPlainYes: a yes that says nothing else", () => {
  it.each([
    "sí",
    "Sí.",
    "sí, sí",
    "sí por favor",
    "sí, porfa",
    "por favor",
    "ok, gracias",
    "sí, muchas gracias Jarvis",
    "yes please",
    "yes, thank you!",
    "claro que sí",
    "sí, envíalo",
    "ok, dale… ¡adelante!",
    "[Grupo: 1, De: 2]\nsí, dale",
    "sí, está bien",
    "si esta bien",
    "sí, correcto",
    "sí, todo bien",
    "sí, así está bien",
    "sí, tal cual",
    "sí, así es",
    "sí, envíalo ya",
    "sí, ahora mismo",
    "sí, perfecto, gracias",
    "sí, exacto",
    "sí, de acuerdo",
    "sí, por supuesto",
    "sí, desde luego",
    "sí, va",
    "sí, vale",
    "sí 👍",
    "sí 👍🏽❤️",
    "sí, 🙏 gracias",
    "sí al 1",
    "sí, el 1",
    "sí al primero",
    "sí, la primera",
    "sí ✅",
    "si, si, si",
  ])("«%s» is plain", (text) => {
    expect(detectConfirmationResponse(text)).toBe("confirm");
    expect(isPlainYes(text)).toBe(true);
  });

  it.each([
    "sí, pero mándalo a otro",
    "sí al 2",
    "sí al 1 y al 2",
    "sí al 1.5",
    "sí, a la 1",
    "sí, el 1 de enero",
    "sí, el segundo",
    "sí, está bien, pero mañana",
    "sí, correcto, aunque cambia el título",
    "sí, si está bien",
    "ok, si ya está bien",
    "sí, ya no",
    "sí, ahora no",
    "sí, perfecto, no",
    "sí, ya está",
    "sí, a las 5",
    "sí, todo",
    "sí 👍 pero mañana",
    "si, si si está bien",
    "sí, porque si",
    "sí, dos",
    "sí, opción 2",
    "sí, 11",
    "sí, pásaselo",
    "sí, envíaselo a Ana",
    "sí, no",
    "sí. Cancela",
    "si quieres",
    "por favor busca el clima",
    "sí, haz lo otro",
    "ok y luego bórralo",
    "sí jarvisito",
    "[Grupo: 1, De: 2]\nsí, mañana",
  ])("«%s» opens as a yes and says more", (text) => {
    expect(detectConfirmationResponse(text)).toBe("confirm");
    expect(isPlainYes(text)).toBe(false);
  });

  // The bar: two fixed tables. The test only narrows, so a form that is in
  // neither table and is not known asks once, by design.
  const MUST_BE_PLAIN = [
    "sí", "si", "Sí.", "si.", "Sí!", "si!!", "SÍ", "SI", "sí 👍", "sí 👌🏽",
    "sí, listo", "sí, seguro", "sí, confirmado", "sí, bien", "sí, me parece bien",
    "sí, por fa", "sí, plis", "yes, sure", "sí, ejecútalo", "sí, hágalo",
    "sí, gracias", "sí por favor", "si si", "claro que sí", "claro que si, gracias",
    "claro que si dale", "sí Jarvis, dale", "sí, envíalo ya", "sí, bórralo ahora", "sí al 1",
    "ok, bien gracias", "sí, está bien", "sí, vale, bien", "claro que si", "claro que si está bien",
    "sí, listo ya", "ok, confirmado gracias",
  ];
  it.each(MUST_BE_PLAIN.flatMap((t) => [t, `sí, ${t}`]))("bar: «%s» must be plain", (text) => {
    expect(detectConfirmationResponse(text)).toBe("confirm");
    expect(isPlainYes(text)).toBe(true);
  });

  it.each([
    "sí, si confirmo", "dale si ok",
    "sí, 2", "sí, el 1 de enero", "sí, el 1/2", "sí, 1.5", "sí, al 1.5", "sí, 1%", "sí, al 1%", "sí, $1", "sí, $100",
    "sí, 1", "sí 1️⃣", "sí, uno", "sí, opción 1", "sí, opción uno",
    "sí?", "sí, ¿seguro?", "sí, seguro?", "sí, ¿listo",
    "sí, envíaselo", "sí, bórraselos",
    "sí, pero mañana", "sí, a las 5", "sí, y borra el otro",
    "sí, listo 👎", "sí :)", "sí - dale", "sí, *dale*",
    "sí, hazlo bien", "sí, escríbelo bien", "sí, cámbialo bien", "sí, bórralas, bien", "dale bien",
    "ok, que si está bien", "confirmo que si está bien",
    "sí, ya listo", "ok ya confirmado",
    "sí, vaya", "sí, yaya",
  ])("bar: «%s» must ask", (text) => {
    expect(detectConfirmationResponse(text)).toBe("confirm");
    expect(isPlainYes(text)).toBe(false);
  });

  it.each(["👎", "❌", "🚫", "⛔", "🛑", "✋", "🙅", "\u2717", "\u2718", "\u2716", "\u274E", "\u{1F91A}"])(
    "bar: a yes with the refusing symbol %s must ask: spaced, with a skin tone, glued",
    (symbol) => {
      const forms = [`sí ${symbol}`, `sí ${symbol}\uFE0F`, `sí ${symbol}🏽`, `sí${symbol}`, `sí, listo${symbol}`];
      expect(forms.filter(isPlainYes)).toEqual([]);
    },
  );

  it("bar: «dile que si puede» is no plain yes", () => {
    expect(isPlainYes("dile que si puede")).toBe(false);
  });

  it("a question mark in the group's name is not the message's", () => {
    expect(isPlainYes("[Grupo: ¿Qué?, De: 2]\nsí")).toBe(true);
  });
});

describe("voiceTranscript", () => {
  const HEADER = "[Audio: 3s, 12KB, confianza 98%]";
  it.each([
    ["the telegram shape", `${HEADER}\n\nTranscripción:\nSí.`, "Sí."],
    ["no label line", `${HEADER}\nno`, "no"],
    ["an opening exclamation mark", `${HEADER}\n\nTranscripción:\n¡Sí!`, "Sí!"],
    ["a group message", `[Grupo: 1, De: 2]\n${HEADER}\n\nTranscripción:\nno`, "no"],
    ["a caption", `sí\n\n${HEADER}\n\nTranscripción:\nno`, null],
    ["no transcript", "[Audio: 3s — no se pudo transcribir]", null],
    ["a typed message", "sí", null],
  ])("%s", (_, text, expected) => {
    expect(voiceTranscript(text)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Durable approval records (2026-09-12) — real :memory: DB, not mocked.
// ---------------------------------------------------------------------------

import { beforeEach, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import {
  _resetPendingConfirmationsForTests,
  argsSha256,
  resolvePendingConfirmation,
} from "./confirmations.js";

interface Row {
  id: number;
  tool: string;
  args_sha256: string;
  decision: string;
  approver: string | null;
  decided_at: string | null;
  requested_at: string;
}

function rows(tk: string): Row[] {
  return getDatabase()
    .prepare(
      "SELECT id, tool, args_sha256, decision, approver, decided_at, requested_at FROM tool_approvals WHERE thread_key = ? ORDER BY id",
    )
    .all(tk) as Row[];
}

describe("tool_approvals durability", () => {
  const tk = "telegram:12345";
  const args = { to: "user5@example.com", subject: "Hola", body: "x" };

  beforeEach(() => {
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
  });

  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.restoreAllMocks();
  });

  it("writes a pending row bound to the args hash", () => {
    storePendingConfirmation(tk, "gmail_send", args, "gmail_send(to: user5@example.com)");
    const r = rows(tk);
    expect(r).toHaveLength(1);
    expect(r[0].decision).toBe("pending");
    expect(r[0].args_sha256).toBe(argsSha256(args));
    expect(getPendingConfirmation(tk)?.approvalId).toBe(r[0].id);
  });

  it("W-C: the stored summary keeps every key field (no 500-char cut of the rendered line)", () => {
    const wide = {
      to: "a".repeat(200),
      cc: "c".repeat(200),
      bcc: "b".repeat(200),
      subject: "s".repeat(200),
      body: "y".repeat(500),
    };
    const summary = renderConfirmationSummary("gmail_send", wide);
    expect(summary.length).toBeGreaterThan(500);
    storePendingConfirmation(tk, "gmail_send", wide, summary);
    const row = getDatabase()
      .prepare("SELECT summary FROM tool_approvals WHERE thread_key = ?")
      .get(tk) as { summary: string };
    expect(row.summary).toBe(summary);
  });

  it("argsSha256 is key-order insensitive and value sensitive", () => {
    expect(argsSha256({ a: 1, b: [1, { c: 2 }] })).toBe(argsSha256({ b: [1, { c: 2 }], a: 1 }));
    expect(argsSha256({ to: "user5@example.com" })).not.toBe(argsSha256({ to: "user5@example.com " }));
  });

  it("confirming records approver + decided_at and returns the exact operation", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    const approved = resolvePendingConfirmation(tk, "confirmed", "sender-42");
    expect(approved?.toolName).toBe("gmail_send");
    expect(approved?.args).toEqual(args);
    const [r] = rows(tk);
    expect(r.decision).toBe("confirmed");
    expect(r.approver).toBe("sender-42");
    expect(r.decided_at).not.toBeNull();
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it("declining closes the row and returns null", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    expect(resolvePendingConfirmation(tk, "declined", "sender-42")).toBeNull();
    expect(rows(tk)[0].decision).toBe("declined");
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it("survives a restart: the map is empty but the pending row rehydrates", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    _resetPendingConfirmationsForTests(); // simulate process restart
    const p = getPendingConfirmation(tk);
    expect(p?.toolName).toBe("gmail_send");
    expect(p?.args).toEqual(args);
    const approved = resolvePendingConfirmation(tk, "confirmed", "sender-42");
    expect(approved?.args).toEqual(args);
    expect(rows(tk)[0].decision).toBe("confirmed");
  });

  it("an expired row does not rehydrate and is closed as expired", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    getDatabase()
      .prepare("UPDATE tool_approvals SET requested_at = '2026-01-01T00:00:00.000Z' WHERE thread_key = ?")
      .run(tk);
    _resetPendingConfirmationsForTests();
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(rows(tk)[0].decision).toBe("expired");
  });

  it("a mutated pending op never executes: hash mismatch → null + superseded", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    const pending = getPendingConfirmation(tk)!;
    (pending.args as Record<string, unknown>).to = "user34@mail.example.com"; // tamper in place
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolvePendingConfirmation(tk, "confirmed", "sender-42")).toBeNull();
    expect(warn).toHaveBeenCalled();
    expect(rows(tk)[0].decision).toBe("superseded");
  });

  it("a decision stamps only the row the user saw, even if an older row is still pending (W-2)", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s1");
    // Simulate a lost supersede write: force the first row back to pending.
    getDatabase().prepare("UPDATE tool_approvals SET decision = 'pending' WHERE thread_key = ?").run(tk);
    storePendingConfirmation(tk, "jarvis_file_delete", { path: "NorthStar/vision.md" }, "s2");
    getDatabase().prepare("UPDATE tool_approvals SET decision = 'pending' WHERE thread_key = ?").run(tk);
    const approved = resolvePendingConfirmation(tk, "confirmed", "operator");
    expect(approved?.toolName).toBe("jarvis_file_delete");
    const r = rows(tk);
    expect(r.map((x) => [x.tool, x.decision])).toEqual([
      ["gmail_send", "pending"],
      ["jarvis_file_delete", "confirmed"],
    ]);
  });

  it("a failed durable write is visible in the journal, never silent (W-3)", () => {
    closeDatabase();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    storePendingConfirmation(tk, "gmail_send", args, "s");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("approval record not written"));
    expect(getPendingConfirmation(tk)?.approvalId).toBeUndefined();
    initDatabase(":memory:"); // afterEach closes it
  });

  it("a new pending for the same thread supersedes the previous row", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s1");
    storePendingConfirmation(tk, "jarvis_file_delete", { path: "x.md" }, "s2");
    const r = rows(tk);
    expect(r.map((x) => [x.tool, x.decision])).toEqual([
      ["gmail_send", "superseded"],
      ["jarvis_file_delete", "pending"],
    ]);
  });

  it("clearPendingConfirmation with no decision closes the row as superseded", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    clearPendingConfirmation(tk);
    expect(rows(tk)[0].decision).toBe("superseded");
  });
});

import { renderConfirmationSummary } from "./confirmations.js";
import { formatForTelegram } from "./formatter.js";

describe("renderConfirmationSummary (audit 2026-09-30 W1)", () => {
  it("names key fields first, then the rest as compact JSON — nested values never [object Object]", () => {
    const line = renderConfirmationSummary("gmail_send", {
      body: { html: "<p>hola</p>" },
      subject: "Reporte",
      to: "user27@example.net",
      cc: ["user35@corp.example.org"],
      attachments: [{ name: "r.pdf" }],
    });
    expect(line).toBe(
      'gmail_send(to: user27@example.net, cc: ["user35@corp.example.org"], subject: Reporte, {"attachments":[{"name":"r.pdf"}],"body":{"html":"<p>hola</p>"}})',
    );
    expect(line).not.toContain("[object Object]");
  });

  it("delete tools show the path / id they touch", () => {
    expect(renderConfirmationSummary("wp_delete", { id: 7 })).toBe(
      "wp_delete(id: 7)",
    );
    expect(
      renderConfirmationSummary("jarvis_file_delete", { path: "notes/a.md" }),
    ).toBe("jarvis_file_delete(path: notes/a.md)");
  });

  it("google_workspace_cli shows the exact gws argv it will run", () => {
    expect(
      renderConfirmationSummary("google_workspace_cli", {
        service: "chat",
        resource: "spaces.messages",
        method: "create",
        params: { parent: "spaces/AAAA" },
        json: { text: "hola" },
      }),
    ).toBe(
      'google_workspace_cli(gws chat spaces messages create --params {"parent":"spaces/AAAA"} --json {"text":"hola"})',
    );
  });

  it("caps each key value and the whole line", () => {
    const line = renderConfirmationSummary("gmail_send", {
      to: "x".repeat(500),
      body: "y".repeat(2000),
    });
    expect(line).toContain(`to: ${"x".repeat(120)}…`);
    expect(line.length).toBe(400);
    expect(line.endsWith("…)")).toBe(true);
  });

  it("W-C: per-tool key fields come first and the line cap clips the JSON tail, never a key field", () => {
    const text = "t".repeat(110);
    const tweet = renderConfirmationSummary("tweet_post", {
      media: [{ alt: "z".repeat(600) }],
      text,
      reply_to_id: "1790000000000000000",
      account: "eurekamd",
    });
    expect(
      tweet.startsWith(
        `tweet_post(account: eurekamd, reply_to_id: 1790000000000000000, text: ${text}, {"media":`,
      ),
    ).toBe(true);
    expect(tweet.length).toBe(400);
    expect(tweet.endsWith("…)")).toBe(true);

    // Key fields beyond the cap stay whole (each value capped at 120 only).
    const mail = renderConfirmationSummary("gmail_send", {
      to: "a".repeat(200),
      cc: "c".repeat(200),
      bcc: "b".repeat(200),
      subject: "s".repeat(200),
      body: "y".repeat(500),
    });
    expect(mail).toContain(`bcc: ${"b".repeat(120)}…`);
    expect(mail).toContain(`subject: ${"s".repeat(120)}…`);
    expect(mail.endsWith(", …)")).toBe(true);

    expect(
      renderConfirmationSummary("wp_raw_api", {
        body: { status: "draft" },
        site: "radar",
        path: "/wp/v2/posts/9",
        method: "DELETE",
      }),
    ).toBe(
      'wp_raw_api(method: DELETE, path: /wp/v2/posts/9, site: radar, {"body":{"status":"draft"}})',
    );
    expect(
      renderConfirmationSummary("run_schedule", { schedule_id: "sch-1" }),
    ).toBe("run_schedule(schedule_id: sch-1)");
    expect(
      renderConfirmationSummary("delete_schedule", {
        schedule_id: "sch-2",
        reason: "x",
      }),
    ).toBe('delete_schedule(schedule_id: sch-2, {"reason":"x"})');
  });

  it("round 3 (2a): the JSON tail puts short values first, so free text is what the cap clips", () => {
    const line = renderConfirmationSummary("crm_update", {
      notes: "n".repeat(500),
      deal_id: "D-42",
    });
    expect(line.startsWith('crm_update({"deal_id":"D-42","notes":"nnn')).toBe(
      true,
    );
    expect(line.length).toBe(400);
  });

  it("round 3 (2b): per-tool key fields keep the load-bearing args ahead of free text", () => {
    expect(
      renderConfirmationSummary("jarvis_dev", {
        body: "b".repeat(500),
        action: "merge",
      }),
    ).toMatch(/^jarvis_dev\(action: merge, \{"body":"b+…\)$/);
    const cal = renderConfirmationSummary("calendar_create", {
      title: "Reunión",
      description: "d".repeat(600),
      start: "2026-10-01T10:00:00-06:00",
      end: "2026-10-01T11:00:00-06:00",
      attendees: ["user36@team.example.net"],
    });
    expect(cal).toContain(
      'calendar_create(start: 2026-10-01T10:00:00-06:00, end: 2026-10-01T11:00:00-06:00, attendees: ["user36@team.example.net"], {"title":"Reunión","description":"ddd',
    );
    expect(
      renderConfirmationSummary("gdrive_share", {
        file_id: "f1",
        email: "user37@shop.example.com",
        role: "writer",
      }),
    ).toBe("gdrive_share(file_id: f1, email: user37@shop.example.com, role: writer)");
    expect(
      renderConfirmationSummary("wp_plugins", {
        site: "radar",
        action: "deactivate",
        plugin: "akismet",
      }),
    ).toBe("wp_plugins(site: radar, action: deactivate, plugin: akismet)");
    expect(
      renderConfirmationSummary("wp_publish", {
        content: "c".repeat(900),
        site: "radar",
        status: "publish",
        post_id: 9,
        slug: "w40",
      }),
    ).toMatch(
      /^wp_publish\(site: radar, status: publish, post_id: 9, slug: w40, \{"content":"c+…\)$/,
    );
    // wp_raw_api has no `endpoint` param: it is not a key field.
    expect(
      renderConfirmationSummary("wp_raw_api", {
        endpoint: "x",
        method: "GET",
        path: "/p",
        site: "s",
      }),
    ).toBe('wp_raw_api(method: GET, path: /p, site: s, {"endpoint":"x"})');
  });

  it("round 3 (2c): a truncated array says how many items it holds", () => {
    const paths = Array.from({ length: 30 }, (_, i) => `notes/n${i}.md`);
    const line = renderConfirmationSummary("jarvis_files_batch_delete", {
      paths,
    });
    expect(line).toMatch(
      /^jarvis_files_batch_delete\(paths: \["notes\/n0\.md","notes\/n1\.md",.*,…\] \(30 total\)\)$/,
    );
    // An array that fits renders whole, without a count.
    expect(
      renderConfirmationSummary("jarvis_files_batch_delete", {
        paths: ["a.md", "b.md"],
      }),
    ).toBe('jarvis_files_batch_delete(paths: ["a.md","b.md"])');
  });

  it("round 3 (3): a raw newline in a gws argv word is escaped, never a line break", () => {
    const line = renderConfirmationSummary("google_workspace_cli", {
      service: "gmail",
      resource: "users.messages",
      method: "send\n*x*",
    });
    expect(line).not.toMatch(/[\r\n`]/);
    expect(line).toBe(
      'google_workspace_cli(gws gmail users messages "send\\n*x*")',
    );
    // The router shows it as inline code: one intact <code> span on Telegram.
    const html = formatForTelegram(`🔐 \`${line}\``).join("");
    expect(html).toBe(
      '🔐 <code>google_workspace_cli(gws gmail users messages "send\\n*x*")</code>',
    );
  });

  it("W-C: the line is one line with no backtick, so it can sit in inline code", () => {
    const line = renderConfirmationSummary("gmail_send", {
      to: "a`user38@example.org",
      subject: "linea1\nlinea2",
      body: "`x`",
    });
    expect(line).not.toMatch(/[`\n]/);
    expect(line).toBe(
      'gmail_send(to: "a\\u0060user38@example.org", subject: "linea1\\nlinea2", {"body":"\\u0060x\\u0060"})',
    );
  });
});

// ---------------------------------------------------------------------------
// Operator rulings 2026-10-01 — schedule card line + one expiry notice.
// ---------------------------------------------------------------------------

import { renderExpiryNotice } from "./confirmations.js";
import { toolRegistry } from "../tools/registry.js";
import type { Tool } from "../tools/types.js";

function stubTool(name: string, requiresConfirmation: boolean): Tool {
  return {
    name,
    requiresConfirmation,
    definition: {
      type: "function",
      function: { name, description: name, parameters: { type: "object", properties: {} } },
    },
    execute: async () => "{}",
  };
}

describe("renderConfirmationSummary — schedule_task (ruling 2026-10-01)", () => {
  beforeEach(() => {
    toolRegistry.register(stubTool("gmail_send", true));
    toolRegistry.register(stubTool("tweet_post", true));
    toolRegistry.register({ ...stubTool("web_search", false), readOnlyHint: true });
    // Not read-only (the stub's hint is unset): one exempt name, one not.
    toolRegistry.register(stubTool("memory_store", false));
    toolRegistry.register(stubTool("shell_exec", false));
  });

  it("names the schedule's high-risk tools and its cadence after the exact call", () => {
    const line = renderConfirmationSummary("schedule_task", {
      description: "Busca noticias",
      cron: "0 8 * * *",
      tools: ["web_search", "gmail_send"],
      delivery: "email",
      email_to: "user40@example.org",
      name: "Reporte",
    });
    expect(line).toBe(
      'schedule_task(name: Reporte, cron: 0 8 * * *, tools: ["web_search","gmail_send"], delivery: email, email_to: user40@example.org, {"description":"Busca noticias"}) · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)',
    );
  });

  it("names a high-risk tool even when the tools array is truncated; email delivery implies gmail_send", () => {
    const tools = [...Array.from({ length: 20 }, (_, i) => `tool_number_${i}`), "tweet_post"];
    // Registered low-risk tools (an unregistered name is itself risky).
    tools.slice(0, 20).forEach((t) =>
      toolRegistry.register({ ...stubTool(t, false), readOnlyHint: true, destructiveHint: false }),
    );
    const line = renderConfirmationSummary("schedule_task", {
      name: "R",
      cron: "*/30 * * * *",
      tools,
      delivery: "both",
    });
    expect(line).toContain("(21 total)");
    expect(line).not.toContain('"tweet_post"');
    expect(line).toMatch(
      / · usará sin pedir confirmación: tweet_post, gmail_send \(cadencia: \*\/30 \* \* \* \*\)$/,
    );
    expect(line).not.toMatch(/[`\n]/);
  });

  it("no suffix for a schedule whose tools are all read-only; other tools unchanged", () => {
    const line = renderConfirmationSummary("schedule_task", {
      name: "R",
      cron: "0 8 * * *",
      tools: ["web_search"],
      delivery: "telegram",
    });
    expect(line).toBe(
      'schedule_task(name: R, cron: 0 8 * * *, tools: ["web_search"], delivery: telegram)',
    );
    expect(renderConfirmationSummary("gmail_send", { to: "user5@example.com", tools: ["tweet_post"] })).toBe(
      'gmail_send(to: user5@example.com, {"tools":["tweet_post"]})',
    );
  });

  it("fold 1 W2: the suffix also names a declared tool-set carrier and an unloaded MCP name", () => {
    const line = renderConfirmationSummary("schedule_task", {
      name: "R",
      cron: "0 8 * * *",
      tools: ["web_search", "batch_decompose", "schedule_task", "xpoz__post"],
      delivery: "telegram",
    });
    expect(line).toMatch(
      / · usará sin pedir confirmación: batch_decompose \(puede usar cualquier herramienta\), schedule_task \(puede usar cualquier herramienta\), xpoz__post \(puede usar cualquier herramienta\) \(cadencia: diario 08:00\)$/,
    );
  });

  it("re-audit 2026-10-03: carriers and unregistered names are marked; a high-risk tool is not", () => {
    const line = renderConfirmationSummary("schedule_task", {
      name: "R",
      cron: "0 8 * * *",
      tools: ["gmail_send", "batch_decompose", "made_up_tool"],
      delivery: "telegram",
    });
    expect(line).toMatch(
      / · usará sin pedir confirmación: gmail_send, batch_decompose \(puede usar cualquier herramienta\), made_up_tool \(puede usar cualquier herramienta\) \(cadencia: diario 08:00\)$/,
    );
  });

  it("re-audit 2026-10-03: the risky list on the card is capped at 5 names, then 'y N más'", () => {
    const risky = Array.from({ length: 8 }, (_, i) => `unloaded_${i}`);
    const line = renderConfirmationSummary("schedule_task", {
      name: "R",
      cron: "0 8 * * *",
      tools: ["gmail_send", ...risky],
      delivery: "telegram",
    });
    const suffix = line.slice(line.indexOf(" · usará"));
    expect(suffix).toBe(
      " · usará sin pedir confirmación: gmail_send, unloaded_0 (puede usar cualquier herramienta), unloaded_1 (puede usar cualquier herramienta), unloaded_2 (puede usar cualquier herramienta), unloaded_3 (puede usar cualquier herramienta) y 4 más (cadencia: diario 08:00)",
    );
  });

  it("the suffix names the command tool and not an exempt name the schedule also carries", () => {
    const line = renderConfirmationSummary("schedule_task", {
      name: "R",
      cron: "0 8 * * *",
      tools: ["web_search", "memory_store", "shell_exec"],
      delivery: "telegram",
    });
    expect(line).toBe(
      'schedule_task(name: R, cron: 0 8 * * *, tools: ["web_search","memory_store","shell_exec"], delivery: telegram) · usará sin pedir confirmación: shell_exec (cadencia: diario 08:00)',
    );
  });

  it("a backtick or newline in the cron cannot break the inline-code line", () => {
    const line = renderConfirmationSummary("schedule_task", {
      cron: "0 8 * * *`\n",
      tools: ["gmail_send"],
    });
    expect(line).not.toMatch(/[`\n]/);
  });
});

import { scheduledToolsNeedingApproval } from "../tools/task-executor.js";

describe("schedule card — the risky tools are listed strongest first", () => {
  /** Registered, not read-only; Rule-of-Two hints set so no stub is a trifecta. */
  const stub = (name: string, extra: Partial<Tool>): Tool => ({
    ...stubTool(name, false),
    untrustedInputHint: false,
    sensitiveAccessHint: false,
    ...extra,
  });
  /** Declared weakest first; `t_unknown` is not registered. */
  const DECLARED = ["t_low_nd", "t_low_d", "t_med_rc", "t_med_d", "t_unknown", "t_high"];
  const UNLOADED = Array.from({ length: 5 }, (_, i) => `t_unloaded_${i}`);
  const ALL = [...DECLARED, ...UNLOADED, "t_med_nc", "t_med_rc_only", "batch_decompose"];
  const card = (tools: string[]) =>
    renderConfirmationSummary("schedule_task", { name: "R", cron: "0 8 * * *", tools, delivery: "telegram" });
  /** Names the card shows, in the order it shows them. */
  const shownOrder = (line: string) => {
    const suffix = line.slice(line.indexOf(" · "));
    return ALL.filter((t) => suffix.includes(`${t},`) || suffix.includes(`${t} `))
      .sort((x, y) => suffix.indexOf(x) - suffix.indexOf(y));
  };

  beforeEach(() => {
    toolRegistry.register(stub("t_low_nd", { destructiveHint: false }));
    toolRegistry.register(stub("t_low_d", {}));
    toolRegistry.register(stub("t_med_d", { riskTier: "medium" }));
    toolRegistry.register(stub("t_med_rc", { riskTier: "medium", destructiveHint: false, requiresConfirmation: true }));
    toolRegistry.register(stub("t_high", { requiresConfirmation: true }));
  });

  it("high tier, then carriers and unregistered names, then medium, then low; destructive before confirm-required inside a tier", () => {
    const line = card(DECLARED);
    expect(shownOrder(line)).toEqual(["t_high", "t_unknown", "t_med_d", "t_med_rc", "t_low_d"]);
    expect({ restCounted: line.includes(" y 1 más ") }).toEqual({ restCounted: true });
  });

  it("a registered high-tier tool declared after five unregistered names is listed first", () => {
    const line = card([...UNLOADED, "t_high"]);
    expect(shownOrder(line)).toEqual(["t_high", ...UNLOADED.slice(0, 4)]);
  });

  it("scheduledToolsNeedingApproval keeps the declared order while the card lists the high-tier tool first", () => {
    expect(scheduledToolsNeedingApproval(toolRegistry, { tools: DECLARED })).toEqual(DECLARED);
    expect(shownOrder(card(DECLARED))[0]).toBe("t_high");
  });

  it("inside one tier, a confirm-required tool is listed before one that is not", () => {
    toolRegistry.register(stub("t_med_nc", { riskTier: "medium" }));
    toolRegistry.register(stub("t_med_rc_only", { riskTier: "medium", requiresConfirmation: true }));
    expect(shownOrder(card(["t_med_nc", "t_med_rc_only"]))).toEqual(["t_med_rc_only", "t_med_nc"]);
  });

  it("an unregistered name is listed before a registered low-tier carrier that is neither destructive nor confirm-required", () => {
    // Stays registered for the rest of this file; no later case names it.
    toolRegistry.register(stub("batch_decompose", { destructiveHint: false }));
    expect(shownOrder(card(["batch_decompose", "t_unknown"]))).toEqual(["t_unknown", "batch_decompose"]);
  });
});

describe("approval expiry notice (ruling 2026-10-01)", () => {
  const tk = "telegram:999";
  const args = { to: "user5@example.com", body: "hola equipo, el reporte" };
  const TTL = 5 * 60 * 1000;
  const summary = "gmail_send(to: user5@example.com)";

  beforeEach(() => {
    vi.useFakeTimers();
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
  });
  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const decisions = () =>
    (getDatabase()
      .prepare("SELECT decision FROM tool_approvals WHERE thread_key = ? ORDER BY id")
      .all(tk) as Array<{ decision: string }>).map((r) => r.decision);

  it("the exact Spanish line, reusing the card's summary", () => {
    expect(renderExpiryNotice(summary)).toBe(
      "⏱ La aprobación para `gmail_send(to: user5@example.com)` venció sin respuesta. Si aún lo quieres, pídemelo de nuevo.",
    );
  });

  it("an unanswered approval gets exactly ONE notice at the TTL; the row closes as expired", () => {
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify);
    vi.advanceTimersByTime(TTL - 1);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(renderExpiryNotice(summary));
    vi.advanceTimersByTime(10 * TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(decisions()).toEqual(["expired"]);
  });

  it("a late 'sí' runs nothing and the notice left nothing pending", () => {
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify);
    vi.advanceTimersByTime(TTL);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(resolvePendingConfirmation(tk, "confirmed", "operator")).toBeNull();
    expect(decisions()).toEqual(["expired"]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("no notice when confirmed, declined, cleared (unclear reply) or superseded before the TTL", () => {
    const outcomes: Array<(n: () => void) => void> = [
      () => resolvePendingConfirmation(tk, "confirmed", "op"),
      () => resolvePendingConfirmation(tk, "declined", "op"),
      () => clearPendingConfirmation(tk),
    ];
    for (const settle of outcomes) {
      const notify = vi.fn();
      storePendingConfirmation(tk, "gmail_send", args, summary, notify);
      vi.advanceTimersByTime(TTL / 2);
      settle(notify);
      vi.advanceTimersByTime(2 * TTL);
      expect(notify).not.toHaveBeenCalled();
    }
    // Superseded: only the newer card can lapse, once, at ITS own TTL.
    const first = vi.fn();
    const second = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, "s1", first);
    vi.advanceTimersByTime(TTL / 2);
    storePendingConfirmation(tk, "jarvis_file_delete", { path: "x.md" }, "s2", second);
    vi.advanceTimersByTime(TTL - 1);
    expect(second).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledWith(renderExpiryNotice("s2"));
  });

  it("never shown to a chat (no notifier) → no notice, row still expires", () => {
    storePendingConfirmation(tk, "gmail_send", args, summary);
    vi.advanceTimersByTime(TTL);
    expect(decisions()).toEqual(["expired"]);
  });

  it("re-reads the row at fire time: a row already decided elsewhere gets no notice", () => {
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify);
    getDatabase()
      .prepare("UPDATE tool_approvals SET decision = 'confirmed' WHERE thread_key = ?")
      .run(tk);
    vi.advanceTimersByTime(TTL);
    expect(notify).not.toHaveBeenCalled();
    expect(decisions()).toEqual(["confirmed"]);
  });

  it("without a durable row (DB down) the in-memory identity decides — still exactly one notice", () => {
    closeDatabase();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify);
    vi.advanceTimersByTime(3 * TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    initDatabase(":memory:"); // afterEach closes it
  });

  it("a read after the TTL but before a late timer fires sends the same one notice", () => {
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify);
    vi.setSystemTime(Date.now() + TTL + 1); // clock moves, timer not run
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(decisions()).toEqual(["expired"]);
  });

  it("fold 1: a 'sí' in the same tick the timer is due is never both run and announced (the timer wins)", () => {
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify);
    vi.advanceTimersByTime(TTL); // the timer is due and fires inside this advance
    const resolved = resolvePendingConfirmation(tk, "confirmed", "op");
    expect(resolved).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(decisions()).toEqual(["expired"]);
  });

  it("fold 1: re-carding one chat keeps ONE live timer, and only the newest card's notice", () => {
    const notifiers = Array.from({ length: 50 }, () => vi.fn());
    notifiers.forEach((n, i) => storePendingConfirmation(tk, "gmail_send", { i }, `s${i}`, n));
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(TTL);
    expect(vi.getTimerCount()).toBe(0);
    notifiers.slice(0, -1).forEach((n) => expect(n).not.toHaveBeenCalled());
    expect(notifiers.at(-1)).toHaveBeenCalledTimes(1);
    expect(notifiers.at(-1)).toHaveBeenCalledWith(renderExpiryNotice("s49"));
  });

  it("fold 1: two chats each get one notice, through their own notifier", () => {
    const a = vi.fn();
    const b = vi.fn();
    storePendingConfirmation("telegram:1", "gmail_send", args, "sa", a);
    storePendingConfirmation("whatsapp:2", "tweet_post", { text: "x" }, "sb", b);
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(TTL);
    expect(a.mock.calls).toEqual([[renderExpiryNotice("sa")]]);
    expect(b.mock.calls).toEqual([[renderExpiryNotice("sb")]]);
    vi.advanceTimersByTime(TTL);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("a notifier that throws never escapes the timer", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    storePendingConfirmation(tk, "gmail_send", args, summary, () => {
      throw new Error("adapter gone");
    });
    expect(() => vi.advanceTimersByTime(TTL)).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("expiry notice failed: adapter gone"));
    expect(decisions()).toEqual(["expired"]);
  });
});

// ---------------------------------------------------------------------------
// Re-audit should-fix round (2026-10-03): expiry trace + restart re-arm.
// ---------------------------------------------------------------------------

import {
  rearmPendingConfirmationsAtBoot,
  BOOT_SWEEP_MAX_ROWS,
} from "./confirmations.js";
import { getTrace } from "../observability/task-trace.js";

describe("expiry trace and boot re-arm (re-audit 2026-10-03)", () => {
  const tk = "telegram";
  const args = { to: "user5@example.com", body: "x" };
  const TTL = 5 * 60 * 1000;
  const summary = "gmail_send(to: user5@example.com)";

  beforeEach(() => {
    vi.useFakeTimers();
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
  });
  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const expiredTrace = (taskId: string) =>
    getTrace(taskId)
      .filter((e) => e.name === "confirmation.expired")
      .map((e) => ({ tool: e.tool, attrs: JSON.parse(e.attrs ?? "{}") }));
  const rowOf = (threadKey: string) =>
    getDatabase()
      .prepare("SELECT id, decision FROM tool_approvals WHERE thread_key = ? ORDER BY id DESC")
      .get(threadKey) as { id: number; decision: string };
  /** Move a row's request time `ageMs` into the past (relative to the fake clock). */
  const age = (threadKey: string, ageMs: number) =>
    getDatabase()
      .prepare("UPDATE tool_approvals SET requested_at = ? WHERE thread_key = ?")
      .run(new Date(Date.now() - ageMs).toISOString(), threadKey);

  it("trace: a notified expiry is keyed by the task that showed the card", () => {
    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify, "task-card");
    vi.advanceTimersByTime(TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(expiredTrace("task-card")).toEqual([
      {
        tool: "gmail_send",
        attrs: { tool: "gmail_send", notified: true, reason: "notified", approval_id: rowOf(tk).id },
      },
    ]);
  });

  it("trace: no notifier → reason no_notifier; already decided → reason already_decided", () => {
    storePendingConfirmation(tk, "gmail_send", args, summary, undefined, "task-silent");
    vi.advanceTimersByTime(TTL);
    expect(expiredTrace("task-silent")[0].attrs).toMatchObject({ notified: false, reason: "no_notifier" });

    const notify = vi.fn();
    storePendingConfirmation(tk, "gmail_send", args, summary, notify, "task-decided");
    getDatabase().prepare("UPDATE tool_approvals SET decision = 'confirmed' WHERE thread_key = ? AND decision = 'pending'").run(tk);
    vi.advanceTimersByTime(TTL);
    expect(notify).not.toHaveBeenCalled();
    expect(expiredTrace("task-decided")[0].attrs).toMatchObject({ notified: false, reason: "already_decided" });
  });

  it("restart inside the TTL: the boot sweep re-arms the remainder and the card's chat gets the ONE notice", () => {
    storePendingConfirmation(tk, "gmail_send", args, summary);
    age(tk, 2 * 60 * 1000);
    _resetPendingConfirmationsForTests(); // process restart: maps and timers gone
    const notify = vi.fn();
    const resolver = vi.fn((key: string) => (key === tk ? notify : null));
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 1, lapsed: 0 });
    expect(resolver).toHaveBeenCalledWith(tk);
    vi.advanceTimersByTime(3 * 60 * 1000 - 1);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notify.mock.calls).toEqual([[renderExpiryNotice(summary)]]);
    vi.advanceTimersByTime(2 * TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(rowOf(tk).decision).toBe("expired");
    const { id } = rowOf(tk);
    expect(expiredTrace(`approval:${id}`)[0].attrs).toMatchObject({ notified: true, reason: "notified" });
  });

  it("restart after the TTL: the sweep lapses and notifies at once", () => {
    storePendingConfirmation(tk, "gmail_send", args, summary);
    age(tk, TTL + 60_000);
    _resetPendingConfirmationsForTests();
    const notify = vi.fn();
    expect(rearmPendingConfirmationsAtBoot(() => notify)).toEqual({ armed: 0, lapsed: 1 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(rowOf(tk).decision).toBe("expired");
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("recipient not resolvable: lapses silently at the TTL (no_notifier), logged, never a guessed chat", () => {
    const key = "email:acct:user41@example.org";
    storePendingConfirmation(key, "gmail_send", args, summary);
    age(key, 0); // align SQLite's clock with the fake one
    _resetPendingConfirmationsForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(rearmPendingConfirmationsAtBoot(() => null)).toEqual({ armed: 1, lapsed: 0 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("chat not resolvable after restart"));
    vi.advanceTimersByTime(TTL);
    expect(rowOf(key).decision).toBe("expired");
    expect(expiredTrace(`approval:${rowOf(key).id}`)[0].attrs).toMatchObject({
      notified: false,
      reason: "no_notifier",
    });
  });

  it("bounded: newest rows first, one per chat, at most `maxRows`; a resolver that throws is a silent lapse", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    for (const key of ["telegram:a", "telegram:b", "telegram:c"]) {
      storePendingConfirmation(key, "gmail_send", args, summary);
    }
    _resetPendingConfirmationsForTests();
    const resolver = vi.fn((_threadKey: string) => {
      throw new Error("router gone");
    });
    expect(rearmPendingConfirmationsAtBoot(resolver, 2)).toEqual({ armed: 2, lapsed: 0 });
    expect(resolver.mock.calls.map((c) => c[0])).toEqual(["telegram:c", "telegram:b"]);
    expect(vi.getTimerCount()).toBe(2);
    expect(BOOT_SWEEP_MAX_ROWS).toBe(50);
  });

  it("every expiry timer (store, boot sweep, rehydrate) is unref'd — a pending approval never holds the process open", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const spy = vi.spyOn(globalThis, "setTimeout");
    storePendingConfirmation(tk, "gmail_send", args, summary);
    age(tk, 0);
    storePendingConfirmation("telegram:b", "gmail_send", args, summary);
    age("telegram:b", 0);
    _resetPendingConfirmationsForTests();
    rearmPendingConfirmationsAtBoot(() => null, 1); // re-arms telegram:b only
    expect(getPendingConfirmation(tk)?.toolName).toBe("gmail_send"); // rehydrates tk
    const timers = spy.mock.results.map((r) => r.value as { hasRef: () => boolean });
    expect(timers).toHaveLength(4);
    expect(timers.map((t) => t.hasRef())).toEqual([false, false, false, false]);
  });

  it("a tampered pending row is not re-armed (superseded)", () => {
    storePendingConfirmation(tk, "gmail_send", args, summary);
    getDatabase().prepare("UPDATE tool_approvals SET args_json = ? WHERE thread_key = ?").run(
      JSON.stringify({ to: "user42@example.org" }),
      tk,
    );
    _resetPendingConfirmationsForTests();
    const notify = vi.fn();
    expect(rearmPendingConfirmationsAtBoot(() => notify)).toEqual({ armed: 0, lapsed: 0 });
    expect(rowOf(tk).decision).toBe("superseded");
    vi.advanceTimersByTime(2 * TTL);
    expect(notify).not.toHaveBeenCalled();
  });

  it("a row rehydrated on read (beyond the sweep) expires through the same lapse path (traced)", () => {
    storePendingConfirmation(tk, "gmail_send", args, summary);
    age(tk, 0);
    _resetPendingConfirmationsForTests();
    expect(getPendingConfirmation(tk)?.toolName).toBe("gmail_send"); // rehydrates
    vi.advanceTimersByTime(TTL);
    expect(rowOf(tk).decision).toBe("expired");
    expect(expiredTrace(`approval:${rowOf(tk).id}`)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Audit A2 (stale boot notice) + A3 (notified only after the send resolves).
// ---------------------------------------------------------------------------

vi.mock("../rituals/scheduler.js", () => ({ recordRitualFailure: vi.fn() }));
import { recordRitualFailure } from "../rituals/scheduler.js";
import {
  BOOT_NOTICE_GRACE_MS,
  EXPIRY_NOTICE_MAX_ATTEMPTS,
  EXPIRY_NOTICE_RETRY_MS,
  EXPIRY_NOTICE_FAILURE_ID,
} from "./confirmations.js";

describe("audit A2/A3: boot notice once, never stale; notified only on a delivered send", () => {
  const tk = "telegram";
  const args = { to: "user5@example.com", body: "x" };
  const TTL = 5 * 60 * 1000;
  const summary = "gmail_send(to: user5@example.com)";

  beforeEach(() => {
    vi.useFakeTimers();
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
    vi.mocked(recordRitualFailure).mockClear();
  });
  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const traceOf = (taskId: string, name: string) =>
    getTrace(taskId)
      .filter((e) => e.name === name)
      .map((e) => JSON.parse(e.attrs ?? "{}") as Record<string, unknown>);
  const rowOf = (threadKey: string) =>
    getDatabase()
      .prepare("SELECT id, decision FROM tool_approvals WHERE thread_key = ? ORDER BY id DESC")
      .get(threadKey) as { id: number; decision: string };
  const age = (threadKey: string, ageMs: number) =>
    getDatabase()
      .prepare("UPDATE tool_approvals SET requested_at = ? WHERE thread_key = ?")
      .run(new Date(Date.now() - ageMs).toISOString(), threadKey);

  it("A2: a row that expired long before the restart lapses SILENTLY (stale_at_boot), no notice", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    storePendingConfirmation(tk, "gmail_send", args, summary);
    age(tk, TTL + BOOT_NOTICE_GRACE_MS + 60_000);
    _resetPendingConfirmationsForTests();
    const notify = vi.fn();
    expect(rearmPendingConfirmationsAtBoot(() => notify)).toEqual({ armed: 0, lapsed: 1 });
    expect(notify).not.toHaveBeenCalled();
    expect(rowOf(tk).decision).toBe("expired");
    expect(traceOf(`approval:${rowOf(tk).id}`, "confirmation.expired")).toEqual([
      expect.objectContaining({ notified: false, reason: "stale_at_boot" }),
    ]);
  });

  it("A2: expired while down within the grace window → ONE notice; a second boot never repeats it", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    storePendingConfirmation(tk, "gmail_send", args, summary);
    age(tk, TTL + BOOT_NOTICE_GRACE_MS - 60_000);
    _resetPendingConfirmationsForTests();
    const notify = vi.fn();
    expect(rearmPendingConfirmationsAtBoot(() => notify)).toEqual({ armed: 0, lapsed: 1 });
    expect(notify.mock.calls).toEqual([[renderExpiryNotice(summary)]]);
    _resetPendingConfirmationsForTests(); // another restart
    expect(rearmPendingConfirmationsAtBoot(() => notify)).toEqual({ armed: 0, lapsed: 0 });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(traceOf(`approval:${rowOf(tk).id}`, "confirmation.expired")).toHaveLength(1);
  });

  it("A3: an async notifier — `notified` is traced only after the send resolves", async () => {
    let resolveSend!: () => void;
    const notify = vi.fn(() => new Promise<void>((r) => (resolveSend = r)));
    storePendingConfirmation(tk, "gmail_send", args, summary, notify, "task-async");
    vi.advanceTimersByTime(TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(rowOf(tk).decision).toBe("expired");
    expect(traceOf("task-async", "confirmation.expired")).toEqual([]); // not yet
    resolveSend();
    await vi.advanceTimersByTimeAsync(0);
    expect(traceOf("task-async", "confirmation.expired")).toEqual([
      { tool: "gmail_send", notified: true, reason: "notified", approval_id: rowOf(tk).id },
    ]);
  });

  it("A3: a failing send is retried with backoff, at most EXPIRY_NOTICE_MAX_ATTEMPTS, then notify_failed + recordRitualFailure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi.fn(() => Promise.reject(new Error("adapter down")));
    storePendingConfirmation(tk, "gmail_send", args, summary, notify, "task-fail");
    vi.advanceTimersByTime(TTL);
    await vi.advanceTimersByTimeAsync(0);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(traceOf("task-fail", "confirmation.expired")).toEqual([]);
    expect(traceOf("task-fail", "confirmation.expiry_notice_failed")).toEqual([
      expect.objectContaining({ attempt: 1, will_retry: true, error: "adapter down" }),
    ]);
    await vi.advanceTimersByTimeAsync(EXPIRY_NOTICE_RETRY_MS - 1);
    expect(notify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(notify).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2 * EXPIRY_NOTICE_RETRY_MS);
    expect(notify).toHaveBeenCalledTimes(EXPIRY_NOTICE_MAX_ATTEMPTS);
    expect(EXPIRY_NOTICE_MAX_ATTEMPTS).toBe(3);
    await vi.advanceTimersByTimeAsync(100 * EXPIRY_NOTICE_RETRY_MS); // bounded: no more attempts
    expect(notify).toHaveBeenCalledTimes(EXPIRY_NOTICE_MAX_ATTEMPTS);
    expect(vi.getTimerCount()).toBe(0);
    expect(traceOf("task-fail", "confirmation.expiry_notice_failed").map((a) => a.will_retry)).toEqual([
      true,
      true,
      false,
    ]);
    expect(traceOf("task-fail", "confirmation.expired")).toEqual([
      expect.objectContaining({ notified: false, reason: "notify_failed", attempts: 3 }),
    ]);
    await vi.waitFor(() => expect(recordRitualFailure).toHaveBeenCalledTimes(1));
    expect(recordRitualFailure).toHaveBeenCalledWith(
      EXPIRY_NOTICE_FAILURE_ID,
      expect.stringContaining("not delivered after 3 attempts: adapter down"),
      "execute",
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("giving up"));
    expect(rowOf(tk).decision).toBe("expired"); // never re-opened
  });

  it("A3: a failure then a success → one `notified` trace with attempts 2, no failure recorded", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi
      .fn<(n: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("blip"))
      .mockResolvedValueOnce(undefined);
    storePendingConfirmation(tk, "gmail_send", args, summary, notify, "task-retry");
    vi.advanceTimersByTime(TTL);
    await vi.advanceTimersByTimeAsync(EXPIRY_NOTICE_RETRY_MS);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(traceOf("task-retry", "confirmation.expired")).toEqual([
      expect.objectContaining({ notified: true, reason: "notified", attempts: 2 }),
    ]);
    await vi.advanceTimersByTimeAsync(10 * EXPIRY_NOTICE_RETRY_MS);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(recordRitualFailure).not.toHaveBeenCalled();
  });

  it("A3 follow-up: a new card in the same chat cancels the old notice's pending retry (no stale notice after it)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const oldNotify = vi.fn(() => Promise.reject(new Error("blip")));
    storePendingConfirmation(tk, "gmail_send", args, summary, oldNotify, "task-old");
    // Another chat's failing notice keeps its own retry.
    const otherNotify = vi.fn(() => Promise.reject(new Error("blip")));
    storePendingConfirmation("whatsapp", "gmail_send", args, summary, otherNotify, "task-other");
    vi.advanceTimersByTime(TTL);
    await vi.advanceTimersByTimeAsync(0);
    expect(oldNotify).toHaveBeenCalledTimes(1);

    const newNotify = vi.fn();
    storePendingConfirmation(tk, "wp_delete", { id: 7 }, "wp_delete(id: 7)", newNotify, "task-new");
    await vi.advanceTimersByTimeAsync(EXPIRY_NOTICE_RETRY_MS * 3);
    expect(oldNotify).toHaveBeenCalledTimes(1); // the retry never fired
    expect(otherNotify).toHaveBeenCalledTimes(3); // unaffected
    expect(traceOf("task-old", "confirmation.expired")).toEqual([
      expect.objectContaining({ notified: false, reason: "notice_superseded" }),
    ]);
    expect(getPendingConfirmation(tk)?.toolName).toBe("wp_delete");
  });

  it("A3 follow-up: a new card while a fired retry's send is in flight → that send's failure schedules no further attempt", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let rejectInFlight: (err: Error) => void = () => {};
    const oldNotify = vi
      .fn<(n: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("blip"))
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectInFlight = reject;
          }),
      )
      .mockRejectedValue(new Error("blip"));
    storePendingConfirmation(tk, "gmail_send", args, summary, oldNotify, "task-race");
    vi.advanceTimersByTime(TTL);
    await vi.advanceTimersByTimeAsync(EXPIRY_NOTICE_RETRY_MS);
    expect(oldNotify).toHaveBeenCalledTimes(2); // attempt 2 fired, send in flight

    const newNotify = vi.fn();
    storePendingConfirmation(tk, "wp_delete", { id: 7 }, "wp_delete(id: 7)", newNotify, "task-new2");
    rejectInFlight(new Error("adapter down"));
    await vi.advanceTimersByTimeAsync(EXPIRY_NOTICE_RETRY_MS * 5); // < TTL: the new card stays
    expect(oldNotify).toHaveBeenCalledTimes(2); // attempt 3 never scheduled
    expect(traceOf("task-race", "confirmation.expiry_notice_failed")).toEqual([
      expect.objectContaining({ attempt: 1, will_retry: true }),
      expect.objectContaining({ attempt: 2, will_retry: false, superseded: true }),
    ]);
    expect(traceOf("task-race", "confirmation.expired")).toEqual([
      expect.objectContaining({ notified: false, reason: "notice_superseded", attempts: 2 }),
    ]);
    expect(recordRitualFailure).not.toHaveBeenCalled();
    expect(getPendingConfirmation(tk)?.toolName).toBe("wp_delete");
  });

  it("A3 follow-up: clearPendingConfirmation cancels the chat's pending notice retry", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const notify = vi.fn(() => Promise.reject(new Error("blip")));
    storePendingConfirmation(tk, "gmail_send", args, summary, notify, "task-clr");
    vi.advanceTimersByTime(TTL);
    await vi.advanceTimersByTimeAsync(0);
    clearPendingConfirmation(tk);
    await vi.advanceTimersByTimeAsync(EXPIRY_NOTICE_RETRY_MS * 10);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(traceOf("task-clr", "confirmation.expired")).toEqual([
      expect.objectContaining({ reason: "notice_superseded" }),
    ]);
    expect(recordRitualFailure).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Queue 4l (ruling a, 2026-10-18): one card, N actions — real :memory: DB.
// ---------------------------------------------------------------------------

import {
  storePendingConfirmationList,
  markApprovalItemsDeclined,
} from "./confirmations.js";
import { CONFIRMATION_LIST_MAX } from "../inference/execution-context.js";

describe("queue 4l: a confirmation card holds a list of actions", () => {
  const tk = "telegram:4242";
  const TTL = 5 * 60 * 1000;
  const docA = { service: "docs", resource: "documents", method: "batchUpdate", params: { documentId: "A" } };
  const docB = { service: "docs", resource: "documents", method: "batchUpdate", params: { documentId: "B" } };
  const mail = { to: "user5@example.com", subject: "Hola" };
  const items = [
    { toolName: "google_workspace_cli", args: docA, summary: "gws A" },
    { toolName: "google_workspace_cli", args: docB, summary: "gws B" },
    { toolName: "gmail_send", args: mail, summary: "mail" },
  ];
  type R = { id: number; tool: string; args_sha256: string; decision: string; approver: string | null; requested_at: string; summary: string };
  const all = (): R[] =>
    getDatabase()
      .prepare("SELECT id, tool, args_sha256, decision, approver, requested_at, summary FROM tool_approvals WHERE thread_key = ? ORDER BY id")
      .all(tk) as R[];

  beforeEach(() => {
    vi.useFakeTimers();
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
  });
  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("stores N rows in one write — each with its own sha and approval id, same requested_at — and ONE card in order", () => {
    storePendingConfirmationList(tk, items, undefined, "task-card");
    const r = all();
    expect(r.map((x) => [x.tool, x.decision, x.summary])).toEqual([
      ["google_workspace_cli", "pending", "gws A"],
      ["google_workspace_cli", "pending", "gws B"],
      ["gmail_send", "pending", "mail"],
    ]);
    expect(r.map((x) => x.args_sha256)).toEqual([argsSha256(docA), argsSha256(docB), argsSha256(mail)]);
    expect(new Set(r.map((x) => x.requested_at)).size).toBe(1);
    const card = getPendingConfirmation(tk)!;
    expect(card.items.map((i) => [i.toolName, i.args, i.summary, i.argsSha256, i.approvalId])).toEqual(
      r.map((x, n) => [x.tool, items[n].args, items[n].summary, x.args_sha256, x.id]),
    );
    // The top-level fields are the first item's (pre-4l readers).
    expect([card.toolName, card.args, card.summary, card.approvalId]).toEqual(["google_workspace_cli", docA, "gws A", r[0].id]);
    expect(card.taskId).toBe("task-card");
  });

  it("supersedes the PREVIOUS card once and never a sibling of the new one", () => {
    storePendingConfirmation(tk, "wp_delete", { id: 7 }, "old");
    storePendingConfirmationList(tk, items);
    expect(all().map((x) => [x.tool, x.decision])).toEqual([
      ["wp_delete", "superseded"],
      ["google_workspace_cli", "pending"],
      ["google_workspace_cli", "pending"],
      ["gmail_send", "pending"],
    ]);
  });

  it("confirming decides the whole card: every row confirmed by the approver, the whole list returned", () => {
    storePendingConfirmationList(tk, items);
    const approved = resolvePendingConfirmation(tk, "confirmed", "sender-1")!;
    expect(approved.items.map((i) => i.args)).toEqual([docA, docB, mail]);
    expect(all().map((x) => [x.decision, x.approver])).toEqual([
      ["confirmed", "sender-1"],
      ["confirmed", "sender-1"],
      ["confirmed", "sender-1"],
    ]);
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it("declining declines every row", () => {
    storePendingConfirmationList(tk, items);
    expect(resolvePendingConfirmation(tk, "declined", "sender-1")).toBeNull();
    expect(all().map((x) => x.decision)).toEqual(["declined", "declined", "declined"]);
  });

  it("the args-hash re-check applies to EVERY item: a tampered later item voids the card (nothing returned, all superseded)", () => {
    storePendingConfirmationList(tk, items);
    const card = getPendingConfirmation(tk)!;
    (card.items[2].args as Record<string, unknown>).to = "user34@mail.example.com";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolvePendingConfirmation(tk, "confirmed", "sender-1")).toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("args hash mismatch for gmail_send"));
    expect(all().map((x) => x.decision)).toEqual(["superseded", "superseded", "superseded"]);
  });

  it("the TTL covers the whole card: every row expires together, ONE notice naming every action", () => {
    const notify = vi.fn();
    storePendingConfirmationList(tk, items, notify, "task-ttl");
    vi.advanceTimersByTime(TTL);
    expect(all().map((x) => x.decision)).toEqual(["expired", "expired", "expired"]);
    expect(notify.mock.calls).toEqual([
      ["⏱ La aprobación para 3 acciones (`gws A`; `gws B`; `mail`) venció sin respuesta. Si aún las quieres, pídemelo de nuevo."],
    ]);
    const traced = getTrace("task-ttl").filter((e) => e.name === "confirmation.expired");
    expect(traced).toHaveLength(1);
    expect(JSON.parse(traced[0].attrs ?? "{}")).toMatchObject({ reason: "notified", items: 3 });
    vi.advanceTimersByTime(10 * TTL);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("an unclear reply (clear) supersedes the whole card", () => {
    storePendingConfirmationList(tk, items);
    clearPendingConfirmation(tk);
    expect(all().map((x) => x.decision)).toEqual(["superseded", "superseded", "superseded"]);
  });

  it(`caps the card at CONFIRMATION_LIST_MAX (${CONFIRMATION_LIST_MAX}): extra items are dropped (logged), never stored or run`, () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const many = Array.from({ length: CONFIRMATION_LIST_MAX + 2 }, (_, i) => ({
      toolName: "wp_delete",
      args: { id: i },
      summary: `del ${i}`,
    }));
    storePendingConfirmationList(tk, many);
    expect(all()).toHaveLength(CONFIRMATION_LIST_MAX);
    expect(getPendingConfirmation(tk)!.items.map((i) => i.args.id)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`capped at ${CONFIRMATION_LIST_MAX} of ${CONFIRMATION_LIST_MAX + 2}`));
  });

  it("a restart regroups the card from its rows (same write), in order; an older card left pending is not part of it", () => {
    storePendingConfirmation(tk, "wp_delete", { id: 7 }, "old");
    // Simulate a lost supersede write of the older card, from an earlier ms.
    getDatabase().prepare("UPDATE tool_approvals SET requested_at = ? WHERE thread_key = ?").run(new Date(Date.now() - 1000).toISOString(), tk);
    vi.advanceTimersByTime(5);
    storePendingConfirmationList(tk, items);
    getDatabase().prepare("UPDATE tool_approvals SET decision = 'pending' WHERE thread_key = ?").run(tk);
    _resetPendingConfirmationsForTests(); // restart
    const card = getPendingConfirmation(tk)!;
    expect(card.items.map((i) => i.summary)).toEqual(["gws A", "gws B", "mail"]);
    const approved = resolvePendingConfirmation(tk, "confirmed", "op")!;
    expect(approved.items.map((i) => i.args)).toEqual([docA, docB, mail]);
    expect(all().map((x) => [x.tool, x.decision])).toEqual([
      ["wp_delete", "pending"],
      ["google_workspace_cli", "confirmed"],
      ["google_workspace_cli", "confirmed"],
      ["gmail_send", "confirmed"],
    ]);
  });

  it("a restart with one tampered row voids the whole regrouped card", () => {
    storePendingConfirmationList(tk, items);
    const last = all()[2].id;
    getDatabase().prepare("UPDATE tool_approvals SET args_json = ? WHERE id = ?").run(JSON.stringify({ to: "user43@mail.example.com" }), last);
    _resetPendingConfirmationsForTests();
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(all().map((x) => x.decision)).toEqual(["superseded", "superseded", "superseded"]);
  });

  it("the boot sweep re-arms the whole card: one notice for all of it at the TTL", () => {
    storePendingConfirmationList(tk, items);
    // Request time on the fake clock (the DB default is wall time).
    getDatabase().prepare("UPDATE tool_approvals SET requested_at = ? WHERE thread_key = ?").run(new Date(Date.now()).toISOString(), tk);
    _resetPendingConfirmationsForTests();
    const notify = vi.fn();
    expect(rearmPendingConfirmationsAtBoot(() => notify)).toEqual({ armed: 1, lapsed: 0 });
    expect(getPendingConfirmation(tk)!.items).toHaveLength(3);
    vi.advanceTimersByTime(TTL);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toContain("3 acciones");
    expect(all().map((x) => x.decision)).toEqual(["expired", "expired", "expired"]);
  });

  it("markApprovalItemsDeclined flips only the named CONFIRMED rows", () => {
    storePendingConfirmationList(tk, items);
    resolvePendingConfirmation(tk, "confirmed", "op");
    const r = all();
    markApprovalItemsDeclined([r[1].id, r[2].id]);
    expect(all().map((x) => x.decision)).toEqual(["confirmed", "declined", "declined"]);
    storePendingConfirmation(tk, "wp_delete", { id: 1 }, "p");
    const pendingId = all()[3].id;
    markApprovalItemsDeclined([pendingId]);
    expect(all()[3].decision).toBe("pending");
  });

  it("a one-item list is exactly the single-item card (notice wording unchanged)", () => {
    const notify = vi.fn();
    storePendingConfirmationList(tk, [items[2]], notify);
    vi.advanceTimersByTime(TTL);
    expect(notify.mock.calls).toEqual([[renderExpiryNotice("mail")]]);
    expect(renderExpiryNotice(["mail"])).toBe(renderExpiryNotice("mail"));
  });
});

describe("tool_approvals.task_id (v11): the card's task survives a restart", () => {
  const tk = "telegram:7777";
  const args = { to: "user5@example.com", subject: "Hola" };
  const approvalTaskIds = (): Array<string | null> =>
    (
      getDatabase()
        .prepare("SELECT task_id FROM tool_approvals WHERE thread_key = ? ORDER BY id")
        .all(tk) as Array<{ task_id: string | null }>
    ).map((r) => r.task_id);

  beforeEach(() => {
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
  });
  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.restoreAllMocks();
  });

  it("the task id is written on every row of the card (and NULL without one)", () => {
    storePendingConfirmationList(
      tk,
      [
        { toolName: "gmail_send", args, summary: "a" },
        { toolName: "wp_delete", args: { id: 1 }, summary: "b" },
      ],
      undefined,
      "task-leg",
    );
    expect(approvalTaskIds()).toEqual(["task-leg", "task-leg"]);
    storePendingConfirmation(tk, "gmail_send", args, "c");
    expect(approvalTaskIds()).toEqual(["task-leg", "task-leg", null]);
  });

  it("restart (DB fallback): the rehydrated card carries the task id through the confirm", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s", undefined, "task-leg");
    _resetPendingConfirmationsForTests(); // process restart: the map is gone
    expect(getPendingConfirmation(tk)?.taskId).toBe("task-leg");
    expect(resolvePendingConfirmation(tk, "confirmed", "op")?.taskId).toBe("task-leg");
  });

  it("restart (boot re-arm): the swept card carries the task id through the confirm", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s", undefined, "task-leg");
    _resetPendingConfirmationsForTests();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(rearmPendingConfirmationsAtBoot(() => null)).toEqual({ armed: 1, lapsed: 0 });
    expect(getPendingConfirmation(tk)?.taskId).toBe("task-leg");
    expect(resolvePendingConfirmation(tk, "confirmed", "op")?.taskId).toBe("task-leg");
  });

  it("restart with a card stored without a task id: the rehydrated card has none", () => {
    storePendingConfirmation(tk, "gmail_send", args, "s");
    _resetPendingConfirmationsForTests();
    const p = getPendingConfirmation(tk);
    expect(p?.toolName).toBe("gmail_send");
    expect(p?.taskId).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The card's readable line: a Spanish sentence above the unchanged summary.
// ---------------------------------------------------------------------------

describe("confirmation card: the readable line", () => {
  const ch = (code: number) => String.fromCharCode(code);
  const DOT = ch(0xb7);
  const LINE_SEP = ch(0x2028);
  const RLO = ch(0x202e);
  const join = (...parts: string[]) => parts.join(` ${DOT} `);

  it("an unlisted tool and a string item render byte for byte as before", () => {
    const gws = { toolName: "google_workspace_cli", args: { a: 1 }, summary: "gws-sum" };
    const two = renderConfirmationCard([gws, "plain-sum"]).split("\n");
    expect({
      unlistedNull: renderReadableLine("google_workspace_cli", { a: 1 }) === null,
      singleItem: renderConfirmationCard([gws]) === "🔐 Si confirmas, se ejecutará exactamente: `gws-sum`",
      singleString: renderConfirmationCard(["gws-sum"]) === "🔐 Si confirmas, se ejecutará exactamente: `gws-sum`",
      twoLines: two.length,
      twoFirst: two[1] === "1. `gws-sum`",
      twoSecond: two[2] === "2. `plain-sum`",
      twoLast: two[3] === partialReplyRefusal(2),
    }).toEqual({
      unlistedNull: true,
      singleItem: true,
      singleString: true,
      twoLines: 4,
      twoFirst: true,
      twoSecond: true,
      twoLast: true,
    });
  });

  it("the summary stays byte for byte, in the card and in the stored item", () => {
    const tk = "telegram:5151";
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
    try {
      const args = { to: "user1@example.com", subject: "Resumen", body: "x" };
      const literal = 'gmail_send(to: user1@example.com, subject: Resumen, {"body":"x"})';
      const summary = renderConfirmationSummary("gmail_send", args);
      storePendingConfirmationList(tk, [{ toolName: "gmail_send", args, summary }]);
      const card = renderConfirmationCard([{ toolName: "gmail_send", args, summary }]);
      expect({
        summary: summary === literal,
        stored: getPendingConfirmation(tk)?.items[0].summary === literal,
        cardKeepsToday: card.endsWith(`\n🔐 Si confirmas, se ejecutará exactamente: \`${literal}\``),
        cardLines: card.split("\n").length,
      }).toEqual({ summary: true, stored: true, cardKeepsToday: true, cardLines: 2 });
    } finally {
      _resetPendingConfirmationsForTests();
      closeDatabase();
    }
  });

  it("a value cannot break the line, end the inline code, hold the separator or a listed look-alike, or hide text with control or format characters", () => {
    const LOOK = [0x387, 0x2022, 0x2219, 0x22c5, 0x30fb, 0xff65].map(ch);
    const args = {
      to: `user2@example.com\nasunto: falso\r${LINE_SEP}x`,
      subject: `S \`fin\` ${DOT} texto: f ${RLO}z`,
      body: LOOK.join(""),
    };
    const r = renderReadableLine("gmail_send", args)!;
    const item = (summary: string) => ({ toolName: "gmail_send", args, summary });
    const single = renderConfirmationCard([item("sum-1")]).split("\n");
    const two = renderConfirmationCard([item("sum-1"), item("sum-2")]).split("\n");
    const last = partialReplyRefusal(2);
    expect({
      rawBreak: /[\r\n]/.test(r) || r.includes(LINE_SEP),
      backtick: r.includes("`"),
      rlo: r.includes(RLO),
      lineClipped: r.endsWith("…"),
      greekAnoTeleia: r.includes(LOOK[0]),
      bullet: r.includes(LOOK[1]),
      bulletOperator: r.includes(LOOK[2]),
      dotOperator: r.includes(LOOK[3]),
      katakanaMiddleDot: r.includes(LOOK[4]),
      halfwidthKatakanaMiddleDot: r.includes(LOOK[5]),
      separators: r.split(` ${DOT} `).length - 1,
      dots: r.split(DOT).length - 1,
      singleLines: single.length,
      singleFirstIsCode: single[0] === `\`${r}\``,
      twoLines: two.length,
      twoLastIsRefusal: two.at(-1) === last,
      forgedRefusal: two.slice(0, -1).some((l) => l.startsWith(last.slice(0, 12))),
    }).toEqual({
      rawBreak: false,
      backtick: false,
      rlo: false,
      lineClipped: false,
      greekAnoTeleia: false,
      bullet: false,
      bulletOperator: false,
      dotOperator: false,
      katakanaMiddleDot: false,
      halfwidthKatakanaMiddleDot: false,
      separators: 3,
      dots: 3,
      singleLines: 2,
      singleFirstIsCode: true,
      twoLines: 6,
      twoLastIsRefusal: true,
      forgedRefusal: false,
    });
  });

  it("the target stays on the line, clipped, when the values are long", () => {
    const to = Array.from({ length: 10 }, (_, i) => `user${i}-${"a".repeat(20)}@example.com`).join(", ");
    const mail = renderReadableLine("gmail_send", { to, subject: "S", body: "b".repeat(2000) })!;
    const paths = Array.from({ length: 40 }, (_, i) => `notas/archivo-${i}.md`);
    const batch = renderReadableLine("jarvis_files_batch_delete", { paths })!;
    expect({
      mailTarget: mail.startsWith(join(READABLE_VERB.gmail_send, "para: (10 en total) user0-")),
      mailClipped: mail.endsWith("…"),
      mailWithinCap: mail.length <= READABLE_CAP,
      batchTarget: batch.startsWith(join(READABLE_VERB.jarvis_files_batch_delete, "rutas: (40 en total) notas/archivo-0.md, ")),
      batchClipped: batch.endsWith("…"),
      batchWithinCap: batch.length <= READABLE_CAP,
    }).toEqual({
      mailTarget: true,
      mailClipped: true,
      mailWithinCap: true,
      batchTarget: true,
      batchClipped: true,
      batchWithinCap: true,
    });
  });

  it("eight items with readable lines at the cap keep the card inside its limit", () => {
    const long = "x".repeat(200);
    const items = Array.from({ length: 8 }, (_, i) => ({
      toolName: "gmail_send",
      args: { to: `user${i}-${long}@example.com`, subject: long, body: long },
      summary: `s${i}-`.padEnd(900, "y"),
    }));
    const lines = renderConfirmationCard(items).split("\n");
    const readable = items.map((it) => renderReadableLine(it.toolName, it.args)!);
    const shown = items.map((_, i) => lines[2 + 2 * i].length - 5);
    expect({
      withinLimit: lines.join("\n").length <= CONFIRM_CARD_MAX,
      lines: lines.length,
      lastIsRefusal: lines.at(-1) === partialReplyRefusal(8),
      readableAtCap: readable.every((r) => r.length === READABLE_CAP),
      readableUncut: readable.every((r, i) => lines[1 + 2 * i] === `${i + 1}. \`${r}\``),
      shortestSummary: Math.min(...shown),
    }).toEqual({
      withinLimit: true,
      lines: 18,
      lastIsRefusal: true,
      readableAtCap: true,
      readableUncut: true,
      shortestSummary: 241,
    });
  });

  it("Telegram keeps the readable line literal inside inline code", () => {
    const args = { to: "a*b*user3@example.com", subject: "**negrita** _cursiva_" };
    const r = renderReadableLine("gmail_send", args)!;
    const html = formatForTelegram(
      renderConfirmationCard([{ toolName: "gmail_send", args, summary: "sum-3" }]),
    ).join("");
    expect({
      readableInCode: html.includes(`<code>${r}</code>`),
      boldOrItalic: /<[ib]>/.test(html),
    }).toEqual({ readableInCode: true, boldOrItalic: false });
  });

  it("every tool of the verb table: verb, then its target, then each given label with its value, inside the caps", () => {
    const tools = Object.keys(READABLE_VERB);
    const results = tools.map((tool) => {
      const fields = READABLE_FIELDS[tool];
      const verb = READABLE_VERB[tool];
      const short = renderReadableLine(tool, Object.fromEntries(fields.map(([n], i) => [n, `v${i}`]))) ?? "";
      const long = renderReadableLine(tool, Object.fromEntries(fields.map(([n], i) => [n, `v${i}-`.padEnd(300, "z")]))) ?? "";
      return {
        tool,
        verbFirst: short.startsWith(verb),
        targetFirst: short.startsWith(join(verb, `${fields[0][1]}: v0`)),
        everyLabel: fields.every(([, label], i) => short.includes(`${DOT} ${label}: v${i}`)),
        noBacktickOrBreak: !/[`\r\n]/.test(short) && !/[`\r\n]/.test(long),
        withinCap: short.length <= READABLE_CAP && long.length <= READABLE_CAP,
        longTargetFirst: long.startsWith(join(verb, `${fields[0][1]}: v0-z`)),
      };
    });
    expect({
      sameKeys: Object.keys(READABLE_FIELDS).sort().join() === [...tools].sort().join(),
      results,
    }).toEqual({
      sameKeys: true,
      results: tools.map((tool) => ({
        tool,
        verbFirst: true,
        targetFirst: true,
        everyLabel: true,
        noBacktickOrBreak: true,
        withinCap: true,
        longTargetFirst: true,
      })),
    });
  });

  it("a boolean renders as sí or no, a number as its digits, a string list joined or with its total", () => {
    const del = (force: boolean) =>
      renderReadableLine("wp_delete", { site: "https://site.example", id: 42, force });
    const three = ["user1@example.com", "user2@example.com", "user3@example.com"];
    const forty = Array.from({ length: 40 }, (_, i) => `user${i}@example.com`);
    const value40 = renderReadableLine("calendar_create", { attendees: forty })!.split(` ${DOT} `)[1].slice("invitados: ".length);
    expect({
      forceTrue: del(true) === join(READABLE_VERB.wp_delete, "sitio: https://site.example", "permanente: sí", "elemento: 42"),
      forceFalse: del(false) === join(READABLE_VERB.wp_delete, "sitio: https://site.example", "permanente: no", "elemento: 42"),
      threeJoined:
        renderReadableLine("calendar_create", { attendees: three }) ===
        join(READABLE_VERB.calendar_create, `invitados: ${three.join(", ")}`),
      fortyTotalThenFirst: value40.startsWith("(40 en total) user0@example.com, user1@example.com, "),
      fortyClipped: value40.endsWith("…"),
      fortyWithinValueCap: value40.length <= READABLE_VALUE_CAP,
    }).toEqual({
      forceTrue: true,
      forceFalse: true,
      threeJoined: true,
      fortyTotalThenFirst: true,
      fortyClipped: true,
      fortyWithinValueCap: true,
    });
  });

  it("a long list keeps its total on the line of every list tool", () => {
    const forty = Array.from({ length: 40 }, (_, i) => `lista/elemento-${String(i).padStart(2, "0")}-abcdefghijkl`);
    const listArgs: ReadonlyArray<readonly [string, string]> = [
      ["calendar_create", "attendees"],
      ["jarvis_files_batch_delete", "paths"],
    ];
    const listTools = listArgs.map(([tool, arg]) => {
      const line = renderReadableLine(tool, { [arg]: forty }) ?? "";
      return {
        tool,
        listed: READABLE_FIELDS[tool].some(([name]) => name === arg),
        holdsTotal: line.includes("(40 en total)"),
        withinCap: line.length <= READABLE_CAP,
      };
    });
    expect({ fortyChars: forty.every((s) => s.length === 30), listTools }).toEqual({
      fortyChars: true,
      listTools: [
        { tool: "calendar_create", listed: true, holdsTotal: true, withinCap: true },
        { tool: "jarvis_files_batch_delete", listed: true, holdsTotal: true, withinCap: true },
      ],
    });
  });

  it("the calendar change tool shows its status right after the event", () => {
    const line = renderReadableLine("calendar_update", {
      title: "Revisión",
      start: "2026-01-02T10:00:00",
      status: "cancelled",
      event_id: "evt-1",
    })!;
    expect({
      statusAfterEvent: line.startsWith(join(READABLE_VERB.calendar_update, "evento: evt-1", "estado: cancelled", "")),
      separators: line.split(` ${DOT} `).length - 1,
    }).toEqual({ statusAfterEvent: true, separators: 4 });
  });

  it("the site delete and plugin tools show the kind of action right after the site", () => {
    const site = "https://site.example";
    const del = renderReadableLine("wp_delete", { type: "post", id: 7, force: true, site });
    const plugin = renderReadableLine("wp_plugins", { slug: "plugin-uno", plugin: "Plugin Uno", action: "deactivate", site });
    expect({
      deleteOrder: del === join(READABLE_VERB.wp_delete, `sitio: ${site}`, "permanente: sí", "elemento: 7", "tipo: post"),
      pluginOrder:
        plugin ===
        join(READABLE_VERB.wp_plugins, `sitio: ${site}`, "acción: deactivate", "plugin: Plugin Uno", "identificador: plugin-uno"),
    }).toEqual({ deleteOrder: true, pluginOrder: true });
  });

  it("each value is escaped before it is clipped", () => {
    const line = renderReadableLine("gdrive_delete", { file_id: "`".repeat(120) })!;
    const value = line.slice(join(READABLE_VERB.gdrive_delete, "archivo: ").length);
    expect({
      valueLength: value.length,
      endsWithClip: value.endsWith("…"),
      rawBacktick: value.includes("`"),
      startsEscaped: value.startsWith("\\u0060\\u0060"),
    }).toEqual({ valueLength: READABLE_VALUE_CAP, endsWithClip: true, rawBacktick: false, startsEscaped: true });
  });

  it("a list joined to exactly the value cap stays whole; one character more carries the total", () => {
    const items = (last: number) => ["a".repeat(30), "b".repeat(30), "c".repeat(30), "d".repeat(last)];
    const value = (list: string[]) =>
      renderReadableLine("calendar_create", { attendees: list })!.slice(
        join(READABLE_VERB.calendar_create, "invitados: ").length,
      );
    const at120 = items(24);
    const at121 = items(25);
    expect({
      joined120: at120.join(", ").length,
      joined121: at121.join(", ").length,
      whole120: value(at120) === at120.join(", "),
      total121: value(at121).startsWith("(4 en total) "),
    }).toEqual({ joined120: 120, joined121: 121, whole120: true, total121: true });
  });
});

import { emitTraceEvent } from "../observability/task-trace.js";

describe("a decided card never comes back", () => {
  const tk = "telegram:7777";
  const args = { to: "user5@example.com", subject: "Hola" };
  const SIX_MINUTES = 6 * 60 * 1000;
  const FIRST_WRITE = "SET decision = ?, approver";

  beforeEach(() => {
    initDatabase(":memory:");
    _resetPendingConfirmationsForTests();
  });
  afterEach(() => {
    _resetPendingConfirmationsForTests();
    closeDatabase();
    vi.restoreAllMocks();
  });

  const storeOne = () => storePendingConfirmation(tk, "gmail_send", args, "s");
  const storeTwo = () =>
    storePendingConfirmationList(
      tk,
      [
        { toolName: "gmail_send", args, summary: "a" },
        { toolName: "wp_delete", args: { id: 1 }, summary: "b" },
      ],
      undefined,
      "task-x",
    );
  const restart = () => _resetPendingConfirmationsForTests();
  const quiet = () => vi.spyOn(console, "warn").mockImplementation(() => {});
  const decisions = () =>
    getDatabase()
      .prepare("SELECT decision, approver FROM tool_approvals WHERE thread_key = ? ORDER BY id")
      .all(tk) as Array<{ decision: string; approver: string | null }>;
  const ids = () =>
    (
      getDatabase()
        .prepare("SELECT id FROM tool_approvals WHERE thread_key = ? ORDER BY id")
        .all(tk) as Array<{ id: number }>
    ).map((r) => r.id);
  type EventName = Parameters<typeof emitTraceEvent>[0]["name"];
  const started = (approvalId: number, name: EventName = "confirmation.action_started") =>
    emitTraceEvent({
      taskId: "task-x",
      name,
      tool: "gmail_send",
      attrs: { approval_id: approvalId, item: 1, items: 1 },
    });
  /** The store throws for an SQL text that contains `match`; every other text runs. */
  const failWrites = (match: string) => {
    const db = getDatabase();
    const real = db.prepare.bind(db);
    return vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes(match)) throw new Error("store busy");
      return real(sql);
    }) as typeof db.prepare);
  };
  const age = (ms: number) =>
    getDatabase()
      .prepare("UPDATE tool_approvals SET requested_at = ? WHERE thread_key = ?")
      .run(new Date(Date.now() - ms).toISOString(), tk);

  it("a yes whose row write failed: the next read finds no card and the row is written then", () => {
    quiet();
    storeOne();
    const spy = failWrites(FIRST_WRITE);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")?.args).toEqual(args);
    spy.mockRestore();
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: "op" }]);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")).toBeNull();
  });

  it("a no whose row write failed: the next read finds no card and the row reads declined", () => {
    quiet();
    storeOne();
    const spy = failWrites(FIRST_WRITE);
    expect(resolvePendingConfirmation(tk, "declined", "op")).toBeNull();
    spy.mockRestore();
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "declined", approver: "op" }]);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")).toBeNull();
  });

  it("the second write fails too: still no card, the row stays pending until a write works", () => {
    quiet();
    storeOne();
    const spy = failWrites(FIRST_WRITE);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")).not.toBeNull();
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
    spy.mockRestore();
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: "op" }]);
  });

  it("a two-item card whose yes was not written: both rows are written on the next read", () => {
    quiet();
    storeTwo();
    const spy = failWrites(FIRST_WRITE);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")?.items).toHaveLength(2);
    spy.mockRestore();
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([
      { decision: "confirmed", approver: "op" },
      { decision: "confirmed", approver: "op" },
    ]);
  });

  it("after a restart a card with a start record is not re-created and its rows read confirmed", () => {
    storeTwo();
    restart();
    started(ids()[0]);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([
      { decision: "confirmed", approver: null },
      { decision: "confirmed", approver: null },
    ]);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")).toBeNull();
  });

  it("a start record for the second item alone is enough", () => {
    storeTwo();
    restart();
    started(ids()[1]);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([
      { decision: "confirmed", approver: null },
      { decision: "confirmed", approver: null },
    ]);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")).toBeNull();
  });

  it("after a restart the boot sweep leaves a started card alone: not armed, not lapsed, no notice", () => {
    storeOne();
    restart();
    started(ids()[0]);
    const notify = vi.fn();
    const resolver = vi.fn(() => notify);
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 0, lapsed: 0 });
    expect(resolver).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: null }]);
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it("the same six minutes later: no expiry notice, the row reads confirmed", () => {
    storeOne();
    restart();
    started(ids()[0]);
    age(SIX_MINUTES);
    const notify = vi.fn();
    const resolver = vi.fn(() => notify);
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 0, lapsed: 0 });
    expect(resolver).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: null }]);
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it.each<[string, number, EventName]>([
    ["a start record of another approval", 1000, "confirmation.action_started"],
    ["an end record alone", 0, "confirmation.action_ended"],
    ["an expiry record that names the approval", 0, "confirmation.expired"],
  ])("%s changes nothing: the card comes back", (_title, offset, name) => {
    storeOne();
    restart();
    started(ids()[0] + offset, name);
    expect(getPendingConfirmation(tk)?.args).toEqual(args);
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
  });

  it("the boot sweep arms a card without a start record as before", () => {
    storeOne();
    restart();
    expect(rearmPendingConfirmationsAtBoot(() => vi.fn())).toEqual({ armed: 1, lapsed: 0 });
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
  });

  it("the lookup fails: no card on that read, nothing is marked, and the card is back when the store answers", () => {
    quiet();
    storeOne();
    restart();
    const spy = failWrites("task_trace_events");
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
    spy.mockRestore();
    expect(getPendingConfirmation(tk)?.args).toEqual(args);
  });

  it("a restart clears what the process remembered", () => {
    quiet();
    storeOne();
    const spy = failWrites(FIRST_WRITE);
    expect(resolvePendingConfirmation(tk, "confirmed", "op")).not.toBeNull();
    spy.mockRestore();
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
    restart();
    expect(getPendingConfirmation(tk)?.args).toEqual(args);
  });

  it("a read six minutes later: no card, and the row reads confirmed, not expired", () => {
    storeOne();
    restart();
    started(ids()[0]);
    age(SIX_MINUTES);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: null }]);
  });

  const otherThread = "telegram:8888";
  /** The store throws ONCE, for the first SQL text that contains `match`. */
  const failOnce = (match: string) => {
    const db = getDatabase();
    const real = db.prepare.bind(db);
    let failed = false;
    return vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (!failed && sql.includes(match)) {
        failed = true;
        throw new Error("store busy");
      }
      return real(sql);
    }) as typeof db.prepare);
  };

  it("the sweep goes on when one card's lookup fails: that card stays unarmed, the next thread is armed", () => {
    quiet();
    storePendingConfirmation(otherThread, "gmail_send", args, "o");
    storeOne(); // the newest row: the sweep looks this thread up first
    restart();
    failOnce("FROM task_trace_events");
    const resolver = vi.fn((_threadKey: string) => vi.fn());
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 1, lapsed: 0 });
    expect(resolver.mock.calls).toEqual([[otherThread]]);
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
  });

  it("the sweep goes on when a started card cannot be marked: the next thread is armed and the mark is written on the next read", () => {
    quiet();
    storePendingConfirmation(otherThread, "gmail_send", args, "o");
    storeOne(); // the newest row: the sweep handles this thread first
    restart();
    started(ids()[0]);
    failOnce(FIRST_WRITE);
    const resolver = vi.fn((_threadKey: string) => vi.fn());
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 1, lapsed: 0 });
    expect(resolver.mock.calls).toEqual([[otherThread]]);
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: null }]);
  });

  it("marking a started card keeps an approver already on the row", () => {
    getDatabase()
      .prepare(
        "INSERT INTO tool_approvals (thread_key, tool, args_sha256, args_json, summary, approver) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(tk, "gmail_send", argsSha256(args), JSON.stringify(args), "s", "sender-7");
    restart();
    started(ids()[0]);
    expect(getPendingConfirmation(tk)).toBeNull();
    expect(decisions()).toEqual([{ decision: "confirmed", approver: "sender-7" }]);
  });

  it("the boot sweep marks every row of a started two-item card", () => {
    quiet();
    storeTwo();
    restart();
    started(ids()[0]);
    const resolver = vi.fn((_threadKey: string) => vi.fn());
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 0, lapsed: 0 });
    expect(resolver).not.toHaveBeenCalled();
    // Asserted before any read of the thread: a read marks the rows itself.
    expect(decisions()).toEqual([
      { decision: "confirmed", approver: null },
      { decision: "confirmed", approver: null },
    ]);
    expect(getPendingConfirmation(tk)).toBeNull();
  });

  it("the boot sweep leaves a card whose rows cannot be read and goes on to the next chat", () => {
    quiet();
    storePendingConfirmation(otherThread, "gmail_send", args, "o");
    storeOne(); // the newest row: the sweep reads this thread's card first
    restart();
    failOnce("AND requested_at = (");
    const resolver = vi.fn((_threadKey: string) => vi.fn());
    expect(rearmPendingConfirmationsAtBoot(resolver)).toEqual({ armed: 1, lapsed: 0 });
    expect(resolver).toHaveBeenCalledWith(otherThread);
    expect(decisions()).toEqual([{ decision: "pending", approver: null }]);
  });
});

import {
  confirmedActionEnded,
  confirmedActionsRunning,
  confirmedActionStarted,
} from "./confirmations.js";

describe("confirmed actions in flight are counted", () => {
  beforeEach(() => _resetPendingConfirmationsForTests());
  afterEach(() => _resetPendingConfirmationsForTests());

  it("the count rises with each start and falls with each end", () => {
    expect(confirmedActionsRunning()).toBe(0);
    confirmedActionStarted();
    expect(confirmedActionsRunning()).toBe(1);
    confirmedActionStarted();
    expect(confirmedActionsRunning()).toBe(2);
    confirmedActionEnded();
    expect(confirmedActionsRunning()).toBe(1);
    confirmedActionEnded();
    expect(confirmedActionsRunning()).toBe(0);
  });

  it("an end without a start leaves the count at zero", () => {
    confirmedActionEnded();
    expect(confirmedActionsRunning()).toBe(0);
  });

  it("the test reset sets the count to zero", () => {
    confirmedActionStarted();
    confirmedActionStarted();
    _resetPendingConfirmationsForTests();
    expect(confirmedActionsRunning()).toBe(0);
  });
});
