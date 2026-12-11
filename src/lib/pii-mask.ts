/**
 * Masks other people's personal data: e-mail addresses (except the
 * operator's own, listed in env `JME_REDACT_ALLOW_EMAILS`, comma-separated,
 * read per call) and digit runs of 8 or more that follow an id/account/card
 * word. Shared by the JME fact store (`redactForJme`, which runs the two rules
 * at their own steps) and the text sent out for embedding
 * (`generateEmbeddings`). Pure string work; never throws.
 */

/** A digit run ≥ 8 is redacted only after one of these words (within
 * JME_DIGITS_KEYWORD_WINDOW chars) — bare counts, phones and dates are the
 * operator's own facts. */
const JME_DIGITS_KEYWORD_RE =
  /(?<!\p{L})(?:id|cuenta|account|token|key|swid|cookie|clave|password|contraseña|pin|clabe|tarjeta|card)s?(?!\p{L})/iu;
const JME_DIGITS_KEYWORD_WINDOW = 40;

const isLetter = (c: number): boolean =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isAlnum = (c: number): boolean => isLetter(c) || (c >= 48 && c <= 57);
/** `[A-Za-z0-9._%+-]`: the local part. */
const isLocal = (c: number): boolean =>
  isAlnum(c) || c === 46 || c === 95 || c === 37 || c === 43 || c === 45;
/** `[A-Za-z0-9.-]`: the domain. */
const isDomain = (c: number): boolean => isAlnum(c) || c === 46 || c === 45;

/** Characters examined by the last `maskOtherEmails` call (read by tests). */
let emailMaskSteps = 0;
export function emailMaskStepsForTest(): number {
  return emailMaskSteps;
}

/** End of `[A-Za-z0-9.-]+\.[A-Za-z]{2,}` matched at `start`, or -1. Like the
 * pattern's backtracking, the last `.` followed by two letters wins. */
function domainEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && isDomain(text.charCodeAt(end))) {
    end++;
    emailMaskSteps++;
  }
  for (let dot = end - 3; dot > start; dot--) {
    emailMaskSteps++;
    if (
      text.charCodeAt(dot) === 46 &&
      isLetter(text.charCodeAt(dot + 1)) &&
      isLetter(text.charCodeAt(dot + 2))
    ) {
      let q = dot + 3;
      while (q < end && isLetter(text.charCodeAt(q))) {
        q++;
        emailMaskSteps++;
      }
      return q;
    }
  }
  return -1;
}

/**
 * Every e-mail address becomes `[email]`, except the allow-listed ones. Same
 * matches as `/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g`, found from
 * each `@` in work linear in the text length (that pattern retries every start
 * inside a long run, which grows with the square of the run).
 */
export function maskOtherEmails(text: string): string {
  const allowedEmails = new Set(
    (process.env.JME_REDACT_ALLOW_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  emailMaskSteps = 0;
  let out = "";
  let copied = 0; // text before this index is already in `out`
  let from = 0; // a match starts at or after the end of the previous one
  let next = 0; // where the search for the next `@` starts
  for (;;) {
    const at = text.indexOf("@", next);
    emailMaskSteps += (at === -1 ? text.length : at + 1) - next;
    if (at === -1) break;
    let start = at;
    while (start > from && isLocal(text.charCodeAt(start - 1))) {
      start--;
      emailMaskSteps++;
    }
    const end = start < at ? domainEnd(text, at + 1) : -1;
    if (end === -1) {
      next = at + 1;
      continue;
    }
    const email = text.slice(start, end);
    out +=
      text.slice(copied, start) +
      (allowedEmails.has(email.toLowerCase()) ? email : "[email]");
    copied = from = next = end;
  }
  return out + text.slice(copied);
}

/** A digit run ≥ 8 with a keyword in the 40 chars before it becomes `[digits]`. */
export function maskLabelledDigits(text: string): string {
  return text.replace(/\d{8,}/g, (run, offset: number, whole: string) =>
    JME_DIGITS_KEYWORD_RE.test(
      whole.slice(Math.max(0, offset - JME_DIGITS_KEYWORD_WINDOW), offset),
    )
      ? "[digits]"
      : run,
  );
}

/** Both rules, addresses first (the order `redactForJme` applies them in). */
export function maskOthersPii(text: string): string {
  return maskLabelledDigits(maskOtherEmails(text));
}
