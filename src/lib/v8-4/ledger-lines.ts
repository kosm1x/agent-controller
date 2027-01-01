/**
 * The one place that knows what a ledger-rendered line looks like.
 *
 * Every surface that must treat the completion ledger's appended text as
 * harness output — the deliverable filter's content guard, the router's
 * background-notification cap, the stop hook, the ledger renderers — reads
 * this predicate instead of re-typing a prefix list (R3 audit: a whitelist
 * in the router missed the two classes appended last and dropped a
 * «No quedó» from an "Agente terminó" notice). Dependency-free on purpose.
 */

export const READBACK_PREFIX = "readback:";
/** V9 W1: a harness `manual` row whose check is `grade:…` is a grader gate (GR-*). */
export const GRADE_PREFIX = "grade:";
/** V9 W1: gate-id namespace of grader gates, reserved for source=harness. */
export const GRADE_ID_PREFIX = "GR-";

/**
 * Queue 4f (B): the dispatcher's footer naming the KB path where it saved a
 * long root swarm/heavy answer verbatim — a harness line, never a model claim.
 */
export const REPORT_PERSIST_PREFIX = "📄 Reporte guardado:";

/**
 * Queue 4s-1 (c): the swarm's completion footer naming children that ran
 * without a runnable gate ("[swarm] sin verificar: 3 de 5 hijos sin
 * compuerta (…); autoevaluación no verificada") — a harness count, never a
 * model claim.
 */
export const SWARM_FOOTER_PREFIX = "[swarm] sin verificar: ";

/**
 * The swarm's completion line naming the goals of a successful run that failed
 * or never ran ("[swarm] incompleto: 1 de 5 objetivos fallaron (…); 1 de 5 sin
 * ejecutar (…)") — a harness count, never a model claim.
 */
export const SWARM_INCOMPLETE_PREFIX = "[swarm] incompleto: ";

/**
 * password-gate.ts: the one line appended when a mailbox password this run
 * did not prove was withheld — a harness line, never a model claim.
 */
export const PASSWORD_WITHHELD_PREFIX = "🔒 No confirmé";

/** Prefixes of every line the completion ledger can append to a deliverable. */
export const LEDGER_LINE_PREFIXES: readonly string[] = [
  "✔ Verificado:",
  "⚠️ No quedó:",
  "⏳ Sin releer",
  "📋 Revisión automática, puntos cumplidos:", // the enforce-mode block, ONE line (gates.ts formatLedgerBlock)
  "Gates:", // the same block in reports stored before it was Spanish
  // Usability Phase 3 (numbers.ts / citations.ts) — harness-appended notes.
  "⚠️ Y ", // "⚠️ Y N cifras más sin respaldo…" (inline-annotation overflow)
  "⚠️ Cifras sin respaldo",
  "⚠️ Quité ", // "⚠️ Quité N referencias que no existen…"
  REPORT_PERSIST_PREFIX,
  SWARM_FOOTER_PREFIX,
  SWARM_INCOMPLETE_PREFIX,
  PASSWORD_WITHHELD_PREFIX,
];

export function isLedgerLine(line: string): boolean {
  const t = line.trim();
  return LEDGER_LINE_PREFIXES.some((p) => t.startsWith(p));
}

/**
 * Reserved surrender reasons: the harness could not settle the check, so the
 * row is closed as `abandoned` but proves nothing. The first two are followed
 * by `: <cause>`. Kept in the record (`ledgerSummaryJson`), not in the report.
 */
export const NOT_GRADED_REASON = "not graded";
export const NOT_REREAD_REASON = "not re-read";
export const NOT_EVALUATED_REASON = "not evaluated";

/** Grade causes that surrender the row outright: the grade is not awaited any more. */
export const NOT_GRADED_INTERRUPTED = `${NOT_GRADED_REASON}: interrupted`;
export const NOT_GRADED_POOL_FULL = `${NOT_GRADED_REASON}: capacity`;

/** True when the reason is a reserved one: the row is closed but NOT settled. */
export function isReservedReason(reason: string | null | undefined): boolean {
  return [NOT_GRADED_REASON, NOT_REREAD_REASON, NOT_EVALUATED_REASON].some(
    (r) => reason === r || !!reason?.startsWith(`${r}: `),
  );
}

/**
 * True when a grade row closed with this reason still counts as an ungraded
 * criterion, like a pending row: every reserved reason except the
 * interrupted run and the full grader pool.
 */
export function countsAsUngraded(reason: string | null | undefined): boolean {
  return (
    isReservedReason(reason) &&
    reason !== NOT_GRADED_INTERRUPTED &&
    reason !== NOT_GRADED_POOL_FULL
  );
}

export function isReadbackCheck(
  check_kind: string,
  check_cmd: string | null | undefined,
): boolean {
  return check_kind === "manual" && !!check_cmd?.startsWith(READBACK_PREFIX);
}

/** V9 W1 grader gate (src/lib/v8-4/grade-specs.ts): graded at completion, never by a command. */
export function isGradeCheck(
  check_kind: string,
  check_cmd: string | null | undefined,
): boolean {
  return check_kind === "manual" && !!check_cmd?.startsWith(GRADE_PREFIX);
}
