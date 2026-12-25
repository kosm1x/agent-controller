/** `datetime('now')` form: UTC, no zone; fraction, `T` and `Z` optional. */
const STORED_UTC_RE =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?Z?$/;

/**
 * Epoch milliseconds of a stored `conversations.created_at`. The column's
 * default writes UTC text without a zone, so it is read as UTC whatever zone
 * the process runs in. Undefined when missing, not in that form, or naming a
 * date or time that does not exist (the parser rolls 30 February over).
 */
export function storedExchangeMs(
  createdAt: string | null | undefined,
): number | undefined {
  const m = STORED_UTC_RE.exec(createdAt ?? "");
  if (!m) return undefined;
  const seconds = `${m[1]}T${m[2]}`;
  const ms = Date.parse(`${seconds}${m[3] ?? ""}Z`);
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString().startsWith(seconds) ? ms : undefined;
}
