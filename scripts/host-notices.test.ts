/**
 * The notices scripts/watchdog.sh and scripts/healthcheck.sh send to the operator's chat,
 * read as text: neither script is ever run or sourced here. Every notice is in Spanish, says
 * what to do, carries no terminal command, and holds no character that breaks the send
 * (`curl -d` does not url-encode; the watchdog also sends with HTML parsing on).
 * A new notice needs its own row below.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_CHARS = 400;

const TO_DO = {
  none: /no tienes que hacer nada/,
  week: /esta semana hay que /i,
  today: /hay que .*\bhoy\b/i,
  now: /alguien tiene que .*\bahora\b/i,
};
/** A number read from the script: the one right after `after`, times `scale` for the unit. */
interface Limit {
  after: string;
  scale: number;
}
const limit = (after: string, scale = 1): Limit => ({ after, scale });
type Row = [
  topic: string,
  toDo: Array<keyof typeof TO_DO>,
  interpolations: string[],
  /** Every number written in the notice, in order; a Limit where a condition holds it. */
  numbers?: Array<string | Limit>,
  /** Limits of the check that the notice does not write as a number: the value it was worded for. */
  unwritten?: Array<[after: string, value: string]>,
];

const MB = 1 / 1048576;
// In file order. The interpolations are those of the English notices these replaced, less
// three that were only paths, and with the fallback words in Spanish. A number given by hand
// comes from a schedule or a comment beside the check.
const WATCHDOG: Row[] = [
  ["service restarted", ["none"], ["$svc"]],
  ["service restart failed", ["now"], ["$svc"]],
  ["no answer, start switched off", ["now"], ["$MC_HEALTH", "$MC_HEALTH_RETRY", "$UNIT_STATE"], [], [['"$MC_HEALTH" != "', "200"], ['"$MC_HEALTH_RETRY" != "', "200"]]],
  ["no answer, restarted", ["none", "now"], ["$MC_HEALTH", "$MC_HEALTH_RETRY", "$MC_HEALTH2"], [limit('MC health HTTP $MC_HEALTH — re-probing in 10s before restart"\n  sleep '), limit('"$MC_HEALTH2" = "')]],
  ["disk nearly full", ["today"], ["${DISK_PCT}", "${NEW_DISK}"], [limit('"$DISK_PCT" -gt ')]],
  ["database: empty space", ["week"], ["${MC_DB_MB}", "${PCT}"], [], [['"$PCT" -ge ', "20"], ['"$PCT" -ge 20 ] && [ "$MC_DB_MB" -ge ', "200"]]],
  ["database: size", ["week"], ["${MC_DB_MB}", "${PCT:-?}"], [limit('if [ "$MC_DB_MB" -ge ')]],
  ["Supabase copy: none", ["today"], []],
  ["Supabase copy: old", ["today"], ["${SB_AGE_H}", "${SB_NAME}"], [limit('"$SB_AGE_H" -gt '), "10"]],
  ["Supabase copy: small", ["today"], ["${SB_NAME}", "${SB_SIZE}"], [limit('"$SB_SIZE" -lt ', MB)], [['"$SB_AGE_S" -lt ', "900"]]],
  ["Supabase copy: no folder", ["now"], []],
  ["Jarvis copy: none", ["today"], [], ["8:30"]],
  ["Jarvis copy: old", ["today"], ["${MB_AGE_H}", "${MB_NAME}"], [limit('"$MB_AGE_H" -gt '), "8:30"]],
  ["Jarvis copy: shrank", ["today"], ["${MB_NAME}", "${MB_SIZE}", '$(basename "$MB_PREV")', "${MB_PREV_SIZE}"], [], [["((MB_SIZE * ", "4"], ["((MB_PREV_SIZE * ", "3"]]],
  ["Jarvis copy: small", ["today"], ["${MB_NAME}", "${MB_SIZE}"], [limit('"$MB_SIZE" -lt ', MB)]],
  ["metrics program down", ["today"], ["${PROM_RUNNING}"], [], [['"$PROM_RUNNING" != "', "true"]]],
  ["hourly spend", ["today"], ["${HOURLY_SPEND}", "${HOURLY_LIMIT}"], [limit("s/l >= ", 100)]],
  ["memory", ["today"], ["${HEAP_MB}"], [limit('"$HEAP_MB" -gt ')]],
  ["slow answers", ["today"], ["${P95_INT}"], ["5", "100", limit('"$P95_INT" -gt ')]],
  ["routine loop stuck", ["now"], ["${RITUAL_AGE_INT}"], [limit('"$RITUAL_AGE_INT" -gt '), "2"]],
  ["disk filling", ["week"], ["${DISK_USED_GB}", "${TOP}"], [limit('"$DISK_USED_GB" -ge '), "200", limit('"$DISK_PCT" -gt ')]],
  ["offsite copy: no access", ["today"], []],
  ["offsite copy: few connections", ["today"], ["${PULL_COUNT}", "${PULL_NEWEST:-ninguna en los registros}"], [limit("PULL_CUTOFF=$(date -u -d '"), "21", "4"], [['"$PULL_COUNT" -lt ', "10"]]],
  ["daily routine", ["none", "today"], ["${ROUTINE_NAME:-sin nombre legible}", "${ROUTINE_ID}", "${ROUTINE_CRON}"], [limit("datetime('now', '-")]],
  ["nightly close", ["none", "today"], [], [limit("datetime('now', '-")]],
];
const HEALTHCHECK: Row[] = [
  ["no answer", ["none"], ["$RESP"], [], [['"$RESP" = "', "200"]]],
  ["recovered", ["none"], [], [], [['"$RESP2" = "', "200"]]],
  ["still down", ["now"], ["$RESP2"], [], [['"$RESP2" = "', "200"]]],
];

// Only a claim that something is not urgent: no check has an upper bound, so none can know it.
const NOT_URGENT =
  /\b(?:no|ni|nada|poco|sin|tampoco)(?:\s+(?:es|son|era|sea|está|parece|hay|corre|tiene|que|de|muy|tan|nada|una?|ninguna?))*\s+urg(?:e|ente|entes|encia)\b/i;
// Said by earlier wordings, and false or not known in part of the range their check fires in.
const NOT_KNOWN =
  /datos en uso|compactarla no ayudaría|copias no han salido|copias sí se están|ninguna copia está saliendo|nunca se hizo|no se están guardando|reinicio automático falló|no es normal|lo reactivaste hace poco/i;
/**
 * A colon, comma or full stop glued to the next word or interpolation, also through an opening
 * quote or bracket. Allowed: one between two digits (8:30, 1.5), and one before a space, a
 * closing bracket or the end.
 */
const gluedMark = (text: string): boolean =>
  /[:,.]["'(«¿¡]*[\p{L}\p{N}]/u.test(text.replace(/\d[:,.](?=\d)/g, "").replaceAll(MARK, "x"));

interface Word {
  raw: string;
  /** The text as sent, each interpolation replaced by the mark. */
  text: string;
  vars: string[];
  end: number;
}
const MARK = "\u0000";

/** End of the `$name`, `${…}` or `$(…)` that starts at i; i itself for a plain dollar sign. */
function interpolationEnd(s: string, i: number): number {
  const open = s[i + 1];
  if (open !== "{" && open !== "(") return i + (/^\$\w+/.exec(s.slice(i, i + 80))?.[0].length ?? 0);
  const close = open === "{" ? "}" : ")";
  let depth = 0;
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === open) depth++;
    else if (s[j] === close && --depth === 0) return j + 1;
  }
  throw new Error("unclosed interpolation");
}

/** The shell word at or after `from`, across line continuations. */
function readWord(s: string, from: number): Word {
  let i = from + (/^(?:[ \t]|\\\n)*/.exec(s.slice(from))?.[0].length ?? 0);
  const start = i;
  const vars: string[] = [];
  let text = "";
  let quote = "";
  for (; i < s.length; i++) {
    const c = s[i];
    if (!quote && /[\s;&|)]/.test(c)) break;
    if (quote ? c === quote : c === '"' || c === "'") {
      quote = quote ? "" : c;
    } else if (c === "\\" && quote !== "'") {
      text += s[++i];
    } else if (c === "$" && quote !== "'" && interpolationEnd(s, i) > i) {
      const end = interpolationEnd(s, i);
      vars.push(s.slice(i, end));
      text += MARK;
      i = end - 1;
    } else {
      text += c;
    }
  }
  return { raw: s.slice(start, i), text, vars, end: i };
}

/** The message of every call to a send function, except the one that hands on `$msg`. */
function notices(source: string): Word[] {
  const found: Word[] = [];
  let at = 0;
  for (const line of source.split("\n")) {
    if (!line.trim().startsWith("#")) {
      const call = /(?:^|[;&|({!)]|\b(?:if|then|else|elif|do|while))\s*(alert|maybe_alert|send_telegram)(?=[ \t])/g;
      for (const m of line.matchAll(call)) {
        const afterName = at + m.index + m[0].length;
        const first = readWord(source, afterName);
        const message = m[1] === "maybe_alert" ? readWord(source, first.end) : first;
        if (message.raw !== '"$msg"') found.push(message);
      }
    }
    at += line.length + 1;
  }
  return found;
}

/** The number or state word after every `after` in the script's code; several only when they differ. */
function limitIn(source: string, after: string, scale = 1): string {
  const code = source.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");
  const found = code.split(after).slice(1).map((rest) => /^(?:\d+(?:\.\d+)?|[a-z]+)/.exec(rest)?.[0]);
  const value = (n = "nothing") => (/^\d/.test(n) ? Number((Number(n) * scale).toFixed(6)) : n);
  return [...new Set(found)].map((n) => value(n)).join("/") || `none after ${after}`;
}

function problems(notice: Word, row: Row, html: boolean, source: string): string[] {
  const [topic, toDo, interpolations, numbers = [], unwritten = []] = row;
  const { raw, text, vars } = notice;
  const out: string[] = [];
  const rule = (broken: boolean, name: string) => void (broken && out.push(name));
  rule(!/^"[^]*"$/.test(raw), "not one double-quoted string");
  rule(/[&+;\n]/.test(text), "a character the form field does not carry");
  // An interpolation may begin with digits, so it counts as two of them.
  rule(/%[0-9a-f]{2}/i.test(text.replaceAll(MARK, "00")), "a percent sign before two hex digits");
  rule(html && /[<>]/.test(text), "an angle bracket");
  rule(
    /[`/\\]/.test(text) ||
      /\w\.(service|timer|socket|sh|db|sql|gz|log)\b/.test(text) ||
      /\b(docker|systemctl|sqlite3|journalctl|sudo|npm|npx|node|curl|bash|rsync|ssh|cron|git|cd|rm|restart)\b/i.test(text) ||
      /\bmission-control\b|\bmc-/.test(text),
    "a terminal command, a path or a unit name",
  );
  rule(/\b(the|is|and|with|not|of|threshold|failed|down)\b/i.test(text), "English");
  // `$$` is the process number to bash, so a dollar sign outside an interpolation is refused.
  rule(text.includes("$"), "a dollar sign that starts no interpolation");
  rule(NOT_URGENT.test(text), "a claim that it is not urgent");
  rule(NOT_KNOWN.test(text), "a claim the check does not know");
  rule(topic === "nightly close" && !text.includes("la última vez que le tocaba correr"), "not tied to its last due run");
  rule(gluedMark(text), "a colon, comma or full stop glued to what follows");
  rule(text.replaceAll(MARK, "").length >= MAX_CHARS, "too long");
  for (const kind of toDo) rule(!TO_DO[kind].test(text), `no what-to-do sentence (${kind})`);
  const have = [...new Set(vars)].sort();
  const want = [...interpolations].sort();
  rule(have.join("\n") !== want.join("\n"), `interpolations are ${have.join(" ")}, expected ${want.join(" ")}`);
  const written = text.match(/\d+(?:[:.,]\d+)*/g) ?? [];
  const expected = numbers.map((n) => (typeof n === "string" ? n : limitIn(source, n.after, n.scale)));
  rule(written.join(" ") !== expected.join(" "), `numbers are ${written.join(" ")}, expected ${expected.join(" ")}`);
  for (const [after, value] of unwritten) {
    const now = limitIn(source, after);
    rule(now !== value, `the check's limit is ${now}, the notice was worded for ${value}: read it again`);
  }
  return out;
}

describe.each([
  ["watchdog.sh", WATCHDOG, 25, true],
  ["healthcheck.sh", HEALTHCHECK, 3, false],
] as const)("the notices of %s", (file, rows, count, html) => {
  const source = readFileSync(join(HERE, file), "utf8");
  const found = notices(source);

  it("every notice has its row, and one place sends them", () => {
    expect(rows).toHaveLength(count);
    expect(found.map((n) => n.raw)).toHaveLength(count);
    expect(source.split("/sendMessage").length - 1).toBe(1);
  });

  it.each(rows.map((row, i) => [row[0], i] as const))("%s", (_topic, i) => {
    expect(found[i], "notice not found").toBeDefined();
    expect(problems(found[i], rows[i], html, source), found[i].raw).toEqual([]);
  });
});

it("a notice may say that it is urgent, never that it is not", () => {
  const check = (said: string) =>
    problems(notices(`alert "${said} Hay que revisarlo en el servidor hoy."`)[0], ["", ["today"], []], true, "");
  for (const said of ["Es urgente.", "Jarvis no responde y es urgente.", "No esperes: es urgente."]) {
    expect(check(said), said).toEqual([]);
  }
  for (const said of ["No es urgente.", "No es nada urgente.", "Es poco urgente.", "No hay urgencia.", "No urge."]) {
    expect(check(said), said).toEqual(["a claim that it is not urgent"]);
  }
});

it("a colon, comma or full stop is never glued to the next word, and times and numbers are legal", () => {
  for (const text of [`anterior:${MARK} pesa`, "hoy,mañana", "listo.Hay", "son 200.Hay", `${MARK}.${MARK}`, 'rutina:"x"', "van:3"]) {
    expect(gluedMark(text), text).toBe(true);
  }
  for (const text of ["a las 8:30, hora de México.", "1.5 y 1,000 MB", `(hora UTC): ${MARK}.`, "(ya responde.) Sí: «x».", "espera... ya"]) {
    expect(gluedMark(text), text).toBe(false);
  }
});

it("the finder sees a call wherever a command can stand, and not in a comment or a log line", () => {
  const source = [
    'alert "a"',
    'x || alert "b"',
    'if send_telegram "c"; then',
    'maybe_alert "$F" \\\n  "d $(f "$x") \\"e\\"" 3600',
    '# alert "comment"',
    'echo "Telegram alert failed"',
    'if alert "$msg" again; then',
  ].join("\n");
  expect(notices(source).map((n) => n.raw)).toEqual(['"a"', '"b"', '"c"', '"d $(f "$x") \\"e\\""']);
});
