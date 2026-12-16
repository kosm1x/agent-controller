/**
 * The operator's name and mail address for routine instruction texts. Both
 * come from the private settings (src/lib/private-settings.ts) and are read
 * each time a routine builds its text, never when a module is imported. The
 * settings file itself is read once per process, so a change to it takes
 * effect at the next start.
 */
import { getPrivateSetting } from "../lib/private-settings.js";

/**
 * Stands where the address would when `operator.mail` is not set: the model
 * sends no mail, never guesses an address, and returns the report as its
 * final output.
 */
export const OPERATOR_MAIL_ABSENT =
  "(no operator mail address is configured: do NOT send any mail and never guess or invent an address; return the report as your final output instead)";

/** Written once per {@link operatorMail} call while `operator.mail` is not set. */
export const OPERATOR_MAIL_ABSENT_WARNING =
  "[operator-contact] operator.mail is not configured: routine texts tell the model to send no mail and to return the report as its final output";

/** Whether `operator.mail` is set. A routine neither offers nor requires the mail tool when it is not. */
export function operatorMailConfigured(): boolean {
  return getPrivateSetting("operator.mail") !== undefined;
}

/** The `operator.mail` setting, or {@link OPERATOR_MAIL_ABSENT} with one warning line. */
export function operatorMail(): string {
  const mail = getPrivateSetting("operator.mail");
  if (mail !== undefined) return mail;
  console.warn(OPERATOR_MAIL_ABSENT_WARNING);
  return OPERATOR_MAIL_ABSENT;
}

/** The `operator.name` setting, or `fallback` (a neutral word in the line's language). */
export function operatorName(fallback: string): string {
  return getPrivateSetting("operator.name") ?? fallback;
}
