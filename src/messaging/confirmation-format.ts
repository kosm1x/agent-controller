/**
 * Confirmation formatting for gated actions: whether an approved call's
 * result counts as a failure, the result line the operator reads for it, the
 * confirmation card under the reply and the exact-literal answer a card of
 * several items takes.
 *
 * Pure functions over their arguments, with no conversation state. This
 * module must not import the message router: the router imports these names
 * and re-exports the public ones for its existing callers, so an import back
 * would make the two a cycle.
 */
import { safeSlice } from "../lib/unicode-safe.js";
import {
  CONFIRMATION_LIST_MAX,
  type PendingCall,
} from "../inference/execution-context.js";
import { sanitizeToolResult } from "../inference/guards.js";

/**
 * Tools whose result counts as a failure when it carries the `error` key at
 * all, even with a falsy value; their successes never carry the key. Not
 * every tool: a remote tool's JSON success may carry `"error": null`.
 */
const EMPTY_ERROR_FAILURE_TOOLS: ReadonlySet<string> = new Set([
  "wp_delete",
  "wp_raw_api",
]);

/**
 * Tools whose `{ok: false}` envelope is a failure without an `error` key
 * (the skill runner). Not every tool: a remote JSON success may carry
 * `"ok": false` as data.
 */
const OK_FALSE_FAILURE_TOOLS: ReadonlySet<string> = new Set(["skill_run"]);

/**
 * The failure text of a confirmed call's result, or null when the call
 * succeeded by its tool's own convention. A failure stops the card exactly
 * like `{error}` does: later items are declined and the original request is
 * not resumed, so a failed action is never shown as done.
 * - JSON `{error: truthy}` (every tool);
 * - JSON with the `error` key but a falsy value (EMPTY_ERROR_FAILURE_TOOLS);
 * - JSON `{ok: false}` (OK_FALSE_FAILURE_TOOLS);
 * - the development tool's test action with checks that did not pass or did
 *   not run (`ready_for_pr: false`), the batch delete with a failed deletion
 *   (`success: false`), the memory forget whose correction was not deleted;
 * - text that leads with the cross mark or the word `Error` (the same
 *   markers the registry counts as an error result). Other text is success:
 *   remote tools and several local tools answer in plain text.
 */
export function confirmedActionFailure(toolName: string, result: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(result);
  } catch {
    return /^\s*(?:❌|Error\b)/.test(result) ? result.trim() : null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.error) return String(obj.error);
  if ("error" in obj && EMPTY_ERROR_FAILURE_TOOLS.has(toolName)) {
    return String(obj.http_status ?? obj.error);
  }
  if (obj.ok === false && OK_FALSE_FAILURE_TOOLS.has(toolName)) {
    return String(obj.errorDetail || obj.errorClass);
  }
  if (toolName === "jarvis_dev" && obj.ready_for_pr === false) {
    // Each check that did not pass, as the gate reported it: one line, capped.
    return (["typecheck", "tests"] as const)
      .filter((k) => !/^(PASS|SKIPPED)/.test(String(obj[k])))
      .map((k) => `${k}: ${plainResultDetail(toolName, { message: String(obj[k]) }) ?? ""}`)
      .join("; ");
  }
  if (toolName === "jarvis_files_batch_delete" && obj.success === false) {
    const nf = Number(obj.not_found ?? 0);
    return [
      `${obj.ok ?? 0} archivo(s) eliminado(s)`,
      ...(nf > 0 ? [`${nf} no encontrado(s)`] : []),
      `${obj.errors ?? 0} error(es)`,
    ].join("; ");
  }
  if (toolName === "memory_forget" && obj.correction_deleted === false) {
    return [
      ...(typeof obj.invalidated === "number" ? [`${obj.invalidated} hecho(s) invalidado(s)`] : []),
      String(obj.correction_error),
    ].join("; ");
  }
  return null;
}

/** Format a human-readable confirmation result based on tool name. */
export function formatConfirmationResult(
  toolName: string,
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): string {
  switch (toolName) {
    case "gmail_send":
      return `✅ Correo enviado a ${args.to ?? "destinatario"}.\nAsunto: ${args.subject ?? "(sin asunto)"}`;
    case "calendar_create":
    case "calendar_update":
      return `✅ Evento ${toolName === "calendar_create" ? "creado" : "actualizado"}: ${args.title ?? args.summary ?? "evento"}`;
    case "gdrive_delete":
      return `✅ Archivo eliminado de Drive.`;
    case "gdrive_move":
      return `✅ Archivo movido en Drive.`;
    case "gdrive_share":
      return `✅ Archivo compartido${args.email ? ` con ${args.email}` : ""}.`;
    case "wp_publish":
      return `✅ Publicado en WordPress: ${(result as Record<string, unknown>).title ?? args.title ?? "post"}`;
    case "wp_delete":
      return `✅ Post eliminado de WordPress.`;
    case "file_delete":
      return `✅ Archivo eliminado: ${args.path ?? ""}`;
    case "jarvis_file_delete":
      return `✅ Archivo eliminado: ${args.path ?? ""}`;
    case "jarvis_files_batch_delete": {
      const ok = (result as { ok?: number }).ok ?? 0;
      const nf = (result as { not_found?: number }).not_found ?? 0;
      const err = (result as { errors?: number }).errors ?? 0;
      const parts = [`✅ ${ok} archivo(s) eliminado(s)`];
      if (nf > 0) parts.push(`${nf} no encontrado(s)`);
      if (err > 0) parts.push(`${err} error(es)`);
      return parts.join("; ") + ".";
    }
    case "jarvis_files_batch_write": {
      const ok = (result as { ok?: number }).ok ?? 0;
      const err = (result as { errors?: number }).errors ?? 0;
      return err > 0
        ? `✅ ${ok} archivo(s) escrito(s); ${err} error(es).`
        : `✅ ${ok} archivo(s) escrito(s).`;
    }
    case "delete_schedule":
      return `✅ Schedule eliminado.`;
    case "update_schedule":
      // Names the changed fields; the edit applies from the next run.
      return Array.isArray(result.changed) && result.changed.length > 0
        ? `✅ Schedule editado: ${result.changed.join(", ")}.`
        : `✅ Schedule editado.`;
    case "run_schedule":
      // Started, not finished: the tool's message says where the result lands.
      return `✅ ${result.message ?? "Ejecución iniciada."}`;
    case "google_workspace_cli":
      return formatGwsConfirmationResult(args, result);
    default: {
      const base = `✅ ${toolName} ejecutado correctamente.`;
      const detail = plainResultDetail(toolName, result);
      return detail ? `${base} ${detail}` : base;
    }
  }
}

/** Max chars of a plain result's message appended to the default line. */
const PLAIN_RESULT_DETAIL_MAX = 120;

/**
 * Queue 4l (ruling b): the default line may carry the tool's own short
 * message — only for a plain `{ok|status|message}` result of primitives,
 * never raw content; sanitized (sanitizeToolResult), one line, capped.
 */
function plainResultDetail(
  toolName: string,
  result: Record<string, unknown>,
): string | null {
  const keys = Object.keys(result);
  const plain =
    keys.length > 0 &&
    keys.every(
      (k) =>
        (k === "ok" || k === "status" || k === "message") &&
        ["string", "number", "boolean"].includes(typeof result[k]),
    );
  if (!plain) return null;
  const text =
    typeof result.message === "string"
      ? result.message
      : typeof result.status === "string"
        ? result.status
        : "";
  const line = safeSlice(
    sanitizeToolResult(toolName, text).replace(/\s+/g, " ").trim(),
    PLAIN_RESULT_DETAIL_MAX,
  );
  return line.length > 0 ? line : null;
}

/**
 * Queue 4l (ruling b): what a confirmed gws call did, from the parsed gws
 * JSON (`{ok, result}`). A Docs batchUpdate reports how many changes landed
 * — Σ `replaceAllText.occurrencesChanged` (absent = 0, as the API omits a
 * zero) plus one per other reply — and says so plainly when a replace
 * matched nothing. Facts only (counts, an id), never document content.
 */
function formatGwsConfirmationResult(
  args: Record<string, unknown>,
  result: Record<string, unknown>,
): string {
  const out = result.result;
  const body =
    out && typeof out === "object" && !Array.isArray(out)
      ? (out as Record<string, unknown>)
      : {};
  const replies = Array.isArray(body.replies) ? (body.replies as unknown[]) : null;
  const resource = typeof args.resource === "string" ? args.resource : "";
  if (
    args.service === "docs" &&
    resource === "documents" &&
    args.method === "batchUpdate" &&
    replies
  ) {
    let changes = 0;
    let replaced = false;
    let unmatched = 0;
    for (const reply of replies) {
      const rat =
        reply && typeof reply === "object"
          ? (reply as Record<string, unknown>).replaceAllText
          : undefined;
      if (rat && typeof rat === "object") {
        replaced = true;
        const n = (rat as { occurrencesChanged?: unknown }).occurrencesChanged;
        const hits = typeof n === "number" && Number.isFinite(n) ? n : 0;
        changes += hits;
        if (hits === 0) unmatched += 1;
      } else {
        changes += 1;
      }
    }
    if (replaced && changes === 0) return "⚠️ Doc sin cambios: 0 coincidencias";
    // qa R1 W3: a replace that matched nothing is named even when others landed.
    const missed =
      unmatched > 0 ? ` (${unmatched} reemplazo(s) sin coincidencias)` : "";
    return `✅ Doc actualizado: ${changes} cambios aplicados${missed}`;
  }
  const words = [args.service, ...resource.split("."), args.method]
    .filter((w) => typeof w === "string" && w.length > 0)
    .map((w) => String(w).replace(/[`\r\n]/g, ""));
  const line = `✅ ${words.join(" ")} ejecutado`;
  if (replies) return `${line} (${replies.length} respuesta(s))`;
  if (typeof body.id === "string" && body.id.length > 0) {
    return `${line} (id ${safeSlice(body.id.replace(/[`\r\n]/g, ""), 80)})`;
  }
  return line;
}

/**
 * A card item as the router builds it: the gated call plus its summary and
 * the summary's closing part, which a clipped item keeps.
 */
export type CardItem = PendingCall & { summary: string; closing?: string };

/** Caps of the readable line: each value, then the whole line. */
export const READABLE_VALUE_CAP = 120;
export const READABLE_CAP = 160;

/**
 * What a listed tool's call does, as a Spanish verb phrase for the person who
 * answers the card. A tool not listed here gets no readable line.
 */
export const READABLE_VERB: Readonly<Record<string, string>> = {
  gmail_send: "Enviar un correo",
  tweet_post: "Publicar en X",
  wp_publish: "Publicar en WordPress",
  wp_media_upload: "Subir una imagen a WordPress",
  wp_delete: "Borrar en WordPress",
  wp_plugins: "Cambiar un plugin de WordPress",
  gdrive_create: "Crear un archivo en Drive",
  gdrive_share: "Compartir un archivo de Drive",
  gdrive_delete: "Borrar un archivo de Drive",
  gdrive_move: "Mover un archivo de Drive",
  gdrive_upload: "Subir un archivo a Drive",
  calendar_create: "Crear un evento",
  calendar_update: "Cambiar o cancelar un evento",
  gdocs_write: "Agregar texto al final de un documento",
  gdocs_replace: "Reemplazar todo el contenido de un documento",
  gtasks_create: "Crear una tarea",
  gemini_upload: "Subir un archivo a Gemini",
  hf_generate: "Generar con Hugging Face",
  video_create: "Crear un video",
  video_html_compose: "Componer un video desde HTML",
  file_delete: "Borrar un archivo",
  jarvis_file_delete: "Borrar un archivo de la base de conocimiento",
  jarvis_files_batch_delete: "Borrar varios archivos de la base de conocimiento",
  schedule_task: "Crear una tarea programada",
  run_schedule: "Ejecutar ahora una tarea programada",
  delete_schedule: "Borrar una tarea programada",
  update_schedule: "Editar una tarea programada",
  jarvis_apply_proposal: "Aplicar una propuesta de directiva",
  kb_ingest_pdf_structured: "Importar un PDF a la base de conocimiento",
  memory_forget: "Olvidar recuerdos",
};

/**
 * The arguments the readable line shows per listed tool, with their labels,
 * in line order: a target or recipient first when the tool has one. An
 * argument not listed here shows only on the technical line.
 */
export const READABLE_FIELDS: Readonly<
  Record<string, ReadonlyArray<readonly [string, string]>>
> = {
  gmail_send: [["to", "para"], ["cc", "copia"], ["subject", "asunto"], ["body", "texto"]],
  tweet_post: [["account", "cuenta"], ["reply_to_id", "en respuesta a"], ["text", "texto"]],
  wp_publish: [
    ["site", "sitio"],
    ["post_id", "entrada"],
    ["status", "estado"],
    ["title", "título"],
    ["slug", "enlace"],
    ["content_file", "desde el archivo"],
    ["content", "texto"],
  ],
  wp_media_upload: [["site", "sitio"], ["filename", "archivo"], ["image_url", "desde"]],
  wp_delete: [["site", "sitio"], ["force", "permanente"], ["id", "elemento"], ["type", "tipo"]],
  wp_plugins: [
    ["site", "sitio"],
    ["action", "acción"],
    ["plugin", "plugin"],
    ["slug", "identificador"],
  ],
  gdrive_create: [["name", "nombre"], ["type", "tipo"]],
  gdrive_share: [["file_id", "archivo"], ["email", "con"], ["role", "permiso"]],
  gdrive_delete: [["file_id", "archivo"]],
  gdrive_move: [["file_id", "archivo"], ["new_parent_id", "a la carpeta"]],
  gdrive_upload: [
    ["file_id", "reemplaza el archivo"],
    ["parent_folder_id", "en la carpeta"],
    ["name", "nombre"],
    ["content_file", "desde el archivo"],
  ],
  calendar_create: [
    ["attendees", "invitados"],
    ["title", "título"],
    ["start", "inicio"],
    ["end", "fin"],
  ],
  calendar_update: [
    ["event_id", "evento"],
    ["status", "estado"],
    ["title", "título"],
    ["start", "inicio"],
    ["end", "fin"],
  ],
  gdocs_write: [["document_id", "documento"], ["content_file", "desde el archivo"], ["text", "texto"]],
  gdocs_replace: [["document_id", "documento"], ["content_file", "desde el archivo"], ["text", "texto"]],
  gtasks_create: [["title", "título"]],
  gemini_upload: [["source", "origen"]],
  hf_generate: [["task", "tipo"], ["prompt", "instrucción"]],
  video_create: [["topic", "tema"]],
  video_html_compose: [["html_path", "archivo"]],
  file_delete: [["path", "ruta"]],
  jarvis_file_delete: [["path", "ruta"]],
  jarvis_files_batch_delete: [["paths", "rutas"]],
  schedule_task: [
    ["email_to", "para"],
    ["delivery", "vía"],
    ["cron", "horario"],
    ["name", "nombre"],
    ["email_subject", "asunto"],
    ["tools", "herramientas"],
  ],
  run_schedule: [["schedule_id", "tarea"]],
  delete_schedule: [["schedule_id", "tarea"]],
  update_schedule: [
    ["schedule_id", "tarea"],
    ["email_to", "para"],
    ["delivery", "vía"],
    ["cron", "horario"],
    ["name", "nombre"],
    ["email_subject", "asunto"],
    ["tools", "herramientas"],
    ["replace_text", "reemplaza"],
    ["with_text", "por"],
    ["description", "texto"],
  ],
  jarvis_apply_proposal: [["proposal_slug", "propuesta"]],
  kb_ingest_pdf_structured: [["pdf_path", "archivo"]],
  memory_forget: [
    ["fact_id", "hecho"],
    ["exchange_id", "conversación"],
    ["topic", "sobre"],
    ["subject", "tema"],
    ["predicate", "relación"],
    ["correction_path", "corrección"],
    ["reason", "motivo"],
  ],
};

function clipTo(s: string, cap: number): string {
  return s.length > cap ? `${safeSlice(s, cap - 1)}…` : s;
}

/**
 * A value kept on its line: a run of line breaks, tabs and spaces of any
 * width becomes one space; a backtick, the field separator, the listed
 * look-alikes of that separator, the blank braille pattern and any other
 * control, format or default-ignorable character become their `\uXXXX` text.
 * Only an emoji variation selector directly after a pictograph stays. So a
 * value cannot end the inline code, hold the separator or one of its listed
 * look-alikes, push its text out of the cap with a run of blanks, or hide or
 * reorder text through control, format or default-ignorable characters.
 */
function readableEscape(s: string): string {
  return s
    .replace(/[\r\n\t\v\f\x85\p{Zs}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(
      /(?!(?<=\p{Extended_Pictographic})\u{fe0f})[`\xb7\u{387}\u{1427}\u{16eb}\u{2022}\u{2027}\u{2219}\u{22c5}\u{2800}\u{2e31}\u{30fb}\u{a78f}\u{ff65}\u{10101}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,
      (c) => `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`,
    );
}

/** Items joined with a comma; past the value cap, their total and the whole items that fit. */
function readableList(items: string[]): string {
  const all = items.join(", ");
  if (all.length <= READABLE_VALUE_CAP) return all;
  const total = `(${items.length} en total) `;
  const room = READABLE_VALUE_CAP - total.length - 1;
  let shown = "";
  for (const item of items) {
    const next = shown ? `${shown}, ${item}` : item;
    if (next.length > room) break;
    shown = next;
  }
  return `${total}${shown || safeSlice(items[0], room)}…`;
}

function readableValue(v: unknown): string | null {
  if (v === undefined || v === null || v === "") return null;
  if (Array.isArray(v) && v.length === 0) return null;
  if (typeof v === "boolean") return v ? "sí" : "no";
  if (typeof v === "number") return String(v);
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    return readableList(v.map(readableEscape));
  }
  const text = readableEscape(typeof v === "string" ? v : (JSON.stringify(v) ?? String(v)));
  if (text.trim() === "") return "(en blanco)";
  if (typeof v === "string" && text.length > READABLE_VALUE_CAP) {
    // A long string of addresses shows its total, like a list of them.
    const parts = text.split(/[,;]/).map((p) => p.trim()).filter((p) => p !== "");
    if (parts.length > 1 && parts.every((p) => /^[^\s@]+@[^\s@]+$/u.test(p))) return readableList(parts);
  }
  return clipTo(text, READABLE_VALUE_CAP);
}

/**
 * The card's readable line for a listed tool: its verb phrase, then each
 * listed argument that is present as `label: value`, joined by a middle dot
 * and clipped to READABLE_CAP. Null for any other tool.
 */
export function renderReadableLine(
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  if (!Object.hasOwn(READABLE_VERB, toolName) || !Object.hasOwn(READABLE_FIELDS, toolName)) return null;
  // An empty with_text deletes the passage. The verb says so, at the front of
  // the line; the passage's own label says it too, but can be clipped.
  const deletes = toolName === "update_schedule" && args.with_text === "";
  const parts = [`${READABLE_VERB[toolName]}${deletes ? " (borra un pasaje)" : ""}`];
  for (const [name, label] of READABLE_FIELDS[toolName]) {
    const value = readableValue(args[name]);
    const shown = deletes && name === "replace_text" ? "borra el pasaje" : label;
    if (value !== null) parts.push(`${shown}: ${value}`);
  }
  return clipTo(parts.join(" · "), READABLE_CAP);
}

/** Queue 4l: the card line stays well inside one Telegram message (4096). */
export const CONFIRM_CARD_MAX = 3500;

/** Chars of a summary's start that a clipped item with a closing part shows. */
const CLIPPED_START_MIN = 20;

/**
 * A summary longer than `room`, cut to at most `room + 1` chars. The item's
 * closing part stays whole and the text before it is cut; one too long for
 * the room is cut at its end, after the start. Without a closing part that
 * the summary ends with, the summary is cut at its end.
 */
function clipCardSummary(s: string, closing: string, room: number): string {
  const hasClosing = closing !== "" && closing.length < s.length && s.endsWith(closing);
  if (!hasClosing) return `${safeSlice(s, room)}…`;
  const before = s.slice(0, s.length - closing.length);
  const startRoom = room - closing.length - 1;
  if (startRoom >= CLIPPED_START_MIN) return `${safeSlice(before, startRoom)}…${closing}`;
  const start = safeSlice(before, CLIPPED_START_MIN);
  return `${safeSlice(`${start}…${closing}`, room)}…`;
}

/**
 * W1 (audit 2026-09-30) + queue 4l: the card line(s) under the reply, from
 * the harness summaries of the STORED args, in run order. One item keeps the
 * pre-4l wording; N items are numbered, each clipped further only when the
 * whole card would pass CONFIRM_CARD_MAX. An item of a tool with a readable
 * line shows that line, in inline code, above its summary; the readable line
 * is never clipped here, its room comes off the summaries.
 */
export function renderConfirmationCard(
  items: readonly (string | CardItem)[],
): string {
  const summaries = items.map((it) => (typeof it === "string" ? it : it.summary));
  const closings = items.map((it) => (typeof it === "string" ? "" : (it.closing ?? "")));
  const readable = items.map((it) =>
    typeof it === "string" ? null : renderReadableLine(it.toolName, it.args),
  );
  if (summaries.length === 1) {
    const only = `🔐 Si confirmas, se ejecutará exactamente: \`${summaries[0]}\``;
    return readable[0] ? `\`${readable[0]}\`\n${only}` : only;
  }
  const head = `🔐 Si confirmas, se ejecutarán exactamente (${summaries.length}):`;
  const tail = partialReplyRefusal(summaries.length);
  const line = (s: string, i: number) =>
    readable[i]
      ? `${i + 1}. \`${readable[i]}\`\n   \`${s}\``
      : `${i + 1}. \`${s}\``;
  const full = [head, ...summaries.map(line), tail].join("\n");
  if (full.length <= CONFIRM_CARD_MAX) return full;
  const readableRoom = readable.reduce(
    (n, r) => n + (r ? r.length + 6 : 0),
    0,
  );
  const room = Math.max(
    20,
    Math.floor(
      (CONFIRM_CARD_MAX - head.length - tail.length - readableRoom) /
        summaries.length,
    ) - 8,
  );
  return [
    head,
    ...summaries.map((s, i) =>
      line(s.length > room ? clipCardSummary(s, closings[i], room) : s, i),
    ),
    tail,
  ].join("\n");
}

/**
 * qa R1 C1 + ruling a: one yes runs the whole card, so a card of N>1 items
 * takes only an exact literal (isWholeCardLiteral). Shown as the card's last
 * line and as the reply to ANY other message while the card is pending — a
 * new request then needs «no» first; the card never lapses into a new turn.
 */
export function partialReplyRefusal(n: number): string {
  return `Responde exactamente «sí» (o «sí a todo») para ejecutar las ${n} acciones, o «no» para ninguna; esta tarjeta no admite respuestas parciales.`;
}

/**
 * qa R3 C1 + operator ruling a (2026-10-18, 3-strike stop on parsing the
 * reply): a card of N>1 items is answered with an EXACT LITERAL. The reply
 * is only normalized (group prefix, trim, accents, case, inner whitespace),
 * never parsed: no punctuation or emoji stripping, no verb vocabulary.
 * Anything outside the closed sets is null — the caller refuses it.
 */
export function isWholeCardLiteral(
  text: string,
  n: number,
): "yes" | "no" | null {
  const reply = text
    .trim()
    .replace(/^\[Grupo:.*?\]\n?/i, "")
    .trim()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/\s+/g, " ");
  const yes = ["si", "si a todo", `si a las ${n}`, `si a los ${n}`, "ok"];
  if (yes.includes(reply)) return "yes";
  if (reply === "no") return "no";
  return null;
}

/** qa R1 W6: max chars of the stored summary shown in a result line's label. */
const RESULT_LABEL_TARGET_MAX = 40;

/**
 * qa R1 W6: `<tool> <target-ish>` for a card item's result line — the first
 * RESULT_LABEL_TARGET_MAX chars of the STORED summary after the tool name
 * (already shown on the card, already W1-safe).
 */
export function resultLabel(item: { toolName: string; summary: string }): string {
  let rest = item.summary.startsWith(item.toolName)
    ? item.summary.slice(item.toolName.length)
    : item.summary;
  // A gws summary leads with `(gws <service> <resource> <method> --params `,
  // the same for every item of a batch: its target starts at the params.
  const params = rest.indexOf(" --params ");
  if (item.toolName === "google_workspace_cli" && params >= 0) {
    rest = rest.slice(params + " --params ".length);
  }
  const target = rest.replace(/^[\s(:]+/, "");
  const shown =
    target.length > RESULT_LABEL_TARGET_MAX
      ? `${safeSlice(target, RESULT_LABEL_TARGET_MAX)}…`
      : target;
  return shown.length > 0 ? `${item.toolName} ${shown}` : item.toolName;
}

/**
 * The gated calls of a run's `pendingConfirmation` output (queue 4l `items`,
 * or the pre-4l single call), shape-checked and capped.
 */
export function pendingCallsOf(p: {
  toolName: string;
  args: Record<string, unknown>;
  items?: unknown;
}): PendingCall[] {
  const isCall = (c: unknown): c is PendingCall =>
    !!c &&
    typeof (c as PendingCall).toolName === "string" &&
    !!(c as PendingCall).args &&
    typeof (c as PendingCall).args === "object" &&
    !Array.isArray((c as PendingCall).args);
  const items = Array.isArray(p.items) ? p.items.filter(isCall) : [];
  const calls = items.length > 0 ? items : isCall(p) ? [p] : [];
  return calls.slice(0, CONFIRMATION_LIST_MAX);
}
