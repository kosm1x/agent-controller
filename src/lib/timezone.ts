/**
 * Centralized Mexico City timezone utilities.
 *
 * All user-facing timestamps MUST go through these helpers so the LLM
 * never sees raw UTC strings that contradict the system-prompt date.
 *
 * SQLite stores UTC via datetime('now').  We convert at the read boundary
 * — right before a timestamp enters a tool result or system prompt.
 */

export const USER_TIMEZONE = "America/Mexico_City";

/**
 * Format an ISO / SQLite UTC timestamp string into a human-readable
 * Mexico City date-time.  Returns the original string unchanged if
 * parsing fails (defensive — don't break tool results).
 *
 * Example: "2026-03-21 02:04:44" → "2026-03-20 20:04 CST"
 */
export function toMexTime(utcTimestamp: string | null | undefined): string {
  if (!utcTimestamp) return "";

  try {
    // SQLite datetime('now') produces "YYYY-MM-DD HH:MM:SS" (no TZ indicator).
    // Append "Z" to ensure JS treats it as UTC, not local.
    const normalized =
      utcTimestamp.includes("T") || utcTimestamp.endsWith("Z")
        ? utcTimestamp
        : utcTimestamp + "Z";

    const date = new Date(normalized);
    if (isNaN(date.getTime())) return utcTimestamp;

    return date.toLocaleString("sv-SE", {
      timeZone: USER_TIMEZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return utcTimestamp;
  }
}

/**
 * Normalize a UTC timestamp string to strict ISO-8601
 * (`YYYY-MM-DDTHH:MM:SS.sssZ`).
 *
 * SQLite `datetime('now')` yields `"YYYY-MM-DD HH:MM:SS"` — space separator,
 * no `T`, no `Z` — which Zod's `z.iso.datetime()` rejects. This converts that
 * (and any already-ISO string) into a value the ISO validator accepts.
 * Returns null when the input is empty or unparseable, so callers can write
 * `toIsoUtc(x) ?? fallback`.
 */
export function toIsoUtc(
  utcTimestamp: string | null | undefined,
): string | null {
  if (!utcTimestamp) return null;
  const normalized =
    utcTimestamp.includes("T") || utcTimestamp.endsWith("Z")
      ? utcTimestamp
      : utcTimestamp.replace(" ", "T") + "Z";
  const d = new Date(normalized);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
/** An ISO date-time that ends in its clock time: no `Z`, no offset. */
const ZONELESS_ISO_RE = /T[\d:.]+$/;

/**
 * Mexico-City calendar day `YYYY-MM-DD` of a stored time. Accepted:
 * `YYYY-MM-DD HH:MM:SS` (SQLite) and `YYYY-MM-DDTHH:MM:SS`, both read as UTC;
 * an ISO string with `Z` or an offset; epoch milliseconds; and a date alone,
 * `YYYY-MM-DD`, which is returned as it is. Null when the input is missing,
 * unparseable, or not after 1970-01-01T00:00Z.
 */
export function mexDay(
  stored: string | number | null | undefined,
): string | null {
  const utc =
    typeof stored === "number"
      ? stored
      : toIsoUtc(stored && ZONELESS_ISO_RE.test(stored) ? `${stored}Z` : stored);
  if (utc === null) return null;
  const d = new Date(utc);
  if (!(d.getTime() > 0)) return null;
  return typeof stored === "string" && DATE_ONLY_RE.test(stored)
    ? stored
    : d.toLocaleDateString("en-CA", { timeZone: USER_TIMEZONE });
}

/** Mexico-City month `YYYY-MM` of a stored UTC time; null as in `mexDay`. */
export function mexMonth(
  stored: string | number | null | undefined,
): string | null {
  return mexDay(stored)?.slice(0, 7) ?? null;
}

/** `[YYYY-MM-DD] ` to put before a remembered line; "" without a usable time. */
export function mexDayTag(stored: string | number | null | undefined): string {
  const day = mexDay(stored);
  return day ? `[${day}] ` : "";
}

/**
 * A text that was cut at its end, without the piece of a bracketed date the
 * cut may have left there: `[` and one to ten digits or hyphens, unclosed.
 */
export function dropCutDayTag(head: string): string {
  return head.replace(/\[[\d-]{1,10}$/, "");
}

/** Bare Mexico-City calendar date `YYYY-MM-DD` — the key for day-scoped files
 * and ledgers. `new Date().toISOString().slice(0, 10)` is the UTC date, which
 * is already "tomorrow" from 18:00 local (the unit runs TZ=America/Mexico_City). */
export function nowMexIsoDate(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: USER_TIMEZONE });
}

/**
 * Current Mexico-City date for the LLM's `[Hoy: …]` block — ISO `YYYY-MM-DD`
 * plus the Spanish weekday in parens, e.g. "2026-05-22 (viernes)".
 *
 * The ISO part is the unambiguous anchor the system prompt tells the model to
 * expect; the weekday saves the model from computing day-of-week itself (the
 * frequent source of "mañana es <día equivocado>" errors). Keep the shape in
 * sync with the `## Fecha y hora` section of `identitySection()`.
 */
export function nowMexDate(now: Date = new Date()): string {
  const iso = now.toLocaleDateString("en-CA", { timeZone: USER_TIMEZONE });
  const weekday = now.toLocaleDateString("es-MX", {
    timeZone: USER_TIMEZONE,
    weekday: "long",
  });
  return `${iso} (${weekday})`;
}

/** Current Mexico-City wall-clock time, 24-hour `HH:MM`. */
export function nowMexTime(now: Date = new Date()): string {
  return now.toLocaleTimeString("en-GB", {
    timeZone: USER_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * SQLite-compatible datetime string in Mexico City timezone.
 * Use in SQL: `datetime(${mxNowSql()})` or inline in INSERT/UPDATE.
 * Returns "YYYY-MM-DD HH:MM:SS" in Mexico City time.
 */
export function mxNowSql(): string {
  const now = new Date();
  // en-CA gives YYYY-MM-DD format
  const datePart = now.toLocaleDateString("en-CA", {
    timeZone: USER_TIMEZONE,
  });
  const timePart = now.toLocaleTimeString("en-GB", {
    timeZone: USER_TIMEZONE,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return `${datePart} ${timePart}`;
}
