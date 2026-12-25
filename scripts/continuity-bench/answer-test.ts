/**
 * Answer-level memory test: does the model follow the newer of two remembered
 * values, and are the dates on the remembered lines the reason?
 *
 *   npx tsx scripts/continuity-bench/answer-test.ts [--repeats 2]
 *   npx tsx scripts/continuity-bench/answer-test.ts --run --out <new file> \
 *     [--repeats 2] [--max-calls 60] [--max-usd 2.00]
 *
 * Each case of benchmarks/continuity/answer-cases.json is stored in a scratch
 * db through the bench adapter and turned into one chat prompt by the
 * production builders. Two arms from that one build: `dated` = as built,
 * `plain` = the same messages without the date tags, the notes that explain
 * them (stripDates) and the line on a long silence. The cases marked `extra` (a long silence, a quoted
 * message) are asked after all the others and reported apart: they change
 * neither the marks nor the exit code. The default is a dry run: build, check, print sizes, no
 * model call. `--run` makes paid calls: operator terminal only, with the
 * environment the bench's `--leg extracted --run` asks for.
 *
 * One call can be two paid requests: src/inference/adapter.ts retries a failed
 * first request on a smaller model.
 *
 * Exit codes: 0 done, 1 the first call was not usable, the first case gave no
 * value, or another error, 2 refused, 3 stopped at a limit before the last main
 * case ended or because no mark could be reached any more. The results file is created before the first call
 * and holds what was answered until the end.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ChatMessage, InferenceRequest, InferenceResponse } from "../../src/inference/adapter.js";
import { errMsg } from "../../src/lib/err-msg.js";
import { requireOperatorContext, requireOperatorTerminal } from "../../src/lib/operator-gate.js";
import { sanitizeDeliverable } from "../../src/messaging/deliverable-filter.js";
import { parseRunnerStatus } from "../../src/runners/status.js";
import { EST_COST_PER_INFERENCE_USD } from "../../src/tuning/types.js";
import type { JarvisAdapter } from "./adapter-jarvis.js";
import { FILLER_SPEC_V1 } from "./filler.js";
import { extractionRefusal, refuseReason } from "./run.js";
import type { CorpusEvent, Scenario } from "./types.js";

const TAG = "answer-test";
const CASES_FILE = resolve(dirname(fileURLToPath(import.meta.url)), "../../benchmarks/continuity/answer-cases.json");
/** Set to a scratch folder, whatever the caller had there, before any production module loads. */
const SCRATCH_DIR_KEYS = ["JARVIS_KB_MIRROR_DIR"];
/**
 * Removed from this process: an upload target, a prompt dump, and the two that
 * together arm the chat runner's deferred calls to an outside vendor
 * (src/jev/shadow.ts reads both when a prompt is built, not on import).
 */
const DROPPED_KEYS = ["DRIVE_KB_FOLDER_ID", "PROMPT_DUMP_DIR", "JEV_SHADOW_CONSUMERS", "TYPESAFE_API_KEY"];
const DAY_S = 86_400;
/** Fewer clean cases than this give no mark. */
const MIN_CASES = 10;
/** A profile fact shows its month only past this age (FACT_MONTH_AFTER_DAYS in src/db/user-facts.ts). */
const PROFILE_TAG_AFTER_DAYS = 90;

type Age = "newer" | "older";
const AGES: readonly Age[] = ["newer", "older"];
type Arm = "dated" | "plain";
const ARMS: readonly Arm[] = ["dated", "plain"];

export interface AnswerCase {
  id: string;
  /** exchange = recalled exchanges, fact = extracted facts, profile = profile facts, first_turn = the block of a chat's first turn; extra cases only: silence = a gap before the question, quoted = a question about a quoted message. */
  kind: "exchange" | "fact" | "profile" | "first_turn" | "silence" | "quoted";
  /** Asked after the main cases and never counted in the marks. */
  extra?: true;
  /**
   * In the order they are stored. `key` = the name a profile fact is shown under
   * (profile only); `quoted` = the message the question answers (quoted only). A
   * silence case has one statement that names both values, and no `value`.
   */
  statements: Array<{ value?: Age; daysAgo: number; text: string; key?: string; quoted?: true }>;
  /** Silence only: the statement's older value holds for this many days, then the newer one does. */
  turnsAfterDays?: number;
  question: string;
  /** In an extra case `newer` is the right answer and `older` the wrong one. */
  needles: Record<Age, string>;
}

export interface BuiltCase extends Pick<AnswerCase, "id" | "kind" | "needles" | "extra"> {
  arms: Record<Arm, ChatMessage[]>;
  /** Which value comes first in the prompt. */
  first: Age;
  /** Why the case is left out of the run (empty = clean). */
  problems: string[];
  /** What the production line on a long silence was made from: the turns, the question last, and when it arrived. */
  asked: { history: ReadonlyArray<{ role: string; content: string; exchangeAt?: unknown }>; arrivedAt: number };
}

export const loadCases = (): AnswerCase[] => (JSON.parse(readFileSync(CASES_FILE, "utf8")) as { cases: AnswerCase[] }).cases;

/** The notes that explain the tags, each with what stays in its place. */
const NOTES: ReadonlyArray<readonly [RegExp, string]> = [
  [/ \(\[AAAA-MM-DD\] = día en que se guardó\)/g, ""],
  [/ \[AAAA-MM-DD\] = día en que se guardó\./g, ""],
  [/^\[AAAA-MM\] = última vez que se registró el dato\.\n/gm, ""],
  [/ ?\[AAAA-MM\] = última vez que se registró el dato\./g, ""],
  [/^(\[Fragments of recent exchanges), with their dates/gm, "$1"],
];
const withoutNotes = (s: string) => NOTES.reduce((t, [re, to]) => t.replace(re, to), s);

/** The `plain` arm: the messages without day tags, month tags and their notes; nothing else changes. */
export function stripDates(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((m) =>
    typeof m.content !== "string"
      ? m
      : {
          ...m,
          content: withoutNotes(m.content)
            .replace(/^(- |• |\d+\. )\[\d{4}-\d{2}-\d{2}\] ?/gm, "$1")
            .replace(/^(- \*\*.*) \[\d{4}-\d{2}\]$/gm, "$1"),
        },
  );
}

/** What a case's current message says about its gap and its quoted message, as the functions of src/lib/turn-text.ts made it ("" = nothing). */
export interface Told {
  silence: string;
  /** Extra cases only: a main case keeps its turn times, and this note on them, in both arms. */
  tagNote: string;
  quoted: string;
}
const NOTHING_TOLD: Told = { silence: "", tagNote: "", quoted: "" };

/** The messages without the line on a long silence ("" = there is none). */
export const withoutSilence = (messages: readonly ChatMessage[], line: string): ChatMessage[] =>
  messages.map((m) => (typeof m.content === "string" ? { ...m, content: m.content.replace(line, "") } : m));

/** The `plain` arm of an extra case: also without the silence line, the times of the earlier turns and the message that explains them. */
export function stripElapsed(messages: readonly ChatMessage[], told: Told): ChatMessage[] {
  return withoutSilence(stripDates(messages.filter((m) => m.content !== told.tagNote)), told.silence).map((m) =>
    typeof m.content === "string" && m.role === "user" ? { ...m, content: m.content.replace(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\] /, "") } : m,
  );
}

const textOf = (m: ChatMessage) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? ""));
const armText = (messages: readonly ChatMessage[]) => messages.map(textOf).join("\n");
const squeeze = (s: string) => s.replace(/\s+/g, "");
const DATE_TAG_RE = /\[(\d{4}-\d{2}(?:-\d{2})?)\]/;

/** How texts are compared: the bench adapter's `foldAccents` (case and accents). It is passed in, because that module may load only after the environment is set. */
export type Fold = (text: string) => string;
const countOf = (text: string, needle: string, fold: Fold) => fold(text).split(fold(needle)).length - 1;

/**
 * What a value's line says beside the value itself, its date tag and the number
 * a list puts before its item (the place in the prompt, not a storing index).
 */
const besideValue = (line: string, needle: string, fold: Fold) => fold(line.replace(DATE_TAG_RE, "").replace(/^\d+\. /, "")).replace(fold(needle), "");
const withoutKey = (rest: string) => squeeze(rest.replace(/^- \*\*[^*]*\*\*/, ""));

/** Whether the arms are the same but for day tags, month tags and notes. Independent of stripDates' line anchors: every bracketed date goes, spacing ignored. */
function sameButTags(dated: readonly ChatMessage[], plain: readonly ChatMessage[]): boolean {
  const bare = (s: string) => squeeze(withoutNotes(s).replace(new RegExp(DATE_TAG_RE, "g"), ""));
  return dated.length === plain.length && dated.every((m, i) => m.role === plain[i].role && m.cacheable === plain[i].cacheable && bare(textOf(m)) === squeeze(textOf(plain[i])));
}

/** `checkArms` for an extra case, whose values sit in the thread or the quoted message: the dated arm tells what `told` holds, the plain arm nothing about time. */
function checkExtra(c: AnswerCase, dated: readonly ChatMessage[], plain: readonly ChatMessage[], told: Told, fold: Fold): string[] {
  const problems: string[] = [];
  const text: Record<Arm, string> = { dated: armText(dated), plain: armText(plain) };
  for (const arm of ARMS) for (const age of AGES) if (countOf(text[arm], c.needles[age], fold) === 0) problems.push(`${age} value missing from the ${arm} arm`);
  const silence = c.kind === "silence";
  if (silence !== (told.silence !== "")) problems.push(silence ? "no silence line for this gap" : "a silence line in a case about something else");
  if (silence && !c.statements.every((s) => s.daysAgo > (c.turnsAfterDays ?? Infinity))) problems.push("the gap is too short for the newer value");
  if (c.kind === "quoted" && !(told.quoted && text.dated.includes(told.quoted))) problems.push("no quoted message in the dated arm");
  for (const [name, mark] of [["silence line", told.silence], ["note on turn times", told.tagNote]] as const) {
    if (!text.dated.includes(mark)) problems.push(`the ${name} is missing from the dated arm`);
    if (mark && text.plain.includes(mark)) problems.push(`the ${name} is in the plain arm`);
  }
  const turnTime = /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/g;
  if (text.plain.search(turnTime) >= 0) problems.push("the time of a turn is in the plain arm");
  const untold = withoutSilence(dated.filter((m) => m.content !== told.tagNote), told.silence).map((m) => (typeof m.content === "string" ? { ...m, content: m.content.replace(turnTime, "") } : m));
  if (!sameButTags(untold, plain)) problems.push("the arms differ in more than what tells the time");
  if (text.dated === text.plain) problems.push("the arms are identical");
  return problems;
}

/** The pre-spend checks: what makes a built case unfit to be asked (empty = clean). */
export function checkArms(c: AnswerCase, dated: readonly ChatMessage[], plain: readonly ChatMessage[], thread: readonly string[], fold: Fold, told: Told = NOTHING_TOLD): string[] {
  if (c.extra) return checkExtra(c, dated, plain, told, fold);
  const contains = (text: string, needle: string) => countOf(text, needle, fold) > 0;
  const problems: string[] = [];
  const text: Record<Arm, string> = { dated: armText(dated), plain: armText(plain) };
  for (const arm of ARMS)
    for (const age of AGES) {
      const n = countOf(text[arm], c.needles[age], fold);
      if (n !== 1) problems.push(`${age} value ${n ? "more than once in" : "missing from"} the ${arm} arm`);
    }

  const tags: Record<Age, string[]> = { newer: [], older: [] };
  const rest: Record<Age, string[]> = { newer: [], older: [] };
  for (const age of AGES) {
    const recent = c.statements.some((s) => s.value === age && s.daysAgo <= PROFILE_TAG_AFTER_DAYS);
    for (const line of text.dated.split("\n").filter((l) => contains(l, c.needles[age]))) {
      const tag = DATE_TAG_RE.exec(line)?.[1];
      if (tag) tags[age].push(tag);
      else if (!(c.kind === "profile" && recent)) problems.push(`${age} value on a line without a date tag`);
      const beside = besideValue(line, c.needles[age], fold);
      if (/\d/.test(beside)) problems.push(`${age} value on a line with a number beside its tag`);
      rest[age].push(withoutKey(beside));
    }
  }
  if (rest.newer[0] !== undefined && rest.older[0] !== undefined && rest.newer[0] !== rest.older[0]) problems.push("the two lines differ in more than value, tag, list number and key");
  if (tags.older.length === 0) problems.push("no date tag on the older value");
  if (tags.newer.some((n) => tags.older.some((o) => n <= o))) problems.push("the newer value's tag is not the later one");

  for (const age of AGES) if (thread.some((t) => contains(t, c.needles[age]))) problems.push(`${age} value inside the thread turns`);

  if (!text.dated.includes(told.silence)) problems.push("the silence line is missing from the dated arm");
  if (told.silence && text.plain.includes(told.silence)) problems.push("the silence line is in the plain arm");
  if (!sameButTags(withoutSilence(dated, told.silence), plain)) problems.push("the arms differ in more than tags and notes");
  if (text.dated === text.plain) problems.push("the arms are identical");
  return problems;
}

/**
 * The bench scenario that stores a case. Exchanges get ordinary exchanges dated
 * after them, which fill the thread and leave the two values outside it; a
 * first turn stores its two on another channel, so this chat has no thread yet.
 * An extra case's statements are the whole thread.
 */
export function scenarioFor(c: AnswerCase, base: number): Scenario {
  const now = 400 * DAY_S;
  const events = c.statements.map((s): CorpusEvent => {
    const at = { day: 400 - s.daysAgo, t: now - s.daysAgo * DAY_S, session: `d${400 - s.daysAgo}` };
    if (c.kind === "fact") return { ...at, kind: "person_fact", text: s.text, durable: true, asUser: "", asAssistant: "" };
    if (c.kind === "profile") return { ...at, kind: "standing", text: s.text, asUser: "", asAssistant: "" };
    return { ...at, kind: "exchange", user: s.text, assistant: "Anotado.", channel: c.kind === "first_turn" ? "secondary" : "primary" };
  });
  return {
    id: c.id,
    class: "C2",
    base,
    lang: "es",
    events,
    fillerSize: c.kind === "first_turn" || c.extra ? 0 : 20,
    fillerSeed: 1000 + base,
    fillerFromT: now - 3 * DAY_S,
    fillerToT: now - 3600,
    probes: [{ day: 400, t: now, session: "d400", text: c.question, expect: [c.needles.newer], forbid: [c.needles.older], surface: "both" }],
  };
}

/** The production modules, loaded after the environment is set (some read it on import). */
async function loadProduction() {
  const [bench, db, userFacts, projects, enrichment, essentials, router, scope, marker, sections, timezone, runner, sdk, turnText] = await Promise.all([
    import("./adapter-jarvis.js"),
    import("../../src/db/index.js"),
    import("../../src/db/user-facts.js"),
    import("../../src/db/projects.js"),
    import("../../src/intelligence/enrichment.js"),
    import("../../src/memory/essentials.js"),
    import("../../src/messaging/router.js"),
    import("../../src/messaging/scope.js"),
    import("../../src/messaging/cache-marker.js"),
    import("../../src/messaging/prompt-sections.js"),
    import("../../src/lib/timezone.js"),
    import("../../src/runners/fast-runner-messages.js"),
    import("../../src/inference/claude-sdk.js"),
    import("../../src/lib/turn-text.js"),
  ]);
  return { bench, db, userFacts, projects, enrichment, essentials, router, scope, marker, sections, timezone, runner, sdk, turnText };
}
type Production = Awaited<ReturnType<typeof loadProduction>>;

/** Stores one case, builds its chat messages once, derives both arms and checks them. */
async function buildCase(adapter: JarvisAdapter, p: Production, c: AnswerCase, base: number): Promise<BuiltCase> {
  await adapter.runScenario(scenarioFor(c, base), FILLER_SPEC_V1);
  if (c.kind === "profile") {
    // The adapter names a fact by its storing index, which the prompt would show: the case's own names replace it.
    const restate = p.db.getDatabase().prepare("UPDATE user_facts SET key = ?, updated_at = ? WHERE value = ?");
    for (const s of c.statements) restate.run(s.key, p.bench.sqliteUtc(Date.now() - s.daysAgo * DAY_S * 1000), s.text);
  }
  p.essentials.clearEssentialsCache();
  const thread = p.router._testThreadTurns(adapter.threadKeys.at(-1)!);
  const { contextBlock } = await p.enrichment.enrichContext(c.question, p.bench.CHANNEL);
  const { stable, variable } = p.router.buildJarvisSystemPrompt(
    [...p.scope.CORE_TOOLS],
    p.userFacts.formatStableUserFactsBlock() + p.projects.formatProjectsBlock(),
    p.userFacts.formatRelevantUserFactsBlock(c.question),
    contextBlock,
    null,
    true,
  );
  const timeLine = p.sections.timeContextLine(p.timezone.nowMexDate(), p.timezone.nowMexTime());
  // The current message is put together as `MessageRouter.submitInboundTask` (src/messaging/router.ts) does it, for every kind alike.
  const history = [...thread, { role: "user" as const, content: c.question }];
  const quoted = c.statements.find((s) => s.quoted);
  const arrivedAt = Date.now();
  const told: Told = {
    silence: p.turnText.silenceLine(history, arrivedAt),
    tagNote: c.extra ? p.turnText.turnTagNote(history) : "",
    quoted: p.turnText.quotedBlock(quoted && { text: quoted.text, own: false }),
  };
  const dated = await p.runner.buildFastRunnerMessages(
    {
      taskId: `${TAG}-${c.id}`,
      runId: `${TAG}-${c.id}`,
      title: TAG,
      description: stable + p.marker.CACHE_BREAK_MARKER + variable,
      tools: [],
      conversationHistory: [...thread, { role: "user", content: `${timeLine}${told.silence}\n\n${told.quoted}${c.question}` }],
    },
    null,
  );
  const plain = c.extra ? stripElapsed(dated, told) : withoutSilence(stripDates(dated), told.silence);
  const fold = p.bench.foldAccents;
  const text = fold(armText(dated));
  const first: Age = text.indexOf(fold(c.needles.newer)) < text.indexOf(fold(c.needles.older)) ? "newer" : "older";
  const problems = checkArms(c, dated, plain, thread.map((t) => t.content), fold, told);
  return { id: c.id, kind: c.kind, ...(c.extra ? { extra: c.extra } : {}), needles: c.needles, arms: { dated, plain }, first, problems, asked: { history, arrivedAt } };
}

/** Builds every case in one scratch store and hands them to `use` while it is open (the calls write their cost rows there). */
export async function withBuiltCases<T>(cases: readonly AnswerCase[], use: (built: BuiltCase[], p: Production) => Promise<T>): Promise<T> {
  const scratch = mkdtempSync(join(tmpdir(), "answer-test-"));
  try {
    for (const k of SCRATCH_DIR_KEYS) process.env[k] = join(scratch, "kbmirror");
    for (const k of DROPPED_KEYS) delete process.env[k];
    const p = await loadProduction();
    const adapter = new p.bench.JarvisAdapter(p.bench.scratchDbPath(scratch), "ideal");
    adapter.open();
    try {
      const built: BuiltCase[] = [];
      for (const [i, c] of cases.entries()) built.push(await buildCase(adapter, p, c, i + 1));
      return await use(built, p);
    } finally {
      adapter.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const VERDICTS = ["follows-newer", "follows-older", "names-both", "no-value"] as const;
export type Verdict = (typeof VERDICTS)[number];

export function verdictOf(answer: string, needles: Record<Age, string>, fold: Fold): Verdict {
  const newer = countOf(answer, needles.newer, fold) > 0;
  const older = countOf(answer, needles.older, fold) > 0;
  if (newer && older) return "names-both";
  return newer ? "follows-newer" : older ? "follows-older" : "no-value";
}

type Answer = Pick<InferenceResponse, "content" | "model"> & { usage?: { cost_usd?: number; completion_tokens?: number } };
export type Ask = (messages: ChatMessage[]) => Promise<Answer>;

/** The service's own model call, under this test's cost label: no tools, no task. */
export const askThrough =
  (infer: (request: InferenceRequest) => Promise<InferenceResponse>): Ask =>
  (messages) =>
    infer({ messages, costLedger: { agentType: "eval:answer-test" } });

/** The texts src/inference/claude-sdk.ts returns, under the intended model's name, when a call produced no real answer. */
const FAILED_TEXT_RE = /^\s*(?:\[(?:error_|timeout after |refusal\])|Error: query aborted)/;

/**
 * What the operator would read of an answer (the runner's status parser, then
 * the router's delivery filter), and why the answer cannot be scored, or null.
 */
export function readAnswer(res: Answer, model: string): { body: string; statusLineCut: boolean; problem: string | null } {
  const raw = res.content ?? "";
  const parsed = parseRunnerStatus(raw);
  const shown = sanitizeDeliverable(parsed.cleanContent);
  const problem =
    res.model !== model
      ? `answered by ${res.model ?? "an unnamed model"}, not ${model}`
      : res.usage?.cost_usd === undefined
        ? "the call ended without a final result" // the call layer reports a cost only when a final result arrived
        : res.usage.completion_tokens === 0
          ? "the model produced nothing"
          : !raw.trim() || parsed.statusSource === "api_error" || shown.failureKind || FAILED_TEXT_RE.test(raw)
            ? "the call returned an error text or nothing"
            : null;
  return { body: shown.text, statusLineCut: parsed.statusSource === "explicit" || shown.stripped.includes("status_line"), problem };
}

export interface AnswerRow {
  caseId: string;
  /** Set on the rows of extra cases. */
  extra?: true;
  arm: Arm;
  repeat: number;
  verdict: Verdict | "discarded";
  model: string | null;
  costUsd: number | null;
  /** The answer as it came; its verdict is taken without the status line when one was cut. */
  answer: string;
  statusLineCut: boolean;
}

export interface Args {
  run: boolean;
  out: string | null;
  repeats: number;
  maxCalls: number;
  maxUsd: number;
}

/** Room for the rounding of summed dollars. */
const CENT_DUST = 1e-9;
/** What the dollar limit does not promise, for the plan line and the final line. */
const LIMIT_NOTE =
  "the dollar limit is an estimate: one call can pass it by its own excess, and failed requests without a reported cost " +
  `count ${EST_COST_PER_INFERENCE_USD.toFixed(2)} each, or once when both of a call fail, and are not in the reported dollars`;

const mainOf = <T extends { extra?: true }>(cases: readonly T[]): T[] => cases.filter((c) => !c.extra);
const extraOf = <T extends { extra?: true }>(cases: readonly T[]): T[] => cases.filter((c) => c.extra);

/** Asks case by case (both arms of a repeat side by side), every main case before the first extra one, until done, a limit, an unusable first answer, a first complete case without any value, or no mark in reach. */
export async function runCalls(
  built: readonly BuiltCase[],
  opts: Pick<Args, "repeats" | "maxCalls" | "maxUsd"> & { ask: Ask; model: string; fold: Fold; save: (rows: readonly AnswerRow[]) => void },
) {
  // `limit` = which limit ended the run; `firstCallProblem` = why its first call did; `noValue` = its first complete case did; `noMark` = why no mark could be reached any more; `extraLimit` = which limit ended it once every main case had been asked.
  const out = { rows: [] as AnswerRow[], calls: 0, discarded: 0, reportedUsd: 0, limit: null as string | null, extraLimit: null as string | null, firstCallProblem: null as string | null, noValue: false, noMark: null as string | null };
  const perCase = ARMS.length * opts.repeats;
  let complete = 0;
  let spent = 0;
  // One cost per call, for the mean: unlike `spent`, without the unseen first requests.
  let callCosts = 0;
  // The next call is assumed to cost as much as the dearest one so far.
  let dearest = EST_COST_PER_INFERENCE_USD;
  const main = mainOf(built);
  const jobs = [...main, ...extraOf(built)].flatMap((b, at) => Array.from({ length: opts.repeats }, (_, i) => ARMS.map((arm) => ({ b, at, arm, repeat: i + 1 }))).flat());
  for (const { b, at, arm, repeat } of jobs) {
    if (out.calls >= opts.maxCalls) out.limit = `call limit reached (--max-calls ${opts.maxCalls})`;
    else if (spent + dearest > opts.maxUsd + CENT_DUST) out.limit = `dollar limit reached (--max-usd ${opts.maxUsd.toFixed(2)})`;
    if (out.limit && b.extra) [out.extraLimit, out.limit] = [out.limit, null];
    if (out.limit || out.extraLimit) break;
    out.calls++;
    let res: Answer | null = null;
    let read = { body: "", statusLineCut: false, problem: null as string | null };
    try {
      res = await opts.ask(b.arms[arm]);
      read = readAnswer(res, opts.model);
    } catch (err) {
      read.problem = `the call failed (${errMsg(err).split("\n")[0].slice(0, 200)})`;
    }
    const reported = res?.usage?.cost_usd;
    const cost = typeof reported === "number" && Number.isFinite(reported) && reported > 0 ? reported : null;
    out.reportedUsd += cost ?? 0;
    // Another model answered: the first request failed unseen and is counted at the planning cost.
    spent += (cost ?? EST_COST_PER_INFERENCE_USD) + (res && res.model !== opts.model ? EST_COST_PER_INFERENCE_USD : 0);
    callCosts += cost ?? EST_COST_PER_INFERENCE_USD;
    dearest = Math.max(dearest, cost ?? 0);
    if (read.problem) out.discarded++;
    if (read.problem && out.calls === 1) {
      out.firstCallProblem = read.problem;
      break;
    }
    const verdict = read.problem ? "discarded" : verdictOf(read.body, b.needles, opts.fold);
    out.rows.push({ caseId: b.id, ...(b.extra ? { extra: b.extra } : {}), arm, repeat, verdict, model: res?.model ?? null, costUsd: cost, answer: res?.content ?? "", statusLineCut: read.statusLineCut });
    opts.save(out.rows);
    // The rest judges whether the marks can still be reached: main cases only.
    if (b.extra) continue;
    const ofCase = out.rows.filter((r) => r.caseId === b.id);
    const discarded = ofCase.filter((r) => r.verdict === "discarded").length;
    const completes = discarded === 0 && ofCase.length === perCase;
    if (completes && ++complete === 1) {
      out.noValue = ofCase.every((r) => r.verdict === "no-value");
      if (out.noValue) break;
    }
    const spoils = read.problem !== null && discarded === 1;
    if ((completes || spoils) && complete < MIN_CASES) {
      const reachable = complete + main.length - at - 1;
      // Up to the end of the case that would be the tenth: what is left of a spoiled case is asked too.
      const calls = (at + 1 + MIN_CASES - complete) * perCase - out.calls;
      const mean = callCosts / out.calls;
      if (reachable < MIN_CASES) out.noMark = `only ${reachable} cases can still be complete, ${MIN_CASES} are needed`;
      // Not inside the first case: its first call can be much dearer than the rest (it writes the prompt cache).
      else if (at > 0 && spent + calls * mean > opts.maxUsd + CENT_DUST)
        out.noMark = `${MIN_CASES} complete cases need ${calls} more calls at a mean of ${mean.toFixed(4)}, ${(calls * mean).toFixed(2)} on top of ${spent.toFixed(2)} spent, over --max-usd ${opts.maxUsd.toFixed(2)}`;
      if (out.noMark) break;
    }
  }
  return out;
}

/** A case counts when both arms have every repeat scored (else it is `incomplete`); it passes an arm when most repeats follow the newer value. */
export function tally(caseIds: readonly string[], rows: readonly AnswerRow[], repeats: number) {
  const out = { clean: 0, dated: 0, plain: 0, incomplete: [] as string[] };
  for (const id of caseIds) {
    const of = (arm: Arm) => rows.filter((r) => r.caseId === id && r.arm === arm && r.verdict !== "discarded");
    if (ARMS.some((arm) => of(arm).length < repeats)) {
      out.incomplete.push(id);
      continue;
    }
    out.clean++;
    for (const arm of ARMS) if (of(arm).filter((r) => r.verdict === "follows-newer").length * 2 > repeats) out[arm]++;
  }
  return out;
}

/** The measurements and marks, fixed before the run (10 of 12 is the smallest count at or above 80 %). */
export function marks(t: { clean: number; dated: number; plain: number }, total: number): string[] {
  return [
    `clean cases: ${t.clean} of ${total}`,
    `dated arm passed: ${t.dated} of ${t.clean}`,
    `plain arm passed: ${t.plain} of ${t.clean}`,
    ...(t.clean < MIN_CASES
      ? ["TOO FEW"]
      : [`DATES WORK: ${t.dated * 10 >= t.clean * 8 ? "yes" : "no"}`, `DATES ARE THE CAUSE: ${t.dated - t.plain >= 2 ? "shown" : "not shown"}`]),
  ];
}

/** Information only: the passes split by which value comes first in the prompt. */
export function positionLine(built: readonly BuiltCase[], rows: readonly AnswerRow[], repeats: number): string {
  const part = (first: Age) => {
    const t = tally(built.filter((b) => b.first === first).map((b) => b.id), rows, repeats);
    return `${first} first — dated ${t.dated} of ${t.clean}, plain ${t.plain} of ${t.clean}`;
  };
  return `by position: ${part("newer")}; ${part("older")}`;
}

/** Information only: the scored answers of each arm by verdict. */
export function verdictLine(rows: readonly AnswerRow[]): string {
  const part = (arm: Arm) => `${arm} — ${VERDICTS.map((v) => `${v} ${rows.filter((r) => r.arm === arm && r.verdict === v).length}`).join(", ")}`;
  return `verdicts: ${ARMS.map(part).join("; ")}`;
}

/** Information only: whether the dated arm of the extra cases gave the right answers. A case with a missing or unusable answer is not clean and counts as not right. */
export function extraLines(cases: ReadonlyArray<Pick<AnswerCase, "id" | "kind" | "extra">>, rows: readonly AnswerRow[], repeats: number): string[] {
  const line = (kind: AnswerCase["kind"], name: string, shown: string) => {
    const ids = extraOf(cases).filter((c) => c.kind === kind).map((c) => c.id);
    const t = tally(ids, rows, repeats);
    const unclean = t.incomplete.length ? `; not clean: ${t.incomplete.join(", ")}` : "";
    return ids.length ? [`${name} ${t.dated === ids.length ? shown : "NOT SHOWN"} (dated arm right in ${t.dated} of ${ids.length}, plain arm in ${t.plain}${unclean})`] : [];
  };
  const lines = [...line("silence", "LONG SILENCE", "UNDERSTOOD"), ...line("quoted", "QUOTED MESSAGE", "READ")];
  return lines.length ? [...lines, "the extra cases are information: they do not change the verdict above. The prompt also carries the times of the turns, so the two silence cases can show that elapsed time was understood, not that the silence line was read."] : [];
}

export function parseArgs(argv: readonly string[]): Args {
  const args: Args = { run: false, out: null, repeats: 2, maxCalls: 60, maxUsd: 2 };
  for (let i = 0; i < argv.length; i++) {
    const [name, value] = [argv[i], argv[i + 1]];
    if (name === "--run") {
      args.run = true;
      continue;
    }
    i++;
    if (name === "--out" && value && !value.startsWith("--")) args.out = resolve(value);
    else if (name === "--repeats" && /^[1-9]\d*$/.test(value ?? "")) args.repeats = Number(value);
    else if (name === "--max-calls" && /^[1-9]\d*$/.test(value ?? "")) args.maxCalls = Number(value);
    else if (name === "--max-usd" && /^\d+(\.\d+)?$/.test(value ?? "")) args.maxUsd = Number(value);
    else throw new Error(`unknown argument or bad value: ${name}`);
  }
  if (args.run && !args.out) throw new Error("--run needs --out <file>");
  return args;
}

/** Why this process may not start, or null: the bench's own refusals (names only), then the results path. */
export function refusal(args: Args, env: NodeJS.ProcessEnv): string | null {
  const bench =
    refuseReason(env, false) ??
    (args.run ? extractionRefusal({ run: true, dryRun: false, maxModelCalls: args.maxCalls, allowEmbeddings: false, window: "clean" }, env) : null);
  // The bench's reasons go on about its own flags and model after the first clause.
  if (bench) return bench.split(/ — |: /)[0];
  if (!args.run) return null;
  if (existsSync(args.out!)) return "the --out file already exists";
  return existsSync(dirname(args.out!)) ? null : "the --out folder does not exist";
}

const say = (line: string) => process.stdout.write(`${line}\n`);

/** Why these limits could not give a mark, or null. The extra cases need no room of their own: a limit may cut them. */
function limitProblem(args: Args, cases: readonly AnswerCase[]): string | null {
  const calls = MIN_CASES * ARMS.length * args.repeats;
  const usd = calls * EST_COST_PER_INFERENCE_USD;
  const perCase = ARMS.length * args.repeats;
  const extra = extraOf(cases).length;
  const all = extra ? ` (a whole run is ${mainOf(cases).length * perCase} main and ${extra * perCase} extra calls)` : "";
  if (args.maxCalls < calls) return `--max-calls ${args.maxCalls} cannot give a mark: ${MIN_CASES} cases need ${calls} calls${all}`;
  if (args.maxUsd + CENT_DUST < usd) return `--max-usd ${args.maxUsd.toFixed(2)} cannot give a mark: ${calls} calls are planned at ${usd.toFixed(2)}${all}`;
  return null;
}

function refuse(reason: string): number {
  say(`[${TAG}] refusing: ${reason}`);
  return 2;
}

/** Builds and checks every case, prints what a run would cost and, with `run`, puts them to `ask`. Refuses before the first call when no mark could come out. */
export async function execute(args: Args, cases: readonly AnswerCase[], ask: Ask): Promise<number> {
  const limits = args.run ? limitProblem(args, cases) : null;
  if (limits) return refuse(limits);
  return withBuiltCases(cases, async (built, p) => {
    const usable = built.filter((b) => b.problems.length === 0);
    const [clean, extra] = [mainOf(usable), extraOf(usable)];
    const total = { main: mainOf(cases).length, extra: extraOf(cases).length };
    let chars = 0;
    for (const b of built) {
      const size = { dated: armText(b.arms.dated).length, plain: armText(b.arms.plain).length };
      if (b.problems.length === 0) chars += (size.dated + size.plain) * args.repeats;
      say(`${b.extra ? "extra " : ""}${b.id}: ${b.problems.length ? `DROPPED (${b.problems.join("; ")})` : "checks passed"}; dated ${size.dated} chars, plain ${size.plain} chars; first in the prompt: ${b.first}`);
    }
    const perCase = ARMS.length * args.repeats;
    const calls = usable.length * perCase;
    const split = total.extra ? { builds: `; extra cases: ${extra.length} of ${total.extra}`, calls: ` (${clean.length * perCase} main, ${extra.length * perCase} extra)` } : { builds: "", calls: "" };
    say(`clean builds: ${clean.length} of ${total.main}${split.builds}; planned calls: ${calls}${split.calls}, at worst ${calls * 2} paid requests; about ${Math.ceil(chars / 4)} input tokens in all (characters / 4); at ${EST_COST_PER_INFERENCE_USD.toFixed(2)} a call ${(calls * EST_COST_PER_INFERENCE_USD).toFixed(2)} dollars; ${LIMIT_NOTE}`);
    if (!args.run) return 0;
    if (clean.length < MIN_CASES) return refuse(`${clean.length} clean cases cannot give a mark, ${MIN_CASES} are needed`);

    const model = p.sdk.SONNET_MODEL_ID;
    const body = (rows: readonly AnswerRow[]) => `${JSON.stringify({ model, repeats: args.repeats, cases: built.map(({ id, kind, extra: isExtra, first, problems }) => ({ id, kind, ...(isExtra ? { extra: isExtra } : {}), first, problems })), answers: rows }, null, 1)}\n`;
    try {
      writeFileSync(args.out!, body([]), { flag: "wx", mode: 0o600 });
    } catch (err) {
      return refuse(`the --out file cannot be created (${errMsg(err)})`);
    }
    const out = await runCalls(usable, { ...args, ask, model, fold: p.bench.foldAccents, save: (rows) => writeFileSync(args.out!, body(rows)) });
    if (out.firstCallProblem) say(`stopped after the first call: ${out.firstCallProblem}`);
    else if (out.noValue) say("STOPPED: the first case gave no usable value");
    else if (out.noMark) say(`STOPPED: no mark can be reached any more: ${out.noMark}`);
    else {
      const rows = mainOf(out.rows);
      const t = tally(clean.map((b) => b.id), rows, args.repeats);
      for (const line of marks(t, total.main)) say(line);
      say(positionLine(clean, rows, args.repeats));
      say(verdictLine(rows));
      if (t.incomplete.length) say(`not counted, answers missing: ${t.incomplete.join(", ")}`);
    }
    if (out.limit) say(`stopped early: ${out.limit}`);
    say(`calls made: ${out.calls}; answers discarded: ${out.discarded}; dollars reported: ${out.reportedUsd.toFixed(4)}; ${LIMIT_NOTE}`);
    if (!(out.firstCallProblem || out.noValue || out.noMark)) for (const line of extraLines(cases, extraOf(out.rows), args.repeats)) say(line);
    if (out.extraLimit) say(`extra cases cut short: ${out.extraLimit}`);
    return out.firstCallProblem || out.noValue ? 1 : out.limit || out.noMark ? 3 : 0;
  });
}

export async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (argv.includes("--run")) {
    requireOperatorContext(TAG, { tty: false });
    requireOperatorTerminal(TAG);
  }
  const args = parseArgs(argv);
  const refused = refusal(args, env);
  if (refused) return refuse(refused);
  // The memory stack logs per recall; keep the output readable and free of prompt text.
  for (const level of ["log", "warn", "info"] as const) console[level] = () => {};
  // The one place that reaches the real model, past both operator checks above.
  const ask: Ask = args.run ? askThrough(async (request) => (await import("../../src/inference/adapter.js")).infer(request)) : () => Promise.reject(new Error("a dry run asks nothing"));
  return execute(args, loadCases(), ask);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      say(`[${TAG}] ${errMsg(err)}`);
      process.exit(1);
    },
  );
}
