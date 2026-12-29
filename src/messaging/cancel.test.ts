import { describe, it, expect } from "vitest";
import { isStopText } from "./stop-pattern.js";

/**
 * v6.2 S2: Task cancellation tests.
 *
 * Tests the stop patterns (isStopText) and abort signal behavior.
 * Router integration is tested via the regex pattern matching
 * (the router itself requires full messaging stack to test).
 */

describe("cancel intent detection", () => {
  it("the stop patterns live in stop-pattern.ts alone; router and adapter use it (drift guard)", async () => {
    const { readFileSync } = await import("node:fs");
    const read = (file: string) =>
      readFileSync(new URL(file, import.meta.url), "utf-8");
    // One fragment of each pattern: a copy anywhere else would contain it.
    const fragments = ["detente|para|alto", "^detente\\b"];
    for (const f of fragments) expect(read("./stop-pattern.ts")).toContain(f);
    for (const file of ["./router.ts", "./channels/telegram.ts"]) {
      const src = read(file);
      for (const f of fragments) expect(src).not.toContain(f);
      expect(src).toMatch(/import \{ isStopText \} from "\.{1,2}\/stop-pattern\.js";/);
    }
  });

  describe("matches valid cancel commands", () => {
    const validCancels = [
      "cancela",
      "Cancela",
      "CANCELA",
      "detente",
      "Detente",
      "para",
      "Para",
      "stop",
      "Stop",
      "STOP",
      "cancel",
      "Cancel",
      "aborta",
      "Aborta",
      "déjalo",
      "dejalo",
      "  cancela  ", // whitespace trimmed by router
      "DETENTE",
      // Phase 4.4: bounded qualifiers after the stop-verb
      "para ya",
      "Para ya!",
      "alto",
      "Alto!",
      "cancela todo",
      "Cancela todas las tareas",
      "detente ahora",
      "para, por favor",
      "aborta eso",
      // Phase 4.4: unambiguous leading stop-verbs with a free tail
      "Detente, cambio de plan",
      "detente un momento y escucha", // leading detente = stop (#11367–11369)
      "Alto — eso no era lo que pedí",
    ];

    for (const cmd of validCancels) {
      it(`matches "${cmd}"`, () => {
        expect(isStopText(cmd)).toBe(true);
      });
      it(`matches "/${cmd.trim()}"`, () => {
        expect(isStopText(`/${cmd.trim()}`)).toBe(true);
      });
    }
  });

  it("one leading slash only", () => {
    for (const t of ["//para", "/ para", "/", "/rituales", "/loop para"])
      expect(isStopText(t)).toBe(false);
  });

  describe("does NOT match non-cancel messages", () => {
    const notCancels = [
      "cancela agente", // background agent cancel (separate handler)
      "cancela la tarea de mañana",
      "Cancela la reunión del viernes", // calendar op, not a task stop
      "para qué sirve esto?",
      "para mañana necesito",
      "Para el viernes recuérdame el reporte",
      "alto rendimiento en ventas", // adjective, not a stop
      "stop the world",
      "cancel my subscription",
      "hola",
      "qué tal",
      "hazme un video",
      "lista mis agentes",
      "",
      "cancelar", // different verb form — not in the list
    ];

    for (const msg of notCancels) {
      it(`does NOT match "${msg}"`, () => {
        expect(isStopText(msg)).toBe(false);
        expect(isStopText(`/${msg}`)).toBe(false);
      });
    }
  });
});

describe("AbortController signal behavior", () => {
  it("signal starts as not aborted", () => {
    const controller = new AbortController();
    expect(controller.signal.aborted).toBe(false);
  });

  it("abort() sets signal.aborted to true", () => {
    const controller = new AbortController();
    controller.abort();
    expect(controller.signal.aborted).toBe(true);
  });

  it("abort reason is available after abort", () => {
    const controller = new AbortController();
    controller.abort("user cancelled");
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe("user cancelled");
  });

  it("multiple abort() calls are idempotent", () => {
    const controller = new AbortController();
    controller.abort();
    controller.abort(); // no-op
    expect(controller.signal.aborted).toBe(true);
  });
});
