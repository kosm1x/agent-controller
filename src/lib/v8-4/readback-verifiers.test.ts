import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  verifyDriveCreate,
  verifyKbFile,
  verifySchedule,
  verifyScheduleEdit,
  verifySheetWrite,
  verifySlidesCreate,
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

describe("verifySheetWrite — cut cells, row count and last row", () => {
  const sheet = (first_row: string[], extra: object = {}) => ({ spreadsheet_id: "s", range: "Hoja!A5:C7", first_row, ...extra });
  const reads = (values?: unknown[][]) => mocks.googleFetch.mockResolvedValue(values ? { values } : {});
  const cut = "abcde ".repeat(10);

  it("a stored cell of exactly 60 characters is confirmed by a longer cell that starts with it, and only by that", async () => {
    expect(cut).toHaveLength(60);
    reads([[cut + "z".repeat(40)]]);
    expect(await verifySheetWrite(sheet([cut]))).toMatchObject({ ok: true });
    reads([["abcdX " + cut.slice(6) + "z".repeat(40)]]);
    expect((await verifySheetWrite(sheet([cut]))).ok).toBe(false);
    reads([["y".repeat(59) + "z".repeat(40)]]);
    expect((await verifySheetWrite(sheet(["y".repeat(59)]))).ok).toBe(false);
  });

  it("a cut that left half of a two-unit character is still confirmed", async () => {
    const full = "y".repeat(59) + "\u{1F4C8}" + " final";
    const stored = full.slice(0, 60);
    expect(stored.charCodeAt(59)).toBe(0xd83d);
    reads([[full]]);
    expect(await verifySheetWrite(sheet([stored]))).toMatchObject({ ok: true });
    // A letter whose other half changes with the lower case.
    const letter = "y".repeat(59) + "\u{10400}" + " final";
    reads([[letter]]);
    expect(await verifySheetWrite(sheet([letter.slice(0, 60)]))).toMatchObject({ ok: true });
  });

  it("rows 0 (only blanks written) is met whatever the re-read holds", async () => {
    reads();
    const empty = await verifySheetWrite(sheet(["", ""], { rows: 0 }));
    expect(empty.ok).toBe(true);
    expect(empty.evidence).toContain("vacías");
    reads([["algo", "más"]]);
    expect(await verifySheetWrite(sheet(["", ""], { rows: 0 }))).toMatchObject({ ok: true });
  });

  it("fewer rows than written, or a last row that differs, fails; without `rows` an empty re-read fails as before", async () => {
    const data = sheet(["r1", "a"], { rows: 3, last_row: ["r3", "", "c"] });
    reads([["r1", "a"], ["r2", "b"]]);
    const short = await verifySheetWrite(data);
    expect(short.ok).toBe(false);
    expect(short.evidence).toContain("leí 2 filas, escribí 3");
    reads([["r1", "a"], ["r2", "b"], ["r3", "otro", "c"]]);
    expect(await verifySheetWrite(data)).toMatchObject({ ok: true });
    reads([["r1", "a"], ["r2", "b"], ["r3", "", "d"]]);
    const off = await verifySheetWrite(data);
    expect(off.ok).toBe(false);
    expect(off.evidence).toContain("fila 3, col 3 dice «d», escribí «c»");
    reads();
    expect((await verifySheetWrite(data)).ok).toBe(false);
    expect((await verifySheetWrite(sheet(["r1"]))).evidence).toContain("vacío");
  });
});

describe("verifyDocWrite — tail and whole-body replace", () => {
  const body = (text: string) =>
    mocks.googleFetch.mockResolvedValue({ title: "W34", body: { content: [{ paragraph: { elements: [{ textRun: { content: text } }] } }] } });

  it("an insert needs its tail in the body too; a payload without a tail does not", async () => {
    const data = { document_id: "d", snippet: "Inicio del texto", tail: "cierre del texto" };
    body("Antes. Inicio del texto, medio,\ncierre  del texto. Después.\n");
    expect(await verifyDocWrite(data)).toMatchObject({ ok: true });
    body("Antes. Inicio del texto, medio\n");
    const off = await verifyDocWrite(data);
    expect(off.ok).toBe(false);
    expect(off.evidence).toContain("final del texto");
    expect(await verifyDocWrite({ document_id: "d", snippet: "Inicio del texto" })).toMatchObject({ ok: true });
  });

  it("a replace is the whole body: it starts with the snippet and ends with the tail", async () => {
    const data = { document_id: "d", snippet: "Inicio del texto", tail: "cierre del texto\n", mode: "replace" };
    body("Inicio del texto, medio, cierre del texto\n\n");
    expect(await verifyDocWrite(data)).toMatchObject({ ok: true });
    body("Resto viejo. Inicio del texto, medio, cierre del texto\n");
    expect((await verifyDocWrite(data)).evidence).toContain("no empieza");
    body("Inicio del texto, medio, cierre del texto\nResto viejo.\n");
    expect((await verifyDocWrite(data)).evidence).toContain("no termina");
    // A short text has no tail: the body is the snippet.
    const short = { document_id: "d", snippet: "Inicio del texto", mode: "replace" };
    expect((await verifyDocWrite(short)).ok).toBe(false);
    body("Inicio del texto\n");
    expect(await verifyDocWrite(short)).toMatchObject({ ok: true });
  });
});

describe("verifyDriveCreate", () => {
  const data = { file_id: "f1", mime_type: "application/vnd.google-apps.folder" };

  it("met on the same kind, failed on another, not performed for a file in the bin", async () => {
    mocks.googleFetch.mockResolvedValue({ id: "f1", mimeType: data.mime_type, trashed: false });
    expect(await verifyDriveCreate(data)).toMatchObject({ ok: true });
    expect(mocks.googleFetch.mock.calls[0][0]).toContain("/files/f1?fields=id,mimeType,trashed");
    mocks.googleFetch.mockResolvedValue({ id: "f1", mimeType: "application/vnd.google-apps.document" });
    const other = await verifyDriveCreate(data);
    expect(other.ok).toBe(false);
    expect(other.notPerformed).toBeUndefined();
    mocks.googleFetch.mockResolvedValue({ id: "f1", mimeType: data.mime_type, trashed: true });
    expect(await verifyDriveCreate(data)).toMatchObject({ ok: false, notPerformed: "unreadable" });
  });

  it("lets a read that throws reach the harness", async () => {
    mocks.googleFetch.mockRejectedValue(new Error("HTTP 404"));
    await expect(verifyDriveCreate(data)).rejects.toThrow("404");
  });
});

describe("verifySlidesCreate", () => {
  const data = { presentation_id: "p1", slides: 3, titles: [sha8("Tema uno"), "", sha8("Tema tres")] };
  const deck = (...titles: string[]) =>
    mocks.googleFetch.mockResolvedValue({
      slides: titles.map((content, i) => ({
        pageElements: [
          { objectId: `body_${i}`, shape: { text: { textElements: [{ textRun: { content: "cuerpo" } }] } } },
          { objectId: `title_${i}`, shape: { text: { textElements: [{}, { textRun: { content } }] } } },
        ],
      })),
    });

  it("met on the same count and titles; whitespace and a slide stored without a title do not count", async () => {
    deck("Tema uno\n", "cualquiera", "Tema tres\n");
    expect(await verifySlidesCreate(data)).toMatchObject({ ok: true });
    deck("Tema   uno", "", " Tema\ntres ");
    expect(await verifySlidesCreate(data)).toMatchObject({ ok: true });
  });

  it("fails on a missing slide and on a different title, naming the slide", async () => {
    deck("Tema uno", "x");
    const short = await verifySlidesCreate(data);
    expect(short.ok).toBe(false);
    expect(short.evidence).toContain("tiene 2 láminas, escribí 3");
    // A missing slide whose title was never stored: only the count shows it.
    deck("Tema uno");
    expect((await verifySlidesCreate({ ...data, slides: 2, titles: [sha8("Tema uno"), ""] })).ok).toBe(false);
    deck("Tema uno", "x", "Tema cuatro");
    const off = await verifySlidesCreate(data);
    expect(off.ok).toBe(false);
    expect(off.evidence).toContain("lámina 3");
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

describe("registerReadbackVerifiers — replace, drive create, slides create", () => {
  it("registers the three names", () => {
    const names = ["gdocs_replace", "gdrive_create", "gslides_create"];
    expect(names.map(hasReadback)).toEqual([false, false, false]);
    registerReadbackVerifiers();
    expect(names.map(hasReadback)).toEqual([true, true, true]);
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

describe("verifySheetWrite — the last row is row number `rows`, not the end of the re-read", () => {
  const data = { spreadsheet_id: "s", range: "Hoja!A5:B7", first_row: ["r1", "a"], rows: 2, last_row: ["r2", "b"] };

  it("a third row the write did not count is not compared", async () => {
    mocks.googleFetch.mockResolvedValue({ values: [["r1", "a"], ["r2", "b"], ["42", "43"]] });
    expect(await verifySheetWrite(data)).toMatchObject({ ok: true });
  });

  it("row 2 differs and row 3 equals the stored last row → failed", async () => {
    mocks.googleFetch.mockResolvedValue({ values: [["r1", "a"], ["otro", "b"], ["r2", "b"]] });
    const v = await verifySheetWrite(data);
    expect(v.ok).toBe(false);
    expect(v.evidence).toContain("fila 2, col 1");
  });
});

describe("stored text with a placeholder is confirmed by the raw value read back", () => {
  const SEC = "pw-" + "Q7z".repeat(6);
  beforeEach(() => {
    initDatabase(":memory:");
    getDatabase()
      .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
      .run("projects", "acme_ftp_password", SEC);
    invalidateSecretRefs();
  });
  afterEach(() => {
    invalidateSecretRefs();
    closeDatabase();
  });
  const scrubbed = (text: string) => {
    const shown = scrubSecrets(text);
    expect(shown).toContain("[oculto");
    expect(shown).not.toContain(SEC);
    return shown;
  };
  const body = (text: string) =>
    mocks.googleFetch.mockResolvedValue({ title: "W34", body: { content: [{ paragraph: { elements: [{ textRun: { content: text } }] } }] } });

  it("sheet: a cut cell of 60 characters", async () => {
    const full = `${SEC} ${"z".repeat(100)}`;
    const stored = scrubbed(full).slice(0, 60);
    expect(stored).toHaveLength(60);
    mocks.googleFetch.mockResolvedValue({ values: [[full]] });
    expect(await verifySheetWrite({ spreadsheet_id: "s", range: "Hoja!A5", first_row: [stored] })).toMatchObject({ ok: true });
  });

  it("document replace: at the start of the body", async () => {
    const full = `${SEC} medio cierre del texto`;
    body(`${full}\n`);
    expect(await verifyDocWrite({ document_id: "d", snippet: scrubbed(full).slice(0, -16), tail: "cierre del texto", mode: "replace" })).toMatchObject({ ok: true });
  });

  it("document replace: at the end of the body", async () => {
    const full = `Inicio del texto medio ${SEC}`;
    body(`${full}\n`);
    expect(await verifyDocWrite({ document_id: "d", snippet: "Inicio del texto", tail: scrubbed(full).slice(17), mode: "replace" })).toMatchObject({ ok: true });
  });

  it("slides: a title", async () => {
    const title = `Tema ${SEC} final`;
    mocks.googleFetch.mockResolvedValue({
      slides: [{ pageElements: [{ objectId: "title_0", shape: { text: { textElements: [{ textRun: { content: `${title}\n` } }] } } }] }],
    });
    expect(await verifySlidesCreate({ presentation_id: "p1", slides: 1, titles: [sha8(scrubbed(title))] })).toMatchObject({ ok: true });
  });
});

describe("Phase 2.3 — contradiction against operator-confirmed figures", () => {
  const confirmed = [{ raw: "34%", label: "Margen bruto: 34%" }];

  it("verifySheetWrite with rows 0: a formula's result that contradicts a confirmed figure fails", async () => {
    mocks.googleFetch.mockResolvedValue({ values: [["Margen bruto", "28%"]] });
    const v = await verifySheetWrite({
      spreadsheet_id: "S", range: "Hoja1!A1:B1", first_row: ["=A9", "=B9"], rows: 0, __confirmed: confirmed,
    });
    expect(v.ok).toBe(false);
    expect(v.evidence).toContain("Hoja1!A1:B1: Contradice la cifra confirmada «34%»");
  });

  it("verifySheetWrite with rows 0 stays met on an empty re-read and on results that do not contradict", async () => {
    const data = { spreadsheet_id: "S", range: "Hoja1!A1:B1", first_row: ["=A9", "=B9"], rows: 0 };
    mocks.googleFetch.mockResolvedValue({});
    const empty = await verifySheetWrite(data);
    expect(empty.ok).toBe(true);
    expect(empty.evidence).toContain("solo se escribieron celdas vacías o fórmulas");
    mocks.googleFetch.mockResolvedValue({ values: [["Margen bruto", "34%"]] });
    const same = await verifySheetWrite({ ...data, __confirmed: confirmed });
    expect(same.ok).toBe(true);
    expect(same.evidence).toContain("solo se escribieron celdas vacías o fórmulas");
  });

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
