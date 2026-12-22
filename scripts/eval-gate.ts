/**
 * Model-swap eval GATE (operator/agent run, NOT CI-by-default).
 *
 * WHY THIS EXISTS
 * ---------------
 * mission-control steers an LLM via large system prompts + hundreds of tool
 * descriptions. The Sonnet-5 attempt was REVERTED because it degraded
 * tool-adherence + delivery — and that was detected only in PROD, via cache-read
 * metrics, AFTER deploy. A scoring harness already exists (`src/tuning/`,
 * scorer: tool-selection 50% / scope 30% / classification 20%) but it gates
 * NOTHING — it runs nightly as a curiosity, not from deploy.sh or any model-swap
 * procedure. This wraps that same scorer into a pass/fail gate you run
 * DELIBERATELY, BEFORE changing a model id / system prompt / tool description:
 *
 *     npm run eval:gate -- --run          # score current config, PASS/FAIL vs the per-case references
 *
 * It reuses `runEvaluation()` (the injectable eval-runner) and the existing
 * scorer verbatim — it does NOT re-implement scoring. New code is only: env
 * inheritance, builtin-tool registration, the per-case reference compare
 * (src/tuning/gate.ts), and printing.
 *
 * HONEST SCOPE / LIMITATIONS (read before trusting a PASS)
 * -------------------------------------------------------
 *  - Multi-round probe (scoring version 3): each `tool_selection` case is
 *    ONE probe of up to `--probe-rounds` model rounds (default 3). No tool
 *    ever executes: every call gets the same generic SIMULATED success
 *    ("the call succeeded, continue") and the model takes its next step. A
 *    case hits when an expected tool is called in ANY round; a forbidden
 *    tool called in any round is a violation. Limitation: the simulated
 *    result is generic, so a model whose next step depends on real data
 *    (an id, a file's contents, a status) may diverge from what it would do
 *    live, and a task needing more steps than the cap is still cut. Before
 *    v3 the probe saw only the first round, so a sensible first step
 *    (status/list/read) scored as a miss for the tool that finishes the
 *    job. So:
 *      * only expected tools that were OFFERED (in the definitions sent) are
 *        scored; an expected tool this process never registered, or that the
 *        message's regex scoping cut (for a case probed with its request's
 *        context: that is not in the request's tool list), is "unreachable"
 *        and not scored;
 *      * a case with nothing checkable offered (no expected tool, no
 *        forbidden tool) is EXCLUDED — not probed, not scored (neither 0
 *        nor 1) — and counted; one whose only offered tool is a forbidden
 *        one is scored forbidden-only (1 unless it is called);
 *      * a case with several offered expected tools scores 1 if the model
 *        called at least one of them ("any-hit"; a task's tools past the
 *        round cap cannot appear), a single-tool case 1/0; each
 *        forbidden tool called costs 2 (clamped at 0). The miner's
 *        `first_tools` is recorded but NOT scored. Every run PRINTS a
 *        counts-only breakdown: source group (seed / mined / flywheel) x
 *        outcome (hit round 1, hit round 2+, forbidden-only pass, violation,
 *        called other, called nothing, errored — a partition of the probed
 *        cases) plus each group's weighted subscore.
 *    Every run PRINTS the case counts, the excluded cases and the unreachable
 *    slots (not registered / scoped out / not in the request's tool list),
 *    and the cases left out as erased (counted in the probe-context lines,
 *    never as excluded), so a shrinking scored population is visible, never
 *    silent. `--percase-out` keeps the per-case detail
 *    (`proportionalScore` = the old hits/n rule, for comparison).
 *  - Probe context (scoring version 5): every tool_selection probe gets the
 *    CURRENT code's system text for its tool list; a rated or mined case is
 *    probed with the context of the request it came from (that request's
 *    tool list and the stored exchanges of its thread before it) when it can
 *    be rebuilt from the snapshot, else from its own message like a seed
 *    case; a case whose source was erased is left out (absent from the run
 *    for every population rule). How a rated or mined case is probed is part
 *    of its keyed definition, so a case whose request context changed in any
 *    way (an exchange deleted, another tool list, a mined case's request aged
 *    out; an active rated case's request is kept) is another case: never
 *    compared against the old reference, referenced anew by the next
 *    capture. src/tuning/probe-context.ts builds the context, once per case
 *    for all passes; every run prints the counts (request / message per
 *    reason / erased, history turns, system characters, tools offered and
 *    sent minimal) and once the blocks the probe never builds.
 *  - Scope prompt (scoring version 4, queue 3j): under --run every active
 *    scope_accuracy case is ALSO replayed through `classifyScopeGroups`
 *    (the LIVE `classifierSystemPrompt()`, record-derived GROUPS lines
 *    included; Jev first when the inherited env enables it, then Sonnet —
 *    the live chain) and scored against the same labels with the
 *    scope_accuracy metric as a `scope_prompt` row: one classifier call per
 *    case, sequential. It takes 0.15 of the scope weight in the composite
 *    (regex scope 0.15). A null answer or a throw scores 0 and means no
 *    verdict and no capture (like an errored probe); the baseline records
 *    the replayed population (`scopePromptCaseIds`), and a baseline without
 *    it exits 2 before any spend. DRY and the pre-spend pass never call it;
 *    EXPERIMENT runs (`--cases-file`, `--probe-rounds`) do
 *    spend them (one per active scope case in the run). Because the
 *    composite epsilon would hide a prompt regression of up to ~13 subscore
 *    points, a compare run also FAILS when the shared scope_prompt subscore
 *    drops below its incumbent − SCOPE_PROMPT_EPSILON (src/tuning/gate.ts,
 *    10.0: fails at 5 lost cases of 43, 2.33 points each;
 *    `--prompt-epsilon=<n>` overrides it for one compare run).
 *    Each row records which classifier answered (`details.provider`); every
 *    baseline write records the Jev on/off state and the prompt's sha256, and
 *    a compare prints "classifier chain: same|changed" and "prompt changed vs
 *    incumbent: yes|no" (against the last write). The verdict / capture rule
 *    is `gateDecision` (src/tuning/gate.ts), unit-tested.
 *  - Per-case references (baseline format 2, 2026-12-14): the baseline keeps
 *    ONE fixed reference score per case and category (scope_prompt and
 *    scope_accuracy rows of the same case are referenced apart), with its
 *    weight, source group, a digest of its definition and the date. The
 *    file is public. A seed case (public id and text) is stored under a
 *    plain sha256 of its id, with a plain sha256 of (category, message,
 *    expected). A mined or flywheel case is stored under an HMAC of its id,
 *    with an HMAC over (case id, category, expected, and for a tool_selection
 *    case how it is probed), both with a LOCAL key,
 *    data/eval-gate/definition-key; every population list holds the same
 *    digests. So per reference a reader of the file learns a keyed id, a
 *    keyed definition digest, hit or miss, the weight, the source group and
 *    the date; without the key nothing in it confirms a guessed message, a
 *    task number or the expected tools. The key: 32 random bytes as hex,
 *    mode 600 in a mode-700 git-ignored folder (an existing folder is
 *    tightened to 700; a key file with any group or other bit is refused,
 *    never used), made when none exists and no reference needs an older one
 *    (written whole to an exclusive temp file beside it, flushed to disk,
 *    then hard-linked into place, so no reader sees a partial key and an
 *    existing key is never replaced; a failed create, a lost race included,
 *    is exit 2); checked
 *    before any spend; never printed, never in argv, the environment, the
 *    baseline or the per-case file. Every write stores the key's id
 *    (`definitionKeyId`, an HMAC of a fixed label). A compare or an append
 *    exits 2 before any spend when the key is missing or unusable while the
 *    baseline was made with one, or when the baseline was made with another
 *    key: copy the key that made the references from the checkout that holds
 *    it (mode 600), or only when it is gone, --reset-baseline. A compare judges only the SHARED cases —
 *    referenced, same definition, active today — scoring both sides with the
 *    scorer's own composite formula and TODAY's weights: the incumbent from
 *    the references, the candidate from this run. A case added to the
 *    population (a pinned hard case) or retired from it therefore never
 *    moves the delta. Cases with no reference, or whose definition changed, are
 *    scored and reported ("new since the reference"), never judged. A
 *    compare exits 2 before the verdict when the shared cases are too few:
 *    any scored part without a shared case, shared tool_selection cases
 *    under 50 % of today's probed ones, or a scored shared tool_selection
 *    weight under MIN_SCORED_TOOL_WEIGHT (src/tuning/gate.ts); each
 *    such refusal also counts the references lost to a changed definition
 *    or an absent case, and names the capture run. It also lists the flips (a shared
 *    case scored below its reference: flywheel first, at most 20 printed, all
 *    in the per-case file); flips never fail the gate by themselves.
 *    Writing references:
 *      --update-baseline  appends: references for cases that have none (and
 *                         for changed definitions); an existing reference of
 *                         an unchanged case is never lowered (only a
 *                         tool_selection 0 is raised, see below). Against a
 *                         format-1 or absent file it is the first full capture.
 *      --reset-baseline   rebuilds every reference from this run (the only way
 *                         across a scoring change or an unreadable file).
 *      a default compare that PASSes (no --epsilon, no --prompt-epsilon, not
 *      an experiment) adds references for its cases that have none, from
 *      that same run, and prints "baseline gained N reference(s) from this
 *      PASS"; commit the file. A FAIL, an exit 2, an experiment or an epsilon
 *      flag writes nothing.
 *    A tool_selection reference is 1 only for a case that hit in two
 *      consecutive recorded scored runs with the same definition: a new or
 *      changed case, and every case of a --reset-baseline, is written as 0
 *      unless so, and an append or a PASS raises an existing 0 to 1 once so
 *      (a reference is never lowered by either). The streaks live in a LOCAL
 *      record, data/eval-gate/streaks.json (digests only, mode 600, beside
 *      the key, never committed; its path is checked before any spend like
 *      the per-case file's), written by every default --run that reaches
 *      PASS, FAIL or a capture, or no verdict only for drift or too few
 *      shared cases — never by an experiment, a DRY run or a run with an
 *      errored probe. A record that is unreadable as content (not JSON,
 *      another format, key or scoring) is read as empty with one line: an
 *      empty or lost record only delays a raise.
 *    Every write merges onto a FRESH read of the file made at write time (a
 *    reference written by another run meanwhile is kept). If that read is
 *    unreadable, holds another scoring, or is no longer per-case, a PASS
 *    prints one line and writes nothing (exit 0) and an append exits 2.
 *    OPERATOR SEQUENCE (format 2): a format-1 baseline has no references and
 *    a compare refuses it (exit 2 before any spend). Run ONCE on the pushed
 *    HEAD, then commit src/tuning/eval-baseline.json:
 *      cd /root/claude/mission-control && npm run eval:gate -- --run --update-baseline
 *    then give every later prompt/tool-text change a compare run
 *    (`npm run eval:gate -- --run`).
 *  - Signal volume: the regex scope + classification cases are DETERMINISTIC
 *    (no LLM) — they never move on a model swap and dilute the signal. Scope
 *    accuracy currently rests on the hand-written cases only: the mined
 *    scope cases are inactive. A model-
 *    swap gate lives or dies on the probed tool_selection cases; the counts
 *    printed below say how many there are. Tighten epsilon below ~2.0 only
 *    with >=150 probed cases.
 *  - Registry composition: the builtin source (its WordPress/CRM/gws groups
 *    regardless of env), Google, skills and memory (backend_independent)
 *    sources — src/tuning/gate-tools.ts. MCP-server tools (`mcp__*`) and the
 *    SDK's `ToolSearch` are never registered here (unreachable). The live
 *    service's registry differs, so this gate's ABSOLUTE score is not
 *    comparable to nightly `tune_runs` numbers; it is a self-consistent
 *    RELATIVE comparator. => The references MUST be captured BY THIS GATE
 *    under the current `SCORING_VERSION` (src/tuning/gate.ts); a baseline
 *    from another scoring version exits 2 before any spend (compare and
 *    --update-baseline; --reset-baseline rebuilds it). Nightly `tune_runs`
 *    scores are not comparable across the 2026-10-04 scoring change either
 *    (they carry no scoring version).
 *  - Scored population: the baseline stores the id digests (keyed for mined
 *    and flywheel cases, as above) of the probed and excluded tool_selection
 *    case ids (merged by every append). A compare run
 *    in which a case the baseline PROBED is now EXCLUDED exits 2 (scoping or
 *    the registry moved the population), unless its definition changed (its
 *    reference is another case's: counted and printed, never drift) —
 *    checked for free before the paid
 *    run, with the shared-case floor, and again after it; new and removed
 *    cases are printed as counts (a case left out as erased counts as
 *    removed, never as now excluded). An errored probe (scored 0) means no
 *    verdict and no write, and an errored row is never referenced. The
 *    baseline is written atomically (temp file + rename); a corrupt one is
 *    rebuilt only by --reset-baseline.
 *  - Never opens the live data/mc.db: it scores against a snapshot copy
 *    (runEvaluation writes nothing). No tune_runs row is written.
 *
 * INCUMBENT SOURCE — a committed JSON of per-case references, not "latest tune_runs row". Rationale:
 * the tune_runs table has no flag distinguishing a real full run from a dry /
 * near-instant one (the two most-recent rows on 2026-07-05 completed in <1s with
 * score 60.35 — dry artefacts), stores no duration, and its estimated cost can't
 * tell them apart — so "most recent row" is not robust. A committed file is
 * reviewable in git (a moved gate floor is a visible diff), stable, and can't be
 * silently shifted by a curiosity run. It is the deliberate, human-blessed floor.
 *
 * USAGE
 *   npm run eval:gate                        # DRY: free evals only, no spend, exit 3
 *   npm run eval:gate -- --run               # REAL: up to probeRounds model turns per PROBED tool-selection case (default 3), PASS/FAIL.
 *       # about $15 to $19 and 25 min per run at list prices, summed from the
 *       # run's own per-call log lines on 2026-12-22 (full population, probes
 *       # with context).
 *   npm run eval:gate -- --run --update-baseline   # append references for cases that have none
 *   npm run eval:gate -- --run --reset-baseline    # rebuild every reference from this run
 *       # (alone with --run: refuses --update-baseline, the epsilon flags and experiments)
 *   # --update-baseline or --reset-baseline without --run exits 2 before the snapshot (DRY writes nothing)
 *   npm run eval:gate -- --run --epsilon=1.0       # override tolerance for this
 *       # compare run (a number >= 0; refused with a capture; a PASS adds no reference)
 *   npm run eval:gate -- --run --prompt-epsilon=5  # override the scope_prompt floor
 *       # for this compare run (same rules)
 *   npm run eval:gate -- --run --percase-out=data/predeploy/eval-percase.json
 *       # per-case results go here instead of the default
 *       # data/eval-gate/percase-<UTC yyyymmddThhmmss>.json, written by EVERY
 *       # --run (tool names + scores + each row's reference — status "stale",
 *       # with no score and no flip, when the stored references are of another
 *       # scoring version, as an experiment or a reset may read them; no messages;
 *       # mode 600; only under the repo's gitignored data/; checked before any
 *       # spend; excluded cases included with `excluded: true`; never pruned)
 *   Flags take --flag=value; an unknown flag or a valueless value flag
 *   (`--probe-rounds 1`) exits 2 before anything is spent.
 *   EXPERIMENT (exit 4, no verdict; refuses --update-baseline; probed with
 *   context like any run):
 *   npm run eval:gate -- --run --cases-file=<json array of case ids>
 *   npm run eval:gate -- --run --probe-rounds=<1-5>   # rounds per probe other
 *       # than the default 3 (1 = the pre-v3 first-round-only probe)
 *   --probe-system is refused (exit 2): scoring version 5 superseded it, every
 *   probe now gets the current system text.
 *
 * EXIT CODES
 *   0 = PASS, on the shared cases (composite >= incumbent - epsilon AND
 *       scope_prompt >= its incumbent - SCOPE_PROMPT_EPSILON); also a
 *       capture written. A PASS whose reference write fails stays 0 and says
 *       so  |  1 = FAIL (either fell below)
 *   2 = error, no verdict. Before any spend: bad/unknown flag, missing or
 *       unreadable baseline, other-scoring-version baseline, baseline without
 *       population ids (tool_selection or scope_prompt) or without per-case
 *       references (compare; names the capture command), an append onto an
 *       unreadable, malformed or other-scoring file (names --reset-baseline),
 *       the local definition key missing, unreadable or malformed while the
 *       baseline was made with one, or the baseline made with another key
 *       (compare and append; names copying that key, else --reset-baseline), a key file open to
 *       group or others, a failed key create, its path not git-ignored, the
 *       streak record's path refused (a link, outside data/, not git-ignored),
 *       not a regular file or unreadable, a case the
 *       baseline probed is now excluded (not one whose definition changed:
 *       that one is counted and printed, never judged) or too few shared cases (checked
 *       with a free mock pass). After the run: an append whose file changed
 *       during the run (see above); any tool_selection probe
 *       errored (compare: no verdict; capture: nothing written);
 *       any scope_prompt classifier call errored, or fewer scope_prompt rows
 *       than active scope_accuracy cases (same);
 *       a capture probed 0 or < 50 % of active tool_selection cases
 *       (nothing written); the drift and shared-case re-check; no cases; thrown.
 *   3 = DRY (no --run)  |  4 = EXPERIMENT run scored (--cases-file /
 *       non-default --probe-rounds), no verdict
 */

import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { requireOperatorContext } from "../src/lib/operator-gate.js";
import { PLACEHOLDER } from "../src/lib/erase-marker.js";

// S6 item 3c: operator context only (login session or operator unit), before any db/KB side effect.
requireOperatorContext("eval-gate", { tty: false });

// 0) Arguments first: a malformed flag exits 2 before anything is read or spent.
const {
  defaultPercasePath,
  LOCAL_KEY_MODE_FIX,
  LOCAL_KEY_PATH,
  LocalDefinitionKey,
  localKeyId,
  localKeyPlan,
  readLocalKey,
  parseEvalGateArgs,
  parseProbeRounds,
  parseEpsilonFlag,
  parsePromptEpsilon,
  parseStreakRecord,
  captureWithoutRunRefusal,
  pathCheck,
  percaseOutRefusal,
  percaseOutReservedRefusal,
  percaseTargetRefusal,
  PERCASE_RESERVED_PATHS,
  preSpendRefusal,
  readBaseline,
  SCORING_VERSION,
  STREAK_RECORD_PATH,
  writePrivateFile,
} = await import("../src/tuning/gate.js");
const parsedArgs = parseEvalGateArgs(process.argv.slice(2));
if (!parsedArgs.ok) {
  console.error(`[eval-gate] ${parsedArgs.error}`);
  process.exit(2);
}
const {
  run: doRun,
  updateBaseline: doUpdate,
  resetBaseline: doReset = false,
  epsilon: epsilonArg,
  promptEpsilon: promptEpsilonArg,
  percaseOut,
  casesFile,
  probeRounds: probeRoundsArg,
} = parsedArgs.args;
const parsedRounds = parseProbeRounds(probeRoundsArg);
if (!parsedRounds.ok) {
  console.error(`[eval-gate] ${parsedRounds.error}`);
  process.exit(2);
}
const probeRounds = parsedRounds.rounds;
const parsedPromptEpsilon = parsePromptEpsilon(promptEpsilonArg);
if (!parsedPromptEpsilon.ok) {
  console.error(`[eval-gate] ${parsedPromptEpsilon.error}`);
  process.exit(2);
}
const promptEpsilon = parsedPromptEpsilon.epsilon;
const parsedEpsilon = parseEpsilonFlag(epsilonArg);
if (!parsedEpsilon.ok) {
  console.error(`[eval-gate] ${parsedEpsilon.error}`);
  process.exit(2);
}
const flagEpsilon = parsedEpsilon.epsilon;

// 1) Inherit the live service's env (INFERENCE_*, keys, TZ) via /proc — never printed.
//    Mirrors scripts/validate-swarm.ts so the gate hits the REAL inference backend.
function loadLiveEnv(): string | null {
  let pid = process.env.MC_PID ?? "";
  if (!pid) {
    try {
      pid = execSync("systemctl show -p MainPID --value mission-control", {
        encoding: "utf8",
      }).trim();
    } catch {
      /* ignore */
    }
  }
  if (pid && pid !== "0" && existsSync(`/proc/${pid}/environ`)) {
    const raw = readFileSync(`/proc/${pid}/environ`, "utf8");
    for (const kv of raw.split("\0")) {
      const i = kv.indexOf("=");
      if (i > 0) {
        const k = kv.slice(0, i);
        if (!(k in process.env)) process.env[k] = kv.slice(i + 1);
      }
    }
    delete process.env.DRIVE_KB_FOLDER_ID;
    return pid;
  }
  return null;
}
const livePid = loadLiveEnv();

// An experiment run scores a subset or a non-default probe: never a verdict
// against (or a write of) the incumbent, which was captured on neither.
const experiment =
  casesFile !== undefined ||
  parsedRounds.experiment;

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const BASELINE_PATH = fileURLToPath(
  new URL("../src/tuning/eval-baseline.json", import.meta.url),
);

// Flag checks BEFORE the ~400 MB snapshot and any spend.
function badFlag(msg: string): never {
  console.error(`[eval-gate] ${msg}`);
  process.exit(2);
}
{
  const refusal = captureWithoutRunRefusal({ run: doRun, updateBaseline: doUpdate, resetBaseline: doReset });
  if (refusal) badFlag(refusal);
}
if (
  doReset &&
  (doUpdate || epsilonArg !== undefined || promptEpsilonArg !== undefined || experiment)
) {
  badFlag(
    "--reset-baseline stands alone with --run: it refuses --update-baseline, --epsilon, --prompt-epsilon, --cases-file and a non-default --probe-rounds (it rebuilds every reference from one full default-probe run).",
  );
}
/** A capture writes references and gives no verdict: --update-baseline (append) or --reset-baseline (rebuild). */
const doCapture = doUpdate || doReset;
if (epsilonArg !== undefined && doUpdate) {
  badFlag(
    "--update-baseline refuses --epsilon: a capture keeps the incumbent's epsilon (edit src/tuning/eval-baseline.json to move it); --epsilon applies to compare runs only.",
  );
}
if (promptEpsilonArg !== undefined && doUpdate) {
  badFlag(
    "--update-baseline refuses --prompt-epsilon: the scope_prompt floor applies to compare runs only (SCOPE_PROMPT_EPSILON in src/tuning/gate.ts).",
  );
}
if (experiment && doUpdate) {
  badFlag(
    "--update-baseline refuses --cases-file / a non-default --probe-rounds: the incumbent is the full default-probe run.",
  );
}
let caseIds: string[] | undefined;
if (casesFile !== undefined) {
  try {
    const parsed: unknown = JSON.parse(readFileSync(casesFile, "utf8"));
    if (
      !Array.isArray(parsed) ||
      parsed.length === 0 ||
      !parsed.every((x) => typeof x === "string")
    ) {
      throw new Error("not a non-empty JSON array of case-id strings");
    }
    caseIds = parsed;
  } catch (err) {
    badFlag(
      `--cases-file ${casesFile}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
const percaseDeps = {
  repoRoot: REPO_ROOT,
  realpath: (p: string) => realpathSync(p),
  isSymlink: (p: string) => {
    try {
      return lstatSync(p).isSymbolicLink();
    } catch {
      return false;
    }
  },
  isGitIgnored: (dir: string) => {
    try {
      execFileSync("git", ["-C", REPO_ROOT, "check-ignore", "-q", dir]);
      return true;
    } catch {
      return false;
    }
  },
};
// Every --run writes the per-case file: --percase-out, else a fresh
// data/eval-gate/percase-<UTC stamp>.json (the folder is made here, mode
// 700; it also holds the local definition key; files are never pruned).
// Checked BEFORE any spend.
const percaseFile =
  percaseOut ?? (doRun ? defaultPercasePath(new Date()) : undefined);
if (doRun) {
  const gateDir = join(REPO_ROOT, "data", "eval-gate");
  mkdirSync(gateDir, { recursive: true, mode: 0o700 });
  // An existing folder too (a symlink is refused by the path checks below).
  if (!lstatSync(gateDir).isSymbolicLink()) chmodSync(gateDir, 0o700);
}
/** Device and inode of each reserved file (src/tuning/gate.ts PERCASE_RESERVED_PATHS) that exists. */
const reservedFileIds = () =>
  PERCASE_RESERVED_PATHS.flatMap((p) => {
    const s = statSync(join(REPO_ROOT, p), { throwIfNoEntry: false });
    return s ? [{ dev: s.dev, ino: s.ino }] : [];
  });
let percaseOutPath: string | undefined;
if (percaseFile !== undefined) {
  const reserved = percaseOutReservedRefusal(percaseFile, REPO_ROOT);
  if (reserved) badFlag(`--percase-out refused: ${reserved}`);
  const refusal = percaseOutRefusal(percaseFile, percaseDeps);
  if (refusal) badFlag(`--percase-out refused: ${refusal}`);
  percaseOutPath = resolve(REPO_ROOT, percaseFile);
  // An existing per-case file: the same file check as at the write, now.
  let sameFile: string | null = null;
  try {
    const existing = statSync(percaseOutPath, { throwIfNoEntry: false });
    sameFile = existing ? percaseTargetRefusal(existing, reservedFileIds()) : null;
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    badFlag(`--percase-out refused: ${percaseOutPath} could not be checked against the reserved files (${typeof code === "string" ? code : "error"})`);
  }
  if (sameFile) badFlag(`--percase-out refused: ${percaseOutPath}: ${sameFile}`);
}

// A compare run needs per-case references, an append a prior it can extend:
// both checked BEFORE any spend. The same never-throwing read gives a capture
// its `prior` (a corrupt or other-scoring file is rebuilt only by
// --reset-baseline).
/** The never-throwing read of the baseline, before the run and again at write time. */
const readBaselineNow = () =>
  readBaseline(() =>
    existsSync(BASELINE_PATH) ? readFileSync(BASELINE_PATH, "utf8") : null,
  );
const baselineRead = readBaselineNow();
{
  const refusal = preSpendRefusal({
    run: doRun,
    updateBaseline: doUpdate,
    resetBaseline: doReset,
    experiment,
    baseline: baselineRead,
    baselinePath: BASELINE_PATH,
  });
  if (refusal) badFlag(`NO VERDICT (nothing spent): ${refusal}. exit 2.`);
}

// The local key of the mined / flywheel id and definition digests
// (src/tuning/gate.ts localKeyPlan): its path checked like the per-case one,
// then used, created (a temp file of mode 600 hard-linked into place) or
// refused — all BEFORE any spend. Never printed, never in argv or the environment.
const LOCAL_KEY_FILE = join(REPO_ROOT, LOCAL_KEY_PATH);
function readLocalKeyFile(): { text: string; mode: number } {
  const fd = openSync(LOCAL_KEY_FILE, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    return { text: readFileSync(fd, "utf8"), mode: fstatSync(fd).mode };
  } finally {
    closeSync(fd);
  }
}
/** node:fs calls of the private-file writer (src/tuning/gate.ts writePrivateFile). */
const privateFileDeps = {
  openSync,
  fchmodSync,
  writeSync,
  fsyncSync,
  closeSync,
  linkSync,
  renameSync,
  rmSync,
  constants: fsConstants,
  tempTag: () => `${process.pid}.${randomBytes(6).toString("hex")}`,
};
// Written whole under a temp name in the same folder, flushed, then
// hard-linked to the key path (writePrivateFile "create-only"): a reader never
// sees an empty or partial key, an existing key is never replaced, and a lost
// race is the link step's EEXIST (exit 2 below). The temp name is removed in
// every outcome.
function createLocalKeyFile(): LocalKey {
  const keyText = randomBytes(32).toString("hex");
  writePrivateFile(LOCAL_KEY_FILE, `${keyText}\n`, privateFileDeps, "create-only");
  return LocalDefinitionKey.parse(keyText)!;
}
let localKey: LocalKey | null = null;
if (doRun) {
  const pathRefusal = percaseOutRefusal(LOCAL_KEY_PATH, percaseDeps);
  if (pathRefusal) badFlag(`NO VERDICT (nothing spent): local definition key path refused: ${pathRefusal}. exit 2.`);
  const plan = localKeyPlan({
    mode: experiment ? "experiment" : doReset ? "reset" : doUpdate ? "append" : "compare",
    baseline: baselineRead,
    key: readLocalKey(() => (existsSync(LOCAL_KEY_FILE) ? readLocalKeyFile() : null)),
  });
  if (plan.action === "refuse") badFlag(`NO VERDICT (nothing spent): ${plan.reason}. exit 2.`);
  if (plan.action === "use") localKey = plan.key;
  if (plan.action === "create") {
    try {
      localKey = createLocalKeyFile();
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      badFlag(`NO VERDICT (nothing spent): could not create the local definition key (${typeof code === "string" ? code : "error"}). exit 2.`);
    }
    console.log(
      `[eval-gate] made a new local definition key (${LOCAL_KEY_PATH}) with mode 600: readable by its owner only; if its mode ever lets anyone else in, the gate refuses it until you run, from the repository root: ${LOCAL_KEY_MODE_FIX}. Keep it; never commit it.`,
    );
  }
}

// The local streak record of consecutive tool_selection hits
// (src/tuning/gate.ts nextStreakRecord), beside the key: its path checked like
// the per-case one and read BEFORE any spend — a link, a non-regular file or
// a read error refuses (exit 2); a content problem reads as an empty record
// with one line. An experiment never reads or writes it.
const STREAK_FILE = join(REPO_ROOT, STREAK_RECORD_PATH);
/** The streak record's text, null when there is none; throws for a link, a non-regular file or a read error. */
function readStreakFile(): string | null {
  const notRegular = () => Object.assign(new Error("not a regular file"), { code: "not a regular file" });
  try {
    if (!lstatSync(STREAK_FILE).isFile()) throw notRegular();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "ENOENT") return null;
    throw err;
  }
  const fd = openSync(STREAK_FILE, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw notRegular();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
let streakRead: { record: StreakRecord; line: string | null; existed: boolean } | null = null;
if (doRun && !experiment && localKey) {
  const streakPathRefusal = percaseOutRefusal(STREAK_RECORD_PATH, percaseDeps);
  if (streakPathRefusal) badFlag(`NO VERDICT (nothing spent): streak record path refused: ${streakPathRefusal}. exit 2.`);
  let streakText: string | null = null;
  try {
    streakText = readStreakFile();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    badFlag(`NO VERDICT (nothing spent): could not read the streak record ${STREAK_RECORD_PATH} (${typeof code === "string" ? code : "error"}). exit 2.`);
  }
  streakRead = { ...parseStreakRecord(streakText, localKeyId(localKey), SCORING_VERSION), existed: streakText !== null };
  // A content problem is said now; the line of a record made for the first time once it is written.
  if (streakRead.existed && streakRead.line) console.log(streakRead.line);
}

// 2) Init a SNAPSHOT of the db BEFORE importing any runtime that calls
//    getDatabase(). initDatabase() migrates the schema, and the working tree
//    may carry a migration the live service has not deployed (snapshot
//    convention, validate-tool-search.ts).
const { initDatabase } = await import("../src/db/index.js");
const { activateBestVariant } = await import("../src/tuning/activation.js");
const dbPath =
  process.env.MC_DB_PATH ?? "/root/claude/mission-control/data/mc.db";
const snapDir = mkdtempSync(join(tmpdir(), "eval-gate-")); // mode 0700
// The copy is ~400 MB; every exit path is a process.exit(), and a signal
// becomes one.
process.on("exit", () => rmSync(snapDir, { recursive: true, force: true }));
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => process.exit(sig === "SIGINT" ? 130 : 143));
}
const snapPath = join(snapDir, "mc.db");
// VACUUM INTO over a read-only connection: one consistent file. Copying
// mc.db, -wal and -shm one after another raced the live service's
// checkpoints (audit 2026-09-22 R1 W5).
const { default: Database } = await import("better-sqlite3");
const live = new Database(dbPath, { readonly: true, fileMustExist: true });
live.prepare("VACUUM INTO ?").run(snapPath);
live.close();
initDatabase(snapPath);
activateBestVariant(); // same activation as the service performs at start

const { getActiveTestCases } = await import("../src/tuning/schema.js");
const { runEvaluation } = await import("../src/tuning/eval-runner.js");
const {
  adoptionOnPass,
  baselineWriteLine,
  caseDefinitions,
  compareShared,
  gateDecision,
  isLeftOut,
  isPerCaseBaseline,
  nextBaseline,
  nextStreakRecord,
  resolveEpsilon,
  baselineCaptureRefusal,
  countErroredProbes,
  erroredProbeRefusal,
  percaseReferenceRows,
  percaseStaleLine,
  populationDrift,
  populationIds,
  preSpendPopulationRefusal,
  percaseOutputRows,
  probeContextLines,
  scopedOutSlots,
  scopePromptBreakdown,
  scopePromptDrift,
  scopePromptRowLines,
  scopePromptRefusal,
  sharedComparisonLines,
  sharedFloorRefusal,
  streakRecordWrite,
  DEFAULT_PROBE_ROUNDS,
  toolSelectionBreakdown,
  verdictLines,
  writePrior,
} = await import("../src/tuning/gate.js");
import type { EvalResult, SandboxConfig } from "../src/tuning/types.js";
import type {
  EvalBaseline,
  LocalDefinitionKey as LocalKey,
  SharedComparison,
  StreakRecord,
} from "../src/tuning/gate.js";

/**
 * Atomic write of the baseline: temp file in the same directory, then rename
 * over the target. A failed write removes its temp file and rethrows.
 */
function writeBaselineFile(b: EvalBaseline): void {
  const tmpPath = `${BASELINE_PATH}.tmp-${process.pid}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(b, null, 2) + "\n");
    renameSync(tmpPath, BASELINE_PATH);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

/** Source group x probe outcome, counts only — printed on EVERY run. */
function printBreakdown(r: EvalResult): void {
  const sp = scopePromptBreakdown(r.perCase);
  console.log(
    sp.cases === 0
      ? `  scope_prompt (LLM classifier, live prompt): not run — ${nScopeCases} active scope_accuracy case(s) = ${nScopeCases} classifier call(s) under --run`
      : `  scope_prompt (LLM classifier, live prompt): cases ${sp.cases}  exact ${sp.exact}  partial ${sp.partial}  wrong ${sp.wrong}  errored ${sp.errored}  subscore ${sp.subscore.toFixed(2)}  answered by: ${Object.entries(sp.providers).map(([p, n]) => `${p} ${n}`).join(", ")}`,
  );
  if (sp.cases > 0) {
    const notExact = scopePromptRowLines(r.perCase);
    console.log(
      notExact.length === 0
        ? "  scope_prompt rows not exact: none"
        : `  scope_prompt rows not exact (${notExact.length}):`,
    );
    for (const line of notExact) console.log(line);
  }
  console.log(
    `  tool_selection by source (probe rounds ${probeRounds}): group  cases  hit-r1  hit-r2+  forbidden-only-pass  violation  called-other  called-nothing  errored  subscore`,
  );
  const rows = toolSelectionBreakdown(r.perCase);
  if (rows.length === 0) console.log("    (no probed tool_selection case)");
  for (const b of rows) {
    const o = b.outcomes;
    console.log(
      `    ${b.group.padEnd(8)} ${b.cases}  ${o.hitRound1}  ${o.hitRound2Plus}  ${o.forbiddenOnlyPass}  ${o.violation}  ${o.calledOther}  ${o.calledNothing}  ${o.errored}  ${b.subscore.toFixed(2)}`,
    );
  }
}

/** Who could be scored — printed on EVERY run (no silent shrink). */
function printReachability(r: EvalResult): void {
  const probed = r.perCase.filter((c) => c.category === "tool_selection");
  const re = r.reachability;
  // A case left out as erased is counted in the probe context lines, not here.
  const excludedCases = re.excludedCases.filter((c) => !isLeftOut(c));
  console.log(
    `  tool_selection: probed ${probed.length}   excluded ${excludedCases.length} (nothing checkable offered — not scored)`,
  );
  const cutSlots = scopedOutSlots(r);
  console.log(
    `  expected-tool slots: offered ${re.slotsOffered}   not registered ${re.slotsNotRegistered}   scoped out ${cutSlots.scopedOut}   not in the request's tool list ${cutSlots.notInRequestList}`,
  );
  for (const line of probeContextLines(r)) console.log(line);
  if (excludedCases.length > 0) {
    const tally = new Map<string, number>();
    for (const c of excludedCases) {
      // On the request path the tool list is the request's, not the scoping's.
      const cut = c.details.contextFrom === "request" ? "not in the request's tool list" : "scoped out";
      for (const k of ["notRegistered", "scopedOut"] as const) {
        for (const t of (c.details[k] as string[] | undefined) ?? []) {
          const key = `${t} (${k === "notRegistered" ? "not registered" : cut})`;
          tally.set(key, (tally.get(key) ?? 0) + 1);
        }
      }
    }
    console.log(
      `  excluded cases: ${excludedCases.map((c) => c.caseId).join(", ")}`,
    );
    console.log(
      `  their unreachable tools: ${[...tally].map(([k, n]) => `${k} x${n}`).join(", ")}`,
    );
  }
  printBreakdown(r);
}

function printAggregate(r: EvalResult): void {
  console.log("─".repeat(48));
  console.log(`  Composite:        ${r.compositeScore.toFixed(2)} / 100`);
  console.log(
    `  Tool selection:   ${r.subscores.toolSelection.toFixed(2)} / 100  (weight 50%)`,
  );
  const promptScored = r.subscores.scopePrompt !== undefined;
  console.log(
    `  Scope accuracy:   ${r.subscores.scopeAccuracy.toFixed(2)} / 100  (weight ${promptScored ? "15" : "30"}%, regex)`,
  );
  if (promptScored) {
    console.log(
      `  Scope prompt:     ${r.subscores.scopePrompt!.toFixed(2)} / 100  (weight 15%, LLM classifier)`,
    );
  }
  console.log(
    `  Classification:   ${r.subscores.classification.toFixed(2)} / 100  (weight 20%)`,
  );
  console.log(
    `  Cases: ${r.perCase.length} scored   tokens: ${r.totalTokens}   flat estimate: $${r.estimatedCostUsd.toFixed(2)} (3 cents per scored case, not a measurement; the per-call log lines sum to the real cost)   ${(r.durationMs / 1000).toFixed(1)}s`,
  );
  printReachability(r);
  console.log("─".repeat(48));
}

/** Active scope_accuracy cases in this run = scope_prompt classifier calls under --run. */
let nScopeCases = 0;
/** Jev-first classifier chain on in this process (`jevScopeEnabled()`). */
let classifierJevEnabled = false;

async function main(): Promise<void> {
  const allCases = getActiveTestCases();
  const cases = caseIds
    ? allCases.filter((c) => caseIds!.includes(c.case_id))
    : allCases;
  const nCases = cases.length;
  const nToolSel = cases.filter((c) => c.category === "tool_selection").length;
  nScopeCases = cases.filter((c) => c.category === "scope_accuracy").length;

  if (nCases === 0) {
    console.error(
      caseIds
        ? "[eval-gate] None of the --cases-file ids is an active test case."
        : "[eval-gate] No active test cases in mc.db. Seed first: npm run tune:baseline",
    );
    process.exit(2);
  }

  console.log(
    `[eval-gate] livePid=${livePid ?? "?"} db=${dbPath} (snapshot) cases=${nCases} (tool_selection=${nToolSel}, scope_prompt=${nScopeCases})${caseIds ? ` SUBSET of ${allCases.length} (--cases-file; ${caseIds.length} ids)` : ""}`,
  );
  if (!caseIds && nToolSel < 100) {
    console.log(
      `[eval-gate] NOTE: only ${nToolSel} tool_selection cases — enough for a gross`,
    );
    console.log(
      "[eval-gate]       tool-adherence collapse, too few for subtle regressions.",
    );
  }

  // Register the gate's tool population (src/tuning/gate-tools.ts) on both
  // paths: reachability is free to compute, so DRY shows the scored
  // population a --run would probe. Same setup as validate-swarm.ts plus the
  // sources production adds beside builtin.
  const { toolRegistry } = await import("../src/tools/registry.js");
  const { registerEvalGateTools, wireEvalGateProjectScopeGroups } =
    await import("../src/tuning/gate-tools.js");
  await registerEvalGateTools(toolRegistry);
  console.log(
    `[eval-gate] registered ${toolRegistry.list().length} tools (builtin + Google + skills + memory; no MCP servers)`,
  );
  // S6 WS3a: record-derived scope groups, as boot wires them (names only).
  const derivedScope = await wireEvalGateProjectScopeGroups(toolRegistry);
  console.log(
    `[eval-gate] project scope groups: ${derivedScope.names.length === 0 ? "none" : derivedScope.names.join(", ")} (scored by regex and, under --run, through the classifier prompt; their MCP tools are not registered)`,
  );
  // Queue 3j: the prompt text the scope_prompt rows certify (after the wiring
  // above added any record-derived GROUPS lines).
  const { classifierSystemPrompt, classifyScopeGroups } =
    await import("../src/messaging/scope-classifier.js");
  // The chain the replay runs (Jev first or Sonnet only), from the same
  // check the classifier reads — a boolean, never the key.
  const { jevScopeEnabled } = await import("../src/messaging/scope-classifier-jev.js");
  classifierJevEnabled = jevScopeEnabled();
  const { createHash } = await import("node:crypto");
  const classifierPromptSha256 = createHash("sha256")
    .update(classifierSystemPrompt())
    .digest("hex");
  console.log(
    `[eval-gate] classifier prompt sha256 ${classifierPromptSha256.slice(0, 16)} (${classifierSystemPrompt().length} chars); chain: ${classifierJevEnabled ? "Jev first, then Sonnet" : "Sonnet only"}`,
  );

  // Gate-only opt-in to multi-round probes; runEvaluation's default (1) keeps
  // the overnight tuning loop unchanged.
  const sandbox: SandboxConfig = { probeRounds };
  // S6 WS3a: score the record-derived regex groups (code patterns + derived).
  if (derivedScope.scopePatternOverrides) {
    sandbox.scopePatternOverrides = derivedScope.scopePatternOverrides;
  }
  if (probeRounds !== DEFAULT_PROBE_ROUNDS) {
    console.log(
      `[eval-gate] EXPERIMENT: --probe-rounds=${probeRounds} (default ${DEFAULT_PROBE_ROUNDS})`,
    );
  }
  // Scoring version 5: every tool_selection case is probed with the current
  // system text, a rated or mined one with its request's context when the
  // snapshot can rebuild it (src/tuning/probe-context.ts, over the snapshot
  // opened above and the tools registered above). One answer per case for
  // the definitions and all three passes (DRY, pre-spend, paid).
  const { loadProbeContextDeps, makeProbeContext, memoProbeContext, probeContextWord, PROBE_CONTEXT_GAPS } =
    await import("../src/tuning/probe-context.js");
  const probeContext = memoProbeContext(makeProbeContext(await loadProbeContextDeps(PLACEHOLDER)));
  sandbox.probeContext = probeContext;
  console.log(
    `[eval-gate] probe context v1; blocks of the live prompt it never builds: ${PROBE_CONTEXT_GAPS.join(", ")} (and org_persona for a mail thread)`,
  );
  // Today's definition of every active case: a reference of another
  // definition is another case (never compared); a rated or mined
  // tool_selection case's includes how it is probed. Mined / flywheel digests
  // need the local key; only an experiment can run without one (DRY never
  // reads definitions).
  const defs = localKey ? caseDefinitions(allCases, localKey, (tc) => probeContextWord(probeContext.forCase(tc))) : undefined;
  const filter = caseIds ? { caseIds } : undefined;
  const mockInfer = async () => ({ toolsCalled: [], tokensUsed: 0 });

  // ---- DRY (no --run): free deterministic evals only, no spend ----
  if (!doRun) {
    const res = await runEvaluation(sandbox, filter, mockInfer);
    console.log(
      "\n[eval-gate] DRY — LLM NOT called (tool_selection is mock=0).",
    );
    console.log(
      `  Scope accuracy:   ${res.subscores.scopeAccuracy.toFixed(2)} / 100  (deterministic)`,
    );
    console.log(
      `  Classification:   ${res.subscores.classification.toFixed(2)} / 100  (deterministic)`,
    );
    printReachability(res);
    console.log(
      `\n[eval-gate] Harness wired OK. Pass --run for the real gate (up to ${probeRounds} model turns per probed case, each with its context; about $15 to $19 and 25 min per run at list prices, summed from a run's per-call log lines on 2026-12-22). exit 3.`,
    );
    process.exit(3);
  }

  // A compare run's scored population is decided before any probe: check it
  // against the baseline's, and the shared-case floor, for free (mock
  // inference) BEFORE spending.
  if (!doCapture && !experiment) {
    if (baselineRead === null || baselineRead instanceof Error || !defs) {
      console.error("[eval-gate] baseline or local definition key unavailable. exit 2.");
      process.exit(2);
    }
    const refusal = await preSpendPopulationRefusal(
      baselineRead,
      () => runEvaluation(sandbox, filter, mockInfer),
      defs,
    );
    if (refusal) {
      console.error(
        `[eval-gate] NO VERDICT (nothing spent): ${refusal}. exit 2.`,
      );
      process.exit(2);
    }
  }

  console.log(
    `[eval-gate] running real eval... (scope_prompt: ${nScopeCases} classifier call(s))\n`,
  );
  // default inferFn = real adapter; scope_prompt = the live classifier.
  const res = await runEvaluation(
    { ...sandbox, scopePromptClassifier: classifyScopeGroups },
    filter,
  );
  printAggregate(res);

  // The per-case references of the baseline read before the run (undefined
  // for a format-1, absent or unreadable file).
  const references =
    baselineRead !== null &&
    !(baselineRead instanceof Error) &&
    isPerCaseBaseline(baselineRead)
      ? baselineRead.references
      : undefined;
  // Its scoring version: references of another one are never compared (an
  // experiment or a reset reaches here without the pre-spend refusal).
  const referencesScoringVersion =
    baselineRead !== null && !(baselineRead instanceof Error) ? baselineRead.scoringVersion : undefined;

  if (percaseFile !== undefined && percaseOutPath) {
    // Scored cases, then excluded ones (`excluded: true`); each scored row
    // carries its reference (status shared / new / changed, score, flip; or
    // "stale", no score, no flip, when the references are of another scoring version).
    // Tool names and scores only — the evaluators put no message text in
    // `details`, and an evaluator error is reduced to its class name. The
    // path is re-checked now (the run took minutes) and opened without
    // following a symlink and without emptying it: the open file is emptied
    // and written only when it is not a reserved file under any name
    // (src/tuning/gate.ts percaseTargetRefusal). The reserved files are
    // looked up before the open: a failed look-up refuses the write, and
    // the run carries on.
    const refusal = percaseOutRefusal(percaseFile, percaseDeps);
    if (refusal) {
      console.error(`[eval-gate] --percase-out refused at write time: ${refusal}. Nothing written.`);
    } else {
      let reservedIds: Array<{ dev: number; ino: number }> | null = null;
      let sameFile: string | null = null;
      try {
        reservedIds = reservedFileIds();
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        sameFile = `the reserved files could not be checked (${typeof code === "string" ? code : "error"})`;
      }
      if (reservedIds) {
        const fd = openSync(
          percaseOutPath,
          fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW,
          0o600,
        );
        try {
          sameFile = percaseTargetRefusal(fstatSync(fd), reservedIds);
          if (!sameFile) {
            ftruncateSync(fd, 0);
            fchmodSync(fd, 0o600);
            writeSync(
              fd,
              JSON.stringify(
                percaseOutputRows(
                  percaseReferenceRows(
                    [...res.perCase, ...res.reachability.excludedCases],
                    // an experiment without the local key: rows carry no reference
                    defs ? references : undefined,
                    referencesScoringVersion,
                    defs ?? new Map(),
                  ),
                ),
                null,
                2,
              ) + "\n",
            );
          }
        } finally {
          closeSync(fd);
        }
      }
      if (sameFile) {
        console.error(`[eval-gate] --percase-out refused at write time: ${percaseOutPath}: ${sameFile}. Nothing written.`);
      } else {
        console.log(`[eval-gate] per-case results (mode 600): ${percaseOutPath}`);
        const stale = percaseStaleLine(defs ? references : undefined, referencesScoringVersion);
        if (stale) console.log(stale);
      }
    }
  }

  if (experiment) {
    console.log(
      "\n[eval-gate] EXPERIMENT run (--cases-file / --probe-rounds): scored, no verdict, baseline untouched. exit 4.",
    );
    process.exit(4);
  }
  // Past the experiment exit the pre-spend key plan has used or made a key.
  if (!defs || !localKey) {
    throw new Error("no local definition key past the pre-spend check");
  }
  const keyId = localKeyId(localKey);
  if (!streakRead) {
    throw new Error("no streak record read past the pre-spend check");
  }
  const priorStreaks = streakRead;

  // A case left out as erased is absent from the run: out of the population and of the active count.
  const { probedIds, excludedIds, scopePromptIds, leftOut } = populationIds(res);
  const errored = countErroredProbes(res.perCase);
  console.log(`  errored tool_selection probes: ${errored}`);

  // Compare-only context, printed before the decision (counts + provenance).
  const baseline =
    baselineRead === null || baselineRead instanceof Error ? null : baselineRead;
  let driftError: string | null = null;
  let shared: SharedComparison | null = null;
  let floorRefusal: string | null = null;
  if (!doCapture && baseline) {
    const drift = populationDrift(baseline, probedIds, excludedIds, defs);
    driftError = drift.error;
    console.log(
      `\n  population vs baseline: ${drift.newSinceBaseline} new case(s), ${drift.goneSinceBaseline} removed/deactivated, ${drift.newlyProbed} baseline-excluded now probed, ${drift.newlyExcluded.length} baseline-probed now excluded, ${drift.changedNowExcluded} baseline-probed now excluded with a changed definition (not drift)`,
    );
    const promptDrift = scopePromptDrift(baseline, scopePromptIds, defs);
    console.log(
      `  scope_prompt population vs baseline: ${promptDrift.newSinceBaseline} new case(s), ${promptDrift.goneSinceBaseline} removed/deactivated`,
    );
    console.log(
      `  classifier chain: ${baseline.classifierJevEnabled === classifierJevEnabled ? "same" : "changed"} (Jev first: incumbent ${baseline.classifierJevEnabled ?? "not recorded"}, now ${classifierJevEnabled})`,
    );
    console.log(
      `  prompt changed vs incumbent: ${baseline.classifierPromptSha256 === undefined ? "unknown (not recorded)" : baseline.classifierPromptSha256 === classifierPromptSha256 ? "no" : "yes"}`,
    );
    // Per-case comparison: only cases with a reference of today's
    // definition are judged, each against its own reference.
    if (references) {
      shared = compareShared(references, res.perCase, defs);
      floorRefusal = sharedFloorRefusal(shared);
      for (const line of sharedComparisonLines(shared)) console.log(line);
    }
  }

  // One pure decision (src/tuning/gate.ts gateDecision): capture / pass / fail / refuse.
  const decision = gateDecision({
    updateBaseline: doCapture,
    captureRefusal: baselineCaptureRefusal(probedIds.length, nToolSel, errored, leftOut.total),
    erroredRefusal: erroredProbeRefusal(errored),
    promptRefusal: scopePromptRefusal(res.perCase, nScopeCases),
    driftError,
    floorRefusal,
    shared,
    epsilon: resolveEpsilon(baseline?.epsilon, flagEpsilon),
    promptEpsilon,
  });

  // The streak record after this run (every tool_selection case probed now),
  // and whether this run records it (src/tuning/gate.ts streakRecordWrite):
  // written before any baseline write, which raises a reference of 0 to 1
  // only for a case at two consecutive hits. A failed write never changes the
  // verdict or the exit code; the older record is removed so that it can
  // only delay a raise.
  const streaks = nextStreakRecord({
    prev: priorStreaks.record,
    perCase: res.perCase,
    defs,
    keyId,
    runAt: new Date().toISOString(),
  });
  const recordStreaks = streakRecordWrite({
    run: doRun,
    experiment,
    erroredProbes: errored,
    action: decision.action,
    inputs: {
      updateBaseline: doCapture,
      promptRefusal: scopePromptRefusal(res.perCase, nScopeCases),
      driftError,
      floorRefusal,
      shared,
    },
  });
  if (recordStreaks) {
    // A record this run should have written but did not is removed, so a
    // later hit never counts as the second in a row across a run that was not
    // recorded. If a link is at the record's path, the link itself is removed,
    // never the file it points to. When the path was refused for its folder,
    // or the folder is missing (src/tuning/gate.ts pathCheck), nothing is removed.
    const removeOlderRecord = (): string => {
      try {
        rmSync(STREAK_FILE, { force: true });
      } catch {
        return "the older record could not be removed either: delete it before the next run";
      }
      return "the older record was removed, so the next run starts it empty (this only delays raising a miss reference)";
    };
    const refused = pathCheck(STREAK_RECORD_PATH, percaseDeps);
    if (refused?.about === "file") {
      let removed = true;
      try {
        rmSync(STREAK_FILE, { force: true });
      } catch {
        removed = false;
      }
      console.error(
        `[eval-gate] the streak record was not written: its path was refused at write time (${refused.reason}); ${removed ? "the link at its path was removed, so the next run starts a new record (this only delays raising a miss reference)" : "the link at its path could not be removed: delete it before the next run; the next run refuses before any spend until then"}.`,
      );
    } else if (refused?.about === "missing") {
      console.error(
        `[eval-gate] the streak record was not written: its folder was missing at write time (${refused.reason}); there is nothing to remove.`,
      );
    } else if (refused) {
      console.error(
        `[eval-gate] the streak record was not written: its path was refused at write time (${refused.reason}); the older record was not removed: delete it before the next run; the next run refuses before any spend until the path is fixed.`,
      );
    } else {
      try {
        writePrivateFile(STREAK_FILE, JSON.stringify(streaks, null, 2) + "\n", privateFileDeps, "replace");
        if (!priorStreaks.existed && priorStreaks.line) console.log(priorStreaks.line);
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        console.error(
          `[eval-gate] the streak record ${STREAK_RECORD_PATH} could not be written (${typeof code === "string" ? code : "error"}); ${removeOlderRecord()}.`,
        );
      }
    }
  }

  if (decision.action === "refuse") {
    console.error(
      `\n[eval-gate] ${doCapture ? "refusing to capture" : "NO VERDICT"}: ${decision.reasons.join("; ")}.${doCapture ? " Baseline NOT written." : ""} exit 2.`,
    );
    process.exit(2);
  }

  // The next baseline from this run (src/tuning/gate.ts nextBaseline):
  // append keeps every existing reference of an unchanged case. `prior` is a
  // FRESH read made at write time (writePrior), never the pre-run read.
  const writeFrom = (mode: "append" | "reset", prior: Partial<EvalBaseline>) =>
    nextBaseline({
      prior,
      mode,
      perCase: res.perCase,
      defs,
      probedIds,
      excludedIds,
      scopePromptIds,
      keyId,
      capturedAt: new Date().toISOString(),
      model: process.env.INFERENCE_PRIMARY_PROVIDER
        ? `INFERENCE_PRIMARY_PROVIDER=${process.env.INFERENCE_PRIMARY_PROVIDER}`
        : "unknown",
      classifierPromptSha256,
      classifierJevEnabled,
      streaks,
    });

  // ---- capture: --update-baseline appends, --reset-baseline rebuilds ----
  if (decision.action === "capture") {
    const mode = doReset ? "reset" : "append";
    const p = writePrior({ mode, preRunPerCase: references !== undefined, fresh: readBaselineNow(), keyId });
    if ("refusal" in p) {
      console.error(`\n[eval-gate] refusing to capture: ${p.refusal}. Baseline NOT written. exit 2.`);
      process.exit(2);
    }
    const w = writeFrom(mode, p.prior);
    writeBaselineFile(w.baseline);
    console.log(
      `\n${baselineWriteLine(w, mode, mode === "append" && !isPerCaseBaseline(p.prior as EvalBaseline))}`,
    );
    console.log(
      `[eval-gate] Wrote ${BASELINE_PATH} (epsilon ${w.baseline.epsilon}, scoringVersion ${SCORING_VERSION}). exit 0.`,
    );
    process.exit(0);
  }

  // ---- Compare on the shared cases: pass / fail ----
  for (const line of verdictLines(decision)) console.log(line);

  // Ruling (g), one pure decision (src/tuning/gate.ts adoptionOnPass): a
  // default compare that PASSes adds references for its cases that have
  // none, from this same run, merged onto a fresh read; existing references
  // never change. A FAIL, an experiment or an epsilon flag writes nothing.
  const adoption = adoptionOnPass({
    action: decision.action,
    epsilonFlag: flagEpsilon !== undefined,
    promptEpsilonFlag: promptEpsilonArg !== undefined,
    experiment,
    keyId,
    readFresh: readBaselineNow,
    next: (prior) => writeFrom("append", prior),
  });
  if (adoption?.write) {
    try {
      writeBaselineFile(adoption.write);
      console.log(adoption.line);
    } catch (err) {
      console.error(
        `[eval-gate] The PASS stands, but src/tuning/eval-baseline.json could not be written (${err instanceof Error ? err.message : String(err)}): no reference was added.`,
      );
    }
  } else if (adoption) {
    console.log(adoption.line);
  }
  process.exit(decision.action === "pass" ? 0 : 1);
}

main().catch((err) => {
  console.error("[eval-gate] ERROR:", err);
  process.exit(2);
});
