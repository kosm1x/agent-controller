/**
 * Read-back verifiers — one per write class (usability plan Phase 2.1).
 *
 * Each verifier re-reads the artifact through the SAME API the write used
 * and compares it with what the write claimed. It returns evidence a
 * stranger could check, never the model's description of the write.
 *
 * Registered once at boot (`registerReadbackVerifiers()` from index.ts);
 * the tool handlers only call `declareReadbackGate(...)` after a write that
 * the API reported as successful.
 */

import { getFile } from "../../db/jarvis-fs.js";
import { getSchedule } from "../../rituals/dynamic.js";
import { googleFetch } from "../../google/client.js";
import { registerReadback, sha8, type ReadbackVerdict } from "./readback.js";
import { scrubSecrets } from "../secret-refs.js";
import {
  confirmedMismatch,
  type ConfirmedFigure,
} from "../../messaging/thread-pins.js";

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * Ruling 3c, audit R7 B-1(b): declared payloads hold SCRUBBED text (a stored
 * credential appears as its placeholder), so a read-back compares against the
 * scrubbed artifact as well as the raw one. Evidence only ever quotes the
 * payload's (scrubbed) text, never the artifact's raw content.
 */
function containsWritten(raw: string, want: string): boolean {
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const w = norm(want);
  if (norm(raw).includes(w)) return true;
  try {
    return norm(scrubSecrets(raw)).includes(w);
  } catch {
    return false;
  }
}

/** A quote of declared text for evidence: scrubbed again before the cut. */
function quote(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  try {
    return scrubSecrets(t).slice(0, max);
  } catch {
    return "…";
  }
}

/** Phase 2.3: fail the read-back when the artifact CONTRADICTS a figure the
 *  operator confirmed in the originating thread (#11959 — the Sheet said
 *  the opposite of the model confirmed minutes earlier). `__confirmed` is
 *  embedded by declareReadbackGate; absent for tasks with no confirmation.
 *  Returns null when there is no contradiction. */
function confirmedCheck(
  data: Record<string, unknown>,
  readText: string,
): ReadbackVerdict | null {
  const confirmed = Array.isArray(data.__confirmed)
    ? (data.__confirmed as ConfirmedFigure[])
    : [];
  if (confirmed.length === 0) return null;
  // Audit R7 B-1(b): the quoted line is cut to 120 chars inside
  // confirmedMismatch — scrub the whole read text BEFORE that cut.
  let text: string;
  let scrubbed = true;
  try {
    text = scrubSecrets(readText);
  } catch {
    text = readText;
    scrubbed = false;
  }
  const hit = confirmedMismatch(text, confirmed);
  if (!hit) return null;
  return {
    ok: false,
    evidence: `Contradice la cifra confirmada «${hit.figure.raw}» (${hit.figure.label.slice(0, 60)})${scrubbed ? `: la línea dice «${hit.line}»` : ""}`,
  };
}

/**
 * Sheets writes use USER_ENTERED, so "40%" is stored as 0.4 and "1,000" as
 * 1000; the default read (FORMATTED_VALUE) usually renders them back, but
 * not always identically. Compare loosely: whitespace/case-insensitive, and
 * numerically when both sides parse as numbers (after stripping $ , %).
 */
export function cellEquals(got: string, want: string): boolean {
  // A formula is evaluated by Sheets — the written source never reads back.
  if (want.startsWith("=")) return true;
  const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  if (norm(got) === norm(want)) return true;
  // Dates: "2026-08-22" written into a date-formatted cell renders as
  // "22/08/2026" (or "8/22/2026" under a US locale) — compare calendar days.
  const day = (s: string): string | null => {
    let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s.trim());
    if (m) return `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
    m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s.trim());
    if (m) {
      // Accept either day-first or month-first — both are valid renderings
      // of the same ISO date; an ambiguous pair like 3/4 vs 4/3 is rare.
      const a = m[1].padStart(2, "0");
      const b = m[2].padStart(2, "0");
      return `${m[3]}-${b}-${a}|${m[3]}-${a}-${b}`;
    }
    return null;
  };
  const dg = day(got);
  const dw = day(want);
  if (dg && dw) {
    const gs = dg.split("|");
    const ws = dw.split("|");
    if (gs.some((g) => ws.includes(g))) return true;
  }
  // Accounting negatives: "(1,234)" ≡ "-1234".
  const acct = (s: string) => s.replace(/^\((.*)\)$/, "-$1");
  got = acct(got);
  want = acct(want);
  const num = (s: string): number | null => {
    const cleaned = s.replace(/[$,\s]/g, "");
    if (!/^-?\d+(?:\.\d+)?%?$/.test(cleaned)) return null;
    const pct = cleaned.endsWith("%");
    const n = Number(pct ? cleaned.slice(0, -1) : cleaned);
    return Number.isFinite(n) ? (pct ? n / 100 : n) : null;
  };
  const a = num(got);
  const b = num(want);
  return a !== null && b !== null && Math.abs(a - b) < 1e-9;
}

/**
 * Knowledge base. A full write proves the content hash; an update proves
 * the appended text is present (`must_contain`) and the row is at least as
 * fresh as the claim (`declared_at`, UTC "YYYY-MM-DD HH:MM:SS" — the same
 * shape as `updated_at`). A metadata-only update proves existence+freshness.
 */
export async function verifyKbFile(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const path = asString(data.path);
  const expected = asString(data.sha8);
  const mustContain = asString(data.must_contain);
  const declaredAt = asString(data.declared_at);
  const file = getFile(path);
  if (!file)
    return { ok: false, evidence: `KB ${path}: no existe tras la escritura` };
  const actual = sha8(file.content);
  if (expected && actual !== expected) {
    return {
      ok: false,
      evidence: `KB ${path}: contenido distinto al escrito (sha ${actual} ≠ ${expected})`,
    };
  }
  if (mustContain && !containsWritten(file.content, mustContain)) {
    return {
      ok: false,
      evidence: `KB ${path}: el texto agregado no aparece («${quote(mustContain, 40)}…»)`,
    };
  }
  if (declaredAt && file.updated_at < declaredAt) {
    return {
      ok: false,
      evidence: `KB ${path}: sin cambios desde ${file.updated_at} (la escritura fue ${declaredAt})`,
    };
  }
  if (!file.content.trim()) {
    return { ok: false, evidence: `KB ${path}: quedó vacío` };
  }
  return {
    ok: true,
    // Ruling 3c (audit round 9, should-fix 3): the length of the SCRUBBED
    // view — the raw length would carry a stored value's length.
    evidence: `KB ${path} (sha ${actual}, ${scrubSecrets(file.content).length} chars, ${file.updated_at})`,
  };
}

/** The write tool cuts each stored cell to this many characters. */
const CELL_CUT = 60;

/** Whether the cell read back confirms the stored one. A blank stored cell is
 *  not compared; a stored cell of exactly the cut length may be only the start
 *  of what was written, so the cell read back has to start with it. */
function cellConfirms(got: string, stored: string): boolean {
  const want = stored.trim();
  if (want === "") return true;
  // Audit R7: the payload holds scrubbed cells.
  const views = [got, quote(got, 100_000)];
  if (views.some((v) => cellEquals(v, want))) return true;
  if (stored.length !== CELL_CUT) return false;
  const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  // The cut can leave half of a two-unit character at the end.
  const start = norm(stored.replace(/[\uD800-\uDBFF]$/, ""));
  return views.some((v) => norm(v).startsWith(start));
}

/** Compares a stored row with a row read back; null when every cell confirms. */
function rowMismatch(stored: unknown, gotRow: unknown[]): string | null {
  const want = (Array.isArray(stored) ? stored : []).map((c) =>
    String(c ?? ""),
  );
  const got = gotRow.map((c) => String(c ?? "").trim());
  const i = want.findIndex((w, col) => !cellConfirms(got[col] ?? "", w));
  if (i < 0) return null;
  return `col ${i + 1} dice «${quote(got[i] ?? "", 200)}», escribí «${want[i].trim()}»`;
}

/** Google Sheets: the updated range reads back with the first and last rows we
 *  sent, and with as many rows. */
export async function verifySheetWrite(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const id = asString(data.spreadsheet_id);
  const range = asString(data.range);
  // Absent when the row count could not be proven (or in an older payload).
  const rows = typeof data.rows === "number" ? data.rows : null;
  const res = await googleFetch<{ values?: unknown[][] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}`,
  );
  const got = res.values ?? [];
  // `rows` 0: only blanks or formulas were written, so there is no written value
  // to compare — but a formula's result can still contradict a confirmed figure.
  if (rows !== 0 && got.length === 0) {
    return { ok: false, evidence: `Sheet ${range}: vacío al releer` };
  }
  if (rows !== null && got.length < rows) {
    return {
      ok: false,
      evidence: `Sheet ${range}: leí ${got.length} filas, escribí ${rows}`,
    };
  }
  const firstOff =
    rows !== 0 ? rowMismatch(data.first_row, got[0] ?? []) : null;
  if (firstOff) {
    return { ok: false, evidence: `Sheet ${range}: ${firstOff}` };
  }
  const lastOff = rows ? rowMismatch(data.last_row, got[rows - 1] ?? []) : null;
  if (lastOff) {
    return { ok: false, evidence: `Sheet ${range}: fila ${rows}, ${lastOff}` };
  }
  const gotFirst = (got[0] ?? []).map((c) => String(c ?? "").trim());
  // Phase 2.3: matching what was written is not enough — the write must
  // also not contradict what the operator confirmed in chat.
  const rereadText = got
    .map((row) => (row ?? []).map((c) => String(c ?? "")).join(" | "))
    .join("\n");
  const contradiction = confirmedCheck(data, rereadText);
  if (contradiction) {
    return {
      ...contradiction,
      evidence: `Sheet ${range}: ${contradiction.evidence}`,
    };
  }
  if (rows === 0) {
    return {
      ok: true,
      evidence: `Sheet ${range}: solo se escribieron celdas vacías o fórmulas`,
    };
  }
  return {
    ok: true,
    evidence: `Sheet ${range} (${got.length} fila${got.length === 1 ? "" : "s"}: ${quote(gotFirst.slice(0, 4).join(" | "), 80)})`,
  };
}

/** What the document body lacks of the written text, or null when it is there.
 *  An insert may sit anywhere in the body; a replace is the whole body. */
function docTextOff(
  data: Record<string, unknown>,
  raw: string,
  scrubbed: string,
): string | null {
  const snippet = asString(data.snippet);
  const tail = asString(data.tail);
  if (data.mode === "replace") {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const views = [norm(raw), norm(scrubbed)];
    if (!views.some((v) => v.startsWith(norm(snippet))))
      return "no empieza con el texto escrito";
    if (!views.some((v) => v.endsWith(norm(tail || snippet))))
      return "no termina con el texto escrito";
    return null;
  }
  if (snippet && !containsWritten(raw, snippet))
    return "no contiene el texto escrito";
  if (tail && !containsWritten(raw, tail))
    return "no contiene el final del texto escrito";
  return null;
}

/** Google Docs: the document body holds the start and the end of the text we wrote. */
export async function verifyDocWrite(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const docId = asString(data.document_id);
  const snippet = asString(data.snippet);
  const doc = await googleFetch<{
    title?: string;
    body?: {
      content?: Array<{
        paragraph?: { elements?: Array<{ textRun?: { content?: string } }> };
      }>;
    };
  }>(`https://docs.googleapis.com/v1/documents/${encodeURIComponent(docId)}`);
  const text = (doc.body?.content ?? [])
    .flatMap((c) => c.paragraph?.elements ?? [])
    .map((e) => e.textRun?.content ?? "")
    .join("");
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  // Ruling 3c (audit round 8, should-fix): the char count reported in evidence
  // is of the SCRUBBED view — the raw length leaks a stored value's length.
  const scrubbed = scrubSecrets(text);
  const shownLen = norm(scrubbed).length;
  const off = docTextOff(data, text, scrubbed);
  if (off) {
    return {
      ok: false,
      evidence: `Doc «${doc.title ?? docId}»: ${off} (${shownLen} chars leídos)`,
    };
  }
  // Phase 2.3: the WRITE must not contradict operator-confirmed figures.
  // Scoped to the inserted text (R1 audit W1) — a pre-existing paragraph
  // elsewhere in the doc is not this write's claim. Falls back to the
  // snippet for gates declared before `written_text` existed.
  const contradiction = confirmedCheck(
    data,
    asString(data.written_text) || snippet,
  );
  if (contradiction) {
    return {
      ...contradiction,
      evidence: `Doc «${doc.title ?? docId}»: ${contradiction.evidence}`,
    };
  }
  return {
    ok: true,
    evidence: `Doc «${doc.title ?? docId}» (${shownLen} chars, empieza «${quote(snippet, 40)}»)`,
  };
}

/** Google Drive: the created file exists with the kind we asked for. A file in
 *  the bin proves nothing either way: the same task may have removed it. */
export async function verifyDriveCreate(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const fileId = asString(data.file_id);
  const want = asString(data.mime_type);
  const meta = await googleFetch<{ mimeType?: string; trashed?: boolean }>(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,mimeType,trashed`,
  );
  if (meta.trashed) {
    return {
      ok: false,
      evidence: `Drive ${fileId}: está en la papelera`,
      notPerformed: "unreadable",
    };
  }
  const kind = asString(meta.mimeType);
  if (kind !== want) {
    return {
      ok: false,
      evidence: `Drive ${fileId}: es de tipo «${quote(kind, 80)}», pedí «${want}»`,
    };
  }
  return { ok: true, evidence: `Drive ${fileId} existe (${quote(kind, 80)})` };
}

/** Google Slides: as many slides as we built, each with the title we wrote.
 *  `titles` holds one sha8 per slide, empty when there is no title to compare. */
export async function verifySlidesCreate(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const presId = asString(data.presentation_id);
  const titles = Array.isArray(data.titles) ? (data.titles as unknown[]) : [];
  const pres = await googleFetch<{
    slides?: Array<{
      pageElements?: Array<{
        objectId?: string;
        shape?: {
          text?: { textElements?: Array<{ textRun?: { content?: string } }> };
        };
      }>;
    }>;
  }>(
    `https://slides.googleapis.com/v1/presentations/${encodeURIComponent(presId)}`,
  );
  const slides = pres.slides ?? [];
  if (slides.length !== data.slides) {
    return {
      ok: false,
      evidence: `Presentación ${presId}: tiene ${slides.length} láminas, escribí ${data.slides}`,
    };
  }
  const titleOf = (i: number) =>
    (slides[i]?.pageElements ?? [])
      .filter((el) => el.objectId === `title_${i}`)
      .flatMap((el) => el.shape?.text?.textElements ?? [])
      .map((te) => te.textRun?.content ?? "")
      .join("");
  const hash = (s: string) => sha8(s.replace(/\s+/g, " ").trim());
  const off = titles.findIndex((want, i) => {
    if (!want) return false;
    const got = titleOf(i);
    return hash(got) !== want && hash(scrubSecrets(got)) !== want;
  });
  if (off >= 0) {
    return {
      ok: false,
      evidence: `Presentación ${presId}: el título de la lámina ${off + 1} dice «${quote(titleOf(off), 80)}», no el que escribí`,
    };
  }
  return {
    ok: true,
    evidence: `Presentación ${presId} (${slides.length} lámina${slides.length === 1 ? "" : "s"})`,
  };
}

/** Scheduled task: the row exists, is active and carries the cron we set. */
export async function verifySchedule(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const id = asString(data.schedule_id);
  const row = getSchedule(id);
  if (!row)
    return { ok: false, evidence: `Schedule ${id.slice(0, 8)}: no existe` };
  if (!row.active)
    return { ok: false, evidence: `Schedule «${row.name}»: inactivo` };
  const cron = asString(data.cron_expr);
  if (cron && row.cron_expr !== cron) {
    return {
      ok: false,
      evidence: `Schedule «${row.name}»: cron ${row.cron_expr} ≠ ${cron}`,
    };
  }
  return {
    ok: true,
    evidence: `Schedule «${row.name}» activo (${row.cron_expr})`,
  };
}

/**
 * Edited schedule (update_schedule): every column the edit set still holds
 * the value the store wrote — `expect` maps column → sha8 of that value,
 * taken after the store rule. A paused row is not a failure: an edit does
 * not decide whether the schedule runs.
 */
export async function verifyScheduleEdit(
  data: Record<string, unknown>,
): Promise<ReadbackVerdict> {
  const id = asString(data.schedule_id);
  const row = getSchedule(id);
  if (!row)
    return { ok: false, evidence: `Schedule ${id.slice(0, 8)}: no existe` };
  const expect =
    data.expect && typeof data.expect === "object"
      ? (data.expect as Record<string, unknown>)
      : {};
  const columns = Object.keys(expect);
  const values = row as unknown as Record<string, unknown>;
  const off = columns.filter((c) => {
    const v = values[c];
    return typeof v !== "string" || sha8(v) !== expect[c];
  });
  if (columns.length === 0 || off.length > 0) {
    return {
      ok: false,
      evidence: `Schedule «${row.name}»: no quedó como se pidió (${(off.length > 0 ? off : ["sin campos"]).join(", ")})`,
    };
  }
  return {
    ok: true,
    evidence: `Schedule «${row.name}» editado (${columns.join(", ")})`,
  };
}

export function registerReadbackVerifiers(): void {
  registerReadback("jarvis_file_write", verifyKbFile);
  registerReadback("jarvis_file_update", verifyKbFile);
  registerReadback("jarvis_files_batch_write", verifyKbFile);
  // Item 11: these disk tools now write registry rows too (under the KB root).
  registerReadback("file_edit", verifyKbFile);
  registerReadback("file_write", verifyKbFile);
  registerReadback("gsheets_write", verifySheetWrite);
  registerReadback("gdocs_write", verifyDocWrite);
  registerReadback("gdocs_replace", verifyDocWrite);
  registerReadback("gdrive_create", verifyDriveCreate);
  registerReadback("gslides_create", verifySlidesCreate);
  registerReadback("schedule_task", verifySchedule);
  registerReadback("update_schedule", verifyScheduleEdit);
}
