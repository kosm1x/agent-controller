/**
 * V8.4 — the ledger's CONSUMER: what a full/failed ledger UNLOCKS or DEMOTES.
 *
 * `feedback_gate_pass_must_have_a_consumer`: a gate is only meaningful if
 * something reads its verdict. Here the consumer is the task's terminal
 * status + the delivered report:
 *
 *   mode off      → nothing runs; the ledger is inert rows.
 *   mode shadow   → checks run, verdict recorded on `tasks.output.gates` and
 *                   as a `gates.evaluated` trace event; status untouched.
 *   mode enforce  → a FAILED verdict demotes `completed` →
 *                   `completed_with_concerns`; the ledger block (met / FAILED /
 *                   unverified / ABANDONED) is appended to the deliverable so
 *                   surrender is visible in the report, never silent.
 *
 * Also owns the two harness-authored pieces that ride the same seam: the
 * nanoclaw work-landing gate (declared here at completion, verified on the
 * host) and the numbers-provenance audit (always computed when a deliverable
 * exists; footer only when `TASK_GATES_NUMBERS_ANNOTATE=true`).
 *
 * V9 W1 grader gate (`TASK_GATES_GRADER`, grade-specs.ts / grader.ts) rides
 * the same seam: `shadow` grades in the background AFTER the ledger work
 * (fire-and-forget, never awaited, trace-only: `gates.graded`) without
 * touching status, text or output, whatever TASK_GATES_MODE says; `enforce`
 * (awaited) writes the verdicts onto the ledger rows
 * BEFORE `evaluateLedger`, so a failed grade demotes through the existing
 * enforce rule below — no second "done" decision.
 */
import type { AgentType, RunnerOutput } from "../../runners/types.js";
import { getConfig } from "../../config.js";
import { getDatabase } from "../../db/index.js";
import { extractDeliverableText, hasDeliverableField } from "../deliverable.js";
import {
  formatNoQuedo,
  formatSinReleer,
  formatVerificado,
  isReadbackRow,
  isUnreadReadback,
  settleReadbacks,
} from "./readback.js";
import { NOT_GRADED_INTERRUPTED, NOT_GRADED_REASON } from "./ledger-lines.js";
import { emitTraceEvent } from "../../observability/task-trace.js";
import {
  declareGates,
  formatLedgerBlock,
  gatesMode,
  hasGates,
  isGradeRow,
  listGates,
  ledgerSummaryJson,
  ledgerVerdict,
  type GateRow,
  type GateSpec,
  type LedgerVerdict,
} from "./gates.js";
import { checkCitations, citationMode } from "./citations.js";
import { evaluateLedger, type EvaluateResult } from "./gate-check.js";
import { redactSecrets } from "../../api/mcp-server/redact.js";
import { isSimpleTask } from "../../prometheus/model-tier.js";
import {
  abandonPendingGradeRows,
  buildGradedAttrs,
  GRADE_ID_PREFIX,
  collectGradeSpecs,
  effectiveGraderMode,
  notGradedReason,
  recordGradeVerdict,
  type GradeSpec,
  type GradeVerdict,
  type GraderMode,
  type GraderReason,
  type GraderUsage,
} from "./grade-specs.js";
import {
  GRADER_PROMPT_VERSION,
  runGrader,
  type GraderInput,
} from "./grader.js";
import {
  annotateUnverified,
  auditNumbers,
  formatUnverifiedFooter,
  numbersAnnotateEnabled,
  stripForwardedSiblingFindings,
  takeHiddenWriteFailures,
  takeToolEvidence,
  takeWriteOutcome,
  writeFailureMode,
  type NumbersAudit,
  type WriteOutcome,
} from "./numbers.js";

import {
  PASSWORD_WITHHELD_LINE,
  PASSWORD_WITHHELD_PLACEHOLDER,
  replaceUnprovenValues,
  withPasswordWithheldLine,
  type PasswordValueCheck,
} from "./password-gate.js";
import { passwordCheckFor, provenPasswords } from "./mailbox-passwords.js";

export const LANDING_GATE_ID = "G-landing";

export const LANDING_GATE_SPEC: GateSpec = {
  id: LANDING_GATE_ID,
  criterion:
    "The work landed on the remote: the branch / PR / commit named in the report exists on origin",
  kind: "landing",
};

/**
 * Did this task's work happen INSIDE a container? Then the host tree is not
 * the tree the work touched and a shell gate run here proves nothing (qa W1
 * 2026-08-16: `npx tsc --noEmit` against the untouched host tree would be a
 * manufactured green). Shell gates are skipped for these; the landing gate is
 * their proof. Mirrors the dispatcher's `needsContainer`.
 */
export function ranInContainer(
  agentType: AgentType | null | undefined,
): boolean {
  if (agentType === "nanoclaw") return true;
  if (agentType === "heavy") return getConfig().heavyRunnerContainerized;
  return false;
}

/** Sandboxed coding task (not a chat that misrouted into the sandbox). */
export function needsLandingGate(
  agentType: AgentType,
  tags: readonly string[],
): boolean {
  return agentType === "nanoclaw" && !tags.includes("messaging");
}

export interface CompletionLedgerArgs {
  taskId: string;
  runId: string;
  agentType: AgentType;
  tags: readonly string[];
  taskDescription: string;
  result: RunnerOutput;
  /** Status the dispatcher mapped from the runner result, before the ledger. */
  taskStatus: string;
}

export interface CompletionLedgerOutcome {
  taskStatus: string;
  output: RunnerOutput["output"];
  gates: EvaluateResult | null;
  numbers: NumbersAudit | null;
}

const DELIVERABLE_FIELDS = [
  "finalAnswer",
  "text",
  "output",
  "result",
  "content",
] as const;

/**
 * Rewrite the deliverable field in place (the one `extractDeliverableText`
 * picked — same field order). Returns `replaced:false` when the carrier is
 * a shape we cannot edit without re-deriving it (JSON-encoded string).
 */
function replaceDeliverable(
  output: RunnerOutput["output"],
  from: string,
  to: string,
): { output: RunnerOutput["output"]; replaced: boolean } {
  if (typeof output === "string") {
    // extractDeliverableText trims string carriers; compare on the same basis.
    return output.trim() === from.trim()
      ? { output: to, replaced: true }
      : { output, replaced: false };
  }
  if (!output || typeof output !== "object") return { output, replaced: false };
  for (const field of DELIVERABLE_FIELDS) {
    const cur = output[field];
    if (typeof cur === "string" && cur === from) {
      return { output: { ...output, [field]: to }, replaced: true };
    }
  }
  return { output, replaced: false };
}

export function appendToDeliverable(
  output: RunnerOutput["output"],
  suffix: string,
): RunnerOutput["output"] {
  if (!suffix) return output;
  if (typeof output === "string") return `${output}\n\n${suffix}`;
  if (!output || typeof output !== "object") return output;
  const next = { ...output };
  for (const field of DELIVERABLE_FIELDS) {
    const cur = next[field];
    if (typeof cur === "string" && cur.trim()) {
      next[field] = `${cur}\n\n${suffix}`;
      return next;
    }
  }
  // Nothing to append to: the warning must still reach the operator
  // (R1 audit W14 — it vanished exactly when the run produced nothing).
  next.text = suffix;
  return next;
}

/** Every text field loses each seen-and-unproven value; the line once. */
function withholdInObject(
  output: Record<string, unknown>,
  check: PasswordValueCheck,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...output };
  for (const field of DELIVERABLE_FIELDS) {
    const cur = copy[field];
    if (typeof cur === "string") {
      copy[field] = replaceUnprovenValues(cur, check).text;
    }
  }
  if ((extractDeliverableText(copy) ?? "").includes(PASSWORD_WITHHELD_LINE)) {
    return copy;
  }
  return appendToDeliverable(
    copy as RunnerOutput["output"],
    PASSWORD_WITHHELD_LINE,
  ) as Record<string, unknown>;
}

/**
 * password-gate.ts at the one seam where the final text and the run's proof
 * are both in hand. Called only when the checked delivered text holds the
 * placeholder (withheld here, or already in it): then
 * every text field (not only the delivered one) loses each seen-and-unproven
 * value and the one line is appended to the delivered text. A JSON-encoded
 * string carrier (the shape `extractDeliverableText` parses) is rewritten as
 * the object and re-encoded, so it stays valid JSON with the line inside the
 * delivered field; any other string takes the plain-text path.
 */
function withholdUnprovenInOutput(
  output: RunnerOutput["output"],
  check: PasswordValueCheck,
): RunnerOutput["output"] {
  if (typeof output === "string") {
    const carrier = parseJsonCarrier(output);
    if (carrier) return JSON.stringify(withholdInObject(carrier, check));
    const text = replaceUnprovenValues(output, check).text;
    return text.includes(PASSWORD_WITHHELD_LINE)
      ? text
      : appendToDeliverable(text, PASSWORD_WITHHELD_LINE);
  }
  if (!output || typeof output !== "object") return output;
  return withholdInObject(
    output as Record<string, unknown>,
    check,
  ) as RunnerOutput["output"];
}

/** Bounds of the walk over an object with no deliverable text. */
const LEAF_MAX_DEPTH = 8;
const LEAF_MAX_CONTAINERS = 2000;

function isPlainContainer(value: object): boolean {
  if (Array.isArray(value)) return true;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Every string leaf loses each seen-and-unproven value. Past LEAF_MAX_DEPTH
 * levels, past LEAF_MAX_CONTAINERS arrays/objects, or at an object that is
 * not a plain one (a Date), the subtree is checked as one JSON text and,
 * when that withholds a value, replaced by the checked text: past the bounds
 * the check still runs, only the structure is given up. Keys are kept as
 * they are; the dump that is shown is checked whole.
 */
function withholdInLeaves(
  value: unknown,
  check: PasswordValueCheck,
  budget: { containers: number },
  depth: number,
): unknown {
  if (typeof value === "string") return replaceUnprovenValues(value, check).text;
  if (!value || typeof value !== "object") return value;
  budget.containers--;
  if (
    depth >= LEAF_MAX_DEPTH ||
    budget.containers < 0 ||
    !isPlainContainer(value)
  ) {
    const res = replaceUnprovenValues(JSON.stringify(value) ?? "", check);
    return res.withheld > 0 ? res.text : value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => withholdInLeaves(v, check, budget, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      withholdInLeaves(v, check, budget, depth + 1),
    ]),
  );
}

/**
 * An object output with no deliverable text, called only when its checked
 * JSON text holds the placeholder. The router shows an object with no
 * canonical text field at all as its JSON dump: here the leaves are checked
 * and the checked dump, with the one line, becomes its `text` field, so the
 * reply is that dump with the placeholder. An object whose canonical fields are all empty is
 * not shown (the router sends its failure line): its leaves are checked and
 * no line is added. An array (no field to hold the line) becomes its checked
 * dump with the line, as a string.
 */
function withholdInUnshapedObject(
  output: object,
  check: PasswordValueCheck,
): RunnerOutput["output"] {
  const budget = { containers: LEAF_MAX_CONTAINERS };
  if (Array.isArray(output)) {
    const items = withholdInLeaves(output, check, budget, 0);
    const text = typeof items === "string" ? items : JSON.stringify(items);
    return withPasswordWithheldLine(replaceUnprovenValues(text, check).text);
  }
  const leaves = Object.fromEntries(
    Object.entries(output).map(([k, v]) => [
      k,
      withholdInLeaves(v, check, budget, 1),
    ]),
  );
  if (hasDeliverableField(output)) return leaves;
  const dump = replaceUnprovenValues(JSON.stringify(leaves), check).text;
  return { ...leaves, text: withPasswordWithheldLine(dump) };
}

/** The object of a JSON-encoded carrier whose deliverable comes from it. */
function parseJsonCarrier(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Not JSON: the plain-text path.
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return extractDeliverableText(parsed) === null
    ? null
    : (parsed as Record<string, unknown>);
}

/** Statuses the grader judges; anything else is an interrupted run (outcomes `interrupted`). */
const GRADEABLE_STATUSES = new Set(["completed", "completed_with_concerns"]);

interface GradeDecision {
  verdicts: GradeVerdict[];
  model: string | null;
  reason?: GraderReason;
  /** The grader's orphaned SDK call, when the budget returned before it settled. */
  settled?: Promise<void>;
}

type VerifiedGates = NonNullable<GraderInput["verifiedGates"]>;

/**
 * Queue 4v: the task's MET harness-owned rows for the grader (read-back,
 * landing — a `readback:` payload is only accepted from the harness, gates.ts
 * `declareGates`). Plan/submission/ritual shell gates are excluded: their
 * command is agent-declared, so their evidence is agent-authorable. Never the
 * grader's own GR-* rows.
 */
function verifiedGatesOf(rows: readonly GateRow[]): VerifiedGates {
  return rows
    .filter(
      (r) =>
        r.state === "met" &&
        r.source === "harness" &&
        !r.gate_id.startsWith(GRADE_ID_PREFIX),
    )
    .map((r) => ({
      id: r.gate_id,
      kind: isReadbackRow(r) ? "readback" : r.check_kind,
      criterion: r.criterion,
      evidence: r.evidence ?? "",
    }));
}

/**
 * One grading decision for `specs` — the grader call, or the named reason it
 * was not made — always traced as `gates.graded`. Never touches status,
 * output or rows (callers decide by mode). Throws only on a bug; callers wrap.
 */
async function gradeDecision(
  mode: Exclude<GraderMode, "off">,
  args: CompletionLedgerArgs,
  specs: readonly GradeSpec[],
  deliverable: string,
  evidence: readonly string[],
  verifiedGates: VerifiedGates,
  overConcurrencyCap = false,
): Promise<GradeDecision> {
  const { taskId, runId, taskStatus } = args;
  let decision: GradeDecision;
  let latencyMs = 0;
  let usage: GraderUsage | null = null;
  let costUsd: number | undefined;
  if (!GRADEABLE_STATUSES.has(taskStatus)) {
    // Not reached because the run ended early: no call; enforce surrenders
    // the GR rows with this reason (never `failed` for work never finished).
    const why = args.result.error
      ? `: ${redactSecrets(args.result.error).replace(/\s+/g, " ").slice(0, 120)}`
      : "";
    const reason: GraderReason = `interrupted — ${taskStatus}${why}`;
    decision = {
      verdicts: specs.map((s) => ({
        id: s.id,
        verdict: "pending",
        evidence: `not graded — ${reason}`,
      })),
      model: null,
      reason,
    };
  } else if (isSimpleTask(args.taskDescription)) {
    decision = {
      verdicts: specs.map((s) => ({
        id: s.id,
        verdict: "pending",
        evidence: "not graded — simple-class task",
      })),
      model: null,
      reason: "skipped_simple",
    };
  } else if (overConcurrencyCap) {
    // Both modes share one pool: too many gradings already in flight — the
    // decision is traced (no call), never a queue that grows without bound;
    // under enforce the caller then ABANDONs the task's grade rows.
    decision = {
      verdicts: specs.map((s) => ({
        id: s.id,
        verdict: "pending",
        evidence: "not graded — grader concurrency cap reached",
      })),
      model: null,
      reason: "skipped_concurrency",
    };
  } else {
    const res = await runGrader({
      taskId,
      taskDescription: args.taskDescription,
      deliverable,
      specs,
      evidence,
      ...(verifiedGates.length > 0 && { verifiedGates }),
    });
    decision = {
      verdicts: res.verdicts,
      model: res.model,
      reason: res.reason,
      settled: res.settled,
    };
    latencyMs = res.latencyMs;
    usage = res.usage;
    costUsd = res.costUsd;
  }
  emitTraceEvent({
    taskId,
    runId,
    name: "gates.graded",
    latencyMs,
    ...(costUsd !== undefined && { costUsd }),
    attrs: {
      ...buildGradedAttrs({
        mode,
        verdicts: decision.verdicts,
        statusBefore: taskStatus,
        model: decision.model,
        latencyMs,
        usage,
        costUsd,
        reason: decision.reason,
        promptVersion: GRADER_PROMPT_VERSION,
      }),
    },
  });
  return decision;
}

/** In-flight background shadow gradings (test seam: `_drainShadowGradesForTests`). */
const inFlightShadowGrades = new Set<Promise<void>>();
/** Background shadow grader calls allowed at once (R2 audit Info 3). */
export const MAX_CONCURRENT_SHADOW_GRADES = 4;

function traceShadowError(args: CompletionLedgerArgs, err: unknown): void {
  emitTraceEvent({
    taskId: args.taskId,
    runId: args.runId,
    name: "gates.graded",
    attrs: {
      mode: "shadow",
      error: err instanceof Error ? err.message : String(err),
    },
  });
}

/**
 * Shadow (R1 audit W6): launched AFTER the ledger work and never awaited —
 * delivery must not wait on a measurement. Specs are collected now (the
 * ledger has settled: a manual row the report ABANDONed is no longer
 * pending); the grading call runs in the background and lands only in the
 * `gates.graded` trace (cost + latency included). Status, output and rows
 * are never touched. Never throws, synchronously or later.
 */
function launchShadowGrade(
  args: CompletionLedgerArgs,
  deliverable: string,
  evidence: readonly string[],
): void {
  try {
    const rows = listGates(args.taskId);
    const specs = collectGradeSpecs(args.taskId, rows, deliverable, "shadow");
    if (specs.length === 0) return;
    // Over the cap the decision is a traced `skipped_concurrency` (no call),
    // and it does not occupy a slot. A slot is held until the SDK call
    // itself settles — not just until the budget returned the decision.
    const overCap = inFlightShadowGrades.size >= MAX_CONCURRENT_SHADOW_GRADES;
    const p: Promise<void> = gradeDecision(
      "shadow",
      args,
      specs,
      deliverable,
      evidence,
      verifiedGatesOf(rows),
      overCap,
    )
      .then((d) => d.settled)
      .catch((err: unknown) => traceShadowError(args, err))
      .finally(() => {
        inFlightShadowGrades.delete(p);
      });
    if (!overCap) inFlightShadowGrades.add(p);
  } catch (err) {
    traceShadowError(args, err);
  }
}

/**
 * @internal Test seam only (the repo's `_…ForTests` convention) — no
 * production caller: awaits every background shadow grading in flight.
 */
export async function _drainShadowGradesForTests(): Promise<void> {
  await Promise.all([...inFlightShadowGrades]);
}

/**
 * Enforce: write the grade onto the ledger rows (harness setter: pending
 * manual rows only; met needs evidence) BEFORE `evaluateLedger`, so the
 * verdict and the `Gates:` block include them. Capped by the same pool as
 * shadow. On every path a row that got no `met` / `failed` grade (interrupted
 * run, full pool, budget, simple task, no usable verdict, a throw) is
 * ABANDONED with a reserved "not graded" reason, never left pending — except
 * the plain manual rows of an interrupted run, which stay pending. Never
 * throws.
 */
async function enforceGrade(
  args: CompletionLedgerArgs,
  deliverable: string,
  evidence: readonly string[],
): Promise<void> {
  const traceError = (err: unknown) =>
    emitTraceEvent({
      taskId: args.taskId,
      runId: args.runId,
      name: "gates.graded",
      attrs: {
        mode: "enforce",
        error: err instanceof Error ? err.message : String(err),
      },
    });
  let specs: GradeSpec[] = [];
  let ungradedReason = `${NOT_GRADED_REASON}: error`;
  try {
    const rows = listGates(args.taskId);
    specs = collectGradeSpecs(args.taskId, rows, deliverable, "enforce");
    if (specs.length === 0) return;
    // One pool for both modes: they are mutually exclusive at runtime
    // (`effectiveGraderMode()` is one value), so one set bounds the one resource.
    // Over the cap the decision is a traced `skipped_concurrency` (no call),
    // and it does not occupy a slot. A slot is held until the SDK call
    // itself settles — not just until the budget returned the decision.
    const overCap = inFlightShadowGrades.size >= MAX_CONCURRENT_SHADOW_GRADES;
    const decision = gradeDecision(
      "enforce",
      args,
      specs,
      deliverable,
      evidence,
      verifiedGatesOf(rows),
      overCap,
    );
    const p: Promise<void> = decision
      .then((d) => d.settled)
      .catch(() => undefined) // a rejection is traced by the await below
      .finally(() => {
        inFlightShadowGrades.delete(p);
      });
    if (!overCap) inFlightShadowGrades.add(p);
    const d = await decision;
    ungradedReason = notGradedReason(d.reason);
    // Interrupted: nothing was judged, so no row gets a verdict written on it.
    if (ungradedReason !== NOT_GRADED_INTERRUPTED)
      for (const v of d.verdicts) recordGradeVerdict(args.taskId, v);
  } catch (err) {
    traceError(err);
  }
  if (specs.length === 0) return;
  try {
    // An interrupted task may be continued: its plain manual rows stay open.
    const manualIds =
      ungradedReason === NOT_GRADED_INTERRUPTED
        ? []
        : specs.filter((s) => s.origin === "manual").map((s) => s.id);
    abandonPendingGradeRows(args.taskId, ungradedReason, manualIds);
  } catch (err) {
    traceError(err);
  }
}

/**
 * Runs at task completion, after the dispatcher mapped runner → status and
 * BEFORE `updateTaskStatus`. Never throws: any internal failure is logged as
 * a trace event and the original status/output pass through unchanged
 * (`feedback_wrapper_must_preserve_failure_channel` — the ledger must not
 * become a new way to lose a deliverable).
 */
export async function applyCompletionLedger(
  args: CompletionLedgerArgs,
): Promise<CompletionLedgerOutcome> {
  const { taskId, runId, result } = args;
  let output = result.output;
  let taskStatus = args.taskStatus;
  let deliverable = extractDeliverableText(output) ?? "";

  // ── numbers audit (always; free) ─────────────────────────────────────────
  // Usability Phase 3 (2026-08-23): runs on EVERY deliverable — a turn with
  // no tool evidence is exactly the "figure from memory" case (#11265 BSX
  // price quoted with 0 tools) — and the unverified figures are annotated
  // inline `(sin verificar)` unless TASK_GATES_NUMBERS_ANNOTATE=false.
  let numbers: NumbersAudit | null = null;
  // Item 10 input, taken in EVERY mode (frees it) and BEFORE
  // takeToolEvidence, which frees it too; the hidden failures first, as
  // takeWriteOutcome frees them as well.
  const wmode = writeFailureMode();
  let hiddenWrites: ReturnType<typeof takeHiddenWriteFailures>;
  let hiddenWritesErr: unknown;
  try {
    hiddenWrites = takeHiddenWriteFailures(taskId);
  } catch (err) {
    hiddenWritesErr = err ?? new Error("takeHiddenWriteFailures failed");
  }
  let lastWrite: WriteOutcome | undefined;
  let lastWriteErr: unknown;
  try {
    lastWrite = takeWriteOutcome(taskId);
  } catch (err) {
    lastWriteErr = err ?? new Error("takeWriteOutcome failed");
  }
  // ── mailbox passwords (password-gate.ts) ────────────────────────────────
  // Before the evidence is taken, the numbers audit and the grader, so all
  // of them see what the user sees. Never throws into delivery: on any
  // failure the text passes unchanged. Counts only — a value or fingerprint
  // never reaches a log line or a trace.
  try {
    // An object with no deliverable text is checked as its JSON text: that
    // is what the router shows for an object of unknown shape. The text the
    // later steps read stays empty for it, as before.
    const unshaped =
      !deliverable && !!output && typeof output === "object";
    const scanned = unshaped ? JSON.stringify(output) : deliverable;
    if (scanned) {
      const check = passwordCheckFor(provenPasswords(taskId));
      const audit = replaceUnprovenValues(scanned, check);
      // A delivered placeholder always comes with the line, also one this
      // check did not put there (a stored text the run read back): one
      // substring search over the checked text.
      const explain = audit.text.includes(PASSWORD_WITHHELD_PLACEHOLDER);
      if (explain && unshaped) {
        output = withholdInUnshapedObject(output as object, check);
      } else if (explain) {
        const next = withholdUnprovenInOutput(output, check);
        deliverable = extractDeliverableText(next) ?? "";
        output = next;
      }
      if (audit.checked > 0) {
        console.log(
          `[v8-4] password-gate task=${taskId} checked=${audit.checked} withheld=${audit.withheld}`,
        );
        emitTraceEvent({
          taskId,
          runId,
          name: "password.checked",
          attrs: { checked: audit.checked, withheld: audit.withheld },
        });
      }
    }
  } catch {
    console.warn(
      `[v8-4] password-gate task=${taskId} check failed — text passed through unchanged`,
    );
  }
  const evidence = takeToolEvidence(taskId);
  try {
    if (deliverable) {
      // The task input counts as evidence (the user typed it) — EXCEPT the
      // block the swarm runner forwards from sibling children: a sibling's
      // unverified figure is prose, not an observing tool, and must not
      // launder into this child's provenance (memory plan v2.0 Track 3;
      // qa-audit R1 C3).
      numbers = auditNumbers(deliverable, [
        ...evidence,
        stripForwardedSiblingFindings(args.taskDescription),
      ]);
      let annotated = 0;
      if (numbersAnnotateEnabled() && numbers.unverified.length > 0) {
        const marked = annotateUnverified(deliverable, numbers);
        const replaced = replaceDeliverable(output, deliverable, marked.text);
        if (replaced.replaced) {
          output = replaced.output;
          annotated = marked.annotated;
        } else {
          // Shape we cannot rewrite in place (JSON-encoded string carrier):
          // the doubt still reaches the reader as a footer.
          output = appendToDeliverable(
            output,
            formatUnverifiedFooter(numbers).trim(),
          );
        }
      }
      emitTraceEvent({
        taskId,
        runId,
        name: "numbers.audited",
        attrs: {
          found: numbers.found.length,
          unverified: numbers.unverified.length,
          evidence_chunks: evidence.length,
          annotated,
        },
      });
      if (output && typeof output === "object") {
        output = {
          ...output,
          numbers_audit: {
            found: numbers.found.length,
            unverified: numbers.unverified.slice(0, 20),
            annotated,
          },
        };
      }
    }
  } catch (err) {
    emitTraceEvent({
      taskId,
      runId,
      name: "numbers.audited",
      attrs: { error: err instanceof Error ? err.message : String(err) },
    });
  }

  // ── done-claim after a failed write (queue 2026-10-08 late item 10) ──────
  // The run's LAST write-class call failed (no write succeeded after it) yet
  // the runner claims `completed`. shadow (default) = trace only; enforce =
  // demote + one «No quedó» line + `output.write_failure`. Incoming status
  // only: an already demoted or failed task is not this class.
  try {
    if (lastWriteErr !== undefined) throw lastWriteErr;
    if (
      wmode !== "off" &&
      lastWrite &&
      !lastWrite.ok &&
      args.taskStatus === "completed"
    ) {
      const demoted = wmode === "enforce";
      emitTraceEvent({
        taskId,
        runId,
        name: "write.failure_claim",
        attrs: {
          mode: wmode,
          agent_type: args.agentType,
          tool: lastWrite.tool,
          error: lastWrite.error,
          demoted,
        },
      });
      if (demoted) {
        const why = (lastWrite.error ?? "").replace(/\s+/g, " ").trim();
        taskStatus = "completed_with_concerns";
        output = appendToDeliverable(
          output,
          `⚠️ No quedó: la última escritura (${lastWrite.tool}) falló${why ? ` — ${why}` : ""}`,
        );
        if (output && typeof output === "object") {
          output = {
            ...output,
            write_failure: { tool: lastWrite.tool, error: lastWrite.error },
          };
        }
      }
    }
  } catch (err) {
    emitTraceEvent({
      taskId,
      runId,
      name: "write.failure_claim",
      attrs: {
        mode: wmode,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }
  // Failed writes that no later success of the same tool, or of any tool on
  // a shared target key, repaired, other than the last write when it failed
  // (the block above handles that one), a repeat of one tool on the same
  // keys counted once: one more row, only for an incoming `completed`, with
  // the newest one's tool, a count and flags, never the failure text. No
  // status, line or output change in any mode; no row when the mode is off,
  // except the error row when taking the list failed.
  try {
    if (hiddenWritesErr !== undefined) throw hiddenWritesErr;
    if (wmode !== "off" && hiddenWrites && args.taskStatus === "completed") {
      emitTraceEvent({
        taskId,
        runId,
        name: "write.failure_claim",
        attrs: {
          mode: wmode,
          agent_type: args.agentType,
          tool: hiddenWrites.tool,
          hidden: true,
          hidden_count: hiddenWrites.count,
          demoted: false,
        },
      });
    }
  } catch (err) {
    emitTraceEvent({
      taskId,
      runId,
      name: "write.failure_claim",
      attrs: {
        mode: wmode,
        error: err instanceof Error ? err.message : String(err),
      },
    });
  }

  // ── citation existence (usability Phase 3.3) ─────────────────────────────
  // Only fires on a references section or a DOI/arXiv id; positively
  // missing entries are dropped with one note line, unreachable ones kept.
  try {
    const cmode = citationMode();
    const current = extractDeliverableText(output) ?? "";
    if (cmode !== "off" && current) {
      const report = await checkCitations(current, { mode: cmode });
      if (report) {
        emitTraceEvent({
          taskId,
          runId,
          name: "citations.checked",
          attrs: {
            total: report.total,
            resolved: report.resolved,
            missing: report.missing,
            unreachable: report.unreachable,
            dropped: report.dropped.slice(0, 5),
            mode: cmode,
            ms: report.ms,
          },
        });
        if (cmode === "enforce" && report.missing > 0) {
          const replaced = replaceDeliverable(output, current, report.text);
          if (replaced.replaced) output = replaced.output;
        }
      }
    }
  } catch (err) {
    emitTraceEvent({
      taskId,
      runId,
      name: "citations.checked",
      attrs: { error: err instanceof Error ? err.message : String(err) },
    });
  }

  // ── completion ledger ────────────────────────────────────────────────────
  const grader = effectiveGraderMode();
  const outcome = await completionLedgerStage(args, {
    taskStatus,
    output,
    numbers,
    deliverable,
    evidence,
    grader,
  });

  // ── V9 W1 grader (shadow) ────────────────────────────────────────────────
  // After the ledger, on every path (mode off, no rows, rows): shadow
  // measures every task with a gradeable criterion, whatever TASK_GATES_MODE
  // is. Background, never awaited. Off ⇒ this block does nothing at all.
  if (grader === "shadow") launchShadowGrade(args, deliverable, evidence);
  return outcome;
}

/** Failed and pending rows by kind of check; rows of other states are not counted. */
export function openGateKinds(rows: readonly GateRow[]) {
  const counts = {
    failed_readback: 0,
    failed_grade: 0,
    failed_other: 0,
    pending_readback: 0,
    pending_grade: 0,
    pending_other: 0,
  };
  for (const row of rows) {
    if (row.state !== "failed" && row.state !== "pending") continue;
    const kind = isReadbackRow(row) ? "readback" : isGradeRow(row) ? "grade" : "other";
    counts[`${row.state}_${kind}`]++;
  }
  return counts;
}

/** The ledger half of `applyCompletionLedger`. Never throws (traced). */
async function completionLedgerStage(
  args: CompletionLedgerArgs,
  state: {
    taskStatus: CompletionLedgerOutcome["taskStatus"];
    output: RunnerOutput["output"];
    numbers: NumbersAudit | null;
    deliverable: string;
    evidence: readonly string[];
    grader: GraderMode;
  },
): Promise<CompletionLedgerOutcome> {
  const { taskId, runId, result } = args;
  const { numbers, deliverable, evidence, grader } = state;
  let { taskStatus, output } = state;
  const mode = gatesMode();
  if (mode === "off") return { taskStatus, output, gates: null, numbers };

  let gates: EvaluateResult | null = null;
  try {
    if (result.success && needsLandingGate(args.agentType, args.tags)) {
      declareGates(taskId, [LANDING_GATE_SPEC], "harness");
    }
    if (!hasGates(taskId)) return { taskStatus, output, gates: null, numbers };

    // Read-backs settle first, so the grader is told which writes are proven.
    await settleReadbacks(taskId);

    // V9 W1 enforce: grade next, so evaluateLedger's verdict and the
    // rendered block below carry the GR rows.
    if (grader === "enforce") await enforceGrade(args, deliverable, evidence);

    gates = await evaluateLedger({
      taskId,
      outputText: deliverable,
      shellGatesRunnable: !ranInContainer(args.agentType),
    });
    emitTraceEvent({
      taskId,
      runId,
      name: "gates.evaluated",
      attrs: {
        mode,
        verdict: gates.verdict,
        total: gates.total,
        met: gates.met,
        failed: gates.failed,
        pending: gates.pending,
        abandoned: gates.abandoned,
        ran: gates.ran,
        shell_skipped: gates.shellSkipped,
        budget_exhausted: gates.budgetExhausted,
        status_before: taskStatus,
        ...openGateKinds(gates.rows),
      },
    });
    if (output && typeof output === "object") {
      output = {
        ...output,
        gates: ledgerSummaryJson(gates.rows, mode, gates.verdict),
      };
    }
    // Phase 2 (usability plan, write-class enforce): a read-back gate is
    // deterministic, harness-owned proof that a WRITE landed — or did not.
    // It demotes and speaks under `shadow` AND `enforce` (R1 audit C3: the
    // Spanish lines must not vanish the day the operator flips the mode);
    // other gate kinds keep the mode's semantics below. A read-back that could
    // not be performed demotes the same way: the write stays unconfirmed.
    const readbacks = gates.rows.filter((r) => isReadbackRow(r));
    if (readbacks.length > 0) {
      const unread = readbacks.filter((r) => isUnreadReadback(r)).length;
      const unconfirmed =
        unread > 0 || readbacks.some((r) => r.state === "failed");
      if (unconfirmed && taskStatus === "completed") {
        taskStatus = "completed_with_concerns";
      }
      const lines = [
        formatVerificado(gates.rows),
        formatNoQuedo(gates.rows),
        formatSinReleer(gates.rows),
      ]
        .filter(Boolean)
        .join("\n");
      output = appendToDeliverable(output, lines);
      emitTraceEvent({
        taskId,
        runId,
        name: "gates.readback",
        attrs: {
          mode,
          total: readbacks.length,
          failed: readbacks.filter((r) => r.state === "failed").length,
          not_reread: unread,
          demoted: unconfirmed && args.taskStatus === "completed",
        },
      });
    }
    if (mode === "enforce") {
      // ONE verdict: `gates.verdict` is ledgerVerdict over the FULL ledger —
      // the value the gates.evaluated trace and output.gates carry — so the
      // footer can never contradict either (task 60c6bf31: an abandoned plan
      // gate + a met read-back read `Gates: 0/1 met` beside a `met` trace).
      // The block itemises plan rows only; read-backs were rendered above as
      // Spanish lines (R2 audit C1), so it appears only when plan rows exist.
      if (gates.verdict === "failed" && taskStatus === "completed") {
        taskStatus = "completed_with_concerns";
      }
      if (gates.rows.some((r) => !isReadbackRow(r))) {
        output = appendToDeliverable(
          output,
          formatLedgerBlock(gates.rows, gates.verdict),
        );
      }
    }
  } catch (err) {
    emitTraceEvent({
      taskId,
      runId,
      name: "gates.evaluated",
      attrs: { mode, error: err instanceof Error ? err.message : String(err) },
    });
  }
  return { taskStatus, output, gates, numbers };
}

/**
 * Parent-side re-verification of a finished child's ledger (unlazy's
 * verification hierarchy, layer 2: the driver re-runs the leaf's checks;
 * self-certification counts for nothing). Returns null when there is nothing
 * to verify (mode off / no ledger).
 */
export async function reverifyChildLedger(
  parentTaskId: string,
  childTaskId: string,
  childOutput: unknown,
): Promise<LedgerVerdict | null> {
  const mode = gatesMode();
  if (mode === "off" || !hasGates(childTaskId)) return null;
  const outputText =
    typeof childOutput === "string"
      ? (extractDeliverableText(childOutput) ?? childOutput)
      : (extractDeliverableText(childOutput) ?? "");
  const childRow = getDatabase()
    .prepare(`SELECT agent_type FROM tasks WHERE task_id = ?`)
    .get(childTaskId) as { agent_type: AgentType | null } | undefined;
  const evaluated = await evaluateLedger({
    taskId: childTaskId,
    outputText,
    rerun: true,
    shellGatesRunnable: !ranInContainer(childRow?.agent_type),
  });
  // Read-backs were adjudicated and rendered at the child's completion; the
  // parent's pass/fail decision is over the child's OTHER gates, so a failed
  // write proof demotes (as on a direct task) rather than hard-failing the
  // goal (R3 audit W3). V9 W1 grade gates likewise: v1 demotes only, so a
  // failed grade already demoted the child and must not fail the goal here.
  const verdict: typeof evaluated = {
    ...evaluated,
    ...ledgerVerdict(
      evaluated.rows.filter((r) => !isReadbackRow(r) && !isGradeRow(r)),
    ),
  };
  emitTraceEvent({
    taskId: parentTaskId,
    name: "gates.parent_reverified",
    attrs: {
      mode,
      child_task_id: childTaskId,
      verdict: verdict.verdict,
      failed: verdict.failed,
      pending: verdict.pending,
      abandoned: verdict.abandoned,
      shell_skipped: verdict.shellSkipped,
    },
  });
  return verdict;
}

export { stripForwardedSiblingFindings } from "./numbers.js";
