/**
 * Pure verdict math for the model-swap eval gate (`scripts/eval-gate.ts`).
 *
 * No I/O, no LLM, no DB — just the arithmetic so it can be unit-tested
 * without spend (`src/tuning/gate.test.ts`). The gate script owns env
 * inheritance, DB reads, scoring (via the existing eval-runner), file writes
 * and printing; this module owns "is the baseline comparable?", the per-case
 * comparison ("did the candidate regress past tolerance on the cases that
 * have a fixed reference?"), how references are added or rebuilt, the local
 * streak record of consecutive tool_selection hits, "may --percase-out write
 * there?" and the one private-file writer (those two with their file-system
 * calls injected).
 *
 * Per-case comparison (baseline format 2, GATE2 2026-12-14): the baseline
 * stores one fixed reference score per case. A compare run scores the
 * incumbent and the candidate over the SHARED cases only (referenced, same
 * definition, active today) with the scorer's own composite formula and
 * today's weights, so a case entering or leaving the population (an
 * "excelente" pin, a retired mined case) never moves the delta. Cases with no
 * reference are scored and reported, never judged, until a capture or a
 * default PASS adds their reference. Existing references never change except
 * by `--reset-baseline`, when a case's definition changed, or when a
 * tool_selection reference of 0 is raised to 1 after the case hit in two
 * consecutive scored runs ({@link nextStreakRecord}); a write never lowers one.
 *
 * The baseline file is public. A seed case (public id and text) is stored
 * under a plain sha256 of its id, with a plain sha256 definition digest. A
 * mined or flywheel case is stored under an HMAC of its id and with an HMAC
 * definition digest, both with a local key the script keeps out of the
 * repository ({@link LocalDefinitionKey}); every population list holds the
 * same digests. Per reference a reader of the file learns a keyed id, a keyed
 * definition digest, hit or miss (the score), the weight, the source group
 * and the date, plus the key's own id ({@link localKeyId}); without the key
 * nothing in it confirms a guessed message, a task number or the expected
 * tools.
 */

import { createHash, createHmac } from "node:crypto";
import type {
  CaseScore,
  CaseSourceGroup,
  EvalResult,
  EvalSubscores,
  ScoredCategory,
  TestCase,
  TestCaseCategory,
} from "./types.js";
import { computeCompositeScore } from "./scorer.js";
import {
  basename as basenamePath,
  dirname as dirnamePath,
  isAbsolute as isAbsolutePath,
  join as joinPath,
  relative as relativePath,
  resolve as resolvePath,
} from "node:path";

/** Shape generation of the baseline file: 2 = per-case references. */
export const BASELINE_FORMAT = 2;

/** One case's fixed reference (baseline format 2). */
export interface CaseReference {
  /** The case's score (0-1) in the run that referenced it. */
  score: number;
  /** The case's weight then (informational: both sides of a compare use today's weight). */
  weight: number;
  /** seed / mined / flywheel. */
  source: CaseSourceGroup;
  /**
   * Its definition digest then (seed: {@link seedDefinitionDigest}; mined /
   * flywheel: {@link keyedDefinitionDigest}): another digest today = another case.
   */
  def: string;
  /** Date (UTC, YYYY-MM-DD) of the run that referenced it. */
  at: string;
}

/**
 * Per scored category, the case's id digest ({@link CaseDefinition.id}: seed
 * {@link caseIdDigest}, mined / flywheel {@link keyedCaseIdDigest}) →
 * reference. Keyed per category: a scope_prompt row has the same case id as
 * its scope_accuracy row.
 */
export type CaseReferences = Partial<
  Record<ScoredCategory, Record<string, CaseReference>>
>;

export interface EvalBaseline {
  /** Shape generation ({@link BASELINE_FORMAT}); absent = 1 (aggregate only, no references). */
  baselineFormat?: number;
  /** Per-case references (format 2): the only incumbent a compare reads. */
  references?: CaseReferences;
  /** Format 1 only: the old aggregate incumbent. A compare never reads it. */
  overall?: number;
  /**
   * Regression tolerance, in composite points on the 0-100 scale.
   * Optional in the file — falls back to {@link DEFAULT_EPSILON}.
   */
  epsilon?: number;
  /**
   * Scoring generation the references were captured under ({@link SCORING_VERSION}).
   * Absent = 1 (pre-2026-10-04: all expected tools, proportional).
   */
  scoringVersion?: number;
  /**
   * {@link localKeyId} of the local key the references and lists were made
   * with (every format-2 write stores it): a compare or append with another
   * key refuses before spend ({@link localKeyPlan}).
   */
  definitionKeyId?: string;
  /**
   * Sorted id digests ({@link CaseDefinition.id}) of the tool_selection cases
   * the referencing runs PROBED / EXCLUDED (appends merge them; a case the
   * latest write saw excluded leaves the probed list). Digests, not ids, and
   * keyed for mined / flywheel cases: mined ids embed a short hash of the
   * user's message, flywheel ids a task id, and this file is public.
   */
  toolSelectionProbedIds?: string[];
  toolSelectionExcludedIds?: string[];
  /**
   * Sorted id digests of the scope_accuracy cases replayed through the LLM
   * scope classifier (scope_prompt rows, v4).
   */
  scopePromptCaseIds?: string[];
  /** sha256 of the `classifierSystemPrompt()` of the last write (provenance). */
  classifierPromptSha256?: string;
  /** Whether the Jev-first classifier chain was on at the last write (`jevScopeEnabled()`; never a key). */
  classifierJevEnabled?: boolean;
  /** Free-form provenance metadata (model, capturedAt, source, note...) — ignored by the math. */
  [key: string]: unknown;
}

/** True when the baseline carries per-case references (format 2). */
export function isPerCaseBaseline(
  b: EvalBaseline,
): b is EvalBaseline & { references: CaseReferences } {
  return (
    b.baselineFormat === BASELINE_FORMAT &&
    typeof b.references === "object" &&
    b.references !== null &&
    !Array.isArray(b.references)
  );
}

/**
 * Generation of the tool_selection scoring. A baseline captured under another
 * generation is not comparable and the gate refuses to give a verdict.
 *  1 — every expected tool scored proportionally (absent in older files).
 *  2 — 2026-10-04: offered-only (unreachable expected tools are not scored;
 *      a case with nothing checkable offered is excluded and counted; one
 *      with only an offered forbidden tool is scored forbidden-only),
 *      any-hit for multi-tool cases (`first_tools` ignored),
 *      Google/WP/CRM/skills/memory tools registered in the gate regardless
 *      of env.
 *  3 — 2026-10-06: multi-round probe (`probeRounds`), an expected tool hit in
 *      any round counts.
 *  4 — 2026-10-17 (queue 3j): scope_prompt — every active scope_accuracy
 *      case is replayed through `classifyScopeGroups` (live
 *      `classifierSystemPrompt()`, record-derived GROUPS lines included) and
 *      scored with the scope_accuracy metric; it takes 0.15 of the scope
 *      weight in the composite (regex scope 0.15). The baseline records the
 *      replayed population (`scopePromptCaseIds`).
 *  5 — 2026-12-17: every tool_selection case is probed with the current
 *      system text; a rated or mined case with its request's context (tool
 *      list, earlier exchanges) when that can be rebuilt, else from its
 *      message; an erased case is left out (src/tuning/probe-context.ts).
 */
export const SCORING_VERSION = 5;

/**
 * Null when the baseline was captured under the current scoring, else the
 * message the gate prints before exiting 2 (no PASS/FAIL is meaningful).
 */
export function scoringVersionMismatch(baseline: EvalBaseline): string | null {
  const v = baseline.scoringVersion ?? 1;
  if (v === SCORING_VERSION) return null;
  return v < SCORING_VERSION
    ? `baseline captured under an older scoring (scoringVersion ${v}, current ${SCORING_VERSION}); re-capture with --run --update-baseline`
    : `baseline captured under a NEWER scoring (scoringVersion ${v}, current ${SCORING_VERSION}); this checkout's scorer is older than the baseline — update the checkout`;
}

// ------------------------------------------------------------ CLI parsing

export interface EvalGateArgs {
  run: boolean;
  updateBaseline: boolean;
  /** Present (true) only when `--reset-baseline` was given. */
  resetBaseline?: boolean;
  epsilon?: string;
  promptEpsilon?: string;
  percaseOut?: string;
  casesFile?: string;
  probeRounds?: string;
}

const GATE_BOOL_FLAGS = {
  "--run": "run",
  "--update-baseline": "updateBaseline",
  "--reset-baseline": "resetBaseline",
} as const;
const GATE_VALUE_FLAGS = {
  "--epsilon": "epsilon",
  "--prompt-epsilon": "promptEpsilon",
  "--percase-out": "percaseOut",
  "--cases-file": "casesFile",
  "--probe-rounds": "probeRounds",
} as const;

/** The one line a `--probe-system` flag gets (exit 2): scoring version 5 superseded it. */
export const PROBE_SYSTEM_SUPERSEDED =
  "--probe-system is superseded: since scoring version 5 every tool_selection case is probed with the current system text (a rated or mined case with its request's context when it can be rebuilt); drop the flag";

/** Model rounds per tool_selection probe in a gate run (scoring version 3). */
export const DEFAULT_PROBE_ROUNDS = 3;

/**
 * `--probe-rounds=<1-5>`: absent = {@link DEFAULT_PROBE_ROUNDS}; any other
 * value makes the run an EXPERIMENT (the incumbent was captured at the
 * default). A non-integer or out-of-range value is an error (exit 2).
 */
export function parseProbeRounds(
  value: string | undefined,
):
  | { ok: true; rounds: number; experiment: boolean }
  | { ok: false; error: string } {
  if (value === undefined) {
    return { ok: true, rounds: DEFAULT_PROBE_ROUNDS, experiment: false };
  }
  if (!/^[1-5]$/.test(value)) {
    return { ok: false, error: `--probe-rounds takes an integer 1-5 (got "${value}")` };
  }
  const rounds = Number(value);
  return { ok: true, rounds, experiment: rounds !== DEFAULT_PROBE_ROUNDS };
}

// --------------------------------------------- tool_selection breakdown

export type ProbeOutcome =
  | "hitRound1"
  | "hitRound2Plus"
  | "forbiddenOnlyPass"
  | "violation"
  | "calledOther"
  | "calledNothing"
  | "errored";

export interface SourceGroupBreakdown {
  group: CaseSourceGroup;
  cases: number;
  outcomes: Record<ProbeOutcome, number>;
  /** Weighted tool_selection subscore of this group, 0-100. */
  subscore: number;
}

/**
 * Outcome of one probed tool_selection row, from the `details` the eval
 * runner wrote (`hitRound`, `calledByRound`, `violations`, `scoring`,
 * `error`), first match wins: errored (the probe threw) · violation (a
 * forbidden tool was called, whatever else happened — scores 0) ·
 * forbiddenOnlyPass (no expected tool offered, score 1) · hitRound1 /
 * hitRound2Plus (score > 0 with an expected-tool hit) · calledOther ·
 * calledNothing.
 */
export function probeOutcome(c: CaseScore): ProbeOutcome {
  const hitRound = c.details.hitRound as number | null | undefined;
  const called = ((c.details.calledByRound as string[][] | undefined) ?? []).flat();
  const violations = (c.details.violations as string[] | undefined) ?? [];
  if (c.details.error !== undefined) return "errored";
  if (violations.length > 0) return "violation";
  if (c.details.scoring === "forbidden_only" && c.score === 1) return "forbiddenOnlyPass";
  if (c.score > 0 && hitRound === 1) return "hitRound1";
  if (c.score > 0 && typeof hitRound === "number") return "hitRound2Plus";
  if (called.length > 0) return "calledOther";
  return "calledNothing";
}

/**
 * Counts-only breakdown of the probed tool_selection cases by source group
 * (`details.sourceGroup`) x {@link probeOutcome}; the outcomes partition the
 * probed cases. Groups with no probed case are omitted.
 */
export function toolSelectionBreakdown(
  perCase: CaseScore[],
): SourceGroupBreakdown[] {
  const groups: CaseSourceGroup[] = ["seed", "mined", "flywheel"];
  return groups.flatMap((group) => {
    const rows = perCase.filter(
      (c) =>
        c.category === "tool_selection" &&
        ((c.details.sourceGroup as CaseSourceGroup | undefined) ?? "seed") === group,
    );
    if (rows.length === 0) return [];
    const outcomes: Record<ProbeOutcome, number> = {
      hitRound1: 0,
      hitRound2Plus: 0,
      forbiddenOnlyPass: 0,
      violation: 0,
      calledOther: 0,
      calledNothing: 0,
      errored: 0,
    };
    let wSum = 0;
    let wScore = 0;
    for (const c of rows) {
      outcomes[probeOutcome(c)]++;
      const w = c.weight ?? 1.0;
      wSum += w;
      wScore += c.score * w;
    }
    return [
      {
        group,
        cases: rows.length,
        outcomes,
        subscore: wSum > 0 ? (wScore / wSum) * 100 : 0,
      },
    ];
  });
}

/**
 * Parse `scripts/eval-gate.ts` arguments. Value flags take `--flag=value`
 * only; an unknown flag, a value flag without `=value` (`--probe-rounds
 * 1` would otherwise run the DEFAULT probe and leave `1` stray), a
 * boolean flag given a value, or a positional argument is an error — the
 * script exits 2 before any spend. `--probe-system`, in any spelling, is
 * refused with {@link PROBE_SYSTEM_SUPERSEDED}.
 */
export function parseEvalGateArgs(
  argv: string[],
): { ok: true; args: EvalGateArgs } | { ok: false; error: string } {
  const args: EvalGateArgs = { run: false, updateBaseline: false };
  for (const a of argv) {
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    if (name === "--probe-system") {
      return { ok: false, error: PROBE_SYSTEM_SUPERSEDED };
    }
    if (name in GATE_BOOL_FLAGS) {
      if (eq !== -1) return { ok: false, error: `${name} takes no value` };
      args[GATE_BOOL_FLAGS[name as keyof typeof GATE_BOOL_FLAGS]] = true;
    } else if (name in GATE_VALUE_FLAGS) {
      const value = eq === -1 ? "" : a.slice(eq + 1);
      if (value === "") {
        return { ok: false, error: `${name} needs a value: ${name}=<value>` };
      }
      args[GATE_VALUE_FLAGS[name as keyof typeof GATE_VALUE_FLAGS]] = value;
    } else if (a.startsWith("-")) {
      return { ok: false, error: `unknown flag ${name}` };
    } else {
      return { ok: false, error: `unexpected argument "${a}" (value flags take --flag=value)` };
    }
  }
  return { ok: true, args };
}

// ------------------------------------------------------- pre-spend checks

/** The capture command a refusal names. */
export const CAPTURE_COMMAND = "npm run eval:gate -- --run --update-baseline";

/** Which tree a capture must run on (a capture over the candidate would reference the candidate). */
export const CAPTURE_TREE_NOTE =
  "run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first";

/**
 * The way out when tool_selection references of 0 leave too little to score
 * (after a reset, a first capture or a rebuilt key): one more capture run, in
 * which a case that hit in the previous recorded run and hits again is raised
 * to 1 ({@link nextBaseline}).
 */
export const SECOND_HIT_REMEDY = `run ${CAPTURE_COMMAND} once more (${CAPTURE_TREE_NOTE}): a tool_selection reference of 0 becomes 1 only when its case hits in two consecutive recorded runs`;

/**
 * A capture flag (`--update-baseline` appends, `--reset-baseline` rebuilds)
 * without `--run`: refused (exit 2, before the snapshot) naming the flag and
 * the command to run instead, since a run without `--run` is DRY and writes
 * no reference. Null = no capture flag, or `--run` was given.
 */
export function captureWithoutRunRefusal(
  a: Pick<EvalGateArgs, "run" | "updateBaseline" | "resetBaseline">,
): string | null {
  if (a.run || (!a.updateBaseline && !a.resetBaseline)) return null;
  const dry = "without --run the gate makes a DRY run (exit 3) and writes no reference";
  const reset = "npm run eval:gate -- --run --reset-baseline";
  if (a.updateBaseline && a.resetBaseline) {
    return `--update-baseline and --reset-baseline need --run (and never go together): ${dry}; run ${CAPTURE_COMMAND} to append, or ${reset} to rebuild every reference (${CAPTURE_TREE_NOTE})`;
  }
  return a.updateBaseline
    ? `--update-baseline needs --run: ${dry}; run ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`
    : `--reset-baseline needs --run: ${dry}; run ${reset} (${CAPTURE_TREE_NOTE})`;
}

/**
 * How a refusal names an unreadable baseline: the error's name, and for a
 * malformed format-2 file the shape detail too ({@link referencesShapeError};
 * it quotes only the public file's own keys).
 */
export function baselineErrorLabel(e: Error): string {
  return e instanceof TypeError && e.message.startsWith(MALFORMED_PREFIX)
    ? `${e.name}: ${e.message}`
    : e.name;
}

/**
 * The baseline checks a `--run` must pass BEFORE any inference. Null = go;
 * else the reason to exit 2. `baseline` is null when the file is absent, an
 * Error when it could not be read or parsed.
 *  - compare (not a capture, not an experiment): a baseline exists and
 *    parses, was captured under this scoring, records its scored population,
 *    and carries per-case references — a format-1 baseline is refused with the
 *    capture command, never compared on its old aggregate.
 *  - `--update-baseline` (append): an absent or format-1 prior is a first full
 *    capture; an unreadable prior or one from another scoring would turn the
 *    append into a silent rebuild, so it is refused naming `--reset-baseline`.
 *  - `--reset-baseline` and experiments: no baseline check.
 */
export function preSpendRefusal(opts: {
  run: boolean;
  updateBaseline: boolean;
  resetBaseline?: boolean;
  experiment: boolean;
  baseline: EvalBaseline | null | Error;
  baselinePath: string;
}): string | null {
  if (!opts.run || opts.experiment || opts.resetBaseline) return null;
  if (opts.updateBaseline) {
    const prior = opts.baseline;
    if (prior instanceof Error) {
      return `baseline ${opts.baselinePath} unreadable (${baselineErrorLabel(prior)}); an append cannot repair it — rebuild every reference with --run --reset-baseline`;
    }
    if (prior !== null && isPerCaseBaseline(prior)) {
      const mismatch = scoringVersionMismatch(prior);
      if (mismatch) {
        return `its references come from another scoring and cannot be appended to (${mismatch.split(";")[0]}); rebuild every reference with --run --reset-baseline`;
      }
    }
    return null;
  }
  const b = opts.baseline;
  if (b === null) {
    return `No baseline at ${opts.baselinePath}. Establish one: npm run eval:gate -- --run --update-baseline`;
  }
  if (b instanceof Error) {
    return `baseline ${opts.baselinePath} unreadable (${baselineErrorLabel(b)}); fix it or rebuild every reference with --run --reset-baseline`;
  }
  const mismatch = scoringVersionMismatch(b);
  if (mismatch) {
    // Per-case references of another scoring cannot be appended to.
    return isPerCaseBaseline(b)
      ? mismatch.replace("re-capture with --run --update-baseline", "rebuild every reference with --run --reset-baseline")
      : mismatch;
  }
  if (
    !Array.isArray(b.toolSelectionProbedIds) ||
    !Array.isArray(b.toolSelectionExcludedIds)
  ) {
    return "baseline records no tool_selection population (toolSelectionProbedIds / toolSelectionExcludedIds); re-capture with --run --update-baseline";
  }
  if (!Array.isArray(b.scopePromptCaseIds)) {
    return "baseline records no scope_prompt population (scopePromptCaseIds); re-capture with --run --update-baseline";
  }
  if (!isPerCaseBaseline(b)) {
    const when = typeof b.capturedAt === "string" ? b.capturedAt : "at an unknown time";
    return `baseline ${opts.baselinePath} has no per-case references (captured ${when}, before per-case comparison); a compare needs them and never falls back to the old aggregate — capture them once: ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`;
  }
  return null;
}

/** Minimum share of active tool_selection cases a capture must have probed. */
export const MIN_PROBED_SHARE = 0.5;

/**
 * Minimum summed weight (today's weights) of the SCORED shared tool_selection
 * rows a compare needs for a verdict ({@link sharedFloorRefusal}).
 */
export const MIN_SCORED_TOOL_WEIGHT = 30.0;

/**
 * A capture (`--update-baseline` / `--reset-baseline`) refuses a run in which any tool_selection probe ERRORED
 * (an errored probe scores 0: an inference outage would otherwise become a ~0
 * incumbent), or that probed no tool_selection case, or fewer than
 * {@link MIN_PROBED_SHARE} of the active ones: a collapsed population would
 * become an incumbent everything later PASSes against. The active ones are
 * the active tool_selection cases less the `leftOut` ones (erased, absent
 * from the run: {@link populationIds}), subtracted here once. Null = may
 * write; else the reason to exit 2 with nothing written.
 */
export function baselineCaptureRefusal(
  probed: number,
  activeToolSelection: number,
  errored: number,
  leftOut: number,
): string | null {
  if (errored > 0) {
    return `refusing to capture: ${errored} tool_selection probe(s) errored — a baseline must come from a clean run`;
  }
  const active = activeToolSelection - leftOut;
  if (probed === 0 || probed < MIN_PROBED_SHARE * active) {
    return `refusing to capture: probed ${probed} of ${active} active tool_selection cases (need > 0 and >= ${MIN_PROBED_SHARE * 100}%) — fix the registry/scoping first`;
  }
  return null;
}

/**
 * scope_prompt rows of a run: how many scored, how many ERRORED (the
 * classifier returned null or threw — scored 0). Null = the population is
 * complete and clean; else the reason for no verdict / no capture (exit 2): an
 * errored call would read as a prompt regression (or become a ~0 incumbent),
 * and a run that replayed fewer cases than the active scope_accuracy ones
 * (the scorer was not wired) has a composite with other weights.
 */
export function scopePromptRefusal(
  perCase: CaseScore[],
  activeScopeCases: number,
): string | null {
  const rows = perCase.filter((c) => c.category === "scope_prompt");
  const errored = rows.filter((c) => c.details.error !== undefined).length;
  if (errored > 0) {
    return `${errored} scope_prompt classifier call(s) errored (scored 0) — rerun when inference is healthy`;
  }
  if (rows.length !== activeScopeCases) {
    return `scope_prompt replayed ${rows.length} of ${activeScopeCases} active scope_accuracy cases — the prompt scorer must run on every one`;
  }
  return null;
}

export interface ScopePromptBreakdown {
  cases: number;
  /** Rows per answering classifier (`details.provider`: jev / sonnet / none / unreported). */
  providers: Record<string, number>;
  /** score 1 (every label right). */
  exact: number;
  /** 0 < score < 1. */
  partial: number;
  /** score 0 with an answer. */
  wrong: number;
  /** null answer or throw (scored 0). */
  errored: number;
  /** Weighted scope_prompt subscore, 0-100. */
  subscore: number;
}

/** Counts-only outcome split of the scope_prompt rows (printed on every --run). */
export function scopePromptBreakdown(perCase: CaseScore[]): ScopePromptBreakdown {
  const rows = perCase.filter((c) => c.category === "scope_prompt");
  const out: ScopePromptBreakdown = {
    cases: rows.length,
    providers: {},
    exact: 0,
    partial: 0,
    wrong: 0,
    errored: 0,
    subscore: 0,
  };
  let wSum = 0;
  let wScore = 0;
  for (const c of rows) {
    const p = typeof c.details.provider === "string" ? c.details.provider : "unreported";
    out.providers[p] = (out.providers[p] ?? 0) + 1;
    if (c.details.error !== undefined) out.errored++;
    else if (c.score >= 1) out.exact++;
    else if (c.score > 0) out.partial++;
    else out.wrong++;
    const w = c.weight ?? 1.0;
    wSum += w;
    wScore += c.score * w;
  }
  out.subscore = wSum > 0 ? (wScore / wSum) * 100 : 0;
  return out;
}

/**
 * One line per NON-exact scope_prompt row (partial / wrong / errored), sorted
 * by caseId — ids and group names only, printed under --run (queue 4e). Reads
 * only `caseId`, `score`, `details.expected_groups`, `details.answered_groups`,
 * `details.provider` and whether `details.error` is set: never the error text
 * or any other details key (no message text reaches the console).
 */
export function scopePromptRowLines(perCase: CaseScore[]): string[] {
  const names = (v: unknown): string => {
    const list = Array.isArray(v) ? v.filter((g): g is string => typeof g === "string") : [];
    return list.length > 0 ? list.join(",") : "-";
  };
  return perCase
    .filter(
      (c) => c.category === "scope_prompt" && (c.details.error !== undefined || c.score < 1),
    )
    .sort((a, b) => (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0))
    .map((c) => {
      const outcome =
        c.details.error !== undefined ? "errored" : c.score > 0 ? "partial" : "wrong";
      const provider = typeof c.details.provider === "string" ? c.details.provider : "unreported";
      return `    ${c.caseId}  ${outcome}  expected=${names(c.details.expected_groups)}  answered=${names(c.details.answered_groups)}  provider=${provider}`;
    });
}

/** tool_selection rows whose probe threw (the evaluator records `details.error`). */
export function countErroredProbes(perCase: CaseScore[]): number {
  return perCase.filter(
    (c) => c.category === "tool_selection" && c.details.error !== undefined,
  ).length;
}

/**
 * A compare run with an errored probe gives no verdict: the probe scored 0,
 * which would read as a model regression (or mask one). Null = may judge.
 */
export function erroredProbeRefusal(errored: number): string | null {
  return errored > 0
    ? `${errored} tool_selection probe(s) errored (scored 0) — rerun when inference is healthy`
    : null;
}

/**
 * Read the committed baseline without throwing: null when absent, an Error
 * when it cannot be read, is not JSON, or is neither a well-formed per-case
 * baseline (format 2, {@link referencesShapeError}) nor a format-1 object with
 * a numeric `overall` (kept readable so a compare can refuse it with the
 * capture command). A malformed format-2 file is an Error (TypeError), so a
 * compare and an append refuse it naming `--reset-baseline`. `read` returns
 * the file text, or null when the file does not exist.
 */
export function readBaseline(
  read: () => string | null,
): EvalBaseline | null | Error {
  let text: string | null;
  try {
    text = read();
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  if (text === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return err instanceof Error ? err : new Error(String(err));
  }
  const neither = () =>
    new TypeError(
      "baseline is neither per-case (baselineFormat 2 with references) nor an object with a numeric overall",
    );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return neither();
  const b = parsed as EvalBaseline;
  if (b.baselineFormat === BASELINE_FORMAT) {
    const bad =
      typeof b.scoringVersion !== "number" || !Number.isFinite(b.scoringVersion)
        ? "scoringVersion is not a number"
        : b.definitionKeyId !== undefined &&
            (typeof b.definitionKeyId !== "string" || !HEX16.test(b.definitionKeyId))
          ? "definitionKeyId is not 16 lowercase hex characters"
          : referencesShapeError(b.references);
    return bad ? new TypeError(`${MALFORMED_PREFIX}${bad}`) : b;
  }
  return typeof b.overall === "number" ? b : neither();
}

/** Start of the TypeError message of a malformed format-2 file. */
const MALFORMED_PREFIX = "per-case baseline malformed: ";

/** 16 lowercase hex: every digest the public file stores. */
const HEX16 = /^[0-9a-f]{16}$/;

/**
 * Null when `refs` is a well-formed format-2 `references` object: only the
 * four reference categories, every key a 16-lowercase-hex id digest, and
 * every reference with a finite `score` in [0, 1], a finite `weight`, a `def`
 * of 16 lowercase hex, a `source` of seed / mined / flywheel and an `at`
 * string. Else what is wrong.
 */
export function referencesShapeError(refs: unknown): string | null {
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(refs)) return "references is not an object";
  const sources: readonly string[] = ["seed", "mined", "flywheel"];
  for (const [category, byCase] of Object.entries(refs)) {
    if (!(REFERENCE_CATEGORIES as readonly string[]).includes(category)) {
      return `unknown reference category "${category}"`;
    }
    if (!isObject(byCase)) return `references.${category} is not an object`;
    for (const [digest, ref] of Object.entries(byCase)) {
      const where = `${category} reference ${digest}`;
      if (!HEX16.test(digest)) return `${category} reference key "${digest}" is not 16 lowercase hex characters`;
      if (!isObject(ref)) return `${where} is not an object`;
      const { score, weight, def, source, at } = ref;
      if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
        return `${where}: score is not a number in [0, 1]`;
      }
      if (typeof weight !== "number" || !Number.isFinite(weight)) {
        return `${where}: weight is not a finite number`;
      }
      if (typeof def !== "string" || !HEX16.test(def)) {
        return `${where}: def is not 16 lowercase hex characters`;
      }
      if (typeof source !== "string" || !sources.includes(source)) {
        return `${where}: source is not seed, mined or flywheel`;
      }
      if (typeof at !== "string") return `${where}: at is not a string`;
    }
  }
  return null;
}

/** What a baseline write (capture or PASS adoption) carries over from the prior file: nothing when unreadable. */
export function priorBaseline(
  read: EvalBaseline | null | Error,
): Partial<EvalBaseline> {
  return read === null || read instanceof Error ? {} : read;
}

/**
 * The prior a write merges onto, from a FRESH read of the baseline made at
 * write time: the paid run takes ~15 minutes and another write may have
 * landed meanwhile, so a reference that appeared during the run is kept,
 * never overwritten. reset: whatever is there (an unreadable file is rebuilt).
 * append and pass: a fresh read that is unreadable or holds references of
 * another scoring is not written onto, nor one that is no longer per-case
 * when the write needs it (always for a PASS; for an append when the read
 * before the run was per-case), nor one now made with another local key than
 * this run's (`keyId`, {@link localKeyMismatch}). Returns the prior, or the
 * reason not to write.
 */
export function writePrior(i: {
  mode: "append" | "reset" | "pass";
  /** The read before the run was a per-case baseline. */
  preRunPerCase: boolean;
  fresh: EvalBaseline | null | Error;
  /** {@link localKeyId} of this run's key. */
  keyId: string;
}): { prior: Partial<EvalBaseline> } | { refusal: string } {
  const file = "src/tuning/eval-baseline.json";
  if (i.mode === "reset") return { prior: priorBaseline(i.fresh) };
  if (i.fresh instanceof Error) {
    return { refusal: `${file} became unreadable during the run (${baselineErrorLabel(i.fresh)})` };
  }
  if (i.fresh !== null && isPerCaseBaseline(i.fresh)) {
    const mismatch = scoringVersionMismatch(i.fresh);
    if (mismatch) {
      return { refusal: `${file} now holds references from another scoring (${mismatch.split(";")[0]})` };
    }
    return localKeyMismatch(i.fresh, i.keyId)
      ? { refusal: `${file} now holds references made with another local definition key (it changed during the run)` }
      : { prior: i.fresh };
  }
  if (i.mode === "pass" || i.preRunPerCase) {
    return { refusal: `${file} is no longer a per-case baseline (it changed during the run)` };
  }
  return { prior: priorBaseline(i.fresh) };
}

// --------------------------------------------------- scored population

/**
 * True for a row the runner left out without a probe because its source was
 * erased (`details.notReproducible`): absent from the run for every
 * population rule and every print. The one predicate (gate and script).
 */
export function isLeftOut(c: Pick<CaseScore, "details">): boolean {
  return c.details.notReproducible !== undefined;
}

/**
 * Probed / excluded tool_selection case ids of a result (reachability needs no
 * inference), and the scope_prompt (replayed) case ids — empty for a run
 * without the prompt scorer (DRY, pre-spend). A case the runner left out
 * because its source was erased (`details.notReproducible`) is, for every
 * population rule, absent from the run: it is in neither list, only counted
 * in `leftOut` (per reason). So it never reads as newly excluded (drift), its
 * reference is neither compared nor lowered, and an append keeps its
 * reference and population entries as they are (a reset drops them).
 */
export function populationIds(
  r: Pick<EvalResult, "perCase" | "reachability">,
): {
  probedIds: string[];
  excludedIds: string[];
  scopePromptIds: string[];
  leftOut: { total: number; byReason: Record<string, number> };
} {
  const byReason: Record<string, number> = {};
  let total = 0;
  for (const c of r.reachability.excludedCases) {
    if (!isLeftOut(c)) continue;
    const reason = String(c.details.notReproducible);
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    total++;
  }
  return {
    probedIds: r.perCase
      .filter((c) => c.category === "tool_selection")
      .map((c) => c.caseId),
    excludedIds: r.reachability.excludedCases
      .filter((c) => !isLeftOut(c))
      .map((c) => c.caseId),
    scopePromptIds: r.perCase
      .filter((c) => c.category === "scope_prompt")
      .map((c) => c.caseId),
    leftOut: { total, byReason },
  };
}

/**
 * The printed lines of the probe context (fixed words and numbers only, read
 * from the per-case `details` the runner wrote with `probeContext` set; never
 * a case id, never text): how many tool_selection cases were probed with their
 * request's context and how many from their message (per reason: a seed case
 * has none; a rated or mined one says why its request context could not be
 * rebuilt), each with how many of them were excluded (nothing checkable
 * offered); how many were left out as erased; and over the probed rows, the
 * totals of history turns, system characters, tools offered and tools sent
 * minimal (deferred). A run whose rows carry no context: one line saying so.
 */
export function probeContextLines(
  r: Pick<EvalResult, "perCase" | "reachability">,
): string[] {
  const rows = [...r.perCase, ...r.reachability.excludedCases].filter(
    (c) => c.category === "tool_selection" && c.details.context === "v1",
  );
  if (rows.length === 0) {
    return ["  probe context: none (no tool_selection row carried a context)"];
  }
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const MESSAGE_REASONS = ["source_gone", "no_source", "ambiguous", "no_tools"] as const;
  const reasonWords: Record<(typeof MESSAGE_REASONS)[number], string> = {
    source_gone: "source gone",
    no_source: "no source",
    ambiguous: "ambiguous",
    no_tools: "no tools",
  };
  const reasons: Record<string, number> = { seed: 0, other: 0 };
  for (const k of MESSAGE_REASONS) reasons[k] = 0;
  let request = 0;
  let requestExcluded = 0;
  let message = 0;
  let messageExcluded = 0;
  let erased = 0;
  let turns = 0;
  let chars = 0;
  let offered = 0;
  let minimal = 0;
  for (const c of rows) {
    if (isLeftOut(c)) {
      erased++;
      continue;
    }
    if (c.details.contextFrom === "request") {
      request++;
      if (c.excluded) requestExcluded++;
    } else {
      message++;
      if (c.excluded) messageExcluded++;
      const why = c.details.noRequestContext;
      if (why === undefined) reasons.seed++;
      else if ((MESSAGE_REASONS as readonly unknown[]).includes(why)) reasons[why as string]++;
      else reasons.other++;
    }
    if (!c.excluded) {
      turns += num(c.details.historyTurns);
      chars += num(c.details.systemChars);
      offered += num(c.details.toolsOffered);
      minimal += num(c.details.toolsDeferred);
    }
  }
  return [
    `  probe context: request's context ${request} case(s) (${requestExcluded} of them excluded)   message only ${message} case(s) (${messageExcluded} of them excluded; seed ${reasons.seed}, ${MESSAGE_REASONS.map((k) => `${reasonWords[k]} ${reasons[k]}`).join(", ")}, other ${reasons.other})   left out as erased ${erased}`,
    `  probed with context: history turns ${turns}   system chars ${chars}   tools offered ${offered}   tools sent minimal ${minimal}`,
  ];
}

/**
 * The reachability's `slotsScopedOut` split the way the excluded tally names
 * it: an expected tool cut from a row probed with its request's context is
 * "not in the request's tool list" (that list is the request's, not the
 * scoping's); any other cut is "scoped out". Over the tool_selection rows,
 * probed and excluded; the two add up to `slotsScopedOut`.
 */
export function scopedOutSlots(
  r: Pick<EvalResult, "perCase" | "reachability">,
): { scopedOut: number; notInRequestList: number } {
  let scopedOut = 0;
  let notInRequestList = 0;
  for (const c of [...r.perCase, ...r.reachability.excludedCases]) {
    if (c.category !== "tool_selection") continue;
    const n = Array.isArray(c.details.scopedOut) ? c.details.scopedOut.length : 0;
    if (c.details.contextFrom === "request") notInRequestList += n;
    else scopedOut += n;
  }
  return { scopedOut, notInRequestList };
}

/**
 * A SEED case's id digest: short sha256 of the id (seed ids and text are
 * public). A mined / flywheel id is never digested this way where the
 * baseline is concerned: every digest written to or matched against it comes
 * from {@link CaseDefinition.id} (keyed for those cases).
 */
export function caseIdDigest(caseId: string): string {
  return createHash("sha256").update(caseId).digest("hex").slice(0, 16);
}

/**
 * Plain {@link caseIdDigest}s of id lists, sorted. Never used for the
 * baseline (its lists go through {@link populationLists}, keyed for mined /
 * flywheel ids); kept for seed-only checks.
 */
export function populationDigests(
  probedIds: string[],
  excludedIds: string[],
  scopePromptIds: string[],
): {
  toolSelectionProbedIds: string[];
  toolSelectionExcludedIds: string[];
  scopePromptCaseIds: string[];
} {
  const digest = (ids: string[]) => ids.map(caseIdDigest).sort();
  return {
    toolSelectionProbedIds: digest(probedIds),
    toolSelectionExcludedIds: digest(excludedIds),
    scopePromptCaseIds: digest(scopePromptIds),
  };
}

/**
 * The baseline's id digest of a case ({@link CaseDefinition.id}: plain for
 * seed, keyed for mined / flywheel). Throws for a case with no definition —
 * never a plain fallback.
 */
export function caseIdOf(
  defs: ReadonlyMap<string, CaseDefinition>,
  category: ScoredCategory,
  caseId: string,
): string {
  return definitionOf(defs, { category, caseId }).id;
}

/**
 * Sorted id digests of the probed / excluded tool_selection and the
 * scope_prompt case ids, as the baseline stores them ({@link caseIdOf}).
 */
export function populationLists(
  defs: ReadonlyMap<string, CaseDefinition>,
  probedIds: string[],
  excludedIds: string[],
  scopePromptIds: string[],
): {
  toolSelectionProbedIds: string[];
  toolSelectionExcludedIds: string[];
  scopePromptCaseIds: string[];
} {
  const digest = (category: ScoredCategory, ids: string[]) =>
    ids.map((id) => caseIdOf(defs, category, id)).sort();
  return {
    toolSelectionProbedIds: digest("tool_selection", probedIds),
    toolSelectionExcludedIds: digest("tool_selection", excludedIds),
    scopePromptCaseIds: digest("scope_prompt", scopePromptIds),
  };
}

/**
 * scope_prompt population vs the baseline's, counts only (cases come and go
 * with the scope_accuracy set; no exclusion exists for them).
 */
export function scopePromptDrift(
  baseline: Pick<EvalBaseline, "scopePromptCaseIds">,
  scopePromptIds: string[],
  defs: ReadonlyMap<string, CaseDefinition>,
): { newSinceBaseline: number; goneSinceBaseline: number } {
  const base = new Set(baseline.scopePromptCaseIds ?? []);
  const current = new Set(scopePromptIds.map((id) => caseIdOf(defs, "scope_prompt", id)));
  let newSinceBaseline = 0;
  for (const d of current) if (!base.has(d)) newSinceBaseline++;
  let goneSinceBaseline = 0;
  for (const d of base) if (!current.has(d)) goneSinceBaseline++;
  return { newSinceBaseline, goneSinceBaseline };
}

export interface PopulationDrift {
  /** Current ids (raw) the baseline PROBED that this run EXCLUDED, with the definition of their stored reference (or none stored). */
  newlyExcluded: string[];
  /** Cases the baseline probed that this run excluded whose definition is no longer their stored reference's: changed cases, a count, never drift. */
  changedNowExcluded: number;
  /** Baseline-excluded cases this run probed. */
  newlyProbed: number;
  /** Cases in this run the baseline never saw (the mined set grows). */
  newSinceBaseline: number;
  /** Baseline cases absent from this run (removed / deactivated). */
  goneSinceBaseline: number;
  /** Non-null when the verdict is meaningless: the reason to exit 2. */
  error: string | null;
}

/**
 * Compare this run's tool_selection population with the baseline's. A case
 * the baseline probed that is now EXCLUDED means scoping or the registry
 * changed what is scored — no PASS/FAIL — unless its definition is no longer
 * the one its stored reference was made with (the compare's "changed",
 * {@link referenceStatus}): that is another case, counted in
 * `changedNowExcluded`, never drift. A case without a stored reference
 * counts as drift. New and removed cases are counts only (the mined set
 * changes nightly).
 */
export function populationDrift(
  baseline: Pick<EvalBaseline, "toolSelectionProbedIds" | "toolSelectionExcludedIds" | "references">,
  probedIds: string[],
  excludedIds: string[],
  defs: ReadonlyMap<string, CaseDefinition>,
): PopulationDrift {
  const baseProbed = new Set(baseline.toolSelectionProbedIds ?? []);
  const baseExcluded = new Set(baseline.toolSelectionExcludedIds ?? []);
  const idOf = (id: string) => caseIdOf(defs, "tool_selection", id);
  const refs = baseline.references;
  const changed = (id: string) =>
    refs !== undefined &&
    referenceStatus(refs, { category: "tool_selection", caseId: id }, defs).status === "changed";
  const probedNowExcluded = excludedIds.filter((id) => baseProbed.has(idOf(id)));
  const newlyExcluded = probedNowExcluded.filter((id) => !changed(id));
  const changedNowExcluded = probedNowExcluded.length - newlyExcluded.length;
  const newlyProbed = probedIds.filter((id) => baseExcluded.has(idOf(id))).length;
  const current = new Set([...probedIds, ...excludedIds].map(idOf));
  let newSinceBaseline = 0;
  for (const d of current) {
    if (!baseProbed.has(d) && !baseExcluded.has(d)) newSinceBaseline++;
  }
  let goneSinceBaseline = 0;
  for (const d of new Set([...baseProbed, ...baseExcluded])) {
    if (!current.has(d)) goneSinceBaseline++;
  }
  return {
    newlyExcluded,
    changedNowExcluded,
    newlyProbed,
    newSinceBaseline,
    goneSinceBaseline,
    error:
      newlyExcluded.length > 0
        ? `scoping/registry changed the scored population: fix it or re-capture (${newlyExcluded.length} case(s) the baseline probed are now excluded: ${newlyExcluded.join(", ")})`
        : null,
  };
}

/**
 * Pre-spend population check of a compare run: `evaluateFree` scores the
 * cases with a mock inference (no spend; exclusion is decided before any
 * probe, so the candidate's population is the real run's), then the drift
 * rule applies (both sides are the baseline's id digests, {@link caseIdOf})
 * and, with per-case references, the shared-case floor
 * ({@link sharedFloorRefusal}). The free pass makes no classifier call,
 * so it has no scope_prompt rows; the paid run replays every active
 * scope_accuracy case, so a scope_prompt copy of each free scope_accuracy row
 * stands in for it (only the counts matter to the floor): a baseline without
 * shared scope_prompt references refuses here, not after the spend. Null =
 * may spend; else the reason to exit 2.
 */
export async function preSpendPopulationRefusal(
  baseline: Pick<
    EvalBaseline,
    "toolSelectionProbedIds" | "toolSelectionExcludedIds" | "references"
  >,
  evaluateFree: () => Promise<Pick<EvalResult, "perCase" | "reachability">>,
  defs: ReadonlyMap<string, CaseDefinition>,
): Promise<string | null> {
  const free = await evaluateFree();
  const { probedIds, excludedIds } = populationIds(free);
  const drift = populationDrift(baseline, probedIds, excludedIds, defs).error;
  if (drift || !baseline.references) return drift;
  const promptRows = free.perCase
    .filter((c) => c.category === "scope_accuracy")
    .map((c): CaseScore => ({ ...c, category: "scope_prompt" }));
  return sharedFloorRefusal(
    compareShared(baseline.references, [...free.perCase, ...promptRows], defs),
  );
}

// ------------------------------------------------- per-case references

/** Today's definition of a case, for its reference and its weight/source. */
export interface CaseDefinition {
  /**
   * The case's id digest, the key of its reference and its entry in every
   * population list: {@link caseIdDigest} (seed) or {@link keyedCaseIdDigest}
   * (mined / flywheel).
   */
  id: string;
  /** {@link seedDefinitionDigest} (seed) or {@link keyedDefinitionDigest} (mined / flywheel). */
  def: string;
  source: CaseSourceGroup;
}

/** Map key of a case definition (scope_prompt rows use their scope_accuracy case). */
export function definitionKey(category: TestCaseCategory, caseId: string): string {
  return `${category}:${caseId}`;
}

/**
 * The local key of the mined / flywheel id and definition digests: 32 random
 * bytes, kept by the script as 64 hex characters in a git-ignored mode-600
 * file ({@link LOCAL_KEY_PATH}), never in the baseline, the per-case file,
 * argv or the environment. Only {@link LocalDefinitionKey.parse} makes one,
 * so a non-seed digest cannot be built without a key; it never prints or
 * serializes its bytes. For mined and flywheel cases the public file holds
 * only digests made with it (keyed ids, keyed definitions, plus the key's own
 * id; seed digests are plain): without it a reader
 * cannot confirm a guessed message, enumerate task numbers or try tool sets.
 */
export class LocalDefinitionKey {
  readonly #bytes: Buffer;
  private constructor(bytes: Buffer) {
    this.#bytes = bytes;
  }
  /** The key file's text (64 lowercase hex, an optional final newline), else null. */
  static parse(text: string): LocalDefinitionKey | null {
    const m = /^([0-9a-f]{64})\n?$/.exec(text);
    return m ? new LocalDefinitionKey(Buffer.from(m[1], "hex")) : null;
  }
  /** First 16 hex of HMAC-SHA256 over `payload`. */
  digest(payload: string): string {
    return createHmac("sha256", this.#bytes).update(payload).digest("hex").slice(0, 16);
  }
  toJSON(): string {
    return "[local definition key]";
  }
  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[local definition key]";
  }
}

/**
 * A seed case's definition digest: short sha256 of what it asks (category,
 * input, expected); seed text is public. A reseed with another question or
 * other expected tools under the same id gets another digest: it is another
 * case, never compared against the old reference.
 */
export function seedDefinitionDigest(
  tc: Pick<TestCase, "category" | "input" | "expected">,
): string {
  return createHash("sha256")
    .update(JSON.stringify([tc.category, tc.input, tc.expected]))
    .digest("hex")
    .slice(0, 16);
}

/**
 * A mined or flywheel case's definition digest: HMAC-SHA256 with the local
 * key over [case id, category, expected], 16 hex; for a tool_selection case
 * (scoring version 5) over [case id, category, expected, "ctx:v1", context
 * word], where the context word says how it is probed (`probeContextWord`,
 * src/tuning/probe-context.ts); `contextWord` null keeps the shorter payload
 * (the other categories, which are not probed). So a case whose request
 * context changes in ANY way (an earlier exchange deleted, its request aged
 * out, another tool list) is another case: it is never compared against the
 * old reference, and the next capture gives it a reference of its own. The
 * input (a real message) is never part of it: the id already fixes the
 * message. The id is: two cases with the same tools never share a value.
 * Without the key, a reader of the public file can neither confirm a guessed
 * message nor try every tool set.
 */
export function keyedDefinitionDigest(
  key: LocalDefinitionKey,
  tc: Pick<TestCase, "case_id" | "category" | "expected">,
  contextWord: string | null,
): string {
  const payload: unknown[] = [tc.case_id, tc.category, tc.expected];
  if (contextWord !== null) payload.push("ctx:v1", contextWord);
  return key.digest(JSON.stringify(payload));
}

/**
 * A mined or flywheel case's id digest: HMAC-SHA256 with the local key over a
 * fixed label and the id, 16 hex. A mined id comes from a 32-bit hash of the
 * message and a rated id from the task number: a plain digest would let a
 * reader confirm a guessed message or enumerate task numbers.
 */
export function keyedCaseIdDigest(key: LocalDefinitionKey, caseId: string): string {
  return key.digest(`eval-gate case id\n${caseId}`);
}

/**
 * The key's public id: HMAC with the key over a fixed label, 16 hex (it
 * reveals nothing about the key). Every format-2 write stores it as
 * `definitionKeyId`.
 */
export function localKeyId(key: LocalDefinitionKey): string {
  return key.digest("eval-gate definition key id");
}

/**
 * Definitions of the active cases of a run, keyed by {@link definitionKey}.
 * `contextWordOf` (the script passes the context word of the probe context
 * the runner uses) is called for each mined / flywheel tool_selection case
 * only; its word goes into that case's keyed definition digest. Seed cases
 * and the other categories keep their payload.
 */
export function caseDefinitions<
  T extends Pick<TestCase, "case_id" | "category" | "input" | "expected" | "sourceGroup">,
>(
  cases: T[],
  key: LocalDefinitionKey,
  contextWordOf: (tc: T) => string,
): Map<string, CaseDefinition> {
  return new Map(
    cases.map((tc) => {
      const source = tc.sourceGroup ?? "seed";
      const d: CaseDefinition =
        source === "seed"
          ? { id: caseIdDigest(tc.case_id), def: seedDefinitionDigest(tc), source }
          : {
              id: keyedCaseIdDigest(key, tc.case_id),
              def: keyedDefinitionDigest(
                key,
                tc,
                tc.category === "tool_selection" ? contextWordOf(tc) : null,
              ),
              source,
            };
      return [definitionKey(tc.category, tc.case_id), d];
    }),
  );
}

/** Repo-relative path of the local key file (beside the default per-case files; git-ignored). */
export const LOCAL_KEY_PATH = "data/eval-gate/definition-key";

/** What the script found at {@link LOCAL_KEY_PATH}. */
export type LocalKeyRead =
  | { state: "absent" }
  | { state: "unusable"; reason: string }
  | { state: "exposed"; mode: number }
  | { state: "ok"; key: LocalDefinitionKey };

/**
 * Read the local key without throwing: `read` returns the file's text and
 * permission bits, or null when the file does not exist. A file with any
 * group or other permission bit is exposed (never used); a read that throws,
 * or text that is not 64 lowercase hex, is unusable (the reason never quotes
 * the text).
 */
export function readLocalKey(read: () => { text: string; mode: number } | null): LocalKeyRead {
  let file: { text: string; mode: number } | null;
  try {
    file = read();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    return { state: "unusable", reason: `unreadable (${typeof code === "string" ? code : "error"})` };
  }
  if (file === null) return { state: "absent" };
  if ((file.mode & 0o077) !== 0) return { state: "exposed", mode: file.mode & 0o777 };
  const key = LocalDefinitionKey.parse(file.text);
  return key ? { state: "ok", key } : { state: "unusable", reason: "not 64 hex characters" };
}

/** A format-2 baseline holding at least one mined or flywheel reference (those need the local key). */
export function holdsKeyedReferences(b: EvalBaseline | null | Error): boolean {
  if (b === null || b instanceof Error || !isPerCaseBaseline(b)) return false;
  return Object.values(b.references).some((byCase) =>
    Object.values(byCase ?? {}).some((ref) => ref.source !== "seed"),
  );
}

/**
 * A format-2 baseline made with a key: it holds mined / flywheel references,
 * or records a `definitionKeyId` (its population lists may hold keyed
 * digests even when no keyed case is referenced).
 */
function dependsOnLocalKey(b: EvalBaseline | null | Error): boolean {
  if (b === null || b instanceof Error || !isPerCaseBaseline(b)) return false;
  return b.definitionKeyId !== undefined || holdsKeyedReferences(b);
}

/**
 * True when a format-2 baseline was not made with the key of id `keyId`: it
 * records another `definitionKeyId`, or none while holding mined / flywheel
 * references (which key made them cannot be told). A baseline with seed
 * references only and no id never mismatches.
 */
export function localKeyMismatch(b: EvalBaseline | null | Error, keyId: string): boolean {
  if (b === null || b instanceof Error || !isPerCaseBaseline(b)) return false;
  return b.definitionKeyId === undefined ? holdsKeyedReferences(b) : b.definitionKeyId !== keyId;
}

/**
 * The line that restores the key file's owner-only mode, run from the
 * repository root ({@link readLocalKey} refuses a key with any group or
 * other permission bit).
 */
export const LOCAL_KEY_MODE_FIX = `chmod 600 ${LOCAL_KEY_PATH}`;

/**
 * The tail of the lost-key and other-key refusals: copying the key that made
 * the references costs nothing; only without it, what to move aside (the gate
 * never overwrites a key file and makes one only where none exists), how to
 * rebuild, on which tree, and what to commit.
 */
const RECOVER_KEY_OR_REBUILD = `if another checkout holds the key these references were made with, copy its ${LOCAL_KEY_PATH} here (mode 600) and rerun; only if that key is gone, rebuild every reference: if a key file is at ${LOCAL_KEY_PATH}, first rename it within the same folder (for example to definition-key.old; the gate never overwrites a key file and makes a new one only where none exists), then rebuild in two capture runs: npm run eval:gate -- --run --reset-baseline (${CAPTURE_TREE_NOTE}), then ${SECOND_HIT_REMEDY}; commit src/tuning/eval-baseline.json after each`;

/** The refusal of a compare or append whose keyed references cannot be matched. */
export const LOCAL_KEY_LOST = `the local definition key (${LOCAL_KEY_PATH}) is missing, unreadable or malformed, so the references of rated and mined cases cannot be matched (they are never re-referenced as changed); ${RECOVER_KEY_OR_REBUILD}`;

/** The refusal of a compare or append whose baseline was made with another key. */
export const LOCAL_KEY_MISMATCH = `this checkout's local definition key (${LOCAL_KEY_PATH}) is not the one these references were made with (they were made with another key; with this key every rated and mined case would read as changed); ${RECOVER_KEY_OR_REBUILD}`;

/**
 * What a `--run` does with the local key, decided BEFORE any spend:
 *  - refuse: a key file open to group or others, in every mode (never used);
 *  - use: the key file holds a valid key — unless a compare or an append
 *    finds the baseline made with another key ({@link localKeyMismatch}):
 *    refuse ({@link LOCAL_KEY_MISMATCH});
 *  - refuse ({@link LOCAL_KEY_LOST}): a compare or an append against a
 *    baseline made with a key ({@link dependsOnLocalKey}), with no usable key;
 *  - create: no key file and nothing depends on one (a first full capture,
 *    `--reset-baseline`, or a baseline with seed references only and no key id);
 *  - refuse: a key file that is unusable where a key would be created (it
 *    is never overwritten);
 *  - none: an experiment without a usable key (it never creates one; its
 *    per-case rows carry no reference).
 */
export function localKeyPlan(i: {
  mode: "compare" | "append" | "reset" | "experiment";
  baseline: EvalBaseline | null | Error;
  key: LocalKeyRead;
}):
  | { action: "use"; key: LocalDefinitionKey }
  | { action: "create" }
  | { action: "none" }
  | { action: "refuse"; reason: string } {
  const judged = i.mode === "compare" || i.mode === "append";
  if (i.key.state === "exposed") {
    return {
      action: "refuse",
      reason: `the local definition key (${LOCAL_KEY_PATH}) has mode ${i.key.mode.toString(8).padStart(4, "0")}: users other than its owner have permissions on it, so it is never used; make it readable by its owner only, from the repository root: ${LOCAL_KEY_MODE_FIX}, then rerun`,
    };
  }
  if (i.key.state === "ok") {
    if (judged && localKeyMismatch(i.baseline, localKeyId(i.key.key))) {
      return { action: "refuse", reason: LOCAL_KEY_MISMATCH };
    }
    return { action: "use", key: i.key.key };
  }
  if (i.mode === "experiment") return { action: "none" };
  if (judged && dependsOnLocalKey(i.baseline)) {
    return { action: "refuse", reason: LOCAL_KEY_LOST };
  }
  if (i.key.state === "absent") return { action: "create" };
  return {
    action: "refuse",
    reason: `the local definition key (${LOCAL_KEY_PATH}) is ${i.key.reason} and is never overwritten; move it aside and rerun (a new key is made when none exists)`,
  };
}

/** The scored categories, in the order references and flips are listed. */
export const REFERENCE_CATEGORIES = [
  "tool_selection",
  "scope_prompt",
  "scope_accuracy",
  "classification",
] as const satisfies readonly ScoredCategory[];

export type PartCounts = Record<ScoredCategory, number>;

const zeroCounts = (): PartCounts => ({
  tool_selection: 0,
  scope_prompt: 0,
  scope_accuracy: 0,
  classification: 0,
});

type ReferenceStatus = "shared" | "new" | "changed";

function definitionOf(
  defs: ReadonlyMap<string, CaseDefinition>,
  c: Pick<CaseScore, "category" | "caseId">,
): CaseDefinition {
  const category = c.category === "scope_prompt" ? "scope_accuracy" : c.category;
  const d = defs.get(definitionKey(category, c.caseId));
  if (!d) throw new Error(`no case definition for ${c.category} case ${c.caseId}`);
  return d;
}

/** shared = referenced with today's definition; changed = referenced with another; new = none. */
function referenceStatus(
  references: CaseReferences,
  c: Pick<CaseScore, "category" | "caseId">,
  defs: ReadonlyMap<string, CaseDefinition>,
): { status: ReferenceStatus; def: CaseDefinition; ref?: CaseReference } {
  const def = definitionOf(defs, c);
  const ref = references[c.category]?.[def.id];
  if (!ref) return { status: "new", def };
  return { status: ref.def === def.def ? "shared" : "changed", def, ref };
}

/** A shared case whose score fell below its reference. */
export interface ReferenceFlip {
  category: ScoredCategory;
  caseId: string;
  source: CaseSourceGroup;
  reference: number;
  candidate: number;
  /** tool_selection only: what the candidate's probe did. */
  outcome?: ProbeOutcome;
}

export interface SharedComparison {
  /** Scored rows today, per part. */
  active: PartCounts;
  /** Rows with a reference of the same definition, scored (the only ones judged); `notReproduced` rows are not in it. */
  shared: PartCounts;
  /** Rows with no reference: scored and reported, never judged. */
  newCases: PartCounts;
  /** Rows whose reference has another definition: another case, not judged. */
  changed: PartCounts;
  /** New tool_selection rows: how many hit, and by source. */
  newToolSelection: { hits: number; bySource: Record<CaseSourceGroup, number> };
  /** Shared rows whose weight today differs from the referenced one (today's is used). */
  weightChanged: number;
  /** References with no row today (retired, deleted, excluded): kept, not compared. */
  gone: number;
  /** The tool_selection part of {@link gone}: references whose case has no scored row in this run (erased, retired, deleted, excluded). */
  goneToolSelection: number;
  /** The references of the shared rows, today's weights, the scorer's formula. */
  incumbent: { compositeScore: number; subscores: EvalSubscores };
  /** The run's scores of the same rows, same weights, same formula. */
  candidate: { compositeScore: number; subscores: EvalSubscores };
  /** Candidate below reference, flywheel cases first (see {@link compareShared}). */
  flips: ReferenceFlip[];
  /** Shared rows scored above their reference. */
  improved: number;
  /**
   * Shared tool_selection rows whose reference is exactly 0 (a miss): not
   * scored (in neither composite, no flip, no improvement). Counted per
   * source; `hitNow` = how many of them hit in this run (shown only).
   */
  notReproduced: { total: number; bySource: Record<CaseSourceGroup, number>; hitNow: number };
  /** Summed today's weight of the scored shared tool_selection rows. */
  scoredToolWeight: number;
}

const FLIP_SOURCE_ORDER: Record<CaseSourceGroup, number> = { flywheel: 0, mined: 1, seed: 2 };

/**
 * Compare a run with the per-case references over the SHARED rows only. Both
 * composites come from `computeCompositeScore` (the scorer's own formula) on
 * the same rows with TODAY's weights: the incumbent with each row's reference
 * score, the candidate with its score in this run. A row with no reference,
 * or with a reference of another definition, never enters either side.
 * A flip is a shared row scored below its reference (tool_selection and
 * classification score 0/1, so a hit that became a miss; scope rows have
 * partial credit). Flips are ordered by part (tool_selection, scope_prompt,
 * scope_accuracy, classification), then source (flywheel, mined, seed), then
 * case id. A shared tool_selection row whose reference is exactly 0 is not
 * reproduced: it enters neither side, counts no flip and no improvement, and
 * is counted in `notReproduced` (a partial reference is scored as usual).
 */
export function compareShared(
  references: CaseReferences,
  perCase: CaseScore[],
  defs: ReadonlyMap<string, CaseDefinition>,
): SharedComparison {
  const out = {
    active: zeroCounts(),
    shared: zeroCounts(),
    newCases: zeroCounts(),
    changed: zeroCounts(),
    newToolSelection: { hits: 0, bySource: { seed: 0, mined: 0, flywheel: 0 } },
    weightChanged: 0,
    gone: 0,
    goneToolSelection: 0,
    flips: [] as ReferenceFlip[],
    improved: 0,
    notReproduced: { total: 0, bySource: { seed: 0, mined: 0, flywheel: 0 }, hitNow: 0 },
    scoredToolWeight: 0,
  };
  const incumbentRows: CaseScore[] = [];
  const candidateRows: CaseScore[] = [];
  const seen = new Map<ScoredCategory, Set<string>>();
  for (const c of perCase) {
    if (c.excluded) continue;
    out.active[c.category]++;
    const { status, def, ref } = referenceStatus(references, c, defs);
    if (!seen.has(c.category)) seen.set(c.category, new Set());
    seen.get(c.category)!.add(def.id);
    if (status === "new") {
      out.newCases[c.category]++;
      if (c.category === "tool_selection") {
        out.newToolSelection.bySource[def.source]++;
        if (c.score >= 1 && c.details.error === undefined) out.newToolSelection.hits++;
      }
      continue;
    }
    if (status === "changed") {
      out.changed[c.category]++;
      continue;
    }
    if (c.category === "tool_selection" && ref!.score === 0) {
      out.notReproduced.total++;
      out.notReproduced.bySource[def.source]++;
      if (c.score >= 1 && c.details.error === undefined) out.notReproduced.hitNow++;
      continue;
    }
    out.shared[c.category]++;
    const weight = c.weight ?? 1.0;
    if (c.category === "tool_selection") out.scoredToolWeight += weight;
    if (Math.abs(ref!.weight - weight) > 1e-9) out.weightChanged++;
    incumbentRows.push({ caseId: c.caseId, category: c.category, score: ref!.score, weight, details: {} });
    candidateRows.push({ ...c, weight });
    if (c.score < ref!.score) {
      out.flips.push({
        category: c.category,
        caseId: c.caseId,
        source: def.source,
        reference: ref!.score,
        candidate: c.score,
        ...(c.category === "tool_selection" && { outcome: probeOutcome(c) }),
      });
    } else if (c.score > ref!.score) {
      out.improved++;
    }
  }
  for (const category of REFERENCE_CATEGORIES) {
    const today = seen.get(category) ?? new Set<string>();
    for (const digest of Object.keys(references[category] ?? {})) {
      if (!today.has(digest)) {
        out.gone++;
        if (category === "tool_selection") out.goneToolSelection++;
      }
    }
  }
  const partOrder = (c: ScoredCategory) =>
    (REFERENCE_CATEGORIES as readonly ScoredCategory[]).indexOf(c);
  out.flips.sort(
    (a, b) =>
      partOrder(a.category) - partOrder(b.category) ||
      FLIP_SOURCE_ORDER[a.source] - FLIP_SOURCE_ORDER[b.source] ||
      (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0),
  );
  return {
    ...out,
    incumbent: computeCompositeScore(incumbentRows),
    candidate: computeCompositeScore(candidateRows),
  };
}

/**
 * Enough shared cases for a verdict? Every part with scored rows today needs
 * at least one shared row (an empty part would score 0 in the formula), and
 * the shared tool_selection rows (scored plus not reproduced) must be at
 * least {@link MIN_PROBED_SHARE} of today's probed ones; and the scored
 * tool_selection weight must be at least {@link MIN_SCORED_TOOL_WEIGHT}.
 * Null = may judge; else the reason(s) to exit 2, then the cause: how many
 * baseline tool_selection references were not usable because their
 * definition changed or their case is absent from the run, and the capture
 * remedy. The floors are the same whatever the cause.
 */
export function sharedFloorRefusal(cmp: SharedComparison): string | null {
  const problems: string[] = [];
  const probed = cmp.active.tool_selection;
  const accounted = cmp.shared.tool_selection + cmp.notReproduced.total;
  if (accounted < MIN_PROBED_SHARE * probed) {
    problems.push(
      `tool_selection shared ${accounted} of ${probed} probed (need >= ${MIN_PROBED_SHARE * 100}%)`,
    );
  }
  for (const part of REFERENCE_CATEGORIES) {
    // tool_selection: "none scored" is refused by the share rule above or the scored-weight floor below.
    if (part === "tool_selection") continue;
    if (cmp.active[part] > 0 && cmp.shared[part] === 0) {
      problems.push(`${part} has no shared case (${cmp.active[part]} scored today)`);
    }
  }
  const reasons: string[] = [];
  if (problems.length > 0) {
    reasons.push(
      `the per-case references cover too little of today's population (${problems.join("; ")})`,
    );
  }
  // Same 1e-9 tolerance as a changed weight; a weight that is not a number is refused.
  const weight = cmp.scoredToolWeight;
  if (!(weight + 1e-9 >= MIN_SCORED_TOOL_WEIGHT)) {
    // Rounded down, so a refused weight never prints as the floor.
    const shown = (Math.floor(weight * 100 + 1e-9) / 100).toFixed(2);
    reasons.push(
      `too few reproducible tool_selection references (scored tool_selection weight ${shown}, need >= ${MIN_SCORED_TOOL_WEIGHT.toFixed(1)}; ${cmp.notReproduced.total} not reproduced, not scored)${cmp.notReproduced.total > 0 ? `; ${SECOND_HIT_REMEDY}; then run the compare again` : ""}`,
    );
  }
  if (reasons.length === 0) return null;
  // The cause, so a refusal is not read as a regression or as drift.
  reasons.push(floorCauseLine(cmp.changed.tool_selection, cmp.goneToolSelection));
  return reasons.join("; ");
}

/** The last clause of every {@link sharedFloorRefusal}: why references were not usable, and the remedy. */
function floorCauseLine(changed: number, absent: number): string {
  return `not usable of the baseline's tool_selection references: ${changed} because their definition changed (an aged-out request changes it), ${absent} because their case is absent from this run (erased, retired, deleted or excluded); neither is a regression or drift; a capture run adds references for the changed and new cases (a tool_selection one is scored only once its case hit in two consecutive recorded runs, so this can take two capture runs): ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`;
}

/** Most flip rows printed; the per-case file has them all. */
export const FLIP_PRINT_CAP = 20;

const OUTCOME_LABEL: Record<ProbeOutcome, string> = {
  hitRound1: "hit",
  hitRound2Plus: "hit",
  forbiddenOnlyPass: "forbidden-only pass",
  violation: "violation",
  calledOther: "called-other",
  calledNothing: "called-nothing",
  errored: "errored",
};

/**
 * The per-case lines a compare prints (counts, ids and scores only — case
 * ids are printed today for excluded and scope_prompt rows too; no message
 * text). The verdict lines follow them.
 */
export function sharedComparisonLines(
  cmp: SharedComparison,
  cap: number = FLIP_PRINT_CAP,
): string[] {
  const n = cmp.newCases;
  const by = cmp.newToolSelection.bySource;
  const nr = cmp.notReproduced;
  const lines = [
    `  per-case reference: tool_selection shared ${cmp.shared.tool_selection} of ${cmp.active.tool_selection} probed (definition changed ${cmp.changed.tool_selection}, weight changed ${cmp.weightChanged}, referenced but not active today ${cmp.gone})`,
    `  not reproduced (reference = miss, not scored): ${nr.total} (flywheel ${nr.bySource.flywheel}, mined ${nr.bySource.mined}, seed ${nr.bySource.seed}); hit this run: ${nr.hitNow}`,
    `  shared: scope_prompt ${cmp.shared.scope_prompt} of ${cmp.active.scope_prompt} · scope_accuracy ${cmp.shared.scope_accuracy} of ${cmp.active.scope_accuracy} · classification ${cmp.shared.classification} of ${cmp.active.classification}`,
    `  new since the reference (scored, not judged): tool_selection ${n.tool_selection} (hit ${cmp.newToolSelection.hits} of ${n.tool_selection}; flywheel ${by.flywheel}, mined ${by.mined}, seed ${by.seed}) · scope_prompt ${n.scope_prompt} · scope_accuracy ${n.scope_accuracy} · classification ${n.classification}`,
  ];
  const changedOther = cmp.changed.scope_prompt + cmp.changed.scope_accuracy + cmp.changed.classification;
  if (changedOther > 0) {
    lines.push(
      `  definition changed (not judged): scope_prompt ${cmp.changed.scope_prompt} · scope_accuracy ${cmp.changed.scope_accuracy} · classification ${cmp.changed.classification}`,
    );
  }
  const f = (part: ScoredCategory) => cmp.flips.filter((x) => x.category === part).length;
  lines.push(
    `  flips reference-hit -> candidate-miss: ${cmp.flips.length} (tool_selection ${f("tool_selection")}, scope_prompt ${f("scope_prompt")}, scope_accuracy ${f("scope_accuracy")}, classification ${f("classification")}); miss -> hit: ${cmp.improved}`,
  );
  for (const x of cmp.flips.slice(0, cap)) {
    lines.push(
      `    ${x.caseId}  ${x.category}  ${x.source}  reference ${x.reference.toFixed(2)} -> now ${x.candidate.toFixed(2)}${x.outcome ? `  ${OUTCOME_LABEL[x.outcome]}` : ""}`,
    );
  }
  if (cmp.flips.length > cap) {
    lines.push(`    … and ${cmp.flips.length - cap} more (all in the per-case file)`);
  }
  if (cmp.flips.length > 0) {
    lines.push(
      "  (a single flip can be run-to-run noise; the verdict is the shared-population delta)",
    );
  }
  return lines;
}

/**
 * Per-case output rows with their reference: status (shared / new /
 * changed), the reference score (null when none), whether the row is a
 * flip, and `notReproduced: true` on a shared tool_selection row whose
 * reference is 0 (not scored, {@link compareShared}). Excluded rows and a
 * baseline without references: rows unchanged. References captured under
 * another scoring version (`scoringVersion` ≠ {@link SCORING_VERSION}; a run
 * that skips the pre-spend refusal reads them: an experiment, a reset) are
 * never compared: every scored row gets status `"stale"`, no score, no flip
 * ({@link percaseStaleLine} says so).
 */
export function percaseReferenceRows(
  rows: CaseScore[],
  references: CaseReferences | undefined,
  scoringVersion: number | undefined,
  defs: ReadonlyMap<string, CaseDefinition>,
): Array<
  CaseScore & {
    reference?: { status: ReferenceStatus | "stale"; score: number | null; flip: boolean; notReproduced?: true };
  }
> {
  if (!references) return rows;
  if (scoringVersion !== SCORING_VERSION) {
    return rows.map((c) =>
      c.excluded ? c : { ...c, reference: { status: "stale" as const, score: null, flip: false } },
    );
  }
  return rows.map((c) => {
    if (c.excluded) return c;
    const { status, ref } = referenceStatus(references, c, defs);
    const score = ref ? ref.score : null;
    const notReproduced = status === "shared" && c.category === "tool_selection" && score === 0;
    return {
      ...c,
      reference: {
        status,
        score,
        flip: status === "shared" && c.score < (score as number),
        ...(notReproduced && { notReproduced: true as const }),
      },
    };
  });
}

/**
 * The line printed beside the per-case file when its rows carry no reference
 * because the stored references are of another scoring version
 * ({@link percaseReferenceRows}); null when they were used or there are none.
 */
export function percaseStaleLine(
  references: CaseReferences | undefined,
  scoringVersion: number | undefined,
): string | null {
  if (!references || scoringVersion === SCORING_VERSION) return null;
  return `[eval-gate] per-case results: the stored references are of another scoring version (scoringVersion ${scoringVersion ?? "not recorded"}, current ${SCORING_VERSION}) and were not used; every scored row's reference status is "stale" (no reference score, no flip).`;
}

// ------------------------------------------- tool_selection hit streaks

/**
 * Repo-relative path of the local streak record, beside the local key (the
 * folder is git-ignored; the file is never committed).
 */
export const STREAK_RECORD_PATH = "data/eval-gate/streaks.json";

/** Shape generation of the streak record. */
export const STREAK_RECORD_FORMAT = 1;

/** One tool_selection case in the streak record. */
export interface StreakEntry {
  /** Its definition digest ({@link CaseDefinition.def}) in the run that set the streak. */
  def: string;
  /** Consecutive recorded scored runs (at most 2) in which it hit with this definition. */
  streak: 0 | 1 | 2;
  /** Stamp of the run that set it. */
  lastRunAt: string;
}

/**
 * The local record of consecutive tool_selection hits: digests only (the
 * case's id digest and definition digest, as in the baseline), no ids, no
 * text. Holds exactly the tool_selection cases of the last recorded run.
 */
export interface StreakRecord {
  format: typeof STREAK_RECORD_FORMAT;
  /** {@link localKeyId} of the key its digests were made with. */
  keyId: string;
  /** {@link SCORING_VERSION} of the run that wrote it. */
  scoringVersion: number;
  /** Stamp of the run that wrote it ("" in an empty record). */
  lastRunAt: string;
  /** Case id digest ({@link CaseDefinition.id}) → its streak. */
  cases: Record<string, StreakEntry>;
}

/** A record with no case (no streak), for this key and scoring version. */
export function emptyStreakRecord(keyId: string, scoringVersion: number): StreakRecord {
  return { format: STREAK_RECORD_FORMAT, keyId, scoringVersion, lastRunAt: "", cases: {} };
}

/** A hit, for the streak: score exactly 1, no error, not excluded. */
function isStreakHit(c: CaseScore): boolean {
  return c.score === 1 && c.details.error === undefined && !c.excluded;
}

const STREAK_LOSS_NOTE =
  "an empty or lost record only delays raising a miss reference to 1 (that needs two consecutive hits); it never raises or lowers a reference by itself";

/**
 * Read the streak record's text (null = no file) against today's key id and
 * scoring version. A file that is not JSON, has another format, another key
 * id, another scoring version or a wrong shape reads as an EMPTY record with
 * one line saying why — never a refusal; so does an absent file, with the
 * line that says it is created by this run. `line` is null for a good record.
 */
export function parseStreakRecord(
  text: string | null,
  keyId: string,
  scoringVersion: number,
): { record: StreakRecord; line: string | null } {
  const empty = emptyStreakRecord(keyId, scoringVersion);
  if (text === null) {
    return {
      record: empty,
      line: `[eval-gate] streak record ${STREAK_RECORD_PATH}: none existed, so it started empty (no case had a hit streak) and this run created it (mode 600, never committed); ${STREAK_LOSS_NOTE}.`,
    };
  }
  const why = streakRecordProblem(text, keyId, scoringVersion);
  if (why === null) return { record: JSON.parse(text) as StreakRecord, line: null };
  return {
    record: empty,
    line: `[eval-gate] streak record ${STREAK_RECORD_PATH} ${why}, so it is read as empty (no case has a hit streak) and replaced by the next recorded run; ${STREAK_LOSS_NOTE}.`,
  };
}

/** Null when `text` is a good streak record for this key and scoring version; else what is wrong. */
function streakRecordProblem(text: string, keyId: string, scoringVersion: number): string | null {
  let r: unknown;
  try {
    r = JSON.parse(text);
  } catch {
    return "is not valid JSON";
  }
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObject(r)) return "is not an object";
  if (r.format !== STREAK_RECORD_FORMAT) return `has another format (expected ${STREAK_RECORD_FORMAT})`;
  if (r.keyId !== keyId) return "was made with another local definition key";
  if (r.scoringVersion !== scoringVersion) return `comes from another scoring version (expected ${scoringVersion})`;
  if (typeof r.lastRunAt !== "string") return "is malformed (lastRunAt is not a string)";
  if (!isObject(r.cases)) return "is malformed (cases is not an object)";
  for (const [digest, e] of Object.entries(r.cases)) {
    if (
      !HEX16.test(digest) ||
      !isObject(e) ||
      typeof e.def !== "string" ||
      !HEX16.test(e.def) ||
      !(e.streak === 0 || e.streak === 1 || e.streak === 2) ||
      typeof e.lastRunAt !== "string"
    ) {
      return "is malformed (a case entry is not a 16-hex digest with a 16-hex def, a streak of 0, 1 or 2 and a lastRunAt string)";
    }
  }
  return null;
}

/**
 * The streak record after this run. Every tool_selection row of the run is
 * recorded under its id digest with today's definition digest: a hit (score
 * exactly 1, no error, not excluded) gets min(2, previous streak + 1), where
 * the previous streak counts only when the case was recorded by the previous
 * recorded run (its stamp equals the record's), with the same definition, in
 * a record of this key and scoring version — else it starts over at 1; any
 * other outcome (miss, partial score, excluded, errored) gets 0. A case with
 * no row in this run is dropped (it starts over when it comes back).
 */
export function nextStreakRecord(i: {
  prev: StreakRecord;
  perCase: CaseScore[];
  defs: ReadonlyMap<string, CaseDefinition>;
  keyId: string;
  /** This run's stamp (ISO time). */
  runAt: string;
}): StreakRecord {
  const sameKind = i.prev.keyId === i.keyId && i.prev.scoringVersion === SCORING_VERSION;
  const cases: Record<string, StreakEntry> = {};
  for (const c of i.perCase) {
    if (c.category !== "tool_selection") continue;
    const d = definitionOf(i.defs, c);
    const p = sameKind ? i.prev.cases[d.id] : undefined;
    const carried =
      p !== undefined && p.lastRunAt === i.prev.lastRunAt && p.def === d.def ? p.streak : 0;
    cases[d.id] = {
      def: d.def,
      streak: isStreakHit(c) ? (Math.min(2, carried + 1) as 1 | 2) : 0,
      lastRunAt: i.runAt,
    };
  }
  return {
    format: STREAK_RECORD_FORMAT,
    keyId: i.keyId,
    scoringVersion: SCORING_VERSION,
    lastRunAt: i.runAt,
    cases: Object.fromEntries(Object.entries(cases).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  };
}

/**
 * Whether a run writes the streak record: a scored default run (`--run`, not
 * an experiment, no errored tool_selection probe) that reached a decision —
 * PASS, FAIL or a capture — or a compare with no verdict only because of
 * population drift and/or the shared-case floor (its outcomes are real).
 * Never a DRY run, an experiment, a run with an errored probe, a refused
 * capture, a compare without per-case references or one whose scope_prompt
 * replay was refused.
 */
export function streakRecordWrite(i: {
  run: boolean;
  experiment: boolean;
  erroredProbes: number;
  action: GateAction;
  /** The {@link gateDecision} inputs that tell a refusal's cause. */
  inputs: Pick<GateDecisionInput, "updateBaseline" | "promptRefusal" | "driftError" | "floorRefusal" | "shared">;
}): boolean {
  if (!i.run || i.experiment || i.erroredProbes > 0) return false;
  if (i.action !== "refuse") return true;
  const r = i.inputs;
  if (r.updateBaseline || r.shared === null || r.promptRefusal !== null) return false;
  return r.driftError !== null || r.floorRefusal !== null;
}

export interface BaselineWriteInput {
  /** The prior file, read fresh at write time ({@link writePrior}). */
  prior: Partial<EvalBaseline>;
  /** append: add / re-reference only; reset: rebuild every reference from this run. */
  mode: "append" | "reset";
  perCase: CaseScore[];
  defs: ReadonlyMap<string, CaseDefinition>;
  probedIds: string[];
  excludedIds: string[];
  scopePromptIds: string[];
  /** {@link localKeyId} of the key `defs` were made with (stored as `definitionKeyId`). */
  keyId: string;
  /** ISO time of the write. */
  capturedAt: string;
  model: string;
  classifierPromptSha256: string;
  classifierJevEnabled: boolean;
  /**
   * The streak record AFTER this run ({@link nextStreakRecord}, made with
   * `keyId`): a tool_selection reference is written as 1 only for a case that
   * hit in this run with a streak of 2 there ({@link confirmedHit}).
   */
  streaks: StreakRecord;
}

export interface BaselineWriteResult {
  baseline: EvalBaseline;
  /** References added for cases that had none. */
  added: number;
  /** References replaced because the case's definition changed. */
  rereferenced: number;
  /** Existing references of this run's cases left untouched. */
  kept: number;
  /** reset only: prior references dropped. */
  discarded: number;
  /** Existing tool_selection references of 0 raised to 1: the case hit in two consecutive scored runs. */
  raisedFromMiss: number;
  /** tool_selection references written as 0 for a case that hit in this run but not in the scored run before. */
  waitingForSecondHit: number;
}

/**
 * True when this row hit (score exactly 1, no error, not excluded) and the
 * streak record after this run, made with `keyId`, holds the case with
 * today's definition at a streak of 2: it hit in two consecutive scored runs.
 */
function confirmedHit(
  streaks: StreakRecord,
  keyId: string,
  c: CaseScore,
  def: CaseDefinition,
): boolean {
  const entry = streaks.keyId === keyId ? streaks.cases[def.id] : undefined;
  return isStreakHit(c) && entry !== undefined && entry.def === def.def && entry.streak === 2;
}

/**
 * Throws when `next` holds a tool_selection reference lower than the `prior`
 * reference of the same case and definition. An append or a PASS adoption
 * never lowers one, so a throw here is a bug in the write, never an outcome.
 */
export function assertReferencesNotLowered(
  prior: CaseReferences | undefined,
  next: CaseReferences,
): void {
  for (const [digest, before] of Object.entries(prior?.tool_selection ?? {})) {
    const after = next.tool_selection?.[digest];
    if (after && after.def === before.def && after.score < before.score) {
      throw new Error(
        `tool_selection reference ${digest} would be lowered from ${before.score} to ${after.score}; an append or a PASS adoption never lowers a reference`,
      );
    }
  }
}

/**
 * The next baseline file. append (`--update-baseline`, and a default PASS):
 * every existing reference with today's definition is kept unchanged — a
 * fixed reference per case, so an accepted small loss never lowers the bar —
 * except a tool_selection reference of 0 whose case hit with a streak of 2,
 * which is raised to 1; a case with none gets this run's score, a case whose
 * definition changed is re-referenced, and references of cases absent today
 * stay. A prior without references (format 1, absent, unreadable) makes the
 * append a first full capture. reset (`--reset-baseline`): every reference
 * from this run. A tool_selection reference written from this run (new,
 * changed or reset) is 1 only for a hit with a streak of 2, else 0 (a hit,
 * a partial score or a miss); the other categories take this run's score.
 * Rows whose evaluation errored are never referenced. Epsilon carries over.
 * An append that would lower a tool_selection reference throws
 * ({@link assertReferencesNotLowered}).
 */
export function nextBaseline(i: BaselineWriteInput): BaselineWriteResult {
  const priorRefs =
    i.mode === "append" && isPerCaseBaseline(i.prior as EvalBaseline)
      ? (i.prior.references as CaseReferences)
      : undefined;
  const references: CaseReferences = {};
  for (const category of REFERENCE_CATEGORIES) {
    if (priorRefs?.[category]) references[category] = { ...priorRefs[category] };
  }
  const at = i.capturedAt.slice(0, 10);
  let added = 0;
  let rereferenced = 0;
  let kept = 0;
  let raisedFromMiss = 0;
  let waitingForSecondHit = 0;
  for (const c of i.perCase) {
    if (c.excluded || c.details.error !== undefined) continue;
    const { status, def, ref } = referenceStatus(references, c, i.defs);
    const tool = c.category === "tool_selection";
    const confirmed = tool && confirmedHit(i.streaks, i.keyId, c, def);
    if (status === "shared") {
      if (confirmed && ref!.score === 0) {
        references.tool_selection![def.id] = { ...ref!, score: 1, weight: c.weight ?? 1.0, at };
        raisedFromMiss++;
      } else {
        kept++;
      }
      continue;
    }
    if (status === "new") added++;
    else rereferenced++;
    if (tool && !confirmed && isStreakHit(c)) waitingForSecondHit++;
    (references[c.category] ??= {})[def.id] = {
      score: tool ? (confirmed ? 1 : 0) : c.score,
      weight: c.weight ?? 1.0,
      source: def.source,
      def: def.def,
      at,
    };
  }
  if (priorRefs) assertReferencesNotLowered(priorRefs, references);
  let discarded = 0;
  if (i.mode === "reset" && isPerCaseBaseline(i.prior as EvalBaseline)) {
    for (const category of REFERENCE_CATEGORIES) {
      discarded += Object.keys(i.prior.references?.[category] ?? {}).length;
    }
  }
  const run = populationLists(i.defs, i.probedIds, i.excludedIds, i.scopePromptIds);
  // Keys sorted (and categories in a fixed order): the file's order never follows case-id order.
  const sortedReferences = (r: CaseReferences): CaseReferences => {
    const out: CaseReferences = {};
    for (const category of REFERENCE_CATEGORIES) {
      const m = r[category];
      if (m) out[category] = Object.fromEntries(Object.entries(m).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return out;
  };
  const union =(a: string[] | undefined, b: string[], minus: string[]) => {
    const drop = new Set(minus);
    return [...new Set([...(a ?? []), ...b])].filter((d) => !drop.has(d)).sort();
  };
  const population = priorRefs
    ? {
        // The run's observation wins: a case it excluded leaves the probed list.
        toolSelectionProbedIds: union(
          i.prior.toolSelectionProbedIds,
          run.toolSelectionProbedIds,
          run.toolSelectionExcludedIds,
        ),
        toolSelectionExcludedIds: union(
          i.prior.toolSelectionExcludedIds,
          run.toolSelectionExcludedIds,
          run.toolSelectionProbedIds,
        ),
        scopePromptCaseIds: union(i.prior.scopePromptCaseIds, run.scopePromptCaseIds, []),
      }
    : run;
  return {
    baseline: {
      baselineFormat: BASELINE_FORMAT,
      scoringVersion: SCORING_VERSION,
      definitionKeyId: i.keyId,
      epsilon: i.prior.epsilon ?? DEFAULT_EPSILON,
      capturedAt: i.capturedAt,
      model: i.model,
      classifierPromptSha256: i.classifierPromptSha256,
      classifierJevEnabled: i.classifierJevEnabled,
      ...population,
      references: sortedReferences(references),
      source:
        "Written by eval-gate (gate registry: src/tuning/gate-tools.ts): --update-baseline and a default compare that PASSes add references for cases without one; --reset-baseline rebuilds them all.",
      note: "One fixed reference score per case. A compare judges only the cases referenced here and active today, each against its own reference, with today's weights. epsilon is composite points on the 0-100 scale.",
    },
    added,
    rereferenced,
    kept,
    discarded,
    raisedFromMiss,
    waitingForSecondHit,
  };
}

/**
 * What a compare's verdict does to the baseline (ruling (g)), in one place:
 * null (nothing printed, nothing written) unless the verdict is PASS. A PASS
 * adopts its new cases — writes their references from the same run — only on
 * a default compare (no epsilon flag, no prompt-epsilon flag, not an
 * experiment), merged onto a FRESH read of the file ({@link writePrior}: a
 * reference that appeared during the run is kept). `readFresh` and `next`
 * (nextBaseline in append mode from that prior) are called only then. The
 * write also carries the raises of tool_selection references of 0 whose case
 * hit in two consecutive scored runs, and throws if it would lower a
 * tool_selection reference ({@link assertReferencesNotLowered}). The script
 * only writes `write` (when present) and prints `line`; a PASS that writes
 * nothing still exits 0.
 */
export function adoptionOnPass(i: {
  action: GateAction;
  epsilonFlag: boolean;
  promptEpsilonFlag: boolean;
  experiment: boolean;
  /** {@link localKeyId} of this run's key: a fresh read made with another is not written onto. */
  keyId: string;
  readFresh: () => EvalBaseline | null | Error;
  next: (prior: Partial<EvalBaseline>) => BaselineWriteResult;
}): { write?: EvalBaseline; line: string } | null {
  if (i.action !== "pass") return null;
  if (i.epsilonFlag || i.promptEpsilonFlag || i.experiment) {
    return {
      line: "[eval-gate] baseline untouched: a run with --epsilon, --prompt-epsilon or an experiment flag never adds references.",
    };
  }
  const p = writePrior({ mode: "pass", preRunPerCase: true, fresh: i.readFresh(), keyId: i.keyId });
  if ("refusal" in p) {
    return { line: `[eval-gate] The PASS stands, but no reference was added: ${p.refusal}.` };
  }
  const w = i.next(p.prior);
  assertReferencesNotLowered(p.prior.references, w.baseline.references ?? {});
  if (w.added + w.rereferenced + w.raisedFromMiss === 0) {
    return { line: "[eval-gate] baseline unchanged: every scored case already has a reference." };
  }
  return { write: w.baseline, line: baselineWriteLine(w, "pass") };
}

/** Default `--percase-out` of a `--run`: `data/eval-gate/percase-<UTC yyyymmddThhmmss>.json`. */
export function defaultPercasePath(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15);
  return `data/eval-gate/percase-${stamp}.json`;
}

// ------------------------------------------------------- per-case output

/**
 * An evaluator error string (`String(err)`, e.g. "TypeError: …") reduced to
 * its class name: the message could quote data.
 */
export function errorClassLabel(text: string): string {
  return /^([A-Za-z_$][\w$]*(?:Error|Exception))(?::|$)/.exec(text)?.[1] ?? "Error";
}

/** Per-case rows as `--percase-out` writes them: `details.error` → class name. */
export function percaseOutputRows<T extends { details: Record<string, unknown> }>(
  rows: T[],
): T[] {
  return rows.map((r) =>
    typeof r.details.error === "string"
      ? { ...r, details: { ...r.details, error: errorClassLabel(r.details.error) } }
      : r,
  );
}

/**
 * Where `--percase-out` may write: a file directly or deeper under the repo's
 * `data/` directory, in a directory git ignores, and not through a symlink.
 * Per-case output carries tool names and scores (no messages), but it is
 * derived from real traffic and never belongs in the public repo.
 * I/O is injected so the rule is unit-testable. Returns null when allowed,
 * else the refusal reason.
 */
export function percaseOutRefusal(
  file: string,
  deps: PathCheckDeps,
): string | null {
  return pathCheck(file, deps)?.reason ?? null;
}

/** The injected I/O of {@link percaseOutRefusal} and {@link pathCheck}. */
export interface PathCheckDeps {
  repoRoot: string;
  /** fs.realpathSync — throws when the path does not exist. */
  realpath: (p: string) => string;
  /** fs.lstatSync(p).isSymbolicLink(), false when absent. */
  isSymlink: (p: string) => boolean;
  /** `git check-ignore -q <dir>` succeeded. */
  isGitIgnored: (dir: string) => boolean;
}

/**
 * {@link percaseOutRefusal}'s check with what its refusal is about, in this
 * order: `"missing"` when the repo's `data/` or the path's folder does not
 * resolve and that folder is not a link (a dangling folder link is
 * `"folder"`); `"folder"` when the folder resolves outside `data/`; `"file"`
 * when the folder exists inside `data/` and the entry at the path itself is
 * a link; `"folder"` when the folder is not git-ignored (tested after the
 * link, so a link in such a folder is `"file"`). Null = allowed.
 */
export function pathCheck(
  file: string,
  deps: PathCheckDeps,
): { reason: string; about: "file" | "folder" | "missing" } | null {
  const abs = resolvePath(deps.repoRoot, file);
  let dataReal: string;
  let dirReal: string;
  try {
    dataReal = deps.realpath(joinPath(deps.repoRoot, "data"));
    dirReal = deps.realpath(dirnamePath(abs));
  } catch {
    return {
      reason: `parent directory of ${abs} (or the repo's data/) does not exist`,
      about: deps.isSymlink(dirnamePath(abs)) ? "folder" : "missing",
    };
  }
  const rel = relativePath(dataReal, dirReal);
  if (rel === ".." || rel.startsWith("../") || isAbsolutePath(rel)) {
    return { reason: `${abs} is outside the repo's data/ directory`, about: "folder" };
  }
  if (deps.isSymlink(abs)) return { reason: `${abs} is a symlink`, about: "file" };
  if (!deps.isGitIgnored(dirReal)) {
    return { reason: `${dirReal} is not gitignored`, about: "folder" };
  }
  return null;
}

/** The files `--percase-out` never writes: the local key and the streak record (repository-relative). */
export const PERCASE_RESERVED_PATHS = [LOCAL_KEY_PATH, STREAK_RECORD_PATH] as const;

/**
 * The per-case write never empties a file that is a reserved file
 * ({@link PERCASE_RESERVED_PATHS}) under any name: `target` is the `fstat` of
 * the per-case file opened without truncation (or a `stat` of an existing
 * one before the spend), `reserved` the device and inode of each reserved
 * file that exists. Refused when it is the same file as one of them, or has
 * more than one hard link. Null = may be truncated and written.
 */
export function percaseTargetRefusal(
  target: { dev: number; ino: number; nlink: number },
  reserved: Array<{ dev: number; ino: number }>,
): string | null {
  if (reserved.some((r) => r.dev === target.dev && r.ino === target.ino)) {
    return "it is the same file as a reserved path";
  }
  if (target.nlink > 1) {
    return `it has ${target.nlink} hard links; the per-case output is written only to a file with one`;
  }
  return null;
}

/**
 * `--percase-out` never names the local key ({@link LOCAL_KEY_PATH}) or the
 * streak record ({@link STREAK_RECORD_PATH}): the path, resolved against the
 * repository root like both of those (dot segments, a leading `./`, an
 * absolute spelling and a trailing slash resolve to the same path), is
 * compared with theirs. Paths only, no file-system call. Null = allowed.
 */
export function percaseOutReservedRefusal(file: string, repoRoot: string): string | null {
  const abs = resolvePath(repoRoot, file);
  const reserved = PERCASE_RESERVED_PATHS.map((p) => resolvePath(repoRoot, p));
  return reserved.includes(abs)
    ? `${abs} is a reserved path; leave --percase-out out for the default data/eval-gate/percase-<UTC yyyymmddThhmmss>.json, or name another file`
    : null;
}

/** The file-system calls of {@link writePrivateFile} (node:fs's, injected so the writer is tested). */
export interface PrivateFileDeps {
  openSync: (path: string, flags: number, mode: number) => number;
  fchmodSync: (fd: number, mode: number) => void;
  writeSync: (fd: number, text: string) => number;
  fsyncSync: (fd: number) => void;
  closeSync: (fd: number) => void;
  linkSync: (existingPath: string, newPath: string) => void;
  renameSync: (oldPath: string, newPath: string) => void;
  rmSync: (path: string, options: { force: true }) => void;
  constants: { O_CREAT: number; O_EXCL: number; O_WRONLY: number; O_NOFOLLOW: number };
  /** The unique part of the temp name: letters, digits, dots and dashes only. */
  tempTag: () => string;
}

/**
 * Write a private file (mode 600) whole: `text` goes to a NEW temp file
 * beside `path` (`<path>.<tag>.tmp`, created exclusively, never through a
 * link), flushed to disk before it is closed, then put in place:
 *  - "create-only": hard-linked to `path`, so an existing `path` (a file or
 *    a link) is never replaced or truncated — the link step fails (EEXIST)
 *    and the error is thrown to the caller;
 *  - "replace": renamed over `path`. Only a target named like the streak
 *    record ({@link STREAK_RECORD_PATH}) is accepted, so this mode can never
 *    replace the local key file ({@link LOCAL_KEY_PATH}) or any other.
 * No reader ever sees an empty or partial file; the temp name is removed in
 * every outcome, and nothing is ever opened for writing at `path` itself.
 */
export function writePrivateFile(
  path: string,
  text: string,
  deps: PrivateFileDeps,
  mode: "create-only" | "replace",
): void {
  if (mode === "replace" && basenamePath(path) !== basenamePath(STREAK_RECORD_PATH)) {
    throw new Error(`replace mode writes only ${basenamePath(STREAK_RECORD_PATH)}, never ${basenamePath(path)}`);
  }
  const tag = deps.tempTag();
  if (!/^[A-Za-z0-9.-]+$/.test(tag)) {
    throw new Error("the temp name tag must be letters, digits, dots or dashes");
  }
  const tmp = `${path}.${tag}.tmp`;
  const { O_CREAT, O_EXCL, O_WRONLY, O_NOFOLLOW } = deps.constants;
  try {
    const fd = deps.openSync(tmp, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600);
    try {
      deps.fchmodSync(fd, 0o600);
      if (deps.writeSync(fd, text) !== Buffer.byteLength(text)) {
        throw new Error("short write to the temp file");
      }
      deps.fsyncSync(fd);
    } finally {
      deps.closeSync(fd);
    }
    if (mode === "create-only") deps.linkSync(tmp, path);
    else deps.renameSync(tmp, path);
  } finally {
    deps.rmSync(tmp, { force: true });
  }
}

/**
 * Floor on the scope_prompt SUBSCORE (0-100) on a compare run, queue 3j R1
 * W1: the composite epsilon (2 points) would hide a prompt regression of up
 * to ~13 subscore points (scope_prompt is 0.15 of the composite). 10.0 fails
 * at 5 lost cases of 43 (2.33 points each). Override only with an explicit
 * `--prompt-epsilon=<n>` (refused by --update-baseline); the operator may
 * re-tune the constant.
 */
export const SCOPE_PROMPT_EPSILON = 10.0;

/**
 * `--prompt-epsilon=<n>`: absent = {@link SCOPE_PROMPT_EPSILON}; a value
 * that is not a finite number >= 0 is an error (exit 2) — never a silent
 * fallback that could widen the floor.
 */
export function parsePromptEpsilon(
  value: string | undefined,
): { ok: true; epsilon: number } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, epsilon: SCOPE_PROMPT_EPSILON };
  return parseNonNegativeFlag("--prompt-epsilon", value);
}

/**
 * `--epsilon=<n>` (queue 3j R2): absent = undefined ({@link resolveEpsilon}
 * then picks the baseline's value or the default); a value that is not a
 * finite number >= 0 is an error (exit 2), never a silent fallback.
 */
export function parseEpsilonFlag(
  value: string | undefined,
): { ok: true; epsilon: number | undefined } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, epsilon: undefined };
  return parseNonNegativeFlag("--epsilon", value);
}

function parseNonNegativeFlag(
  flag: string,
  value: string,
): { ok: true; epsilon: number } | { ok: false; error: string } {
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n < 0) {
    return { ok: false, error: `${flag} takes a number >= 0 (got "${value}")` };
  }
  return { ok: true, epsilon: n };
}

export type GateAction = "capture" | "pass" | "fail" | "refuse";

export interface GateDecisionInput {
  /** A capture (--update-baseline or --reset-baseline) vs a compare run. */
  updateBaseline: boolean;
  /** {@link baselineCaptureRefusal} of the run (read on capture only). */
  captureRefusal: string | null;
  /** {@link erroredProbeRefusal} of the run (read on compare only). */
  erroredRefusal: string | null;
  /** {@link scopePromptRefusal} of the run (both paths). */
  promptRefusal: string | null;
  /** {@link populationDrift}`.error` (read on compare only). */
  driftError: string | null;
  /** {@link sharedFloorRefusal} of the run (read on compare only). */
  floorRefusal: string | null;
  /**
   * {@link compareShared} of the run against the per-case references
   * (compare); null = no per-case baseline. The ONLY incumbent a compare
   * reads: there is no aggregate fallback.
   */
  shared: SharedComparison | null;
  /** Composite tolerance ({@link resolveEpsilon}). */
  epsilon: number;
  /** scope_prompt subscore floor tolerance ({@link parsePromptEpsilon}). */
  promptEpsilon: number;
}

export interface GateDecision {
  action: GateAction;
  /** Why refuse / fail (empty for capture / pass). */
  reasons: string[];
  /** Composite compare (compare runs that reached a verdict). */
  composite?: GateResult;
  /** scope_prompt floor (compare runs where both sides scored it). */
  prompt?: {
    incumbent: number;
    candidate: number;
    delta: number;
    epsilon: number;
    floor: number;
    regressed: boolean;
  };
  /**
   * Compare runs that reached a verdict: how many shared rows the composites
   * scored, and how many shared rows were not reproduced (not scored).
   */
  scored?: { shared: number; notReproduced: number };
}

/**
 * The gate's capture / verdict decision after the paid run, in one place so
 * the fail-closed rules are unit-tested (queue 3j R1 W3). Capture: refuse on
 * a capture refusal or a scope_prompt refusal, else capture. Compare: refuse
 * on no per-case baseline, an errored probe, a scope_prompt refusal,
 * population drift or too few shared cases; else, over the SHARED cases
 * only, FAIL when the candidate composite falls below the incumbent's −
 * epsilon OR the scope_prompt subscore below the incumbent's − promptEpsilon
 * (when shared scope_prompt rows exist), else PASS.
 */
export function gateDecision(i: GateDecisionInput): GateDecision {
  const present = (xs: Array<string | null>) =>
    xs.filter((x): x is string => x !== null);
  if (i.updateBaseline) {
    const reasons = present([i.captureRefusal, i.promptRefusal]);
    return reasons.length > 0 ? { action: "refuse", reasons } : { action: "capture", reasons: [] };
  }
  if (i.shared === null) {
    return {
      action: "refuse",
      reasons: [`baseline has no per-case references; capture them: ${CAPTURE_COMMAND}`],
    };
  }
  const reasons = present([i.erroredRefusal, i.promptRefusal, i.driftError, i.floorRefusal]);
  if (reasons.length > 0) return { action: "refuse", reasons };

  const { incumbent, candidate: run } = i.shared;
  // Same rows on both sides: scope_prompt is present on both or on neither.
  const baseScopePrompt = incumbent.subscores.scopePrompt;
  const hasBase = baseScopePrompt !== undefined;
  const hasRun = run.subscores.scopePrompt !== undefined;
  const composite = compareToBaseline(run.compositeScore, incumbent.compositeScore, i.epsilon);
  const out: GateDecision = {
    action: "pass",
    reasons: [],
    composite,
    scored: {
      shared: Object.values(i.shared.shared).reduce((n, x) => n + x, 0),
      notReproduced: i.shared.notReproduced.total,
    },
  };
  if (composite.regressed) {
    out.reasons.push(
      `composite ${composite.overall.toFixed(2)} < threshold ${composite.threshold.toFixed(2)} (incumbent ${composite.incumbent.toFixed(2)} - epsilon ${composite.epsilon})`,
    );
  }
  if (hasBase && hasRun) {
    const eps = Number.isFinite(i.promptEpsilon) && i.promptEpsilon >= 0 ? i.promptEpsilon : SCOPE_PROMPT_EPSILON;
    const floor = (baseScopePrompt as number) - eps;
    const candidate = run.subscores.scopePrompt as number;
    out.prompt = {
      incumbent: baseScopePrompt as number,
      candidate,
      delta: candidate - (baseScopePrompt as number),
      epsilon: eps,
      floor,
      regressed: candidate < floor,
    };
    if (out.prompt.regressed) {
      out.reasons.push(
        `scope_prompt ${candidate.toFixed(2)} < floor ${floor.toFixed(2)} (incumbent ${(baseScopePrompt as number).toFixed(2)} - prompt epsilon ${eps})`,
      );
    }
  }
  if (out.reasons.length > 0) out.action = "fail";
  return out;
}

/**
 * The lines a compare that reached a verdict prints (pass / fail): the
 * shared-population composite (with how many shared cases it scored and how
 * many were not reproduced), threshold, scope_prompt floor and verdict.
 */
export function verdictLines(decision: GateDecision): string[] {
  const g = decision.composite!;
  const pr = decision.prompt;
  const s = decision.scored!;
  return [
    `\n  shared-population incumbent ${g.incumbent.toFixed(2)}  candidate ${g.overall.toFixed(2)}  delta ${g.delta >= 0 ? "+" : ""}${g.delta.toFixed(2)}`,
    `  composite on ${s.shared} scored shared cases (${s.notReproduced} not reproduced, not scored)`,
    `  threshold ${g.threshold.toFixed(2)} (incumbent - epsilon ${g.epsilon})`,
    pr
      ? `  scope_prompt incumbent ${pr.incumbent.toFixed(2)}  candidate ${pr.candidate.toFixed(2)}  delta ${pr.delta >= 0 ? "+" : ""}${pr.delta.toFixed(2)}  floor ${pr.floor.toFixed(2)} (incumbent - prompt epsilon ${pr.epsilon})`
      : "  scope_prompt: no shared scope_prompt case (no floor)",
    decision.action === "fail"
      ? `\nVERDICT: FAIL — ${decision.reasons.join("; ")}. Do NOT ship this change.`
      : "\nVERDICT: PASS — no regression beyond tolerance on the shared cases.",
  ];
}

/**
 * The line a written baseline prints (capture, reset, or a PASS adopting new
 * cases), with the tool_selection references raised from 0 and the new ones
 * written as 0 that wait for a second consecutive hit; `firstCapture`: an
 * append onto a file without per-case references (absent, or an older
 * aggregate-only file), whose content the write replaces in place. A reset
 * or a first capture with cases waiting ends with {@link SECOND_HIT_REMEDY}.
 */
export function baselineWriteLine(
  w: BaselineWriteResult,
  mode: "append" | "reset" | "pass",
  firstCapture = false,
): string {
  const n = w.added + w.rereferenced;
  const streaks = `raised from miss: ${w.raisedFromMiss} (two consecutive hits); new, waiting for a second hit: ${w.waitingForSecondHit}`;
  if (mode === "pass") {
    const parts = [
      ...(w.added > 0 ? [`gained ${w.added} reference(s)`] : []),
      ...(w.rereferenced > 0 ? [`re-referenced ${w.rereferenced} changed case(s)`] : []),
    ];
    return `[eval-gate] baseline ${parts.length > 0 ? parts.join(", ") : "gained no new reference"} from this PASS; ${streaks} (commit src/tuning/eval-baseline.json)`;
  }
  // After a reset or a first capture the hits wait at 0: say how they become 1.
  const remedy = w.waitingForSecondHit > 0 ? `; then ${SECOND_HIT_REMEDY}` : "";
  if (mode === "reset") {
    return `[eval-gate] RESET: ${w.discarded} reference(s) discarded, ${n} written; ${streaks} (commit src/tuning/eval-baseline.json)${remedy}`;
  }
  const first = firstCapture
    ? "first per-case capture: src/tuning/eval-baseline.json held no per-case references (it was absent or an older aggregate-only file); its old content was replaced in place, not moved beside it (git history keeps it if it was committed). "
    : "";
  return `[eval-gate] ${first}references: added ${w.added}, re-referenced ${w.rereferenced} changed case(s), kept ${w.kept} unchanged; ${streaks} (commit src/tuning/eval-baseline.json)${firstCapture ? remedy : ""}`;
}

export type Verdict = "PASS" | "FAIL";

export interface GateResult {
  verdict: Verdict;
  /** Candidate composite score just measured (0-100). */
  overall: number;
  /** Incumbent composite score from the stored baseline (0-100). */
  incumbent: number;
  /** Tolerance actually applied (composite points). */
  epsilon: number;
  /** incumbent - epsilon; the candidate must be >= this to PASS. */
  threshold: number;
  /** overall - incumbent. Negative = candidate scored lower than incumbent. */
  delta: number;
  /** True when the candidate fell below the tolerance floor. */
  regressed: boolean;
}

/**
 * Default regression tolerance, in composite points on the 0-100 scale.
 *
 * The brief's suggested "0.02" was expressed on a 0-1 score scale; the scorer
 * here reports 0-100, so ×100 = 2.0 points. Two points comfortably absorbs the
 * ~0.5-1 point run-to-run wobble of the LLM tool_selection metric while still
 * failing loudly on a gross tool-adherence collapse (the Sonnet-5 failure mode).
 */
export const DEFAULT_EPSILON = 2.0;

/**
 * Resolve the tolerance to apply: an explicit CLI override wins, else the
 * baseline file's value, else {@link DEFAULT_EPSILON}. Negative / non-finite
 * values are rejected (fall through to the next source) so a bad flag or a
 * corrupted file can never widen the gate to "always pass".
 */
export function resolveEpsilon(
  fileEpsilon?: number,
  flagEpsilon?: number,
): number {
  for (const candidate of [flagEpsilon, fileEpsilon]) {
    if (
      candidate !== undefined &&
      Number.isFinite(candidate) &&
      candidate >= 0
    ) {
      return candidate;
    }
  }
  return DEFAULT_EPSILON;
}

/**
 * Compare a freshly measured composite score against the stored incumbent.
 *
 * PASS iff `overall >= incumbent - epsilon`. FAIL (a regression beyond
 * tolerance) otherwise. Boundary is inclusive: landing exactly on the threshold
 * PASSes.
 */
export function compareToBaseline(
  overall: number,
  incumbent: number,
  epsilon: number = DEFAULT_EPSILON,
): GateResult {
  if (!Number.isFinite(overall) || !Number.isFinite(incumbent)) {
    throw new Error(
      `compareToBaseline: non-finite input (overall=${overall}, incumbent=${incumbent})`,
    );
  }
  const eps =
    Number.isFinite(epsilon) && epsilon >= 0 ? epsilon : DEFAULT_EPSILON;
  const threshold = incumbent - eps;
  const delta = overall - incumbent;
  const regressed = overall < threshold;
  return {
    verdict: regressed ? "FAIL" : "PASS",
    overall,
    incumbent,
    epsilon: eps,
    threshold,
    delta,
    regressed,
  };
}
