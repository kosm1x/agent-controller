import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getFile: vi.fn(),
  getSchedule: vi.fn(),
  googleFetch: vi.fn(),
}));
vi.mock("../../db/jarvis-fs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db/jarvis-fs.js")>()),
  getFile: mocks.getFile,
}));
vi.mock("../../rituals/dynamic.js", () => ({ getSchedule: mocks.getSchedule }));
vi.mock("../../google/client.js", () => ({ googleFetch: mocks.googleFetch }));

import {
  registerReadbackVerifiers,
  verifyDocWrite,
  verifyKbFile,
  verifySchedule,
  verifyScheduleEdit,
  verifySheetWrite,
} from "./readback-verifiers.js";
import { _resetReadbacks, hasReadback, sha8 } from "./readback.js";
import { initDatabase, closeDatabase, getDatabase } from "../../db/index.js";
import { invalidateSecretRefs, scrubSecrets } from "../secret-refs.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  _resetReadbacks();
});

describe("verifyKbFile", () => {
  it("met when the row exists with the written hash; failed on missing row or different content", async () => {
    mocks.getFile.mockReturnValue({ content: "hola", updated_at: "2026-08-23 01:00:00" });
    expect(await verifyKbFile({ path: "a.md", sha8: sha8("hola") })).toMatchObject({ ok: true });
    expect((await verifyKbFile({ path: "a.md", sha8: sha8("otro") })).evidence).toContain("contenido distinto");
    mocks.getFile.mockReturnValue(null);
    expect((await verifyKbFile({ path: "a.md", sha8: "x" })).evidence).toContain("no existe");
  });

  it("R1 audit W8: an update proves the appended text is PRESENT and the row is fresh — the #11750 'never persisted' class", async () => {
    mocks.getFile.mockReturnValue({ content: "# Log\n\nentrada vieja", updated_at: "2026-08-23 01:00:00" });
    const stale = await verifyKbFile({ path: "log.md", must_contain: "entrada nueva", declared_at: "2026-08-23 02:00:00" });
    expect(stale.ok).toBe(false);
    expect(stale.evidence).toContain("el texto agregado no aparece");
    mocks.getFile.mockReturnValue({ content: "# Log\n\nentrada vieja\n\nentrada  nueva", updated_at: "2026-08-23 02:00:01" });
    expect(await verifyKbFile({ path: "log.md", must_contain: "entrada nueva", declared_at: "2026-08-23 02:00:00" })).toMatchObject({ ok: true });
    mocks.getFile.mockReturnValue({ content: "x", updated_at: "2026-08-23 01:00:00" });
    expect((await verifyKbFile({ path: "log.md", declared_at: "2026-08-23 02:00:00" })).evidence).toContain("sin cambios desde");
  });
});

describe("verifySheetWrite", () => {
  it("compares the first written row cell by cell (corpus 11959: 16 MDP confirmed, 12 MDP written)", async () => {
    mocks.googleFetch.mockResolvedValue({ values: [["Margen bruto", "12 MDP", "30%"]] });
    const bad = await verifySheetWrite({ spreadsheet_id: "s", range: "Hoja!A5:C5", first_row: ["Margen bruto", "16 MDP", "40%"] });
    expect(bad.ok).toBe(false);
    expect(bad.evidence).toContain("col 2 dice «12 MDP», escribí «16 MDP»");
    mocks.googleFetch.mockResolvedValue({ values: [["Margen bruto", "16 MDP", "40%"]] });
    const ok = await verifySheetWrite({ spreadsheet_id: "s", range: "Hoja!A5:C5", first_row: ["Margen bruto", "16 MDP", "40%"] });
    expect(ok).toMatchObject({ ok: true });
    expect(ok.evidence).toContain("Hoja!A5:C5");
    mocks.googleFetch.mockResolvedValue({});
    expect((await verifySheetWrite({ spreadsheet_id: "s", range: "Hoja!A5:C5", first_row: ["x"] })).evidence).toContain("vacío");
  });
});

describe("verifyDocWrite", () => {
  it("met when the doc body contains the written snippet (whitespace-normalized); failed otherwise", async () => {
    mocks.googleFetch.mockResolvedValue({
      title: "W34",
      body: { content: [{ paragraph: { elements: [{ textRun: { content: "Resumen  W34\n" } }, { textRun: { content: "para principiantes" } }] } }] },
    });
    expect(await verifyDocWrite({ document_id: "d", snippet: "Resumen W34 para" })).toMatchObject({ ok: true });
    expect((await verifyDocWrite({ document_id: "d", snippet: "Texto que nunca escribí" })).evidence).toContain("no contiene");
  });
});

// Ruling 3c (audit round 8, should-fix): the char count in gdoc evidence is of
// the SCRUBBED view, never the raw body — a raw length leaks a stored value's
// length to an operator who can stage the value into a doc and read the count.
describe("verifyDocWrite — scrubbed length in evidence", () => {
  const SEC = "pw-" + "Q7z".repeat(6);
  afterEach(() => {
    invalidateSecretRefs();
    closeDatabase();
  });
  it("reports norm(scrubbed).length, which differs from the raw length", async () => {
    initDatabase(":memory:");
    getDatabase()
      .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
      .run("projects", "acme_ftp_password", SEC);
    invalidateSecretRefs();
    const text = `prefijo ${SEC} sufijo`;
    mocks.googleFetch.mockResolvedValue({
      title: "W40",
      body: { content: [{ paragraph: { elements: [{ textRun: { content: text } }] } }] },
    });
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const shownLen = norm(scrubSecrets(text)).length;
    const rawLen = norm(text).length;
    expect(shownLen).not.toBe(rawLen);
    const ok = await verifyDocWrite({ document_id: "d", snippet: "prefijo" });
    expect(ok).toMatchObject({ ok: true });
    expect(ok.evidence).toContain(`${shownLen} chars`);
    expect(ok.evidence).not.toContain(`${rawLen} chars`);
    expect(ok.evidence).not.toContain(SEC);
    const bad = await verifyDocWrite({ document_id: "d", snippet: "nunca escribí esto" });
    expect(bad.ok).toBe(false);
    expect(bad.evidence).toContain(`${shownLen} chars`);
  });
});

describe("verifyKbFile — scrubbed length in evidence (audit R9 should-fix 3)", () => {
  const SEC = "pw-" + "Q7z".repeat(6);
  afterEach(() => {
    invalidateSecretRefs();
    closeDatabase();
  });
  it("reports the scrubbed length, not the raw length", async () => {
    initDatabase(":memory:");
    getDatabase()
      .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
      .run("projects", "acme_ftp_password", SEC);
    invalidateSecretRefs();
    const content = `nota ${SEC} fin`;
    mocks.getFile.mockReturnValue({ content, updated_at: "2026-08-23 01:00:00" });
    const shownLen = scrubSecrets(content).length;
    expect(shownLen).not.toBe(content.length);
    const ok = await verifyKbFile({ path: "a.md", sha8: sha8(content) });
    expect(ok).toMatchObject({ ok: true });
    expect(ok.evidence).toContain(`${shownLen} chars`);
    expect(ok.evidence).not.toContain(`${content.length} chars`);
  });
});

describe("verifySchedule", () => {
  it("requires an existing, active row with the cron we set", async () => {
    mocks.getSchedule.mockReturnValue({ name: "Química", active: 1, cron_expr: "0 13 * * *" });
    expect(await verifySchedule({ schedule_id: "abc", cron_expr: "0 13 * * *" })).toMatchObject({ ok: true });
    expect((await verifySchedule({ schedule_id: "abc", cron_expr: "0 9 * * *" })).evidence).toContain("cron");
    mocks.getSchedule.mockReturnValue({ name: "Química", active: 0, cron_expr: "0 13 * * *" });
    expect((await verifySchedule({ schedule_id: "abc" })).evidence).toContain("inactivo");
    mocks.getSchedule.mockReturnValue(null);
    expect((await verifySchedule({ schedule_id: "abc" })).evidence).toContain("no existe");
  });
});

describe("verifyScheduleEdit", () => {
  it("fails a gate that declares no columns: nothing was proven", async () => {
    mocks.getSchedule.mockReturnValue({ name: "Química", active: 1, cron_expr: "0 13 * * *" });
    for (const data of [{ schedule_id: "abc", expect: {} }, { schedule_id: "abc" }]) {
      const v = await verifyScheduleEdit(data);
      expect(v.ok).toBe(false);
      expect(v.evidence).toContain("sin campos");
    }
  });
});

describe("registerReadbackVerifiers", () => {
  it("registers the six write classes", () => {
    registerReadbackVerifiers();
    for (const t of ["jarvis_file_write", "jarvis_file_update", "jarvis_files_batch_write", "gsheets_write", "gdocs_write", "schedule_task"]) {
      expect(hasReadback(t), t).toBe(true);
    }
  });
});

describe("cellEquals (USER_ENTERED round-trips)", () => {
  it("treats formatted/numeric equivalents as equal, real differences as different", async () => {
    const { cellEquals } = await import("./readback-verifiers.js");
    expect(cellEquals("0.4", "40%")).toBe(true);
    expect(cellEquals("40%", "40 %")).toBe(true);
    expect(cellEquals("1000", "1,000")).toBe(true);
    expect(cellEquals("$16", "16")).toBe(true);
    expect(cellEquals("16 MDP", "16 mdp")).toBe(true);
    expect(cellEquals("12 MDP", "16 MDP")).toBe(false);
    expect(cellEquals("0.3", "40%")).toBe(false);
    // R1 audit W9: dates, formulas, accounting negatives
    expect(cellEquals("22/08/2026", "2026-08-22")).toBe(true);
    expect(cellEquals("8/22/2026", "2026-08-22")).toBe(true);
    expect(cellEquals("23/08/2026", "2026-08-22")).toBe(false);
    expect(cellEquals("42", "=SUM(A1:A2)")).toBe(true);
    expect(cellEquals("(1,234)", "-1234")).toBe(true);
  });
});

describe("Phase 2.3 — contradiction against operator-confirmed figures", () => {
  const confirmed = [{ raw: "34%", label: "Margen bruto: 34%" }];

  it("verifySheetWrite fails when the reread sheet contradicts a confirmed figure", async () => {
    mocks.googleFetch.mockResolvedValue({
      values: [["Margen bruto", "28%"]],
    });
    const v = await verifySheetWrite({
      spreadsheet_id: "S",
      range: "Hoja1!A1:B1",
      first_row: ["Margen bruto", "28%"],
      __confirmed: confirmed,
    });
    expect(v.ok).toBe(false);
    expect(v.evidence).toContain("34%");
    expect(v.evidence).toContain("confirmada");
  });

  it("verifySheetWrite passes when the sheet carries the confirmed value", async () => {
    mocks.googleFetch.mockResolvedValue({
      values: [["Margen bruto", "34%"]],
    });
    const v = await verifySheetWrite({
      spreadsheet_id: "S",
      range: "Hoja1!A1:B1",
      first_row: ["Margen bruto", "34%"],
      __confirmed: confirmed,
    });
    expect(v.ok).toBe(true);
  });

  it("verifySheetWrite ignores confirmed figures with no label match (different topic)", async () => {
    mocks.googleFetch.mockResolvedValue({
      values: [["Inventario", "500"]],
    });
    const v = await verifySheetWrite({
      spreadsheet_id: "S",
      range: "Hoja1!A1:B1",
      first_row: ["Inventario", "500"],
      __confirmed: confirmed,
    });
    expect(v.ok).toBe(true);
  });

  it("verifyDocWrite fails when the doc contradicts a confirmed figure", async () => {
    mocks.googleFetch.mockResolvedValue({
      title: "Modelo",
      body: {
        content: [
          {
            paragraph: {
              elements: [{ textRun: { content: "Margen bruto: 28%\n" } }],
            },
          },
        ],
      },
    });
    const v = await verifyDocWrite({
      document_id: "D",
      snippet: "Margen bruto",
      written_text: "Margen bruto: 28%",
      __confirmed: confirmed,
    });
    expect(v.ok).toBe(false);
    expect(v.evidence).toContain("34%");
  });

  it("verifyDocWrite ignores a pre-existing paragraph that contradicts — only the WRITTEN text counts (R1 W1)", async () => {
    mocks.googleFetch.mockResolvedValue({
      title: "Modelo",
      body: {
        content: [
          {
            paragraph: {
              elements: [
                { textRun: { content: "El margen bruto de 2023 fue de 21%.\n" } },
                { textRun: { content: "Nota nueva sin cifras.\n" } },
              ],
            },
          },
        ],
      },
    });
    const v = await verifyDocWrite({
      document_id: "D",
      snippet: "Nota nueva",
      written_text: "Nota nueva sin cifras.",
      __confirmed: confirmed,
    });
    expect(v.ok).toBe(true);
  });
});
