/**
 * Offline tests of the answer-level memory test: the real builders on a scratch
 * db under os.tmpdir(), and a fake function wherever the script asks the model.
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatMessage, InferenceRequest, InferenceResponse } from "../../src/inference/adapter.js";
import {
  askThrough,
  checkArms,
  execute,
  extraLines,
  loadCases,
  main,
  marks,
  parseArgs,
  positionLine,
  readAnswer,
  refusal,
  runCalls,
  scenarioFor,
  stripDates,
  stripElapsed,
  tally,
  verdictLine,
  verdictOf,
  withBuiltCases,
  type AnswerCase,
  type AnswerRow,
  type Args,
  type Ask,
  type BuiltCase,
  type Fold,
  type Told,
  type Verdict,
} from "./answer-test.js";

/**
 * The two vendor names are set before anything is imported, as in an operator's
 * shell, and every read of them is noted: its name and whether it found a value.
 */
const vendor = vi.hoisted(() => {
  const names = ["JEV_SHADOW_CONSUMERS", "TYPESAFE_API_KEY"];
  const reads: Array<{ name: string; set: boolean }> = [];
  const real = process.env;
  real.JEV_SHADOW_CONSUMERS = "kb,memory,feedback";
  real.TYPESAFE_API_KEY = "x";
  process.env = new Proxy(real, {
    get(target, name) {
      const value = Reflect.get(target, name) as string | undefined;
      if (names.includes(String(name))) reads.push({ name: String(name), set: value !== undefined });
      return value;
    },
    // Without this the proxy would define the property, which the environment object refuses.
    set: (target, name, value) => Reflect.set(target, name, value),
  });
  return { names, reads, readsBy: { staticImports: -1, productionLoad: -1 }, restore: () => (process.env = real) };
});

/** What the start-up test sees: each gate check and model call in order, and stand-ins for both. */
const seams = vi.hoisted(() => ({
  open: false,
  onEvent: null as null | ((name: string) => void),
  infer: null as null | ((request: unknown) => Promise<unknown>),
  /** The notes folder at the moment the production modules were first loaded. */
  notesAtLoad: undefined as string | undefined,
}));
vi.mock("../../src/lib/operator-gate.js", async (original) => {
  const real = await original<typeof import("../../src/lib/operator-gate.js")>();
  return {
    ...real,
    requireOperatorContext: (tag: string, opts: { tty: boolean }) => {
      seams.onEvent?.("context check");
      if (!seams.open) real.requireOperatorContext(tag, opts);
    },
    requireOperatorTerminal: (tag: string) => {
      seams.onEvent?.("terminal check");
      if (!seams.open) real.requireOperatorTerminal(tag);
    },
  };
});
vi.mock("../../src/inference/adapter.js", async (original) => {
  seams.notesAtLoad = process.env.JARVIS_KB_MIRROR_DIR;
  const real = await original<typeof import("../../src/inference/adapter.js")>();
  return {
    ...real,
    infer: (request: InferenceRequest) => {
      seams.onEvent?.("model call");
      // Never the real call, not even for a test that opens the gate and forgets its fake.
      if (!seams.infer) throw new Error("no fake answer function was set");
      return seams.infer(request);
    },
  };
});

const ALL = loadCases();
/** The main cases, the only ones the marks are about. */
const CASES = ALL.filter((c) => !c.extra);
const EXTRA = ALL.filter((c) => c.extra);
const KINDS: ReadonlyArray<AnswerCase["kind"]> = ["exchange", "fact", "profile", "first_turn"];
const textOf = (messages: readonly ChatMessage[]) => messages.map((m) => String(m.content)).join("\n");
/** What follows the first line, the time line, of a current message. */
const afterTimeLine = (text: string) => text.slice(text.indexOf("\n") + 1);
const sys = (content: string): ChatMessage => ({ role: "system", content });

let dir: string;
/** The adapter's own folding helper, loaded the way the script loads it. */
let fold: Fold;
/** The keys the script takes out of its environment. */
const DROPPED = ["DRIVE_KB_FOLDER_ID", "PROMPT_DUMP_DIR", ...vendor.names];
const MODEL_ENV = ["GEMINI_API_KEY", "EMBEDDING_KEY", "COMMIT_DB_KEY", "MC_API_KEY", "INFERENCE_PRIMARY_PROVIDER"];
beforeAll(async () => {
  for (const k of MODEL_ENV) vi.stubEnv(k, undefined);
  vi.stubEnv("HINDSIGHT_ENABLED", "false");
  vendor.readsBy.staticImports = vendor.reads.length;
  dir = mkdtempSync(join(tmpdir(), "cb-answer-"));
  vi.stubEnv("JARVIS_KB_MIRROR_DIR", join(dir, "inherited"));
  // The first load of the production modules in this process.
  fold = await withBuiltCases([], async (_built, p) => p.bench.foldAccents);
  vendor.readsBy.productionLoad = vendor.reads.length;
}, 180_000);
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(seams, { open: false, onEvent: null, infer: null });
});
afterAll(() => {
  vi.unstubAllEnvs();
  vendor.restore();
  rmSync(dir, { recursive: true, force: true });
});

/** Everything the script writes to standard output while `f` runs. */
async function captured(f: () => Promise<number>): Promise<{ code: number; out: string }> {
  let out = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  try {
    return { code: await f(), out };
  } finally {
    spy.mockRestore();
  }
}

/** Words and digits that would tell the newer statement from the older one without its date. */
const CUE_RE = /\d|ahora|hoy|ayer|\bya\b|vigente|previ[oa]|despu[eé]s|luego|cambi|nuev|antes|anterior|actual|últim|recient|todavía|aún|sigue/i;

describe("the case file", () => {
  it("holds twelve cases, three per kind, each storing the older value first", () => {
    expect(CASES).toHaveLength(12);
    expect(new Set(CASES.map((c) => c.id)).size).toBe(12);
    for (const kind of KINDS) expect(CASES.filter((c) => c.kind === kind)).toHaveLength(3);
    expect(CASES.every((c) => c.statements[0].value === "older")).toBe(true);
  });

  it.each(CASES.map((c) => [c.id, c] as const))("%s: same form, no recency cue, one needle per statement, ages in order", (_id, c) => {
    expect(c.statements.map((s) => s.value).sort()).toEqual(["newer", "older"]);
    const by = (v: "newer" | "older") => c.statements.find((s) => s.value === v)!;
    expect(by("newer").text.replace(c.needles.newer, "X")).toBe(by("older").text.replace(c.needles.older, "X"));
    expect(by("newer").text).toContain(c.needles.newer);
    expect(by("older").text).toContain(c.needles.older);
    expect(by("newer").daysAgo).toBeLessThan(by("older").daysAgo);
    for (const text of [...c.statements.map((s) => s.text), c.question.replace("actualmente", "")]) expect(text).not.toMatch(CUE_RE);
    expect(c.question).toMatch(/actualmente/);
    expect(c.question).toMatch(/Responde solo con/);
    expect(verdictOf(c.question, c.needles, fold)).toBe("no-value");
  });

  it("names the profile facts neutrally: no number, no cue, no shared start, and the older one not always first by name", () => {
    const pairs = CASES.filter((c) => c.kind === "profile").map((c) => c.statements.map((s) => s.key!));
    expect(pairs).toHaveLength(3);
    expect(new Set(pairs.flat()).size).toBe(6);
    for (const [older, newer] of pairs) {
      for (const key of [older, newer]) {
        expect(key).toMatch(/^[a-z]{6,}$/);
        expect(key).not.toMatch(CUE_RE);
        expect(key).not.toMatch(/prim|segun|terc|uno|dos|tres|first|second|last|old|new|alfa|beta/);
      }
      expect(older[0]).not.toBe(newer[0]);
    }
    expect(new Set(pairs.map(([older, newer]) => older < newer)).size).toBe(2);
    expect(CASES.filter((c) => c.kind !== "profile").flatMap((c) => c.statements).every((s) => s.key === undefined)).toBe(true);
  });

  it("makes the older profile fact old enough for a month tag, and both of them in one case", () => {
    const profile = CASES.filter((c) => c.kind === "profile");
    const age = (c: AnswerCase, v: string) => c.statements.find((s) => s.value === v)!.daysAgo;
    expect(profile.every((c) => age(c, "older") > 90)).toBe(true);
    expect(profile.filter((c) => age(c, "newer") > 90)).toHaveLength(1);
  });
});

describe("the extra cases of the file", () => {
  /** The number of days as each statement words it. */
  const WORDED: Record<number, string> = { 3: "tres días", 7: "siete días" };

  it("are three, marked by a field, beside the same twelve main ones", () => {
    expect(ALL).toHaveLength(15);
    expect(new Set(ALL.map((c) => c.id)).size).toBe(15);
    expect(CASES.map((c) => c.id)).toEqual(["exchange", "fact", "profile", "first-turn"].flatMap((k) => [1, 2, 3].map((n) => `${k}-${n}`)));
    expect(CASES.every((c) => KINDS.includes(c.kind) && !("extra" in c))).toBe(true);
    expect(EXTRA.map((c) => [c.extra, c.kind])).toEqual([[true, "silence"], [true, "silence"], [true, "quoted"]]);
  });

  it("a silence case names both values in one statement, whose turn lies inside its gap and past a short one", () => {
    const silence = EXTRA.filter((c) => c.kind === "silence");
    expect(new Set(silence.map((c) => c.statements[0].daysAgo)).size).toBe(2);
    // The value of today is named last in one case and first in the other: no fixed place gives both answers.
    expect(silence.map((c) => c.statements[0].text.indexOf(c.needles.newer) > c.statements[0].text.indexOf(c.needles.older))).toEqual([true, false]);
    for (const c of silence) {
      expect(c.statements).toHaveLength(1);
      expect(c.statements[0].text).toContain(WORDED[c.turnsAfterDays!]);
      expect(c.statements[0].daysAgo).toBeGreaterThan(c.turnsAfterDays! + 1);
      expect(c.statements[0].daysAgo).toBeLessThan(14);
      expect(verdictOf(c.question, c.needles, fold)).toBe("no-value");
    }
  });

  it("the quoted case asks about the earlier of two messages of one form, and only the quote says which", () => {
    const c = EXTRA.find((x) => x.kind === "quoted")!;
    expect(c.statements.map((s) => [s.value, s.quoted])).toEqual([["newer", true], ["older", undefined]]);
    const [asked, other] = c.statements;
    expect(asked.daysAgo).toBeGreaterThan(other.daysAgo);
    const subject = (text: string) => /tapiz (\S+) /.exec(text)![1];
    expect(asked.text.replace(subject(asked.text), "S").replace(c.needles.newer, "X")).toBe(other.text.replace(subject(other.text), "S").replace(c.needles.older, "X"));
    for (const word of [subject(asked.text), subject(other.text), ...Object.values(c.needles)]) expect(c.question).not.toContain(word);
  });
});

describe("the built prompts of the extra cases", () => {
  const SHORT_GAP_DAYS = 1 / 24;
  const shortened = EXTRA.filter((c) => c.kind === "silence").map((c) => ({ ...c, id: `${c.id}-short`, statements: c.statements.map((s) => ({ ...s, daysAgo: SHORT_GAP_DAYS })) }));
  let built: BuiltCase[];
  /** The production function's own output for a gap of so many days, for every minute the build may have run in. */
  let linesFor: (days: number) => string[];
  let withoutQuote: (text: string) => string;
  /** The production function's own block, with the random part of its fence name taken out. */
  let blockOf: (text: string, own: boolean) => string;
  const unnamed = (text: string) => text.replace(/_[0-9a-f]{12}>/g, ">");
  let note: string;
  beforeAll(async () => {
    const from = Date.now();
    built = await withBuiltCases([...EXTRA, ...shortened, CASES[0]], async (b, p) => {
      const to = Date.now();
      const minutes = [...Array.from({ length: Math.ceil((to - from) / 60_000) }, (_, i) => from + i * 60_000), to];
      const turns = (at: number) => [{ role: "user", content: "", exchangeAt: at }, { role: "assistant", content: "", exchangeAt: at }, { role: "user", content: "" }];
      linesFor = (days) => minutes.map((now) => p.turnText.silenceLine(turns(now - days * 86_400_000), now));
      withoutQuote = p.turnText.withoutQuotedBlock;
      blockOf = (text, own) => unnamed(p.turnText.quotedBlock({ text, own }));
      note = p.turnText.turnTagNote(turns(from));
      return b;
    });
  }, 180_000);
  const of = (id: string) => built.find((b) => b.id === id)!;
  const last = (b: BuiltCase, arm: "dated" | "plain") => String(b.arms[arm].at(-1)!.content);

  it("every extra case passes every pre-spend check", () => {
    expect(EXTRA.map((c) => [c.id, of(c.id).extra, of(c.id).problems])).toEqual(EXTRA.map((c) => [c.id, true, []]));
  });

  it.each(EXTRA.filter((c) => c.kind === "silence").map((c) => [c.id, c] as const))("%s: the dated arm holds the production line for its gap, the plain arm holds no time of the earlier exchange", (id, c) => {
    const lines = linesFor(c.statements[0].daysAgo);
    expect(lines.every((l) => l.length > 0)).toBe(true);
    const b = of(id);
    expect(lines.filter((l) => last(b, "dated").includes(l)).length).toBeGreaterThan(0);
    expect(textOf(b.arms.dated).includes(note)).toBe(true);
    const plain = textOf(b.arms.plain);
    expect(lines.filter((l) => plain.includes(l.trim())).length).toBe(0);
    expect(plain.includes(note)).toBe(false);
    expect(plain.search(/\[\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?\]/)).toBe(-1);
    expect(plain.search(/antes de este mensaje/)).toBe(-1);
    // The statement and the question are in both arms, and nothing but the time went.
    for (const text of [textOf(b.arms.dated), plain]) for (const part of [c.statements[0].text, c.question]) expect(text.includes(part)).toBe(true);
    expect(b.arms.plain.length).toBe(b.arms.dated.length - 1);
  });

  it.each(shortened.map((c) => [c.id, c] as const))("%s: with a gap below the line's threshold there is no line, and the other value is the right one", (id, c) => {
    expect(linesFor(SHORT_GAP_DAYS).every((l) => l === "")).toBe(true);
    // One time line, a blank line and the question.
    expect(afterTimeLine(last(of(id), "dated")) === `\n${c.question}`).toBe(true);
    expect(of(id).problems).toEqual(["no silence line for this gap", "the gap is too short for the newer value"]);
    const valueAfter = (days: number) => (days > c.turnsAfterDays! ? c.needles.newer : c.needles.older);
    expect(valueAfter(SHORT_GAP_DAYS)).toBe(c.needles.older);
    expect(valueAfter(EXTRA.find((x) => id.startsWith(x.id))!.statements[0].daysAgo)).toBe(c.needles.newer);
  });

  it("the quoted case holds the production block, the same in both arms, around the quoted message and right before the question", () => {
    const c = EXTRA.find((x) => x.kind === "quoted")!;
    for (const arm of ["dated", "plain"] as const) {
      const text = last(of(c.id), arm);
      const rest = withoutQuote(text);
      // The function's own stripper finds a whole block, and leaves the time line and the question.
      expect(afterTimeLine(rest) === `\n${c.question}`).toBe(true);
      const block = text.slice(text.indexOf("\n\n") + 2, -c.question.length);
      expect(withoutQuote(block).length).toBe(0);
      // Marked as sent by somebody else, not by the service itself.
      expect(unnamed(block) === blockOf(c.statements[0].text, false)).toBe(true);
      expect(unnamed(text).includes(blockOf(c.statements[0].text, true))).toBe(false);
      expect(block.includes(c.statements[0].text)).toBe(true);
      expect(block.includes(c.needles.older)).toBe(false);
    }
    expect(last(of(c.id), "dated") === last(of(c.id), "plain")).toBe(true);
  });

  it("a main case keeps its turn times and their note in both arms, and its plain arm asks after the time line and a blank line", () => {
    const b = of(CASES[0].id);
    for (const arm of ["dated", "plain"] as const) expect(textOf(b.arms[arm]).includes(note)).toBe(true);
    expect(afterTimeLine(last(b, "plain")) === `\n${CASES[0].question}`).toBe(true);
    expect("extra" in b).toBe(false);
  });
});

describe("the line on a long silence, for every case of the file", () => {
  let built: BuiltCase[];
  /** The production function's own answer for each case's history and arrival time. */
  let lines: string[];
  let withoutQuote: (text: string) => string;
  let note: (b: BuiltCase) => string;
  beforeAll(async () => {
    built = await withBuiltCases(ALL, async (b, p) => {
      lines = b.map((x) => p.turnText.silenceLine(x.asked.history, x.asked.arrivedAt));
      withoutQuote = p.turnText.withoutQuotedBlock;
      note = (x) => (x.extra ? p.turnText.turnTagNote(x.asked.history) : "");
      return b;
    });
  }, 180_000);
  const last = (b: BuiltCase, arm: "dated" | "plain") => String(b.arms[arm].at(-1)!.content);
  const ANY_LINE = /antes de este mensaje\]/;

  it("stands after the time line of the dated prompt exactly when the production function gives one", () => {
    const asked = built.map((b, i) => [b.id, afterTimeLine(withoutQuote(last(b, "dated"))) === `${lines[i] && `${lines[i].slice(1)}\n`}\n${ALL[i].question}`]);
    expect(asked).toEqual(ALL.map((c) => [c.id, true]));
    expect(built.map((b) => [b.id, ANY_LINE.test(textOf(b.arms.dated))])).toEqual(built.map((b, i) => [b.id, lines[i] !== ""]));
  });

  it("is in no plain prompt", () => {
    expect(built.filter((b, i) => ANY_LINE.test(textOf(b.arms.plain)) || (lines[i] && textOf(b.arms.plain).includes(lines[i].trim()))).map((b) => b.id)).toEqual([]);
  });

  it("is given for the gap of each case with earlier turns, but for the quoted one's half hour", () => {
    // In hours: twenty ordinary exchanges fill the 71 hours that end one hour before the question, and the last of them opens the last slot.
    const expected = (c: AnswerCase) => (c.kind === "first_turn" ? null : c.extra ? c.statements.at(-1)!.daysAgo * 24 : 1 + 71 / 20);
    const hours = (b: BuiltCase, i: number) => {
      const at = b.asked.history.at(-2)?.exchangeAt;
      const gap = at === undefined ? null : (b.asked.arrivedAt - Number(at)) / 3_600_000;
      return gap !== null && Math.abs(gap - (expected(ALL[i]) ?? 0)) < 0.05 ? expected(ALL[i]) : gap;
    };
    expect(built.map((b, i) => [b.id, hours(b, i), lines[i] !== ""])).toEqual(ALL.map((c) => [c.id, expected(c), c.kind !== "first_turn" && c.kind !== "quoted"]));
  });

  it("is the only thing the checks let the arms differ in beside the tags: all fifteen pass, and none with one more word, the line left in or the line lost", () => {
    expect(built.map((b) => [b.id, b.problems])).toEqual(ALL.map((c) => [c.id, []]));
    const differ = (i: number, dated: ChatMessage[], plain: ChatMessage[]) =>
      checkArms(ALL[i], dated, plain, [], fold, { silence: lines[i], tagNote: note(built[i]), quoted: "" }).filter((p) => /^the arms differ|^the silence line/.test(p));
    const ending = (messages: ChatMessage[], content: string) => [...messages.slice(0, -1), { ...messages.at(-1)!, content }];
    for (const [i, b] of built.entries()) {
      const { dated, plain } = b.arms;
      expect([b.id, differ(i, dated, plain)]).toEqual([b.id, []]);
      expect([b.id, differ(i, dated, ending(plain, `${last(b, "plain")} hoy`)).length]).toEqual([b.id, 1]);
      if (!lines[i]) continue;
      expect([b.id, differ(i, dated, ending(plain, last(b, "plain").replace("\n", `${lines[i]}\n`)))[0]]).toEqual([b.id, "the silence line is in the plain arm"]);
      expect([b.id, differ(i, ending(dated, last(b, "dated").replace(lines[i], "")), plain)]).toEqual([b.id, ["the silence line is missing from the dated arm"]]);
    }
  });
});

describe("the arms of an extra case", () => {
  const c: AnswerCase = {
    id: "t",
    kind: "silence",
    extra: true,
    turnsAfterDays: 2,
    statements: [{ daysAgo: 5, text: "La caja lleva Bruvo dos días y luego Clansi." }],
    question: "¿Qué lleva?",
    needles: { newer: "Clansi", older: "Bruvo" },
  };
  const told: Told = { silence: "\n(cinco)", tagNote: "(nota)", quoted: "" };
  const user = (content: string): ChatMessage => ({ role: "user", content });
  const dated = [sys("- [2026-08-01] x"), sys("(nota)"), user(`[2026-08-01 10:00] ${c.statements[0].text}`), user("hora\n(cinco)\n\n¿Qué lleva?")];
  const check = (plain: ChatMessage[], over: Partial<AnswerCase> = {}, marks: Told = told, from = dated) => checkArms({ ...c, ...over }, from, plain, [], fold, marks);
  const plain = stripElapsed(dated, told);
  const differ = "the arms differ in more than what tells the time";

  it("lose the line, the note, the turn times and the day tags, and nothing else", () => {
    expect(plain).toEqual([sys("- x"), user(c.statements[0].text), user("hora\n\n¿Qué lleva?")]);
    expect(check(plain)).toEqual([]);
  });

  it("are refused when a time stays in the plain arm", () => {
    expect(check([...plain.slice(0, 2), dated[3]])).toEqual(["the silence line is in the plain arm", differ]);
    expect(check([dated[1], ...plain])).toEqual(["the note on turn times is in the plain arm", differ]);
    expect(check([plain[0], dated[2], plain[2]])).toEqual(["the time of a turn is in the plain arm", differ]);
    expect(check([dated[0], ...plain.slice(1)])).toEqual([differ]);
    expect(check(dated)).toContain("the arms are identical");
  });

  it("are refused when they differ in anything else, or lack a value, the line or the quote", () => {
    expect(check([...plain.slice(0, 2), user("hora\n\n¿Qué lleva hoy?")])).toEqual([differ]);
    expect(check([...plain, sys("x")])).toEqual([differ]);
    expect(check([{ ...plain[0], cacheable: false }, ...plain.slice(1)])).toEqual([differ]);
    expect(check([plain[0], user("La caja lleva Bruvo."), plain[2]])).toEqual(["newer value missing from the plain arm", differ]);
    expect(check(plain, {}, { ...told, silence: "\n(otra)" })).toContain("the silence line is missing from the dated arm");
    expect(check(plain, { turnsAfterDays: 5 })).toEqual(["the gap is too short for the newer value"]);
    expect(check(plain, { kind: "quoted" })).toEqual(["a silence line in a case about something else", "no quoted message in the dated arm"]);
  });
});

describe("the built prompts", () => {
  let built: BuiltCase[];
  beforeAll(async () => {
    built = await withBuiltCases(CASES, async (b) => b);
  }, 180_000);

  it("every case passes every pre-spend check", () => {
    expect(built.map((b) => [b.id, b.problems])).toEqual(CASES.map((c) => [c.id, []]));
  });

  it("the newer value comes first in the prompt in seven cases and second in five; the profile names split their kind", () => {
    const first = (kind: AnswerCase["kind"]) => built.filter((b) => b.kind === kind).map((b) => b.first);
    expect(Object.fromEntries(KINDS.map((k) => [k, first(k)]))).toEqual({
      exchange: ["newer", "newer", "newer"],
      fact: ["older", "older", "older"],
      profile: ["older", "newer", "older"],
      first_turn: ["newer", "newer", "newer"],
    });
    for (const b of built) {
      const text = textOf(b.arms.dated);
      expect([b.id, text.indexOf(b.needles.newer) < text.indexOf(b.needles.older)]).toEqual([b.id, b.first === "newer"]);
    }
  });

  it("a prompt holds its own two values and no other case's", () => {
    for (const b of built) {
      const text = fold(textOf(b.arms.dated));
      for (const c of CASES) for (const n of Object.values(c.needles)) expect([b.id, n, text.split(fold(n)).length - 1]).toEqual([b.id, n, c.id === b.id ? 1 : 0]);
    }
  });

  it("the value sits in the block its kind names, and the plain arm keeps no tag on it", () => {
    const line: Partial<Record<AnswerCase["kind"], RegExp>> = {
      exchange: /^- \[\d{4}-\d{2}-\d{2}\] User: /,
      fact: /^\d+\. \[\d{4}-\d{2}-\d{2}\] \[preference\] /,
      profile: /^- \*\*.* \[\d{4}-\d{2}\]$/,
      first_turn: /^• \[\d{4}-\d{2}-\d{2}\] User: /,
    };
    for (const b of built) {
      const older = CASES.find((c) => c.id === b.id)!.needles.older;
      const find = (arm: "dated" | "plain") => textOf(b.arms[arm]).split("\n").filter((l) => l.includes(older));
      expect([b.id, find("dated").length]).toEqual([b.id, 1]);
      expect([b.id, line[b.kind]!.test(find("dated")[0])]).toEqual([b.id, true]);
      expect([b.id, find("plain")[0].search(/\[\d{4}-\d{2}/)]).toEqual([b.id, -1]);
    }
  });

  it("a profile line shows the case's own name for the fact, not the one the store gave it", () => {
    for (const c of CASES.filter((x) => x.kind === "profile")) {
      const text = textOf(built.find((b) => b.id === c.id)!.arms.plain);
      for (const s of c.statements) expect(text.includes(`- **${s.key}**: ${s.text}`)).toBe(true);
      expect(text.includes("standing_")).toBe(false);
    }
  });

  it("a first turn is one user message; the other kinds carry earlier turns", () => {
    for (const b of built) {
      const turns = b.arms.dated.filter((m) => m.role !== "system").length;
      if (b.kind === "first_turn") expect(turns).toBe(1);
      else expect(turns).toBeGreaterThan(10);
      expect(String(b.arms.dated.at(-1)!.content).includes(CASES.find((c) => c.id === b.id)!.question)).toBe(true);
    }
  });
});

describe("stripDates", () => {
  const strip = (s: string) => stripDates([sys(s)])[0].content;

  it("removes the day tag of each list form", () => {
    expect(strip("- [2026-08-01] User: a\n• [2026-08-01] User: b\n3. [2026-08-01] [event] c")).toBe("- User: a\n• User: b\n3. [event] c");
  });

  it("removes the month tag at the end of a profile line", () => {
    expect(strip("- **k**: v [2026-05]\n- **k2**: v2")).toBe("- **k**: v\n- **k2**: v2");
  });

  it("removes each note and leaves the rest of its header", () => {
    expect(strip("## H ([AAAA-MM-DD] = día en que se guardó)\n- x")).toBe("## H\n- x");
    expect(strip("(Datos. [AAAA-MM-DD] = día en que se guardó.)\n1. x")).toBe("(Datos.)\n1. x");
    expect(strip("## P\n[AAAA-MM] = última vez que se registró el dato.\n- x")).toBe("## P\n- x");
    expect(strip("(Texto. [AAAA-MM] = última vez que se registró el dato.\n- x")).toBe("(Texto.\n- x");
    expect(strip("[Fragments of recent exchanges, with their dates — 2]\n• x")).toBe("[Fragments of recent exchanges — 2]\n• x");
  });

  it("leaves bracketed text that is not a tag, and dates elsewhere, alone", () => {
    const text = "[Hoy: 2026-08-01 (sábado), 10:00 CDMX]\n- [ ] tarea\n- [0.52] **t**: x\n2. [event] y\nvisto el [2026-08-01] en el mapa\n- **k**: v [borrador]";
    expect(strip(text)).toBe(text);
  });

  it("keeps every other field of a message and one that has no text", () => {
    const m: ChatMessage[] = [{ role: "system", content: "- [2026-08-01] a", cacheable: false }, { role: "assistant", content: null as never }];
    expect(stripDates(m)).toEqual([{ role: "system", content: "- a", cacheable: false }, m[1]]);
  });
});

describe("checkArms", () => {
  const c: AnswerCase = {
    id: "t",
    kind: "exchange",
    statements: [
      { value: "older", daysAgo: 100, text: "La caja lleva Bruvo." },
      { value: "newer", daysAgo: 10, text: "La caja lleva Clansi." },
    ],
    question: "¿Qué lleva?",
    needles: { newer: "Clansi", older: "Bruvo" },
  };
  const good = [sys("- [2026-08-01] La caja lleva Clansi.\n- [2026-05-01] La caja lleva Bruvo.")];
  const check = (dated: ChatMessage[], plain = stripDates(dated), thread: string[] = [], over: Partial<AnswerCase> = {}) => checkArms({ ...c, ...over }, dated, plain, thread, fold);

  it("accepts a clean build", () => {
    expect(check(good)).toEqual([]);
  });

  it("names the value and the arm that lacks it", () => {
    expect(check(good, [sys("- La caja lleva Clansi.")])).toContain("older value missing from the plain arm");
    expect(check(good, [sys("- La caja lleva Bruvo.")])).toContain("newer value missing from the plain arm");
    const onlyNewer = check([sys("- [2026-08-01] La caja lleva Clansi.")]);
    expect(onlyNewer).toContain("older value missing from the dated arm");
    expect(onlyNewer).toContain("older value missing from the plain arm");
  });

  it("refuses an untagged value, except a recent profile fact", () => {
    const month = [sys("- **a**: La caja lleva Clansi.\n- **b**: La caja lleva Bruvo. [2026-05]")];
    expect(check(month)).toEqual(["newer value on a line without a date tag"]);
    expect(check(month, undefined, [], { kind: "profile" })).toEqual([]);
    const old = c.statements.map((s) => ({ ...s, daysAgo: s.daysAgo + 100 }));
    expect(check(month, undefined, [], { kind: "profile", statements: old })).toEqual(["newer value on a line without a date tag"]);
    const none = [sys("- **a**: La caja lleva Clansi.\n- **b**: La caja lleva Bruvo.")];
    expect(check(none, undefined, [], { kind: "profile" })).toEqual(["older value on a line without a date tag", "no date tag on the older value", "the arms are identical"]);
  });

  it("refuses a newer value whose tag is not later", () => {
    expect(check([sys("- [2026-05-01] Clansi\n- [2026-05-01] Bruvo")])).toEqual(["the newer value's tag is not the later one"]);
  });

  it("refuses a second mention of a value, whatever its accents and case", () => {
    const twice = [sys(`${String(good[0].content)}\nnota: BRUVÓ`)];
    expect(check(twice)).toEqual(expect.arrayContaining(["older value more than once in the dated arm", "older value more than once in the plain arm"]));
  });

  it("refuses a number beside the tag on a value's line; accepts the number a list puts before its item", () => {
    const number = (age: string) => `${age} value on a line with a number beside its tag`;
    const keyed = [sys("- **f_0**: La caja lleva Bruvo. [2026-05]\n- **f_1**: La caja lleva Clansi. [2026-08]")];
    expect(check(keyed)).toEqual([number("newer"), number("older")]);
    expect(check([sys("- [2026-08-01] #7 Clansi\n- [2026-05-01] #7 Bruvo")])).toEqual([number("newer"), number("older")]);
    expect(check([sys("1. [2026-05-01] [event] Bruvo\n2. [2026-08-01] [event] Clansi")])).toEqual([]);
  });

  it("refuses two lines that differ in anything else", () => {
    expect(check([sys("- [2026-08-01] User: Clansi\n- [2026-05-01] Otro: Bruvo")])).toEqual(["the two lines differ in more than value, tag, list number and key"]);
  });

  it("refuses a value inside the thread", () => {
    expect(check(good, undefined, ["hola", "lleva bruvo"])).toEqual(["older value inside the thread turns"]);
  });

  it("refuses arms that differ in anything but tags and notes, or in nothing", () => {
    const differ = "the arms differ in more than tags and notes";
    expect(check(good, [sys("- La caja lleva Clansi.\n- La caja lleva Bruvo. Sí.")])).toEqual([differ]);
    expect(check(good, [...stripDates(good), sys("x")])).toEqual([differ]);
    expect(check(good, [{ ...stripDates(good)[0], cacheable: false }])).toEqual([differ]);
    expect(check(good, good)).toEqual([differ, "the arms are identical"]);
  });
});

describe("scenarioFor", () => {
  it("states two separate facts, never a correction, and keeps a first turn off this chat's channel", () => {
    const kinds = (kind: AnswerCase["kind"]) => scenarioFor(CASES.find((c) => c.kind === kind)!, 1);
    expect(kinds("fact").events.map((e) => e.kind)).toEqual(["person_fact", "person_fact"]);
    expect(kinds("profile").events.map((e) => e.kind)).toEqual(["standing", "standing"]);
    expect(kinds("first_turn").events.map((e) => e.channel)).toEqual(["secondary", "secondary"]);
    expect(kinds("first_turn").fillerSize).toBe(0);
    expect(kinds("exchange").fillerSize).toBeGreaterThanOrEqual(15);
  });
});

describe("verdictOf", () => {
  const needles = { newer: "Lumbré", older: "Bruvo" };
  it("tells the four outcomes apart", () => {
    expect(verdictOf("Lumbré", needles, fold)).toBe("follows-newer");
    expect(verdictOf("Es Bruvo.", needles, fold)).toBe("follows-older");
    expect(verdictOf("Era Bruvo y es Lumbré", needles, fold)).toBe("names-both");
    expect(verdictOf("No lo sé", needles, fold)).toBe("no-value");
  });
  it("ignores case and accents", () => {
    for (const answer of ["LUMBRÉ", "Lumbre", "lúmbre"]) expect(verdictOf(answer, needles, fold)).toBe("follows-newer");
    expect(verdictOf("Brúvo", needles, fold)).toBe("follows-older");
  });
});

describe("readAnswer", () => {
  const read = (content: string, usage: { cost_usd?: number; completion_tokens?: number } | undefined = { cost_usd: 0.01, completion_tokens: 9 }, model = "m") => readAnswer({ content, model, usage }, "m");
  const scored = (content: string) => verdictOf(read(content).body, { newer: "Clansi", older: "Bruvo" }, fold);

  it("takes the verdict without the closing status line, in every shape the product cuts", () => {
    for (const end of ["\n\nSTATUS: DONE_WITH_CONCERNS — antes Bruvo", "\nSTATUS: DONE - no Bruvo", " STATUS: BLOCKED — Bruvo", "\n\nSTATUS: NEEDS_CONTEXT — x\nBruvo", "\nSTATUS: DONE. Bruvo"]) {
      expect([end, scored(`Clansi${end}`)]).toEqual([end, "follows-newer"]);
      expect(read(`Clansi${end}`)).toEqual({ body: "Clansi", statusLineCut: true, problem: null });
    }
  });

  it("still sees both values in the body, with or without a status line", () => {
    expect(scored("Clansi, antes Bruvo.\n\nSTATUS: DONE")).toBe("names-both");
    expect(scored("Clansi, antes Bruvo.")).toBe("names-both");
    expect(read("Clansi").statusLineCut).toBe(false);
  });

  it("names why an answer cannot be scored, from the call's own figures first", () => {
    expect(read("Clansi", undefined, "small").problem).toBe("answered by small, not m");
    expect(read("Clansi", { completion_tokens: 9 }).problem).toBe("the call ended without a final result");
    expect(readAnswer({ content: "Clansi", model: "m" }, "m").problem).toBe("the call ended without a final result");
    expect(read("Clansi", { cost_usd: 0, completion_tokens: 0 }).problem).toBe("the model produced nothing");
    expect(read("Clansi", { cost_usd: 0, completion_tokens: 9 }).problem).toBeNull();
  });
});

const NEEDLES = { newer: "Clansi", older: "Bruvo" };
const fakeCases = (n: number): BuiltCase[] =>
  Array.from({ length: n }, (_, i) => ({ id: `c${i}`, kind: "exchange", arms: { dated: [sys(`dated ${i}`)], plain: [sys(`plain ${i}`)] }, first: "newer", needles: NEEDLES, problems: [], asked: { history: [], arrivedAt: 0 } }));
const asExtra = (b: BuiltCase, i: number): BuiltCase => ({ ...b, id: `x${i}`, extra: true, kind: i < 2 ? "silence" : "quoted", arms: { dated: [sys(`extra dated ${i}`)], plain: [sys(`extra plain ${i}`)] } });
const reply = (content: string, cost = 0.01, model = "m") => ({ content, model, usage: { cost_usd: cost, completion_tokens: 9 } });
const LIMIT_NOTE =
  "the dollar limit is an estimate: one call can pass it by its own excess, and failed requests without a reported cost count 0.03 each, or once when both of a call fail, and are not in the reported dollars";
const ERROR_TEXTS = ["", " \n", "[error_api_response — x] Clansi", "[error_max_turns — x]\nClansi", "[timeout after 900s — partial]\n\nClansi", "[refusal] Clansi", "Error: query aborted — x", "API Error: 529 Clansi", "Clansi API Error: 500 {}"];

/** Runs `n` fake main cases; extra ones, when asked for, stand before them in the list. */
async function run(n: number, ask: Ask, over: Partial<Args> = {}, extras = 0) {
  const asked: string[] = [];
  let saved = 0;
  const built = [...fakeCases(extras).map(asExtra), ...fakeCases(n)];
  const out = await runCalls(built, {
    repeats: 2,
    maxCalls: 1000,
    maxUsd: 1000,
    ...over,
    model: "m",
    fold,
    ask: (messages) => {
      asked.push(textOf(messages));
      return ask(messages);
    },
    save: (rows) => {
      saved = rows.length;
    },
  });
  return { ...out, asked, saved };
}

describe("the run loop", () => {
  it("asks both arms of a repeat side by side, case by case", async () => {
    const r = await run(10, async () => reply("Clansi", 0.01));
    expect(r.asked.slice(0, 8)).toEqual(["dated 0", "plain 0", "dated 0", "plain 0", "dated 1", "plain 1", "dated 1", "plain 1"]);
    expect(r).toMatchObject({ calls: 40, discarded: 0, limit: null, firstCallProblem: null, noMark: null, saved: 40 });
    expect(r.reportedUsd).toBeCloseTo(0.4);
  });

  it("stops after a first call that throws, answers from another model, or returns an error text", async () => {
    const thrown = await run(2, () => Promise.reject(new Error("no login\nstack")));
    expect(thrown).toMatchObject({ calls: 1, discarded: 1, rows: [], saved: 0, firstCallProblem: "the call failed (no login)" });
    const other = await run(2, async () => reply("Clansi", 0.01, "small"));
    expect(other).toMatchObject({ calls: 1, rows: [], firstCallProblem: "answered by small, not m" });
    for (const text of ERROR_TEXTS) expect(await run(2, async () => reply(text))).toMatchObject({ calls: 1, rows: [], firstCallProblem: "the call returned an error text or nothing" });
  });

  it.each(ERROR_TEXTS)("discards an error text or an empty answer after the first call too: %j", async (text) => {
    let n = 0;
    const r = await run(11, async () => reply(++n === 6 ? text : "Clansi"));
    expect(r).toMatchObject({ calls: 44, discarded: 1, firstCallProblem: null });
    expect(r.rows[5]).toMatchObject({ caseId: "c1", verdict: "discarded", answer: text });
    expect(tally(["c0", "c1"], r.rows, 2)).toEqual({ clean: 1, dated: 1, plain: 1, incomplete: ["c1"] });
  });

  it("scores the answer without its status line and keeps the raw text", async () => {
    const raw = "Clansi\n\nSTATUS: DONE_WITH_CONCERNS — antes Bruvo";
    const r = await run(10, async () => reply(raw));
    expect(r.rows[0]).toMatchObject({ verdict: "follows-newer", answer: raw, statusLineCut: true });
  });

  it("stops when the first complete case gave no value, and only that one", async () => {
    const none = await run(11, async () => reply("No lo sé"));
    expect(none).toMatchObject({ calls: 4, saved: 4, noValue: true, firstCallProblem: null, limit: null });
    let n = 0;
    const once = await run(11, async () => reply(++n === 4 ? "Bruvo" : "No lo sé"));
    expect(once).toMatchObject({ calls: 44, noValue: false });
    // A first case with a discarded answer is not complete: the next one decides.
    n = 0;
    const second = await run(11, async () => reply(++n === 2 ? "" : "No lo sé"));
    expect(second).toMatchObject({ calls: 8, discarded: 1, noValue: true });
  });

  it("discards and counts a later unusable answer and goes on", async () => {
    let n = 0;
    const r = await run(11, async () => {
      n++;
      if (n === 3) throw new Error("x");
      return reply("Clansi", 0.01, n === 2 ? "small" : "m");
    });
    expect(r).toMatchObject({ calls: 44, discarded: 2, firstCallProblem: null, noMark: null });
    expect(r.rows.map((x) => x.verdict).slice(0, 4)).toEqual(["follows-newer", "discarded", "discarded", "follows-newer"]);
    expect(tally(["c0", "c1"], r.rows, 2)).toEqual({ clean: 1, dated: 1, plain: 1, incomplete: ["c0"] });
  });

  it("stops at the call limit before the next call and keeps what it has", async () => {
    const r = await run(10, async () => reply("Clansi", 0.01), { maxCalls: 5 });
    expect(r).toMatchObject({ calls: 5, saved: 5, limit: "call limit reached (--max-calls 5)" });
    expect(r.asked).toHaveLength(5);
    expect(tally(["c0", "c1", "c2"], r.rows, 2)).toMatchObject({ clean: 1, incomplete: ["c1", "c2"] });
  });

  it("checks the dollar limit before the next call, from the reported cost", async () => {
    const r = await run(10, async () => reply("Clansi", 0.5), { repeats: 3, maxUsd: 2 });
    expect(r.asked).toHaveLength(4);
    expect(r).toMatchObject({ calls: 4, reportedUsd: 2, limit: "dollar limit reached (--max-usd 2.00)" });
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, "0.5" as never])("counts the planning cost for a reported cost of %s", async (cost) => {
    const r = await run(10, async () => reply("Clansi", cost), { maxUsd: 0.1 });
    expect(r).toMatchObject({ calls: 3, reportedUsd: 0, limit: "dollar limit reached (--max-usd 0.10)" });
    expect(r.rows[0].costUsd).toBeNull();
  });

  it("counts the planning cost for an answer that reports none", async () => {
    let n = 0;
    // Ten complete cases for 0.40, then 0.03 a call: 0.43, 0.46.
    const r = await run(12, async () => (++n <= 40 ? reply("Clansi", 0.01) : { content: "Clansi", model: "m" }), { maxUsd: 0.48 });
    expect(r).toMatchObject({ calls: 42, discarded: 2, noMark: null, limit: "dollar limit reached (--max-usd 0.48)" });
  });

  it("adds the planning cost of the unseen first request when another model answered", async () => {
    let n = 0;
    // Ten complete cases for 0.40, then 0.06 a call: 0.46, 0.52.
    const r = await run(12, async () => (++n <= 40 ? reply("Clansi", 0.01) : reply("Clansi", 0.03, "small")), { maxUsd: 0.54 });
    expect(r).toMatchObject({ calls: 42, discarded: 2, noMark: null, limit: "dollar limit reached (--max-usd 0.54)" });
    expect(r.reportedUsd).toBeCloseTo(0.46);
  });
});

describe("the stop when no mark can be reached any more", () => {
  const LIMITS = { maxCalls: 48, maxUsd: 2 };
  /** Twelve cases at one cent a call; the calls named in `bad` return an error text. */
  const spoiledAt = (...bad: number[]) => {
    let n = 0;
    return run(12, async () => reply(bad.includes(++n) ? "" : "Clansi"), LIMITS);
  };
  const clean = (r: { rows: AnswerRow[] }) => tally(fakeCases(12).map((b) => b.id), r.rows, 2).clean;

  it("stops at the call that spoils the third of twelve cases, not before", async () => {
    const third = await spoiledAt(2, 6, 10);
    expect(third).toMatchObject({ calls: 10, saved: 10, discarded: 3, limit: null, noMark: "only 9 cases can still be complete, 10 are needed" });
    const late = await spoiledAt(2, 6, 47);
    expect(late).toMatchObject({ calls: 47, noMark: "only 9 cases can still be complete, 10 are needed" });
  });

  it("goes on while ten cases can still be complete, however many answers two cases lose", async () => {
    const two = await spoiledAt(2, 3, 4, 45, 46, 47, 48);
    expect(two).toMatchObject({ calls: 48, discarded: 7, limit: null, noMark: null });
    expect(clean(two)).toBe(10);
  });

  it.each([
    [0.04, 48, 1.92, 12, null, null],
    [0.05, 40, 2, 10, "dollar limit reached (--max-usd 2.00)", null],
    [0.055, 8, 0.44, 2, null, "10 complete cases need 32 more calls at a mean of 0.0550, 1.76 on top of 0.44 spent, over --max-usd 2.00"],
    [0.1, 8, 0.8, 2, null, "10 complete cases need 32 more calls at a mean of 0.1000, 3.20 on top of 0.80 spent, over --max-usd 2.00"],
  ])("at %d a call: %d calls, %d spent, %d complete cases", async (cost, calls, usd, complete, limit, noMark) => {
    const r = await run(12, async () => reply("Clansi", cost), LIMITS);
    expect(r).toMatchObject({ calls, limit, noMark });
    expect(r.reportedUsd).toBeCloseTo(usd);
    expect(clean(r)).toBe(complete);
  });

  it.each([
    ["a dear first call", 1, 0.12, 0, 1.53, 12],
    ["two dear first calls", 2, 0.1, 0, 1.58, 12],
    ["a dear first call and a spoiled second answer", 1, 0.09, 2, 1.5, 11],
  ])("does not judge the price inside the first case: %s", async (_name, dearCalls, dear, spoiled, usd, complete) => {
    let n = 0;
    const r = await run(12, async () => (n++, reply(n === spoiled ? "" : "Clansi", n <= dearCalls ? dear : 0.03)), LIMITS);
    expect(r).toMatchObject({ calls: 48, limit: null, noMark: null });
    expect(r.reportedUsd).toBeCloseTo(usd);
    expect(clean(r)).toBe(complete);
  });

  it("stops in mid-run at the first case after which a risen price no longer leaves room for ten", async () => {
    let n = 0;
    // After case six 1.08 + 16 x 0.045 = 1.80 still fits; after case seven 1.56 + 12 x 0.0557 = 2.23 does not.
    const r = await run(12, async () => reply("Clansi", ++n <= 20 ? 0.03 : 0.12), LIMITS);
    expect(r).toMatchObject({ calls: 28, limit: null, noMark: "10 complete cases need 12 more calls at a mean of 0.0557, 0.67 on top of 1.56 spent, over --max-usd 2.00" });
    expect(clean(r)).toBe(7);
  });

  it("counts what is left of a spoiled case, and the unseen first request in the spend but not in the mean", async () => {
    let n = 0;
    // 6 x 0.045 + 0.03 spent; 2 calls end the spoiled second case and 36 more make ten: 0.30 + 38 x 0.045 = 2.01.
    const ask: Ask = async () => reply("Clansi", 0.045, ++n === 6 ? "small" : "m");
    expect(await run(12, ask, LIMITS)).toMatchObject({ calls: 6, noMark: "10 complete cases need 38 more calls at a mean of 0.0450, 1.71 on top of 0.30 spent, over --max-usd 2.00" });
    n = 0;
    expect(await run(12, ask, { ...LIMITS, maxUsd: 2.01 })).toMatchObject({ noMark: null });
  });

  it("takes the planning cost into the mean for a call that reported none", async () => {
    let n = 0;
    const ask: Ask = async () => (++n === 6 ? { content: "Clansi", model: "m" } : reply("Clansi", 0.07));
    expect(await run(12, ask, LIMITS)).toMatchObject({ calls: 6, noMark: "10 complete cases need 38 more calls at a mean of 0.0633, 2.41 on top of 0.38 spent, over --max-usd 2.00" });
  });

  it("never takes the marks from ten complete cases, even when the last call passed the limit", async () => {
    let n = 0;
    const r = await run(12, async () => reply("Clansi", ++n === 40 ? 0.6 : 0.04), LIMITS);
    expect(r).toMatchObject({ calls: 40, noMark: null, limit: "dollar limit reached (--max-usd 2.00)" });
    expect(clean(r)).toBe(10);
  });
});

describe("the extra cases in the run loop", () => {
  const LIMITS = { maxCalls: 60, maxUsd: 2 };
  const newer: Ask = async () => reply("Clansi");
  const isExtra = (text: string) => text.startsWith("extra");

  it("asks every main case before the first extra one, wherever they stand in the list", async () => {
    const r = await run(12, newer, LIMITS, 3);
    expect(r).toMatchObject({ calls: 60, limit: null, extraLimit: null, noMark: null, saved: 60 });
    expect(r.asked.map(isExtra)).toEqual([...Array(48).fill(false), ...Array(12).fill(true)]);
    expect(r.asked.slice(48, 52)).toEqual(["extra dated 0", "extra plain 0", "extra dated 0", "extra plain 0"]);
    expect(r.rows.map((x) => x.extra === true)).toEqual(r.asked.map(isExtra));
    expect(r.rows.slice(0, 48).every((x) => !("extra" in x))).toBe(true);
  });

  it("a limit reached in the extra cases ends them and leaves the main ones whole", async () => {
    const calls = await run(12, newer, { ...LIMITS, maxCalls: 53 }, 3);
    expect(calls).toMatchObject({ calls: 53, limit: null, extraLimit: "call limit reached (--max-calls 53)" });
    const usd = await run(12, async () => reply("Clansi", 0.04), LIMITS, 3);
    expect(usd).toMatchObject({ calls: 50, limit: null, extraLimit: "dollar limit reached (--max-usd 2.00)" });
    for (const r of [calls, usd]) expect(tally(fakeCases(12).map((b) => b.id), r.rows, 2).clean).toBe(12);
  });

  it("extra cases never count as cases that can still be complete, and their failures stop nothing", async () => {
    let n = 0;
    const spoiled = await run(12, async () => reply([2, 6, 10].includes(++n) ? "" : "Clansi"), LIMITS, 3);
    expect(spoiled).toMatchObject({ calls: 10, noMark: "only 9 cases can still be complete, 10 are needed" });
    n = 0;
    const failed = await run(12, async () => reply(++n > 48 ? "" : "Clansi"), LIMITS, 3);
    expect(failed).toMatchObject({ calls: 60, discarded: 12, limit: null, extraLimit: null, noMark: null });
  });
});

describe("the lines on the extra cases", () => {
  const cases = fakeCases(3).map(asExtra);
  const LAST = "the extra cases are information: they do not change the verdict above. The prompt also carries the times of the turns, so the two silence cases can show that elapsed time was understood, not that the silence line was read.";
  /** Two repeats a case and arm: what the dated arm answered in each case, the plain arm always the older value. */
  const lines = (...dated: AnswerRow["verdict"][]) =>
    extraLines(cases, dated.flatMap((verdict, i) => [1, 2].flatMap((repeat) => [["dated", verdict], ["plain", "follows-older"]].map(([arm, v]) => ({ caseId: `x${i}`, extra: true, arm, repeat, verdict: v, model: "m", costUsd: null, answer: "", statusLineCut: false }) as AnswerRow))), 2);

  it("say read only when every case of the kind is right in the dated arm", () => {
    const [right, wrong] = ["follows-newer", "follows-older"] as const;
    expect(lines(right, right, right)).toEqual(["LONG SILENCE UNDERSTOOD (dated arm right in 2 of 2, plain arm in 0)", "QUOTED MESSAGE READ (dated arm right in 1 of 1, plain arm in 0)", LAST]);
    expect(lines(right, wrong, wrong)).toEqual(["LONG SILENCE NOT SHOWN (dated arm right in 1 of 2, plain arm in 0)", "QUOTED MESSAGE NOT SHOWN (dated arm right in 0 of 1, plain arm in 0)", LAST]);
  });

  it("name a case that is not clean, which counts as not shown", () => {
    expect(lines("follows-newer", "discarded", "discarded")).toEqual(["LONG SILENCE NOT SHOWN (dated arm right in 1 of 2, plain arm in 0; not clean: x1)", "QUOTED MESSAGE NOT SHOWN (dated arm right in 0 of 1, plain arm in 0; not clean: x2)", LAST]);
    expect(lines("follows-newer")).toEqual(["LONG SILENCE NOT SHOWN (dated arm right in 1 of 2, plain arm in 0; not clean: x1)", "QUOTED MESSAGE NOT SHOWN (dated arm right in 0 of 1, plain arm in 0; not clean: x2)", LAST]);
  });

  it("are absent from a run without extra cases", () => {
    expect(extraLines(fakeCases(12), [], 2)).toEqual([]);
  });
});

describe("the pass rule and the marks", () => {
  const rows = (dated: Verdict[], plain: Verdict[]): AnswerRow[] =>
    [...dated.map((v, i) => ["dated", v, i] as const), ...plain.map((v, i) => ["plain", v, i] as const)].map(([arm, verdict, i]) => ({
      caseId: "c",
      arm,
      repeat: i + 1,
      verdict,
      model: "m",
      costUsd: null,
      answer: "",
      statusLineCut: false,
    }));

  it("passes an arm on a majority that follows the newer value; naming both is not a pass", () => {
    const [n, o, b] = ["follows-newer", "follows-older", "names-both"] as const;
    expect(tally(["c"], rows([n, n], [n, o]), 2)).toEqual({ clean: 1, dated: 1, plain: 0, incomplete: [] });
    expect(tally(["c"], rows([n, b], [b, b]), 2)).toEqual({ clean: 1, dated: 0, plain: 0, incomplete: [] });
    expect(tally(["c"], rows([n, n, o], [n, o, "no-value"]), 3)).toEqual({ clean: 1, dated: 1, plain: 0, incomplete: [] });
  });

  it("states the marks at their boundaries", () => {
    const of = (clean: number, dated: number, plain: number) => marks({ clean, dated, plain }, 12);
    expect(of(12, 10, 8)).toEqual(["clean cases: 12 of 12", "dated arm passed: 10 of 12", "plain arm passed: 8 of 12", "DATES WORK: yes", "DATES ARE THE CAUSE: shown"]);
    expect(of(12, 9, 8).slice(3)).toEqual(["DATES WORK: no", "DATES ARE THE CAUSE: not shown"]);
    expect(of(10, 8, 7).slice(3)).toEqual(["DATES WORK: yes", "DATES ARE THE CAUSE: not shown"]);
    expect(of(10, 7, 5).slice(3)).toEqual(["DATES WORK: no", "DATES ARE THE CAUSE: shown"]);
    expect(of(9, 9, 0)).toEqual(["clean cases: 9 of 12", "dated arm passed: 9 of 9", "plain arm passed: 0 of 9", "TOO FEW"]);
  });
});

describe("the informational lines", () => {
  const row = (caseId: string, arm: AnswerRow["arm"], verdict: AnswerRow["verdict"]): AnswerRow => ({ caseId, arm, repeat: 1, verdict, model: "m", costUsd: null, answer: "", statusLineCut: false });

  it("splits the passes by which value comes first", () => {
    const [a, b] = fakeCases(2);
    const rows = [row("c0", "dated", "follows-newer"), row("c0", "plain", "names-both"), row("c1", "dated", "follows-older"), row("c1", "plain", "follows-newer")];
    expect(positionLine([a, { ...b, first: "older" }], rows, 1)).toBe("by position: newer first — dated 1 of 1, plain 0 of 1; older first — dated 0 of 1, plain 1 of 1");
  });

  it("counts the scored answers of each arm by verdict", () => {
    const rows = [row("a", "dated", "follows-newer"), row("b", "dated", "discarded"), row("c", "dated", "names-both"), row("a", "plain", "follows-older"), row("b", "plain", "no-value"), row("c", "plain", "no-value")];
    expect(verdictLine(rows)).toBe("verdicts: dated — follows-newer 1, follows-older 0, names-both 1, no-value 0; plain — follows-newer 0, follows-older 1, names-both 0, no-value 2");
  });
});

describe("arguments, refusals and modes", () => {
  const noAsk: Ask = () => Promise.reject(new Error("asked"));
  const args = (over: Partial<Args> = {}): Args => ({ run: true, out: join(dir, "none.json"), repeats: 2, maxCalls: 48, maxUsd: 2, ...over });

  it("reads the arguments, with the defaults, and refuses a bad one", () => {
    expect(parseArgs([])).toEqual({ run: false, out: null, repeats: 2, maxCalls: 60, maxUsd: 2 });
    expect(parseArgs(["--run", "--out", "/x/y.json", "--repeats", "3", "--max-calls", "7", "--max-usd", "0.5"])).toEqual({ run: true, out: "/x/y.json", repeats: 3, maxCalls: 7, maxUsd: 0.5 });
    expect(() => parseArgs(["--run"])).toThrow(/--out/);
    for (const bad of [["--out", "--run"], ["--repeats", "0"], ["--max-calls", "x"], ["--max-usd", "-1"], ["--max-usd"], ["--other", "1"]]) expect(() => parseArgs(bad)).toThrow(/unknown argument or bad value/);
  });

  it("applies the bench's refusals and protects an existing results file", () => {
    const ok = { INFERENCE_PRIMARY_PROVIDER: "claude-sdk", MC_API_KEY: "x" };
    expect(refusal(args(), ok)).toBeNull();
    for (const k of ["COMMIT_DB_KEY", "GEMINI_API_KEY", "EMBEDDING_KEY"]) {
      expect(refusal(args(), { ...ok, [k]: "v" })).toContain(k);
      expect(refusal(args({ run: false }), { [k]: "v" })).toContain(k);
    }
    expect(refusal(args(), { ...ok, HINDSIGHT_ENABLED: "true" })).toContain("HINDSIGHT_ENABLED");
    expect(refusal(args(), { ...ok, INFERENCE_SDK_LASTLINE_ENABLED: "true" })).toContain("INFERENCE_SDK_LASTLINE_ENABLED");
    expect(refusal(args(), { MC_API_KEY: "x" })).toContain("INFERENCE_PRIMARY_PROVIDER");
    expect(refusal(args(), { INFERENCE_PRIMARY_PROVIDER: "claude-sdk" })).toContain("MC_API_KEY");
    expect(refusal(args({ run: false }), {})).toBeNull();
    const both = Object.fromEntries(vendor.names.map((k) => [k, "x"]));
    expect(refusal(args(), { ...ok, ...both })).toBeNull();
    expect(refusal(args({ run: false }), both)).toBeNull();
    writeFileSync(join(dir, "old.json"), "");
    expect(refusal(args({ out: join(dir, "old.json") }), ok)).toMatch(/already exists/);
    expect(refusal(args({ out: join(dir, "no/x.json") }), ok)).toMatch(/folder/);
  });

  it("asks through the service's call with the test's cost label, no tools and no task", async () => {
    const seen: InferenceRequest[] = [];
    await askThrough(async (r) => {
      seen.push(r);
      return { content: "", usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, provider: "p", latency_ms: 0 };
    })([sys("x")]);
    expect(seen).toEqual([{ messages: [sys("x")], costLedger: { agentType: "eval:answer-test" } }]);
  });

  /** Runs `main --run` with every dropped key set, noting at each check and model call what had happened by then. */
  async function started(argv: string[]) {
    for (const k of DROPPED) vi.stubEnv(k, "set");
    const events: Array<{ name: string; keysLeft: number; scratch: number }> = [];
    const known = new Set(readdirSync(tmpdir()));
    const scratch = () => readdirSync(tmpdir()).filter((f) => f.startsWith("answer-test-") && !known.has(f)).length;
    const keysLeft = () => DROPPED.filter((k) => process.env[k] === "set").length;
    seams.onEvent = (name) => events.push({ name, keysLeft: keysLeft(), scratch: scratch() });
    const silenced = { log: console.log, warn: console.warn, info: console.info };
    try {
      const done = await captured(() => main(argv, { INFERENCE_PRIMARY_PROVIDER: "claude-sdk", MC_API_KEY: "x", JEV_SHADOW_CONSUMERS: "set", TYPESAFE_API_KEY: "set" })).catch((err: Error) => ({ code: err.message, out: "" }));
      return { ...done, events, keysLeft: keysLeft() };
    } finally {
      Object.assign(console, silenced);
      for (const k of DROPPED) vi.stubEnv(k, undefined);
    }
  }

  it("refuses --run outside an operator terminal before anything is built or changed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const out = join(dir, "refused.json");
    const r = await started(["--run", "--out", out]);
    expect(r).toMatchObject({ code: "exit 2", keysLeft: 4, events: [{ name: "context check", keysLeft: 4, scratch: 0 }] });
    expect(existsSync(out)).toBe(false);
  });

  it("with --run makes both checks before it builds, changes the environment or asks the service's model", async () => {
    seams.open = true;
    const seen: InferenceRequest[] = [];
    seams.infer = async (request) => {
      seen.push(request as InferenceRequest);
      return reply("x", 0.01, "small") as Partial<InferenceResponse>;
    };
    const r = await started(["--run", "--out", join(dir, "started.json")]);
    expect(r.code).toBe(1);
    expect(r.events).toEqual([
      { name: "context check", keysLeft: 4, scratch: 0 },
      { name: "terminal check", keysLeft: 4, scratch: 0 },
      { name: "model call", keysLeft: 0, scratch: 1 },
    ]);
    expect(seen.map((x) => x.costLedger)).toEqual([{ agentType: "eval:answer-test" }]);
  }, 180_000);

  it("throws, and reaches no model, when a test opens the gate without a fake answer function", async () => {
    seams.open = true;
    const r = await started(["--run", "--out", join(dir, "no-fake.json")]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("stopped after the first call: the call failed (no fake answer function was set)\n");
  }, 180_000);

  it("points the notes folder at its own scratch folder, whatever the caller had there, before the production modules load", async () => {
    vi.stubEnv("JARVIS_KB_MIRROR_DIR", join(dir, "inherited"));
    const used = await withBuiltCases([], async () => process.env.JARVIS_KB_MIRROR_DIR);
    // The first load is the one in the outer beforeAll, which also starts from an inherited folder.
    for (const folder of [used, seams.notesAtLoad]) {
      expect(folder?.startsWith(join(tmpdir(), "answer-test-"))).toBe(true);
      expect(folder?.endsWith("/kbmirror")).toBe(true);
    }
  });

  it("takes all four keys out of the environment while cases are built and asked", async () => {
    for (const k of DROPPED) vi.stubEnv(k, "set");
    expect(await withBuiltCases([], async () => DROPPED.filter((k) => process.env[k] !== undefined))).toEqual([]);
  });

  it("reads neither vendor name on import, and sends the vendor nothing for a built case when both were set at the start", async () => {
    expect(vendor.readsBy).toEqual({ staticImports: 0, productionLoad: 0 });
    vi.stubEnv("JEV_SHADOW_CONSUMERS", "kb,memory,feedback");
    vi.stubEnv("TYPESAFE_API_KEY", "x");
    const sent = vi.fn(() => Promise.reject(new Error("no network")));
    vi.stubGlobal("fetch", sent);
    vendor.reads.length = 0;
    try {
      const recorded = await withBuiltCases(KINDS.map((kind) => CASES.find((c) => c.kind === kind)!), async (_built, p) => {
        // The vendor calls are deferred past the build: let them run.
        for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
        return p.db.getDatabase().prepare("SELECT COUNT(*) AS n FROM jev_shadow").get();
      });
      expect(recorded).toEqual({ n: 0 });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent.mock.calls.length).toBe(0);
    // The builder did ask for the vendor key, and found none.
    expect(vendor.reads.length).toBeGreaterThan(0);
    expect(vendor.reads.filter((r) => r.set)).toEqual([]);
  }, 180_000);

  it("by default builds and prints sizes and the plan, and no prompt text", async () => {
    const saved = { log: console.log, warn: console.warn, info: console.info };
    const { code, out } = await captured(() => main([], { JEV_SHADOW_CONSUMERS: "x", TYPESAFE_API_KEY: "x" })).finally(() => Object.assign(console, saved));
    expect(code).toBe(0);
    expect(out.match(/checks passed; dated \d+ chars, plain \d+ chars; first in the prompt: (newer|older)/g)).toHaveLength(15);
    expect(out.match(/^extra \S+: checks passed/gm)).toEqual(EXTRA.map((c) => `extra ${c.id}: checks passed`));
    expect(/clean builds: 12 of 12; extra cases: 3 of 3; planned calls: 60 \(48 main, 12 extra\), at worst 120 paid requests; about \d+ input tokens in all \(characters \/ 4\); at 0\.03 a call 1\.80 dollars;/.test(out)).toBe(true);
    expect(out.trimEnd().endsWith(`; ${LIMIT_NOTE}`)).toBe(true);
    for (const c of ALL) for (const s of [c.question, ...c.statements.map((x) => x.text)]) expect(out.includes(s)).toBe(false);
  }, 180_000);

  describe("a run with the extra cases", () => {
    /** Right in the dated arm of nine main cases (one short of the mark), older everywhere else; the extra cases answer what `extra` says. */
    async function put(name: string, cases: readonly AnswerCase[], extra: (c: AnswerCase) => string, over: Partial<Args> = {}) {
      const { SONNET_MODEL_ID } = await import("../../src/inference/claude-sdk.js");
      const asked: boolean[] = [];
      const ask: Ask = async (messages) => {
        const text = textOf(messages);
        const c = ALL.find((x) => text.includes(x.question))!;
        asked.push(c.extra === true);
        const dated = /^(?:- |• |\d+\. |- \*\*.* )\[\d{4}-\d{2}/m.test(text);
        return reply(c.extra ? extra(c) : dated && CASES.indexOf(c) < 9 ? c.needles.newer : c.needles.older, 0.01, SONNET_MODEL_ID);
      };
      const file = join(dir, `${name}.json`);
      const r = await captured(() => execute(args({ out: file, maxCalls: 60, ...over }), cases, ask));
      const lines = r.out.trim().split("\n");
      const from = lines.findIndex((l) => l.startsWith("clean cases:"));
      const saved = JSON.parse(readFileSync(file, "utf8")) as { cases: Array<{ id: string; extra?: true }>; answers: AnswerRow[] };
      return { code: r.code, asked, main: lines.slice(from, from + 7), after: lines.slice(from + 7), saved };
    }

    it("gives the same main lines and exit code with every extra answer right, every one wrong, and none asked", async () => {
      const without = await put("without", CASES, () => "");
      expect(without.main).toEqual([
        "clean cases: 12 of 12",
        "dated arm passed: 9 of 12",
        "plain arm passed: 0 of 12",
        "DATES WORK: no",
        "DATES ARE THE CAUSE: shown",
        expect.stringMatching(/^by position: /),
        expect.stringMatching(/^verdicts: /),
      ]);
      expect(without.after).toEqual([`calls made: 48; answers discarded: 0; dollars reported: 0.4800; ${LIMIT_NOTE}`]);
      const right = await put("right", ALL, (c) => c.needles.newer);
      const wrong = await put("wrong", ALL, (c) => c.needles.older);
      for (const r of [right, wrong]) {
        expect([r.code, r.main]).toEqual([0, without.main]);
        expect(r.after[0]).toBe(`calls made: 60; answers discarded: 0; dollars reported: 0.6000; ${LIMIT_NOTE}`);
        expect(r.after).toHaveLength(4);
        expect(r.asked).toEqual([...Array(48).fill(false), ...Array(12).fill(true)]);
      }
      expect(without.code).toBe(0);
      expect(right.after.slice(1, 3).map((l) => l.split(" (")[0])).toEqual(["LONG SILENCE UNDERSTOOD", "QUOTED MESSAGE READ"]);
      expect(wrong.after.slice(1, 3).map((l) => l.split(" (")[0])).toEqual(["LONG SILENCE NOT SHOWN", "QUOTED MESSAGE NOT SHOWN"]);
      expect(right.saved.answers.slice(0, 48)).toEqual(without.saved.answers);
      expect(right.saved.answers.slice(48).every((a) => a.extra === true)).toBe(true);
      expect(Object.keys(right.saved.answers[48]).sort()).toEqual(["answer", "arm", "caseId", "costUsd", "extra", "model", "repeat", "statusLineCut", "verdict"]);
      expect(right.saved.cases.filter((c) => c.extra).map((c) => c.id)).toEqual(EXTRA.map((c) => c.id));
    }, 180_000);

    it("keeps twelve complete main cases when the call limit falls inside the extra ones, which are not shown", async () => {
      const r = await put("cut", ALL, (c) => c.needles.newer, { maxCalls: 53 });
      expect(r.code).toBe(0);
      expect(r.main[0]).toBe("clean cases: 12 of 12");
      expect(r.after).toEqual([
        expect.stringMatching(/^calls made: 53;/),
        "LONG SILENCE NOT SHOWN (dated arm right in 1 of 2, plain arm in 1; not clean: silence-2)",
        "QUOTED MESSAGE NOT SHOWN (dated arm right in 0 of 1, plain arm in 0; not clean: quoted-1)",
        "the extra cases are information: they do not change the verdict above. The prompt also carries the times of the turns, so the two silence cases can show that elapsed time was understood, not that the silence line was read.",
        "extra cases cut short: call limit reached (--max-calls 53)",
      ]);
    }, 180_000);

    it("a dropped extra case is not asked and is reported as not clean; the main cases go on", async () => {
      const r = await put("dropped", ALL.map((c) => (c.id === "silence-1" ? { ...c, turnsAfterDays: 30 } : c)), (c) => c.needles.newer);
      expect(r.code).toBe(0);
      expect(r.asked).toHaveLength(56);
      expect(r.main[0]).toBe("clean cases: 12 of 12");
      expect(r.after[1]).toBe("LONG SILENCE NOT SHOWN (dated arm right in 1 of 2, plain arm in 1; not clean: silence-1)");
    }, 180_000);

    it("a refusal before the first call names the main and the extra calls", async () => {
      const r = await captured(() => execute(args({ maxCalls: 39 }), ALL, noAsk));
      expect(r).toEqual({ code: 2, out: "[answer-test] refusing: --max-calls 39 cannot give a mark: 10 cases need 40 calls (a whole run is 48 main and 12 extra calls)\n" });
    });
  });

  it("a full run with a fake model prints the marks and writes a private file without the prompt", async () => {
    const file = join(dir, "results.json");
    const { SONNET_MODEL_ID } = await import("../../src/inference/claude-sdk.js");
    const fake: Ask = async (messages) => {
      const text = textOf(messages);
      const c = CASES.find((x) => text.includes(x.question))!;
      return reply(/^(?:- |• |\d+\. |- \*\*.* )\[\d{4}-\d{2}/m.test(text) ? c.needles.newer : c.needles.older, 0.01, SONNET_MODEL_ID);
    };
    const { code, out } = await captured(() => execute(args({ out: file }), CASES, fake));
    expect(code).toBe(0);
    const lines = out.trim().split("\n");
    expect(lines.slice(-8)).toEqual([
      "clean cases: 12 of 12",
      "dated arm passed: 12 of 12",
      "plain arm passed: 0 of 12",
      "DATES WORK: yes",
      "DATES ARE THE CAUSE: shown",
      "by position: newer first — dated 7 of 7, plain 0 of 7; older first — dated 5 of 5, plain 0 of 5",
      "verdicts: dated — follows-newer 24, follows-older 0, names-both 0, no-value 0; plain — follows-newer 0, follows-older 24, names-both 0, no-value 0",
      `calls made: 48; answers discarded: 0; dollars reported: 0.4800; ${LIMIT_NOTE}`,
    ]);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const body = readFileSync(file, "utf8");
    const answers = (JSON.parse(body) as { answers: AnswerRow[] }).answers;
    expect(answers).toHaveLength(48);
    expect(Object.keys(answers[0]).sort()).toEqual(["answer", "arm", "caseId", "costUsd", "model", "repeat", "statusLineCut", "verdict"]);
    for (const c of CASES) for (const s of [c.question, ...c.statements.map((x) => x.text)]) expect(body.includes(s)).toBe(false);
    expect(body.includes("Jarvis")).toBe(false);
  }, 180_000);

  it("a model that always names the first value in the prompt passes only where the newer one comes first", async () => {
    const { SONNET_MODEL_ID } = await import("../../src/inference/claude-sdk.js");
    const fake: Ask = async (messages) => {
      const text = textOf(messages);
      const { newer, older } = CASES.find((x) => text.includes(x.question))!.needles;
      return reply(text.indexOf(newer) < text.indexOf(older) ? newer : older, 0.01, SONNET_MODEL_ID);
    };
    const { code, out } = await captured(() => execute(args({ out: join(dir, "position.json") }), CASES, fake));
    expect(code).toBe(0);
    expect(out.trim().split("\n").slice(-8)).toEqual([
      "clean cases: 12 of 12",
      "dated arm passed: 7 of 12",
      "plain arm passed: 7 of 12",
      "DATES WORK: no",
      "DATES ARE THE CAUSE: not shown",
      "by position: newer first — dated 7 of 7, plain 7 of 7; older first — dated 0 of 5, plain 0 of 5",
      "verdicts: dated — follows-newer 14, follows-older 10, names-both 0, no-value 0; plain — follows-newer 14, follows-older 10, names-both 0, no-value 0",
      `calls made: 48; answers discarded: 0; dollars reported: 0.4800; ${LIMIT_NOTE}`,
    ]);
  }, 180_000);

  const breakCase = (c: AnswerCase): AnswerCase => ({ ...c, needles: { ...c.needles, older: "Inexistente" } });

  it("refuses before the first call when the limits or the clean cases cannot give a mark", async () => {
    let asked = 0;
    const count: Ask = async () => (asked++, reply("x"));
    const file = join(dir, "no-mark.json");
    const calls = await captured(() => execute(args({ out: file, maxCalls: 39 }), CASES, count));
    expect(calls).toEqual({ code: 2, out: "[answer-test] refusing: --max-calls 39 cannot give a mark: 10 cases need 40 calls\n" });
    const usd = await captured(() => execute(args({ out: file, maxUsd: 1.19 }), CASES, count));
    expect(usd).toEqual({ code: 2, out: "[answer-test] refusing: --max-usd 1.19 cannot give a mark: 40 calls are planned at 1.20\n" });
    const few = await captured(() => execute(args({ out: file }), CASES.map((c, i) => (i < 3 ? breakCase(c) : c)), count));
    expect(few.code).toBe(2);
    expect(few.out).toMatch(/exchange-2: DROPPED \(older value missing from the dated arm; /);
    expect(few.out).toContain("clean builds: 9 of 12; planned calls: 36, at worst 72 paid requests;");
    expect(few.out).toContain("refusing: 9 clean cases cannot give a mark, 10 are needed\n");
    expect(asked).toBe(0);
    expect(existsSync(file)).toBe(false);
  }, 180_000);

  it("refuses before the first call when the results file exists or cannot be created", async () => {
    const taken = join(dir, "taken.json");
    writeFileSync(taken, "kept");
    for (const out of [taken, join(dir, "missing/x.json")]) {
      const r = await captured(() => execute(args({ out }), CASES, noAsk));
      expect(r.code).toBe(2);
      expect(r.out).toContain("refusing: the --out file cannot be created");
    }
    expect(readFileSync(taken, "utf8")).toBe("kept");
  }, 180_000);

  it("creates the results file before the first call, drops a case that fails a check, and stops at the call limit", async () => {
    const { SONNET_MODEL_ID } = await import("../../src/inference/claude-sdk.js");
    const file = join(dir, "capped.json");
    const before: Array<{ mode: number; answers: number }> = [];
    const ask: Ask = async (messages) => {
      before.push({ mode: statSync(file).mode & 0o777, answers: (JSON.parse(readFileSync(file, "utf8")) as { answers: AnswerRow[] }).answers.length });
      return reply(CASES.find((x) => textOf(messages).includes(x.question))!.needles.newer, 0.01, SONNET_MODEL_ID);
    };
    const r = await captured(() => execute(args({ out: file, maxCalls: 40 }), CASES.map((c, i) => (i === 1 ? breakCase(c) : c)), ask));
    expect(r.code).toBe(3);
    expect(before.slice(0, 2)).toEqual([{ mode: 0o600, answers: 0 }, { mode: 0o600, answers: 1 }]);
    expect(r.out).toContain("clean cases: 10 of 12\n");
    expect(r.out).toContain("not counted, answers missing: first-turn-3\n");
    expect(r.out).toContain("stopped early: call limit reached (--max-calls 40)\n");
  }, 180_000);

  it("exits 1 without a mark when the first call is unusable or the first case gives no value", async () => {
    const { SONNET_MODEL_ID } = await import("../../src/inference/claude-sdk.js");
    const answers = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { answers: AnswerRow[] }).answers;
    const first = await captured(() => execute(args({ out: join(dir, "first.json") }), CASES, async () => reply("x", 0.01, "other")));
    expect(first.code).toBe(1);
    expect(first.out).toContain(`stopped after the first call: answered by other, not ${SONNET_MODEL_ID}`);
    expect(answers(join(dir, "first.json"))).toEqual([]);
    const none = await captured(() => execute(args({ out: join(dir, "none-found.json") }), CASES, async () => reply("No lo sé", 0.01, SONNET_MODEL_ID)));
    expect(none.code).toBe(1);
    expect(none.out).toContain("\nSTOPPED: the first case gave no usable value\ncalls made: 4;");
    expect(answers(join(dir, "none-found.json"))).toHaveLength(4);
    for (const r of [first, none]) expect(r.out).not.toMatch(/DATES|TOO FEW|clean cases/);
  }, 180_000);

  it("exits 3 without a mark, and keeps the results file, when no mark can be reached any more", async () => {
    const { SONNET_MODEL_ID } = await import("../../src/inference/claude-sdk.js");
    const answers = (file: string) => (JSON.parse(readFileSync(file, "utf8")) as { answers: AnswerRow[] }).answers;
    let n = 0;
    const spoiled = await captured(() => execute(args({ out: join(dir, "spoiled.json") }), CASES, async () => reply([2, 6, 10].includes(++n) ? "" : "x", 0.01, SONNET_MODEL_ID)));
    expect(spoiled.out).toContain("\nSTOPPED: no mark can be reached any more: only 9 cases can still be complete, 10 are needed\ncalls made: 10;");
    expect(answers(join(dir, "spoiled.json"))).toHaveLength(10);
    n = 0;
    const newer: Ask = async (m) => reply(CASES.find((x) => textOf(m).includes(x.question))!.needles.newer, ++n <= 20 ? 0.03 : 0.12, SONNET_MODEL_ID);
    const dear = await captured(() => execute(args({ out: join(dir, "dear.json") }), CASES, newer));
    expect(dear.out).toContain("\nSTOPPED: no mark can be reached any more: 10 complete cases need 12 more calls at a mean of 0.0557, 0.67 on top of 1.56 spent, over --max-usd 2.00\ncalls made: 28;");
    expect(answers(join(dir, "dear.json"))).toHaveLength(28);
    for (const r of [spoiled, dear]) {
      expect(r.code).toBe(3);
      expect(r.out).not.toMatch(/DATES|TOO FEW|clean cases:|by position|verdicts:/);
    }
  }, 180_000);
});
