/**
 * What counts as a stop written in chat. The one place for the stop patterns,
 * and a leaf without imports, so the chat adapter can test for a stop without
 * pulling in the router.
 */

/** Phase 4.4 hard stop. Standalone stop-verbs, optionally followed by
 *  BOUNDED qualifiers ("para ya", "cancela todo", "detente por favor").
 *  Free-tail matching is deliberately NOT allowed for `para`/`cancela` —
 *  "Para el viernes…" is a preposition and "Cancela la reunión…" is a
 *  calendar op, not a task stop (see CANCEL_LEADING_RE for the verbs that
 *  ARE unambiguous with a tail). #11367–11369: stops must never get a
 *  clarifying question back. */
const CANCEL_INTENT_RE =
  /^(cancela|detente|para|alto|stop|cancel|aborta|déjalo|dejalo)((\s+|,\s*)(ya|ahora|todo|todas?|eso|esto|la\s+tarea|las\s+tareas|todas\s+las\s+tareas|por\s+favor|porfa|please))*\s*[.!]*\s*$/i;
/** Stop-verbs unambiguous even with a free tail: "Detente, cambio de plan",
 *  "Alto — eso no era lo que pedí". `alto` needs punctuation after it —
 *  "alto rendimiento" is an adjective, not a stop. */
const CANCEL_LEADING_RE = /^detente\b[\s,.!—:-]|^alto\s*[,.!—:;-]/i;

/** True for a stop, typed bare or with one leading slash ("/para"). */
export function isStopText(text: string): boolean {
  const bare = text.trim().replace(/^\//, "");
  return CANCEL_INTENT_RE.test(bare) || CANCEL_LEADING_RE.test(bare);
}
