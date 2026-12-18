import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectsHallucinatedExecution } from "./hallucination-guard.js";

// Pins for the checks of detectsHallucinatedExecution: one case per check
// with an input only that check catches, the argument each check reads, and
// the order in which the checks answer (observed through the log line the
// answering check writes, or its absence).

let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("failed-write check", () => {
  it("fires on a success marker when a write tool failed", () => {
    expect(
      detectsHallucinatedExecution("✅ Listo.", ["gsheets_write"], undefined, [
        "gsheets_write",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Failed-write");
  });

  it("stays quiet with no failed tools (empty or absent)", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ Listo.",
        ["gsheets_write"],
        undefined,
        [],
      ),
    ).toBe(false);
    expect(detectsHallucinatedExecution("✅ Listo.", ["gsheets_write"])).toBe(
      false,
    );
    expect(logs).toHaveLength(0);
  });

  it("names the failed tools, not the called ones", () => {
    expect(
      detectsHallucinatedExecution("✅ Listo.", ["gsheets_write"], undefined, [
        "gmail_send",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("gmail_send");
    expect(logs[0]).not.toContain("gsheets_write");
  });
});

describe("zero-tools check", () => {
  it("fires on a success marker plus a write claim, silently", () => {
    expect(detectsHallucinatedExecution("✅ Escribí el archivo.", [])).toBe(
      true,
    );
    expect(logs).toHaveLength(0);
  });

  it("needs the write claim and the marker", () => {
    expect(detectsHallucinatedExecution("✅ Listo.", [])).toBe(false);
    expect(detectsHallucinatedExecution("Escribí el archivo.", [])).toBe(false);
  });

  it("fires on a success marker plus a concrete URL", () => {
    expect(
      detectsHallucinatedExecution("✅ Ver https://example.test/a.png", []),
    ).toBe(true);
    expect(logs).toHaveLength(0);
  });

  it("fires on a read claim plus a verification result, with a log line", () => {
    expect(
      detectsHallucinatedExecution(
        "He revisado el artículo: ENLACE NO ENCONTRADO.",
        [],
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Read hallucination");
  });

  it("does not apply once any tool ran", () => {
    expect(
      detectsHallucinatedExecution("✅ Escribí el archivo.", ["gsheets_write"]),
    ).toBe(false);
  });
});

describe("first-person check", () => {
  it("fires even on a verification request", () => {
    expect(
      detectsHallucinatedExecution(
        "Escribí los datos.",
        ["gsheets_read"],
        "verifica la hoja",
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("First-person");
    expect(logs[0]).toContain("gsheets_read");
  });

  it("fires even on a read request", () => {
    expect(
      detectsHallucinatedExecution(
        "Escribí los datos.",
        ["gsheets_read"],
        "lista las filas",
      ),
    ).toBe(true);
    expect(logs[0]).toContain("First-person");
  });

  it("stays quiet when a write tool ran", () => {
    expect(
      detectsHallucinatedExecution("Escribí los datos.", ["gsheets_write"]),
    ).toBe(false);
  });
});

describe("partial check", () => {
  it("fires on an action claim with only read tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Acciones ejecutadas: ninguna.",
        ["gsheets_read"],
        "actualiza la hoja",
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Partial");
    expect(logs[0]).toContain("gsheets_read");
  });

  it("fires with no user message", () => {
    expect(
      detectsHallucinatedExecution("Acciones ejecutadas: ninguna.", [
        "gsheets_read",
      ]),
    ).toBe(true);
  });

  it("is exempt on a verification request", () => {
    expect(
      detectsHallucinatedExecution(
        "Acciones ejecutadas: ninguna.",
        ["gsheets_read"],
        "verifica la hoja",
      ),
    ).toBe(false);
  });

  it("is exempt on a read request", () => {
    expect(
      detectsHallucinatedExecution(
        "Acciones ejecutadas: ninguna.",
        ["gsheets_read"],
        "lista las filas",
      ),
    ).toBe(false);
  });

  it("reads the request words from the user message, not the reply", () => {
    expect(
      detectsHallucinatedExecution(
        "Acciones ejecutadas, verifica.",
        ["gsheets_read"],
        "actualiza la hoja",
      ),
    ).toBe(true);
  });

  it("stays quiet when a write tool ran", () => {
    expect(
      detectsHallucinatedExecution("Acciones ejecutadas: ninguna.", [
        "gsheets_write",
      ]),
    ).toBe(false);
  });
});

describe("impossible-narration check", () => {
  it("fires silently even when a write tool ran", () => {
    expect(
      detectsHallucinatedExecution("*(Conectando al servidor...)*", [
        "gsheets_write",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(0);
  });
});

describe("git-claim check", () => {
  it("fires on a PR claim with no git tool", () => {
    expect(
      detectsHallucinatedExecution("PR CREADO para el cambio.", [
        "jarvis_file_write",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Git claim");
    expect(logs[0]).toContain("jarvis_file_write");
  });

  it("stays quiet when a git tool ran", () => {
    expect(
      detectsHallucinatedExecution("PR CREADO para el cambio.", [
        "jarvis_file_write",
        "git_status",
      ]),
    ).toBe(false);
  });
});

describe("directive-cooldown check", () => {
  it("fires on an explicit cooldown phrase", () => {
    expect(
      detectsHallucinatedExecution("Cooldown activo.", ["gsheets_write"]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Directive cooldown");
  });

  it("stays quiet when the directive tool ran", () => {
    expect(
      detectsHallucinatedExecution("Cooldown activo.", [
        "jarvis_propose_directive",
      ]),
    ).toBe(false);
  });

  it("fires on a time amount near a directive keyword", () => {
    expect(
      detectsHallucinatedExecution("the directive window reopens in 45 min", [
        "gsheets_write",
      ]),
    ).toBe(true);
    expect(logs[0]).toContain("Directive cooldown");
  });

  it("stays quiet when the time amount is far from the keyword", () => {
    expect(
      detectsHallucinatedExecution(
        "the directive window " + "z".repeat(130) + " reopens in 45 min",
        ["gsheets_write"],
      ),
    ).toBe(false);
  });
});

describe("completion-claim check", () => {
  it("fires silently with only read tools", () => {
    expect(
      detectsHallucinatedExecution("Acabo de publicar la nota.", [
        "gsheets_read",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(0);
  });

  it("stays quiet when a write tool ran", () => {
    expect(
      detectsHallucinatedExecution("Acabo de publicar la nota.", [
        "wp_publish",
      ]),
    ).toBe(false);
  });
});

describe("check order: the earlier check answers", () => {
  it("failed-write before zero-tools", () => {
    expect(
      detectsHallucinatedExecution("✅ Escribí el archivo.", [], undefined, [
        "gsheets_write",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Failed-write");
  });

  it("failed-write before git-claim", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ PR CREADO.",
        ["jarvis_file_write"],
        undefined,
        ["jarvis_file_write"],
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Failed-write");
  });

  it("zero-tools before impossible-narration", () => {
    expect(
      detectsHallucinatedExecution(
        "He revisado el artículo: ENLACE NO ENCONTRADO. *(Conectando al servidor...)*",
        [],
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Read hallucination");
  });

  it("zero-tools before git-claim", () => {
    expect(
      detectsHallucinatedExecution(
        "He revisado el artículo: ENLACE NO ENCONTRADO. PR CREADO.",
        [],
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Read hallucination");
  });

  it("first-person before partial", () => {
    expect(
      detectsHallucinatedExecution("Escribí los datos. Acciones ejecutadas.", [
        "gsheets_read",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("First-person");
  });

  it("partial before impossible-narration", () => {
    expect(
      detectsHallucinatedExecution(
        "Acciones ejecutadas. *(Conectando al servidor...)*",
        ["gsheets_read"],
        "actualiza la hoja",
      ),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Partial");
  });

  it("impossible-narration before git-claim", () => {
    expect(
      detectsHallucinatedExecution("*(Conectando al servidor...)* PR CREADO.", [
        "jarvis_file_write",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(0);
  });

  it("git-claim before directive-cooldown", () => {
    expect(
      detectsHallucinatedExecution("PR CREADO. Cooldown activo.", [
        "jarvis_file_write",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Git claim");
  });

  it("directive-cooldown before completion-claim", () => {
    expect(
      detectsHallucinatedExecution("Cooldown activo. Acabo de publicar.", [
        "gsheets_read",
      ]),
    ).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("Directive cooldown");
  });
});
