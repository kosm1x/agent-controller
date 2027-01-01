/**
 * V8.4 "Honest Done" — the completion ledger.
 *
 * Doctrine (adopted from unlazy v2, 2026-08-16): "done" is a CLAIM. The
 * harness holds a ledger of acceptance gates written BEFORE the work
 * (submission / ritual / plan) or by the harness itself, runs the runnable
 * ones as subprocesses, records evidence, and only then decides what the
 * task's terminal status may say. Three properties are structural, not
 * requested:
 *
 *   1. The model cannot write the ledger. No tool exposes this table; the
 *      only writers are `declareGates` (additions only — there is no API to
 *      edit or delete a criterion) and `recordGateResult` (harness evidence).
 *      unlazy's own GATES.md is model-editable; that hole is closed here.
 *   2. Checked-without-evidence is unmet. `recordGateResult` refuses `met`
 *      without evidence, and `ledgerVerdict` counts such a row as pending.
 *   3. Surrender is visible. A gate that cannot be met is ABANDONED with a
 *      reason (parsed from the model's final report — the one thing the model
 *      may say about a gate) and every consumer lists abandoned gates.
 *
 * Mode (`TASK_GATES_MODE`): `off` (default — declare/freeze only, nothing
 * runs) · `shadow` (checks run, verdict recorded in output/trace, status
 * untouched) · `enforce` (a FAILED verdict demotes `completed` →
 * `completed_with_concerns` and the ledger block is appended to the report).
 * Unknown values resolve to `off` (dormant is the safe direction).
 */
import { existsSync, readdirSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import type Database from "better-sqlite3";
import { getDatabase } from "../../db/index.js";
import { getJarvisKbRoot } from "../../db/jarvis-fs.js";
import { isUnsettleableExpect } from "./expect.js";
import { countGateRefusal } from "./gate-metrics.js";
import { redactSecrets } from "../../api/mcp-server/redact.js";
import {
  GRADE_ID_PREFIX,
  GRADE_PREFIX,
  NOT_EVALUATED_REASON,
  NOT_GRADED_INTERRUPTED,
  isGradeCheck,
  isReadbackCheck,
  isReservedReason,
} from "./ledger-lines.js";
import { createLogger } from "../logger.js";

const log = createLogger("v8-4:gates");

export type GateSource = "submission" | "ritual" | "plan" | "harness";
export type GateState = "pending" | "met" | "failed" | "abandoned";
export type GateCheckKind = "shell" | "landing" | "manual";
export type GatesMode = "off" | "shadow" | "enforce";

export interface GateSpec {
  /** Stable id (`G1`, `g-2.1`). Auto-assigned `G<n>` when absent. */
  id?: string;
  /** Observable outcome, stated so a stranger could judge it. */
  criterion: string;
  /** Shell command that proves the criterion (kind `shell`). */
  check?: string;
  /** Substring, or `/regex/flags`, the check output must contain. Absent ⇒ exit code 0 decides. */
  expect?: string;
  /** `shell` (has `check`) · `landing` (harness probes the remote) · `manual` (no runnable proof). */
  kind?: GateCheckKind;
  /**
   * Declare the row already surrendered (`state: abandoned`, this reason).
   * Used when the resolver refuses a check: the gate still appears in every
   * ledger listing instead of vanishing (doctrine 3, "surrender is visible").
   */
  abandonReason?: string;
}

export interface GateRow {
  task_id: string;
  gate_id: string;
  criterion: string;
  check_kind: GateCheckKind;
  check_cmd: string | null;
  expect: string | null;
  state: GateState;
  evidence: string | null;
  abandon_reason: string | null;
  source: GateSource;
  frozen_at: string | null;
  checked_at: string | null;
  created_at: string;
}

export const GATE_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const MAX_CRITERION = 500;
const MAX_CHECK = 2000;
const MAX_EXPECT = 500;
export const MAX_EVIDENCE = 400;

export function gatesMode(env: NodeJS.ProcessEnv = process.env): GatesMode {
  const raw = (env.TASK_GATES_MODE ?? "off").trim().toLowerCase();
  if (raw === "enforce") return "enforce";
  if (raw === "shadow") return "shadow";
  return "off";
}

/**
 * Validate an untrusted gates payload (ritual column JSON, API body). Throws
 * on the first malformed entry — callers decide whether to skip or fail.
 */
export interface ParseGateSpecsOptions {
  /**
   * What to do with an `expect` that can never fail (src/lib/v8-4/expect.ts).
   * `throw` (default) is the write-time door — API, `mc-ctl gates set-ritual`.
   * `abandon` is for re-reading a STORED payload (a schedule's gates column):
   * the gate is kept as a visibly ABANDONED spec so the ritual still runs
   * with a ledger row instead of ungated (qa 2026-09-12 C1).
   */
  onUnsettleableExpect?: "throw" | "abandon";
}

export function parseGateSpecs(
  raw: unknown,
  options: ParseGateSpecsOptions = {},
): GateSpec[] {
  const onUnsettleable = options.onUnsettleableExpect ?? "throw";
  const value: unknown =
    typeof raw === "string" ? (raw.trim() ? JSON.parse(raw) : []) : raw;
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("gates must be a JSON array");
  return value.map((item, i) => {
    if (!item || typeof item !== "object") {
      throw new Error(`gates[${i}]: expected an object`);
    }
    const o = item as Record<string, unknown>;
    const criterion = typeof o.criterion === "string" ? o.criterion.trim() : "";
    if (!criterion || criterion.length > MAX_CRITERION) {
      throw new Error(
        `gates[${i}]: criterion must be 1..${MAX_CRITERION} chars`,
      );
    }
    const spec: GateSpec = { criterion };
    if (o.id !== undefined) {
      if (typeof o.id !== "string" || !GATE_ID_RE.test(o.id)) {
        throw new Error(`gates[${i}]: id must match ${GATE_ID_RE}`);
      }
      spec.id = o.id;
    }
    if (o.check !== undefined) {
      if (
        typeof o.check !== "string" ||
        !o.check.trim() ||
        o.check.length > MAX_CHECK
      ) {
        throw new Error(`gates[${i}]: check must be 1..${MAX_CHECK} chars`);
      }
      spec.check = o.check.trim();
      if (isLiteralSourcedCheck(spec.check)) {
        countGateRefusal("spec", "literal_check");
        throw new Error(
          `gates[${i}]: check must observe the artifact — a literal-sourced command (echo/printf/true/false) proves nothing`,
        );
      }
    }
    if (o.expect !== undefined) {
      if (typeof o.expect !== "string" || o.expect.length > MAX_EXPECT) {
        throw new Error(`gates[${i}]: expect must be ≤${MAX_EXPECT} chars`);
      }
      // A blank expect means "exit code decides" (unchanged); anything else
      // must be able to fail — see src/lib/v8-4/expect.ts.
      const why = o.expect.trim() ? isUnsettleableExpect(o.expect) : null;
      if (why && onUnsettleable === "throw") {
        countGateRefusal("spec", "unsettleable_expect");
        throw new Error(`gates[${i}]: ${why}`);
      }
      spec.expect = o.expect;
      // Stored payload: no metric tick (it would count the same stale row on
      // every run), the surrender shows in the ledger instead.
      if (why) spec.abandonReason = `expect cannot fail — ${why}`;
    }
    if (o.kind !== undefined) {
      if (o.kind !== "shell" && o.kind !== "landing" && o.kind !== "manual") {
        throw new Error(`gates[${i}]: kind must be shell|landing|manual`);
      }
      spec.kind = o.kind;
    }
    if (
      (spec.kind ?? (spec.check ? "shell" : "manual")) === "shell" &&
      !spec.check
    ) {
      throw new Error(`gates[${i}]: kind shell requires a check command`);
    }
    return spec;
  });
}

/**
 * Gate specs a Prometheus/swarm goal carries on `metadata.gates` (planner
 * object-form criteria). Ids are `<goalId>.<n>` so a task ledger built from a
 * whole graph stays unique and traceable to its goal.
 */
/**
 * A check whose only data source is a literal proves nothing about the
 * artifact: `echo 'verify via gdocs_read' | grep -q gdocs_read && echo ok`
 * is met by construction, and `echo '<prose>'` against an EXPECT can never
 * be met. The planner emitted both shapes (2026-09-03, task e63ac8dc: gate
 * g-5.1 failed on a bare echo and the parent re-verification demoted a
 * finished 43 kB deliverable). Refused at the resolver — the first command
 * of the pipeline must be something that observes (cat/grep FILE, curl,
 * sqlite3, test -f, a test runner…). Leading VAR=value assignments are
 * skipped so `FOO=1 echo` is still caught.
 */
const LITERAL_SOURCE_RE =
  /^\s*[({]?\s*(?:(?:ba|z|da)?sh\s+-c\s+['"]?)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:command\s+|builtin\s+)?(?:\/(?:usr\/)?bin\/)?(?:echo|printf|true|false|:)(?=\s|$|[;|&)}'"])/;

/**
 * First-command anchor: also catches `(echo x)`, `{ echo x; }`, `sh -c
 * 'echo x'`, `/bin/echo`, `command echo`. Known residual: a literal AFTER a
 * real command (`cd /tmp && echo ok`, `test -z '' && echo ok`) passes — the
 * planner rule and the operator's read of the ledger cover that shape.
 */
export function isLiteralSourcedCheck(check: string): boolean {
  return LITERAL_SOURCE_RE.test(check);
}

/**
 * The path-shaped tokens of a check, tokenized like `resolveCheckCwd`
 * (gate-check.ts): split on shell separators, outer quotes stripped, tokens
 * without a `/` or with `://` (URLs) dropped.
 */
export function checkPathTokens(check: string): string[] {
  const out: string[] = [];
  for (const raw of check.split(/[\s|;&<>()]+/)) {
    const token = raw.replace(/^['"]+|['"]+$/g, "");
    if (!token.includes("/") || token.includes("://")) continue;
    out.push(token);
  }
  return out;
}

/** Top-level directories of the KB root (directories only; [] when unreadable). */
export function readKbTopDirs(kbRoot: string): string[] {
  try {
    return readdirSync(kbRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
}

/**
 * For an absolute token shaped `<dirname(kbRoot)>/<seg>/<rest>`, where `<seg>`
 * is a top-level KB directory, the path it was meant to name:
 * `<kbRoot>/<seg>/<rest>`. Null for any other token, and for one with a `.`
 * or `..` segment. That check alone keeps the target inside `<kbRoot>/`:
 * `<seg>` is a real directory name and no segment can climb back out.
 */
export function kbSiblingPath(
  token: string,
  kbRoot: string,
  kbTopDirs: readonly string[],
): string | null {
  const parent = dirname(kbRoot);
  if (!token.startsWith(`${parent}/`)) return null;
  const rest = token.slice(parent.length + 1);
  const slash = rest.indexOf("/");
  if (slash <= 0 || slash === rest.length - 1) return null;
  if (!kbTopDirs.includes(rest.slice(0, slash))) return null;
  if (rest.split("/").some((seg) => seg === "." || seg === "..")) return null;
  return `${kbRoot}/${rest}`;
}

/**
 * The KB path an absolute token on the guessed root (`<dirname(kbRoot)>/…`)
 * was meant to name, or null. Null when the token is not KB-sibling shaped,
 * exists on disk, or sits inside an EXISTING first-level directory: that
 * parent can be real (other repos live under `<dirname(kbRoot)>/projects/`),
 * and a not-yet-written file in a real tree names that tree, not the KB.
 */
export function guessedRootKbPath(
  token: string,
  kbRoot: string,
  kbTopDirs: readonly string[],
  exists: (p: string) => boolean,
): string | null {
  const target = kbSiblingPath(token, kbRoot, kbTopDirs);
  if (target === null || exists(token)) return null;
  const base = dirname(kbRoot).length + 1;
  const second = token.indexOf("/", token.indexOf("/", base) + 1);
  if (second > 0 && exists(token.slice(0, second))) return null;
  return target;
}

export interface KbPathDeps {
  kbRoot?: string;
  exists?: (p: string) => boolean;
  kbTopDirs?: readonly string[];
}

/**
 * True when a check names a GUESSED KB root (queue 4d, 2026-10-17: a heavy
 * child's KB deliverables were read-back MET, yet two planner shell checks
 * naming `<dirname(kbRoot)>/projects/bet-book/…` — the KB root guessed one
 * level too high — died "No such file" and the task ended "Gates: 2/4 met —
 * FAILED"). A token qualifies when it is absolute
 * `<dirname(kbRoot)>/<seg>/…`, `<seg>` a top-level KB directory, and neither
 * the token nor its first-level directory exists (`guessedRootKbPath`).
 * Correct absolute KB paths and relative KB paths are NOT refused: they keep
 * running (relative ones from the KB root, `resolveCheckCwd`).
 */
export function namesGuessedKbRoot(check: string, deps: KbPathDeps = {}): boolean {
  const tokens = checkPathTokens(check).filter((t) => t.startsWith("/"));
  if (tokens.length === 0) return false;
  const kbRoot = resolvePath(deps.kbRoot ?? getJarvisKbRoot());
  const exists = deps.exists ?? existsSync;
  const topDirs = deps.kbTopDirs ?? readKbTopDirs(kbRoot);
  return tokens.some((t) => guessedRootKbPath(t, kbRoot, topDirs, exists) !== null);
}

/** Plan gate ids are `<goal>.<n>`; the goal part is sanitised like this. */
function planGateIdPrefix(goalId: string): string {
  return `${goalId.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 24)}.`;
}

/**
 * Surrender the still-pending plan gates of goals that never ran (orchestrator
 * early exit). Left pending they FAIL at completion and again at the parent's
 * re-verify, demoting a promoted partial for work that was never attempted.
 * Abandoned rows are skipped by evaluation and listed by every consumer.
 * Returns the number of rows changed.
 */
export function abandonPlanGatesForGoals(
  taskId: string,
  goalIds: readonly string[],
  reason: string,
  db: Database.Database = getDatabase(),
): number {
  if (goalIds.length === 0) return 0;
  const stmt = db.prepare(
    `UPDATE task_gates
        SET state = 'abandoned', abandon_reason = ?, checked_at = datetime('now')
      WHERE task_id = ? AND source = 'plan' AND state = 'pending'
        AND gate_id LIKE ? ESCAPE '\\'`,
  );
  let changed = 0;
  const tx = db.transaction(() => {
    for (const goalId of goalIds) {
      const prefix = planGateIdPrefix(goalId).replace(/[\\%_]/g, "\\$&");
      changed += stmt.run(reason.slice(0, MAX_EVIDENCE), taskId, `${prefix}%`)
        .changes;
    }
  });
  tx();
  return changed;
}

export function gateSpecsFromGoal(
  goalId: string,
  metadata: Record<string, unknown> | undefined,
): GateSpec[] {
  const raw = metadata?.gates;
  if (!Array.isArray(raw)) return [];
  const prefix = planGateIdPrefix(goalId);
  const out: GateSpec[] = [];
  raw.forEach((item, i) => {
    if (!item || typeof item !== "object") return;
    const o = item as { criterion?: unknown; check?: unknown; expect?: unknown };
    if (typeof o.criterion !== "string" || !o.criterion.trim()) return;
    if (typeof o.check !== "string" || !o.check.trim()) return;
    const check = o.check.trim();
    if (isLiteralSourcedCheck(check)) {
      // Refused, but visibly: the row lands ABANDONED with the reason, so
      // the ledger shows the surrender instead of a gap (doctrine 3).
      console.warn(
        `[gates] ${goalId}: plan gate ${i + 1} abandoned — check is literal-sourced, observes nothing: ${check.slice(0, 80)}`,
      );
      countGateRefusal("plan", "literal_check");
      out.push({
        id: `${prefix}${i + 1}`,
        criterion: o.criterion.trim().slice(0, MAX_CRITERION),
        kind: "manual",
        abandonReason: `check is literal-sourced — observes nothing: ${check.slice(0, 120)}`,
      });
      return;
    }
    if (namesGuessedKbRoot(check)) {
      // Same visible surrender: a KB deliverable is proven by the harness
      // read-back, never by a shell check on a guessed root (queue 4d).
      console.warn(
        `[gates] ${goalId}: plan gate ${i + 1} abandoned — check names a guessed KB root: ${check.slice(0, 80)}`,
      );
      countGateRefusal("plan", "kb_path_check");
      out.push({
        id: `${prefix}${i + 1}`,
        criterion: o.criterion.trim().slice(0, MAX_CRITERION),
        kind: "manual",
        abandonReason: `check names a guessed KB root — the harness read-back proves the write: ${check.slice(0, 120)}`,
      });
      return;
    }
    const expect =
      typeof o.expect === "string" && o.expect.trim() ? o.expect : undefined;
    // Slicing a 500+ char /regex/ would cut its closing slash and turn it into
    // a substring that never matches (qa W3) — refuse instead.
    const why =
      expect === undefined
        ? null
        : expect.length > MAX_EXPECT
          ? `expect is longer than ${MAX_EXPECT} chars`
          : isUnsettleableExpect(expect);
    if (why) {
      // Same visible surrender as a literal check: the gate could never
      // fail, so it is ABANDONED with the reason instead of recorded MET.
      console.warn(
        `[gates] ${goalId}: plan gate ${i + 1} abandoned — expect cannot fail: ${why.slice(0, 160)}`,
      );
      countGateRefusal("plan", "unsettleable_expect");
      out.push({
        id: `${prefix}${i + 1}`,
        criterion: o.criterion.trim().slice(0, MAX_CRITERION),
        kind: "manual",
        abandonReason: `expect cannot fail — ${why}`,
      });
      return;
    }
    out.push({
      id: `${prefix}${i + 1}`,
      criterion: o.criterion.trim().slice(0, MAX_CRITERION),
      check: check.slice(0, MAX_CHECK),
      ...(expect !== undefined && { expect }),
      kind: "shell",
    });
  });
  return out;
}

/** What the plan-gate sync needs of a planner goal. */
interface PlanGateGoal {
  id: string;
  status: string;
  metadata?: Record<string, unknown>;
}

const PLAN_CHANGED_REASON =
  "plan changed — the new plan no longer carries this check";

/** The `<n>` of a `<prefix><n>` gate id; null when the id is not of that step. */
function planGateNumber(prefix: string, gateId: string): number | null {
  if (!gateId.startsWith(prefix)) return null;
  const n = gateId.slice(prefix.length);
  return /^\d+$/.test(n) ? Number(n) : null;
}

/**
 * Two checks are the same when criterion, check text and expect are equal. A
 * refused check has no check text; its refusal reason (as stored) stands in.
 */
const checkKey = (
  criterion: string,
  check: string | null | undefined,
  expect: string | null | undefined,
  reason: string | null | undefined,
): string =>
  JSON.stringify([
    criterion,
    check ?? null,
    expect ?? null,
    check ? null : (reason?.slice(0, MAX_EVIDENCE) ?? null),
  ]);

const rowKey = (r: GateRow) =>
  checkKey(r.criterion, r.check_cmd, r.expect, r.abandon_reason);
const specKey = (s: GateSpec) =>
  checkKey(s.criterion, s.check, s.expect, s.abandonReason);

/**
 * Bring the plan gates in line with a replanned graph. A pending check of an
 * old step that was not completed is withdrawn when the new graph no longer
 * carries it for that step; a settled row, and every row of a step the old
 * graph holds as completed, stays. A check of the new graph that no row of its
 * step carries (a row an earlier sync withdrew does not count) is declared
 * under a number above every one the step has used: an existing id would be
 * ignored and the check lost.
 */
export function syncPlanGates(
  taskId: string,
  oldGoals: readonly PlanGateGoal[],
  newGoals: readonly PlanGateGoal[],
  db: Database.Database = getDatabase(),
): { kept: number; added: number; withdrawn: number } {
  const counts = { kept: 0, added: 0, withdrawn: 0 };
  const withdraw = db.prepare(
    `UPDATE task_gates
        SET state = 'abandoned', abandon_reason = ?, checked_at = datetime('now')
      WHERE task_id = ? AND gate_id = ? AND source = 'plan' AND state = 'pending'`,
  );
  // By id prefix, not goal id: two long goal ids can share one prefix.
  const finished = new Set(
    oldGoals
      .filter((g) => g.status === "completed")
      .map((g) => planGateIdPrefix(g.id)),
  );
  const oldPrefixes = new Set(oldGoals.map((g) => planGateIdPrefix(g.id)));
  const wanted = new Map<string, GateSpec[]>();
  for (const goal of newGoals) {
    const prefix = planGateIdPrefix(goal.id);
    wanted.set(prefix, [
      ...(wanted.get(prefix) ?? []),
      ...gateSpecsFromGoal(goal.id, goal.metadata),
    ]);
  }
  db.transaction(() => {
    const rows = listGates(taskId, db);
    const rowsOf = (prefix: string) =>
      rows.filter((r) => planGateNumber(prefix, r.gate_id) !== null);
    for (const prefix of oldPrefixes) {
      if (finished.has(prefix)) continue;
      const still = new Set((wanted.get(prefix) ?? []).map(specKey));
      for (const row of rowsOf(prefix)) {
        if (still.has(rowKey(row))) continue;
        counts.withdrawn += withdraw.run(
          PLAN_CHANGED_REASON,
          taskId,
          row.gate_id,
        ).changes;
      }
    }
    for (const [prefix, specs] of wanted) {
      const own = rowsOf(prefix);
      const carried = own
        .filter(
          (r) =>
            r.source === "plan" &&
            // Withdrawn by an earlier sync: abandoned is final, so a check
            // that comes back needs a new row to be verified.
            !(
              r.state === "abandoned" &&
              r.abandon_reason === PLAN_CHANGED_REASON
            ),
        )
        .map(rowKey);
      let last = Math.max(
        0,
        ...own.map((r) => planGateNumber(prefix, r.gate_id) ?? 0),
      );
      const fresh: GateSpec[] = [];
      for (const spec of specs) {
        const key = specKey(spec);
        const at = carried.indexOf(key);
        if (at !== -1) {
          counts.kept++;
          // Two refused checks can have equal reasons (not every reason quotes
          // the check), so a refused row accounts for one refused check only.
          if (!spec.check) carried.splice(at, 1);
          continue;
        }
        if (spec.check) carried.push(key);
        fresh.push({ ...spec, id: `${prefix}${++last}` });
      }
      counts.added += declareGates(taskId, fresh, "plan", db);
    }
  })();
  return counts;
}

function resolveKind(spec: GateSpec): GateCheckKind {
  return spec.kind ?? (spec.check ? "shell" : "manual");
}

/**
 * Add gates to a task's ledger. Additions only: an existing (task, gate_id)
 * row is never overwritten (INSERT OR IGNORE), so a later declaration can
 * add gates but can never rewrite or drop an earlier one. Returns the number
 * of rows actually inserted.
 */
export function declareGates(
  taskId: string,
  specs: readonly GateSpec[],
  source: GateSource,
  db: Database.Database = getDatabase(),
): number {
  if (specs.length === 0) return 0;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO task_gates
       (task_id, gate_id, criterion, check_kind, check_cmd, expect, source, state, abandon_reason)
     VALUES (@taskId, @gateId, @criterion, @kind, @check, @expect, @source, @state, @abandonReason)`,
  );
  const existingIds = db
    .prepare(`SELECT gate_id FROM task_gates WHERE task_id = ?`)
    .all(taskId)
    .map((r) => (r as { gate_id: string }).gate_id);
  const taken = new Set(existingIds);
  let inserted = 0;
  const tx = db.transaction(() => {
    for (const spec of specs) {
      let gateId = spec.id;
      if (!gateId) {
        let n = taken.size + 1;
        while (taken.has(`G${n}`)) n++;
        gateId = `G${n}`;
      }
      if (!GATE_ID_RE.test(gateId)) {
        throw new Error(`gate id ${JSON.stringify(gateId)} is not valid`);
      }
      // `RB-…` ids are the harness's read-back namespace (readback.ts): a
      // submission/plan gate could otherwise pre-empt a write proof by
      // claiming its deterministic id (R2 audit W5).
      if (gateId.startsWith("RB-") && source !== "harness") {
        throw new Error(`gate id ${JSON.stringify(gateId)} is reserved for harness read-backs`);
      }
      // `GR-…` ids are the V9 W1 grader's namespace (grade-specs.ts), same
      // reason: a submission must not pre-empt or impersonate a grade gate.
      if (gateId.startsWith(GRADE_ID_PREFIX) && source !== "harness") {
        throw new Error(`gate id ${JSON.stringify(gateId)} is reserved for harness grade gates`);
      }
      const kind = resolveKind(spec);
      // Structural floor: whatever producer reaches this door, a shell gate
      // whose expect can never fail lands ABANDONED, never pending → MET.
      let abandonReason = spec.abandonReason;
      if (!abandonReason && kind === "shell" && spec.expect?.trim()) {
        const why = isUnsettleableExpect(spec.expect);
        if (why) {
          countGateRefusal("declare", "unsettleable_expect");
          abandonReason = `expect cannot fail — ${why}`;
        }
      }
      const info = insert.run({
        taskId,
        gateId,
        criterion: spec.criterion.slice(0, MAX_CRITERION),
        kind,
        // A `manual` row may carry a `readback:` payload (src/lib/v8-4/readback.ts)
        // — the harness runs its verifier at completion — or a `grade:` marker
        // (V9 W1 grader, grade-specs.ts); both only from the harness. Any
        // other manual check text is dropped (no runnable proof).
        check:
          kind === "shell" ||
          (kind === "manual" &&
            source === "harness" &&
            (spec.check?.startsWith("readback:") ||
              spec.check?.startsWith(GRADE_PREFIX)))
            ? (spec.check ?? null)
            : null,
        expect: kind === "shell" ? (spec.expect ?? null) : null,
        source,
        state: abandonReason ? "abandoned" : "pending",
        abandonReason: abandonReason?.slice(0, MAX_EVIDENCE) ?? null,
      });
      if (info.changes > 0) {
        inserted++;
        taken.add(gateId);
      }
    }
  });
  tx();
  return inserted;
}

/** Stamp the reference: gates declared so far are the fixed contract for this run. */
export function freezeGates(
  taskId: string,
  db: Database.Database = getDatabase(),
): void {
  db.prepare(
    `UPDATE task_gates SET frozen_at = datetime('now') WHERE task_id = ? AND frozen_at IS NULL`,
  ).run(taskId);
}

export function listGates(
  taskId: string,
  db: Database.Database = getDatabase(),
): GateRow[] {
  return db
    .prepare(`SELECT * FROM task_gates WHERE task_id = ? ORDER BY rowid`)
    .all(taskId) as GateRow[];
}

export function hasGates(
  taskId: string,
  db: Database.Database = getDatabase(),
): boolean {
  return (
    db
      .prepare(`SELECT 1 FROM task_gates WHERE task_id = ? LIMIT 1`)
      .get(taskId) !== undefined
  );
}

export type GateResult =
  | { state: "met"; evidence: string }
  | { state: "failed"; evidence: string }
  | { state: "abandoned"; reason: string };

/**
 * Harness-only evidence writer. `met` REQUIRES evidence (throws otherwise —
 * a checkbox is a claim, evidence is the proof). An abandoned gate is final:
 * it is never flipped back by a later check. Returns whether a row changed.
 */
export function recordGateResult(
  taskId: string,
  gateId: string,
  result: GateResult,
  db: Database.Database = getDatabase(),
): boolean {
  if (result.state === "abandoned") {
    const reason = result.reason.trim().slice(0, 300);
    if (!reason) throw new Error(`gate ${gateId}: abandon requires a reason`);
    const info = db
      .prepare(
        `UPDATE task_gates SET state = 'abandoned', abandon_reason = ?, checked_at = datetime('now')
         WHERE task_id = ? AND gate_id = ? AND state IN ('pending','failed')`,
      )
      .run(reason, taskId, gateId);
    return info.changes > 0;
  }
  const evidence = result.evidence.trim().slice(0, MAX_EVIDENCE);
  if (result.state === "met" && !evidence) {
    throw new Error(`gate ${gateId}: met requires evidence`);
  }
  const info = db
    .prepare(
      `UPDATE task_gates SET state = ?, evidence = ?, checked_at = datetime('now')
       WHERE task_id = ? AND gate_id = ? AND state != 'abandoned'`,
    )
    .run(result.state, evidence || null, taskId, gateId);
  return info.changes > 0;
}

/**
 * Close the rows no later run will ever settle: still `pending`, older than a
 * day, and their task has ended or no longer exists. A task that can still be
 * continued keeps its rows. Never throws; returns the number of rows closed.
 */
export function closeStalePendingGates(db: Database.Database): number {
  try {
    const closed = db
      .prepare(
        `UPDATE task_gates
            SET state = 'abandoned', abandon_reason = ?, checked_at = datetime('now')
          WHERE state = 'pending' AND created_at < datetime('now', '-1 day')
            AND NOT EXISTS (
              SELECT 1 FROM tasks t
               WHERE t.task_id = task_gates.task_id
                 AND t.status NOT IN
                   ('completed', 'completed_with_concerns', 'failed', 'cancelled'))`,
      )
      .run(NOT_EVALUATED_REASON).changes;
    if (closed > 0) log.info({ closed }, "stale pending gates closed");
    return closed;
  } catch (err) {
    log.warn({ err }, "stale pending gates not closed");
    return 0;
  }
}

const ABANDON_RE =
  /^[ \t]*ABANDON:[ \t]*([A-Za-z0-9._-]+):?[ \t]*(?:[—–-][ \t]*)?(.*)$/gm;

/** `ABANDON: <gate id> <reason>` lines in a report — the honest exit. */
export function parseAbandonLines(
  text: string,
): Array<{ gateId: string; reason: string }> {
  const out: Array<{ gateId: string; reason: string }> = [];
  for (const m of text.matchAll(ABANDON_RE)) {
    const gateId = m[1].replace(/:$/, "");
    if (!GATE_ID_RE.test(gateId)) continue;
    out.push({ gateId, reason: (m[2] ?? "").trim() || "(no reason given)" });
  }
  return out;
}

export type LedgerVerdictKind = "none" | "met" | "failed" | "unverified";

export interface LedgerVerdict {
  verdict: LedgerVerdictKind;
  total: number;
  met: number;
  failed: number;
  pending: number;
  abandoned: number;
  failedRows: GateRow[];
  pendingRows: GateRow[];
  abandonedRows: GateRow[];
}

/**
 * Pure adjudication. `met` needs every non-abandoned gate met WITH evidence;
 * any failed check ⇒ `failed`; otherwise something is still unproven ⇒
 * `unverified` (never silently `met`). A ledger whose every gate was
 * ABANDONED proved nothing ⇒ `unverified`, not `met` (qa 2026-09-18 W4 —
 * guard-rejected checks now abandon instead of fail, so this shape is real).
 * A row ABANDONED with a reserved reason (`isReservedReason`) is closed but
 * was never settled ⇒ `unverified`, unless a row failed. The interrupted cause
 * is the exception: it reads as a plain surrender, so a continued task can
 * still end `met`.
 */
export function ledgerVerdict(rows: readonly GateRow[]): LedgerVerdict {
  const failedRows: GateRow[] = [];
  const pendingRows: GateRow[] = [];
  const abandonedRows: GateRow[] = [];
  let met = 0;
  for (const r of rows) {
    if (r.state === "abandoned") abandonedRows.push(r);
    else if (r.state === "failed") failedRows.push(r);
    else if (r.state === "met" && r.evidence && r.evidence.trim()) met++;
    else pendingRows.push(r);
  }
  const total = rows.length;
  const unsettled = abandonedRows.some(
    (r) =>
      isReservedReason(r.abandon_reason) &&
      r.abandon_reason !== NOT_GRADED_INTERRUPTED,
  );
  const verdict: LedgerVerdictKind =
    total === 0
      ? "none"
      : failedRows.length > 0
        ? "failed"
        : pendingRows.length > 0 || unsettled || met === 0
          ? "unverified"
          : "met";
  return {
    verdict,
    total,
    met,
    failed: failedRows.length,
    pending: pendingRows.length,
    abandoned: abandonedRows.length,
    failedRows,
    pendingRows,
    abandonedRows,
  };
}

/** Prompt block appended to a task's description when it has a ledger. */
export function renderGatesBlock(rows: readonly GateRow[]): string {
  // Read-back rows are harness proofs the model cannot influence — never
  // shown to the runner as "state the evidence in your report".
  rows = rows.filter((r) => !isReadbackRowLike(r));
  if (rows.length === 0) return "";
  const lines = rows.map((r) => {
    const proof =
      r.check_kind === "shell" && r.check_cmd
        ? ` [CHECK: ${r.check_cmd}${r.expect ? ` → EXPECT: ${r.expect}` : ""}]`
        : r.check_kind === "landing"
          ? " [harness verifies the branch/PR/commit you report exists on origin]"
          : isGradeRow(r)
            ? " [graded after you finish by an independent reviewer — state the evidence in your report]"
            : " [manual — state the evidence in your report]";
    return `- ${r.gate_id}: ${r.criterion}${proof}`;
  });
  // A grade gate cannot be surrendered (gate-check ignores the line), so the
  // ABANDON invitation names only the gates it can act on (R1 audit I3).
  const abandonable = rows.some((r) => !isGradeRow(r));
  const graded = rows.some((r) => isGradeRow(r));
  return (
    `\n\n## Acceptance gates (harness ledger)\n` +
    `The harness will check these after you finish; you cannot mark them yourself.\n` +
    lines.join("\n") +
    (abandonable
      ? `\nIf a gate is genuinely impossible, write a line \`ABANDON: <gate id> <reason>\` in your final report instead of silently narrowing the scope.${graded ? ` (${GRADE_ID_PREFIX}* gates cannot be abandoned.)` : ""}`
      : "")
  );
}

/** Compact JSON summary stored on `tasks.output.gates`. */
const isReadbackRowLike = (r: Pick<GateRow, "check_kind" | "check_cmd">) =>
  isReadbackCheck(r.check_kind, r.check_cmd);

/**
 * One line, credentials redacted, capped — the shape `evidenceTail` gives
 * shell evidence. Plan prose lands in the line `formatLedgerBlock` renders,
 * which must stay a single ledger line (`isLedgerLine`; R1 audit W3).
 */
export function singleLineRedacted(text: string, max: number): string {
  return redactSecrets(text.replace(/\s+/g, " ").trim()).slice(0, max);
}

/**
 * V9 W1 grader gate (`GR-*`, harness `manual` row with a `grade:` check):
 * graded once at completion by the grader (grade-specs.ts / grader.ts),
 * never run as a command, never surrendered by a model ABANDON line.
 */
export function isGradeRow(
  r: Pick<GateRow, "check_kind" | "check_cmd">,
): boolean {
  return isGradeCheck(r.check_kind, r.check_cmd);
}

/**
 * `verdict` is the ONE ledger verdict — `ledgerVerdict` over the FULL ledger,
 * read-back rows included — the same value the `gates.evaluated` trace
 * carries (task 60c6bf31: a filtered recount said `unverified` while the
 * trace said `met`). The counts stay per population: plan rows here, read-back
 * rows under `readback`.
 */
export function ledgerSummaryJson(
  rows: readonly GateRow[],
  mode: GatesMode,
  verdict: LedgerVerdictKind = ledgerVerdict(rows).verdict,
): Record<string, unknown> {
  // One population for the counts and the rendered block: read-back rows
  // are reported separately (`readback` key) — R2 audit C1.
  const readbackRows = rows.filter(isReadbackRowLike);
  rows = rows.filter((r) => !isReadbackRowLike(r));
  const v = ledgerVerdict(rows);
  return {
    mode,
    verdict,
    total: v.total,
    met: v.met,
    failed: v.failed,
    pending: v.pending,
    abandoned: v.abandoned,
    gates: rows.map((r) => ({
      id: r.gate_id,
      state: r.state,
      kind: r.check_kind,
      source: r.source,
      ...(r.evidence && { evidence: r.evidence }),
      ...(r.abandon_reason && { reason: r.abandon_reason }),
    })),
    ...(readbackRows.length > 0 && {
      readback: {
        total: readbackRows.length,
        met: readbackRows.filter((r) => r.state === "met").length,
        failed: readbackRows.filter((r) => r.state === "failed").length,
        pending: readbackRows.filter((r) => r.state === "pending").length,
        withdrawn: readbackRows.filter(
          (r) => r.state === "abandoned" && !isReservedReason(r.abandon_reason),
        ).length,
        not_reread: readbackRows.filter(
          (r) => r.state === "abandoned" && isReservedReason(r.abandon_reason),
        ).length,
        gates: readbackRows.map((r) => ({
          id: r.gate_id,
          state: r.state,
          ...(r.evidence && { evidence: r.evidence }),
        })),
      },
    }),
  };
}

/** Checks named in the block; the rest are counted and stay in the record. */
const MAX_NAMED_CHECKS = 4;

/**
 * The one Spanish line appended to a delivered report (enforce mode), for a
 * reader who never sees the ledger: how many plan rows held, how many
 * read-backs did when there are any, the outcome, then the rows that failed,
 * stayed open or were abandoned, each named by its criterion. Ids, evidence
 * and abandon reasons stay in `ledgerSummaryJson`. `verdict` is the ONE
 * ledger verdict over the FULL ledger, read-back rows included.
 */
export function formatLedgerBlock(
  rows: readonly GateRow[],
  verdict: LedgerVerdictKind = ledgerVerdict(rows).verdict,
): string {
  // Read-back rows (harness `readback:` payloads) render through their own
  // Spanish lines (src/lib/v8-4/readback.ts) — never itemised in this block.
  const readback = ledgerVerdict(rows.filter(isReadbackRowLike));
  rows = rows.filter((r) => !isReadbackRowLike(r));
  const v = ledgerVerdict(rows);
  if (v.total === 0) return "";
  // The start of the line is in LEDGER_LINE_PREFIXES: change both or neither.
  const parts = [
    `📋 Revisión automática, puntos cumplidos: ${v.met} de ${v.total}.`,
  ];
  if (readback.total > 0) {
    parts.push(
      `Cambios confirmados al releerlos: ${readback.met} de ${readback.total}.`,
    );
  }
  parts.push(
    verdict === "failed"
      ? "Resultado: no pasó la revisión."
      : verdict !== "met"
        ? "Resultado: la revisión quedó incompleta."
        : v.met === v.total // under `met` a read-back is met or withdrawn, never left open
          ? "Resultado: se cumplió todo lo revisado."
          : "Resultado: se cumplió solo una parte; lo demás se dejó de lado.",
  );
  let left = MAX_NAMED_CHECKS;
  const list = (label: string, group: readonly GateRow[]): void => {
    if (group.length === 0) return;
    const items = group
      .slice(0, left)
      .map((r) => `«${singleLineRedacted(r.criterion, 120).replace(/[«»]/g, "'")}»`);
    left -= items.length;
    const rest = group.length - items.length;
    if (rest > 0) items.push(`${rest}${items.length > 0 ? " más" : ""} en el registro`);
    parts.push(`${label}: ${items.join("; ")}.`);
  };
  // «Falló la comprobación», not «no se cumplió»: a check that timed out fails too.
  list("Falló la comprobación de", v.failedRows);
  list("Sin confirmar", v.pendingRows);
  list("Dejado de lado sin confirmar", v.abandonedRows);
  return parts.join(" ");
}
