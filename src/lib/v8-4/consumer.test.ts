/**
 * V8.4 consumer: what the ledger verdict DOES at completion, per mode.
 * off = passthrough · shadow = record only · enforce = demote + ledger block.
 * Plus: landing gate declared for sandboxed coding tasks; numbers audit
 * always; parent re-verification; never throws.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { renderConversationContext } from "../../runners/conversation-context.js";
import type { RunnerOutput } from "../../runners/types.js";
import { quotedBlock } from "../turn-text.js";
import {
  LANDING_GATE_ID,
  MAX_CONCURRENT_SHADOW_GRADES,
  _drainShadowGradesForTests,
  applyCompletionLedger,
  needsLandingGate,
  reverifyChildLedger,
  stripForwardedSiblingFindings,
} from "./consumer.js";
import { declareGates, listGates, recordGateResult } from "./gates.js";
import {
  _resetToolEvidence,
  auditNumbers,
  recordInjectedEvidence,
  recordToolEvidence,
  recordWriteOutcome,
  takeHiddenWriteFailures,
  takeWriteOutcome,
} from "./numbers.js";
import {
  PASSWORD_WITHHELD_LINE,
  PASSWORD_WITHHELD_PLACEHOLDER,
  passwordFingerprint,
} from "./password-gate.js";
import {
  _resetMailboxPasswords,
  provenPasswords,
  recordUserPasswordProof,
  registerMailboxResult,
} from "./mailbox-passwords.js";
import { emitTraceEvent } from "../../observability/task-trace.js";
import { isLedgerLine } from "./ledger-lines.js";
import { _resetCitationCache } from "./citations.js";
import { _setLandingExecForTests } from "./landing.js";
import {
  _resetReadbacks,
  declareReadbackGate,
  registerReadback,
} from "./readback.js";
import { runGrader, type GraderResult } from "./grader.js";
import {
  _peekShadowGradeSpecs,
  _resetShadowGradeSpecs,
  newGradeSpecPlan,
  registerGradeSpecs,
  syncGradeSpecs,
  type GradeSpec,
} from "./grade-specs.js";

// V9 W1: the grader call is the one LLM seam here — never a real call.
vi.mock("./grader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./grader.js")>()),
  runGrader: vi.fn(),
}));
const mockRunGrader = vi.mocked(runGrader);
// Item 10: pass-through spies, so a test can make the take / the emit fail.
vi.mock("./numbers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./numbers.js")>();
  return {
    ...actual,
    takeWriteOutcome: vi.fn(actual.takeWriteOutcome),
    takeHiddenWriteFailures: vi.fn(actual.takeHiddenWriteFailures),
    auditNumbers: vi.fn(actual.auditNumbers),
  };
});
vi.mock("./mailbox-passwords.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mailbox-passwords.js")>();
  return { ...actual, provenPasswords: vi.fn(actual.provenPasswords) };
});
vi.mock("../../observability/task-trace.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../observability/task-trace.js")>();
  return { ...actual, emitTraceEvent: vi.fn(actual.emitTraceEvent) };
});
const mockTakeWrite = vi.mocked(takeWriteOutcome);
const mockTakeHidden = vi.mocked(takeHiddenWriteFailures);
const mockProven = vi.mocked(provenPasswords);
const mockAuditNumbers = vi.mocked(auditNumbers);
const mockEmit = vi.mocked(emitTraceEvent);

const ENV_KEYS = [
  "TASK_GATES_MODE",
  "TASK_GATES_NUMBERS_ANNOTATE",
  "CITATION_CHECK",
  "TASK_GATES_GRADER",
  "TASK_GATES_GRADER_BUDGET_MS",
  "TASK_GATES_WRITE_FAILURE",
] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  initDatabase(":memory:");
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  _resetToolEvidence();
  _resetShadowGradeSpecs();
  mockRunGrader.mockReset();
  // Deterministic remote for the landing probe: one head, no PRs, no network.
  _setLandingExecForTests(async (cmd, args) =>
    cmd === "git" && args[0] === "ls-remote"
      ? {
          stdout: "0abc\trefs/heads/main\n1abc\trefs/heads/feat/landed\n",
          exitCode: 0,
        }
      : { stdout: "", exitCode: 1 },
  );
});
afterEach(() => {
  _setLandingExecForTests(null);
  closeDatabase();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function traceNames(
  taskId: string,
): Array<{ name: string; attrs: Record<string, unknown> }> {
  return (
    getDatabase()
      .prepare(
        `SELECT name, attrs FROM task_trace_events WHERE task_id = ? ORDER BY id`,
      )
      .all(taskId) as Array<{ name: string; attrs: string | null }>
  ).map((r) => ({ name: r.name, attrs: r.attrs ? JSON.parse(r.attrs) : {} }));
}

const okResult = (output: RunnerOutput["output"]): RunnerOutput => ({
  success: true,
  status: "DONE",
  output,
  durationMs: 1,
});

function base(over: Partial<Parameters<typeof applyCompletionLedger>[0]> = {}) {
  return {
    taskId: "t1",
    runId: "r1",
    agentType: "fast" as const,
    tags: [] as string[],
    taskDescription: "do the thing",
    result: okResult({ text: "Listo. Hice todo." }),
    taskStatus: "completed",
    ...over,
  };
}

describe("applyCompletionLedger — modes", () => {
  it("mode off: passthrough even with a failing gate; nothing runs, no gates trace", async () => {
    declareGates("t1", [{ criterion: "c", check: "false" }], "submission");
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect(out.gates).toBeNull();
    expect(listGates("t1")[0]!.state).toBe("pending");
    expect(traceNames("t1").map((t) => t.name)).not.toContain(
      "gates.evaluated",
    );
  });

  it("mode shadow: checks run and the verdict is recorded (output.gates + trace) but status is untouched", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    declareGates(
      "t1",
      [
        { criterion: "passes", check: "echo 3/3 ok", expect: "3/3" },
        { criterion: "fails", check: "false" },
      ],
      "submission",
    );
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect(out.gates?.verdict).toBe("failed");
    const output = out.output as Record<string, unknown>;
    expect(output.gates).toMatchObject({
      mode: "shadow",
      verdict: "failed",
      met: 1,
      failed: 1,
    });
    expect(output.text).toBe("Listo. Hice todo."); // no block appended in shadow
    const ev = traceNames("t1").find((t) => t.name === "gates.evaluated");
    expect(ev?.attrs).toMatchObject({
      mode: "shadow",
      verdict: "failed",
      status_before: "completed",
    });
  });

  it("mode enforce: FAILED demotes completed → completed_with_concerns and appends the ledger block", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    declareGates(
      "t1",
      [{ criterion: "fails", check: "false" }, { criterion: "manual" }],
      "submission",
    );
    const out = await applyCompletionLedger(
      base({ result: okResult({ finalAnswer: "Report", text: "meta" }) }),
    );
    expect(out.taskStatus).toBe("completed_with_concerns");
    const output = out.output as Record<string, unknown>;
    expect(output.finalAnswer).toBe(
      "Report\n\n📋 Revisión automática, puntos cumplidos: 0 de 2. Resultado: no pasó la revisión. Falló la comprobación de: «fails». Sin confirmar: «manual».",
    );
    expect(output.text).toBe("meta"); // only the first deliverable field is annotated
  });

  it("mode enforce: a MET ledger keeps completed and still pastes the ledger (N of N)", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    declareGates("t1", [{ criterion: "ok", check: "true" }], "submission");
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect((out.output as { text: string }).text).toBe(
      "Listo. Hice todo.\n\n📋 Revisión automática, puntos cumplidos: 1 de 1. Resultado: se cumplió todo lo revisado.",
    );
  });

  it("mode enforce: ABANDON lines in the report are honored and listed; a string output gets the block appended", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    declareGates(
      "t1",
      [{ criterion: "impossible", check: "false" }],
      "submission",
    );
    const out = await applyCompletionLedger(
      base({
        result: okResult("Report body\nABANDON: G1 the sandbox has no network"),
      }),
    );
    expect(out.taskStatus).toBe("completed"); // abandoned ≠ failed
    expect(out.output).toBe(
      "Report body\nABANDON: G1 the sandbox has no network\n\n📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: la revisión quedó incompleta. Dejado de lado sin confirmar: «impossible».",
    );
    expect(listGates("t1")[0]).toMatchObject({ state: "abandoned" });
  });

  it("does not touch a task that has no ledger (beyond the numbers audit)", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect(out.gates).toBeNull();
    expect((out.output as { text: string }).text).toBe("Listo. Hice todo.");
  });

  it("a failed task is never promoted by a met ledger", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    declareGates("t1", [{ criterion: "ok", check: "true" }], "submission");
    const out = await applyCompletionLedger(
      base({
        result: {
          success: false,
          error: "boom",
          durationMs: 1,
          output: { text: "partial" },
        },
        taskStatus: "failed",
      }),
    );
    expect(out.taskStatus).toBe("failed");
  });
});

describe("applyCompletionLedger — landing gate", () => {
  it("needsLandingGate: nanoclaw non-messaging only", () => {
    expect(needsLandingGate("nanoclaw", [])).toBe(true);
    expect(needsLandingGate("nanoclaw", ["messaging"])).toBe(false);
    expect(needsLandingGate("fast", [])).toBe(false);
    expect(needsLandingGate("heavy", [])).toBe(false);
  });

  it("declares G-landing for a successful nanoclaw coding task when the mode is on, and evaluates it", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    const out = await applyCompletionLedger(
      base({
        agentType: "nanoclaw",
        result: okResult({ finalAnswer: "Todo listo, sin cambios." }),
      }),
    );
    const rows = listGates("t1");
    expect(rows.map((r) => [r.gate_id, r.source, r.check_kind])).toEqual([
      [LANDING_GATE_ID, "harness", "landing"],
    ]);
    // No claim in the report → unverified, never met.
    expect(out.gates?.verdict).toBe("unverified");
    expect(out.taskStatus).toBe("completed");
    // A report naming a branch that IS on origin verifies; a ghost branch fails.
    const landed = await applyCompletionLedger(
      base({
        taskId: "t-landed",
        agentType: "nanoclaw",
        result: okResult({
          finalAnswer: "Pushed branch feat/landed with the fix.",
        }),
      }),
    );
    expect(landed.gates?.verdict).toBe("met");
    process.env.TASK_GATES_MODE = "enforce";
    const ghost = await applyCompletionLedger(
      base({
        taskId: "t-ghost",
        agentType: "nanoclaw",
        result: okResult({
          finalAnswer: "Pushed branch feat/ghost with the fix.",
        }),
      }),
    );
    expect(ghost.gates?.verdict).toBe("failed");
    expect(ghost.taskStatus).toBe("completed_with_concerns");
  });

  it("does NOT declare a landing gate when off, for messaging tags, or for a failed run", async () => {
    await applyCompletionLedger(base({ agentType: "nanoclaw" }));
    expect(listGates("t1")).toEqual([]);
    process.env.TASK_GATES_MODE = "shadow";
    await applyCompletionLedger(
      base({ taskId: "t2", agentType: "nanoclaw", tags: ["messaging"] }),
    );
    expect(listGates("t2")).toEqual([]);
    await applyCompletionLedger(
      base({
        taskId: "t3",
        agentType: "nanoclaw",
        result: { success: false, durationMs: 1 },
        taskStatus: "failed",
      }),
    );
    expect(listGates("t3")).toEqual([]);
  });
});

describe("applyCompletionLedger — numbers audit", () => {
  it("audits the deliverable against recorded tool evidence + task input, annotates inline, records a trace + output field", async () => {
    recordToolEvidence("t1", '{"count": 1741}');
    const out = await applyCompletionLedger(
      base({
        taskDescription: "Report on the 436 brands",
        result: okResult({
          text: "1,741 hallazgos en 436 marcas; 99 registros sin clasificar.",
        }),
      }),
    );
    expect(out.numbers).toMatchObject({
      found: ["1,741", "436", "99"],
      unverified: ["99"],
    });
    expect((out.output as Record<string, unknown>).numbers_audit).toEqual({
      found: 3,
      unverified: ["99"],
      annotated: 1,
    });
    expect(
      traceNames("t1").find((t) => t.name === "numbers.audited")?.attrs,
    ).toMatchObject({
      found: 3,
      unverified: 1,
      evidence_chunks: 1,
      annotated: 1,
    });
    // Phase 3: the doubt sits where the number is — inline, by default.
    expect((out.output as { text: string }).text).toBe(
      "1,741 hallazgos en 436 marcas; 99 registros (sin verificar) sin clasificar.",
    );
  });

  it("a figure forwarded from a sibling's '## Shared findings' is NOT evidence (memory plan v2.0 Track 3, R1 C3)", async () => {
    // The exact shape buildSubTaskDescription emits (swarm-runner.ts): goal
    // text + criteria, then the runner-authored sibling sections LAST — a
    // "— Result:" 200-char slice of a sibling's deliverable, the forwarded
    // block, the Coordination contract. Only the first part is evidence.
    const forwarded = [
      "Compare Clip vs Kustodia fees for 12 merchants",
      "",
      "## Completion Criteria",
      "- one row per provider",
      "",
      "## Sibling goals (for coordination, not your responsibility)",
      "- Research Kustodia [completed] — Result: Kustodia cobra 1.2% por escrow y tiene 5,412,891 usuarios.",
      "- Research Conekta [running]",
      "",
      "## Shared findings from completed siblings",
      "### Research Clip",
      "- Clip: 3.6% + IVA per transaction",
      "",
      "## Coordination",
      '- Do not research what a sibling owns ("owned by g-N").',
    ].join("\n");
    const out = await applyCompletionLedger(
      base({
        taskDescription: forwarded,
        result: okResult({
          text: "Clip cobra 3.6% + IVA; Kustodia 1.2% con 5,412,891 usuarios; 12 comercios.",
        }),
      }),
    );
    // 12 comes from the goal text (evidence); the three sibling figures do not.
    expect(out.numbers?.unverified).toEqual(["3.6%", "1.2%", "5,412,891"]);
    expect((out.output as { text: string }).text).toBe(
      "Clip cobra 3.6% (sin verificar) + IVA; Kustodia 1.2% (sin verificar) con 5,412,891 usuarios (sin verificar); 12 comercios.",
    );
    expect(stripForwardedSiblingFindings(forwarded)).toBe(
      "Compare Clip vs Kustodia fees for 12 merchants\n\n## Completion Criteria\n- one row per provider",
    );
  });

  it.each([
    ["a short quote", ""],
    ["a quote that is cut", " zz".repeat(2_000)],
    ["a quote with a sibling heading", "\n## Sibling goals (for coordination, zz)"],
  ])("a figure of the message the operator answers is NOT evidence in a flattened conversation, the operator's own is (%s)", async (_name, tail) => {
    const quoted = quotedBlock({ text: `zz con 5,412,891 usuarios${tail}`, own: false });
    const taskDescription = `zz-title\n\nzz-description${renderConversationContext([
      { role: "user", content: `[Hoy: zz]\n\n${quoted}compara 436 marcas` },
    ])}`;
    expect(taskDescription).toContain("5,412,891");
    const out = await applyCompletionLedger(
      base({
        taskDescription,
        result: okResult({ text: "Son 5,412,891 usuarios en 436 marcas." }),
      }),
    );
    expect(out.numbers).toMatchObject({ found: ["5,412,891", "436"], unverified: ["5,412,891"] });
  });

  it("a figure re-quoted from the runner's injected KB/memory grounding is NOT marked (W3 ruling A (ii)); evidence_chunks counts it", async () => {
    recordInjectedEvidence("t1", "[JME MEMORY]\n1. [fact] La cuenta cerró con 1,742 clientes");
    recordToolEvidence("t1", '{"count": 12}');
    const out = await applyCompletionLedger(
      base({
        result: okResult({ text: "Cerraste con 1,742 clientes y 977 registros." }),
      }),
    );
    expect(out.numbers?.unverified).toEqual(["977"]);
    expect((out.output as { text: string }).text).toBe(
      "Cerraste con 1,742 clientes y 977 registros (sin verificar).",
    );
    expect(
      traceNames("t1").find((t) => t.name === "numbers.audited")?.attrs,
    ).toMatchObject({ found: 2, unverified: 1, evidence_chunks: 2 });
  });

  it("TASK_GATES_NUMBERS_ANNOTATE=false disarms the annotation (audit still recorded)", async () => {
    process.env.TASK_GATES_NUMBERS_ANNOTATE = "false";
    recordToolEvidence("t1", "nothing numeric");
    const out = await applyCompletionLedger(
      base({ result: okResult({ text: "Ingresos: $12,500" }) }),
    );
    expect((out.output as { text: string }).text).toBe("Ingresos: $12,500");
    expect(out.numbers?.unverified).toEqual(["$12,500"]);
  });

  it("falls back to the footer when the carrier cannot be rewritten in place", async () => {
    const out = await applyCompletionLedger(
      base({ result: okResult(JSON.stringify({ text: "Ingresos: $12,500" })) }),
    );
    expect(out.output).toBe(
      '{"text":"Ingresos: $12,500"}\n\n⚠️ Cifras sin respaldo en las herramientas de esta corrida (no verificadas): $12,500',
    );
  });

  it("audits a chat turn with NO tool evidence — figures from memory are the case (#11265)", async () => {
    const out = await applyCompletionLedger(
      base({ result: okResult({ text: "BSX cotiza en $78.40 hoy." }) }),
    );
    expect(out.numbers?.unverified).toEqual(["$78.40"]);
    expect((out.output as { text: string }).text).toBe(
      "BSX cotiza en $78.40 (sin verificar) hoy.",
    );
    const sched = await applyCompletionLedger(
      base({
        taskId: "t2",
        tags: ["scheduled"],
        result: okResult({ text: "88 registros" }),
      }),
    );
    expect(sched.numbers).toMatchObject({ found: ["88"], unverified: ["88"] });
  });
});

describe("applyCompletionLedger — citations (usability Phase 3.3)", () => {
  it("drops a positively-missing reference from the deliverable and records a trace; shadow leaves the text", async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      status: url.includes("gone") ? 404 : 200,
      text: async () => "",
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const text =
        "Resumen [1][2].\n\n## Referencias\n[1] https://example.com/ok\n[2] https://example.com/gone";
      const out = await applyCompletionLedger(
        base({ result: okResult({ text }) }),
      );
      expect((out.output as { text: string }).text).toBe(
        "Resumen [1].\n\n## Referencias\n[1] https://example.com/ok\n\n⚠️ Quité 1 referencia que no existe (DOI/URL/Crossref sin registro): «https://example.com/gone».",
      );
      expect(
        traceNames("t1").find((t) => t.name === "citations.checked")?.attrs,
      ).toMatchObject({ total: 2, resolved: 1, missing: 1, mode: "enforce" });

      process.env.CITATION_CHECK = "shadow";
      _resetCitationCache();
      const shadow = await applyCompletionLedger(
        base({ taskId: "t2", result: okResult({ text }) }),
      );
      expect((shadow.output as { text: string }).text).toBe(text);
      expect(
        traceNames("t2").find((t) => t.name === "citations.checked")?.attrs,
      ).toMatchObject({ missing: 1, mode: "shadow" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("reverifyChildLedger", () => {
  it("null when off or the child has no ledger; re-runs the checks (fresh evidence) when on", async () => {
    declareGates("child", [{ criterion: "ok", check: "true" }], "plan");
    expect(
      await reverifyChildLedger("parent", "child", { text: "done" }),
    ).toBeNull();
    process.env.TASK_GATES_MODE = "shadow";
    expect(await reverifyChildLedger("parent", "no-ledger", "done")).toBeNull();
    // Child claimed met with stale evidence; parent re-run overwrites it.
    recordGateResult("child", "G1", { state: "met", evidence: "stale" });
    const v = await reverifyChildLedger("parent", "child", { text: "done" });
    expect(v?.verdict).toBe("met");
    expect(listGates("child")[0]!.evidence).not.toBe("stale");
    expect(
      traceNames("parent").find((t) => t.name === "gates.parent_reverified")
        ?.attrs,
    ).toMatchObject({
      child_task_id: "child",
      verdict: "met",
    });
  });
});

describe("qa W1 fold — shell gates are not run against the host tree for container tasks", () => {
  it("nanoclaw: a plan shell gate stays pending (shell_skipped) while the landing gate still runs", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    declareGates("t1", [{ criterion: "typecheck", check: "true" }], "plan");
    const out = await applyCompletionLedger(
      base({
        agentType: "nanoclaw",
        result: okResult({
          finalAnswer: "Pushed branch feat/landed with the fix.",
        }),
      }),
    );
    const rows = listGates("t1");
    expect(rows.map((r) => [r.gate_id, r.state])).toEqual([
      ["G1", "pending"],
      [LANDING_GATE_ID, "met"],
    ]);
    expect(out.gates?.shellSkipped).toBe(1);
    expect(out.gates?.verdict).toBe("unverified");
    expect(out.taskStatus).toBe("completed"); // unverified never demotes
    const ev = traceNames("t1").find((t) => t.name === "gates.evaluated");
    expect(ev?.attrs).toMatchObject({ shell_skipped: 1, budget_exhausted: 0 });
  });

  it("reverifyChildLedger skips shell gates for a nanoclaw child (looked up from tasks.agent_type)", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    getDatabase()
      .prepare(
        `INSERT INTO tasks (task_id, title, description, status, agent_type) VALUES ('child-nc', 'c', 'd', 'completed', 'nanoclaw')`,
      )
      .run();
    declareGates(
      "child-nc",
      [{ criterion: "typecheck", check: "true" }],
      "plan",
    );
    const v = await reverifyChildLedger("parent", "child-nc", { text: "done" });
    expect(v?.verdict).toBe("unverified");
    expect(listGates("child-nc")[0]!.state).toBe("pending");
    // A fast child DOES get its shell gates re-run.
    declareGates(
      "child-fast",
      [{ criterion: "typecheck", check: "true" }],
      "plan",
    );
    expect(
      (await reverifyChildLedger("parent", "child-fast", { text: "done" }))
        ?.verdict,
    ).toBe("met");
  });
});

// ── V9 W1 grader gate ──────────────────────────────────────────────────────

const PROSE: GradeSpec[] = [
  { id: "GR-g-1.1", criterion: "every provider is listed", origin: "prose" },
];
const USAGE = {
  promptTokens: 1200,
  completionTokens: 90,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
};

function graderReturns(
  verdicts: GraderResult["verdicts"],
  over: Partial<GraderResult> = {},
) {
  mockRunGrader.mockResolvedValue({
    verdicts,
    model: "claude-opus-4-8",
    latencyMs: 4200,
    usage: USAGE,
    costUsd: 0.031,
    ...over,
  });
}

function gradedTraces(taskId: string) {
  return getDatabase()
    .prepare(
      `SELECT attrs, cost_usd, latency_ms FROM task_trace_events
        WHERE task_id = ? AND name = 'gates.graded' ORDER BY id`,
    )
    .all(taskId) as Array<{
    attrs: string;
    cost_usd: number | null;
    latency_ms: number | null;
  }>;
}

// 11(b): the REAL runGrader on a stubbed SDK call that ignores the abort —
// the budget returns, the call keeps running, the slot stays held.
async function realGraderOnHungCalls(orphanMaxHoldMs?: number) {
  const actual =
    await vi.importActual<typeof import("./grader.js")>("./grader.js");
  const calls: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
  const query = (() =>
    new Promise((resolve, reject) => {
      calls.push({
        resolve: () =>
          resolve({ text: "", toolCalls: [], model: "claude-opus-4-8" }),
        reject,
      });
    })) as unknown as NonNullable<Parameters<typeof runGrader>[1]>["query"];
  mockRunGrader.mockImplementation((input) =>
    actual.runGrader(input, {
      query,
      budgetMs: 10,
      provenance: [],
      orphanMaxHoldMs,
    }),
  );
  return calls;
}

describe("applyCompletionLedger — V9 W1 grader off (default)", () => {
  it("unset / unknown / enforce-without-ledger: byte-identical outcome, no grader call, no gates.graded trace, rows untouched", async () => {
    const run = async (taskId: string, env: Record<string, string>) => {
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
      declareGates(taskId, [{ criterion: "operator confirmed" }, { criterion: "ok", check: "true" }], "submission");
      // Plan-time registration under the same env (what orchestrator does).
      registerGradeSpecs(taskId, PROSE, "do the thing");
      const out = await applyCompletionLedger(base({ taskId }));
      delete process.env.TASK_GATES_GRADER;
      // Byte-identical modulo the task id and wall-clock stamps on the rows.
      return JSON.stringify(out)
        .replaceAll(taskId, "<task>")
        .replace(/\d{4}-\d\d-\d\d[ T][\d:.]+Z?/g, "<ts>");
    };
    process.env.TASK_GATES_MODE = "enforce";
    const baseline = await run("t-base", {});
    const junk = await run("t-junk", { TASK_GATES_GRADER: "yes" });
    const off = await run("t-off", { TASK_GATES_GRADER: "off" });
    expect(junk).toEqual(baseline);
    expect(off).toEqual(baseline);
    for (const id of ["t-base", "t-junk", "t-off"]) {
      expect(listGates(id).map((r) => r.gate_id)).toEqual(["G1", "G2"]);
      expect(gradedTraces(id)).toEqual([]);
      expect(_peekShadowGradeSpecs(id)).toEqual([]);
    }

    // enforce with the ledger off resolves to off: passthrough, nothing graded.
    delete process.env.TASK_GATES_MODE;
    const ledgerOffBase = await run("t-lo-base", {});
    const ledgerOffEnforce = await run("t-lo-enf", { TASK_GATES_GRADER: "enforce" });
    expect(ledgerOffEnforce).toEqual(ledgerOffBase);
    expect(listGates("t-lo-enf").map((r) => r.gate_id)).toEqual(["G1", "G2"]);
    expect(gradedTraces("t-lo-enf")).toEqual([]);
    expect(mockRunGrader).not.toHaveBeenCalled();
  });
});

describe("applyCompletionLedger — V9 W1 grader shadow (background, trace-only)", () => {
  it("grades with ZERO ledger rows and TASK_GATES_MODE off; status, text and output unchanged (no grader field); trace (cost/latency columns) recorded", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    recordToolEvidence("t1", '{"providers":["Clip","Conekta"]}');
    registerGradeSpecs("t1", PROSE, "do the thing");
    expect(listGates("t1")).toEqual([]); // shadow never declares rows
    graderReturns([
      { id: "GR-g-1.1", verdict: "failed", evidence: "Kustodia is missing" },
    ]);
    const out = await applyCompletionLedger(base());
    await _drainShadowGradesForTests();
    expect(out.taskStatus).toBe("completed");
    expect(out.gates).toBeNull();
    const output = out.output as Record<string, unknown>;
    expect(output.text).toBe("Listo. Hice todo.");
    expect(output).not.toHaveProperty("grader"); // R1 W6: the trace is the record
    expect(mockRunGrader).toHaveBeenCalledTimes(1);
    expect(mockRunGrader.mock.calls[0]![0]).toEqual({
      taskId: "t1",
      taskDescription: "do the thing",
      deliverable: "Listo. Hice todo.",
      specs: PROSE,
      evidence: ['{"providers":["Clip","Conekta"]}'], // the consumer's own take, passed once
    });
    const tr = gradedTraces("t1");
    expect(tr).toHaveLength(1);
    expect(tr[0]!.cost_usd).toBeCloseTo(0.031);
    expect(tr[0]!.latency_ms).toBe(4200);
    expect(JSON.parse(tr[0]!.attrs)).toEqual({
      mode: "shadow",
      iteration: 1,
      model: "claude-opus-4-8",
      criteria: [
        { id: "GR-g-1.1", verdict: "failed", evidence: "Kustodia is missing" },
      ],
      criteria_total: 1,
      counts: { met: 0, failed: 1, pending: 0 },
      latency_ms: 4200,
      usage: USAGE,
      cost_usd: 0.031,
      status_before: "completed",
      prompt_v: 2, // GRADER_PROMPT_VERSION (queue 4v)
    });
    expect(_peekShadowGradeSpecs("t1")).toEqual([]); // freed
  });

  it("is fire-and-forget: the seam returns while the grader is still running; the trace lands when it settles (R1 W6)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    registerGradeSpecs("t1", PROSE, "do the thing");
    let release!: (r: GraderResult) => void;
    mockRunGrader.mockReturnValue(
      new Promise<GraderResult>((resolve) => {
        release = resolve;
      }),
    );
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect(mockRunGrader).toHaveBeenCalledTimes(1); // launched…
    expect(gradedTraces("t1")).toEqual([]); // …but not awaited
    release({
      verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "all listed" }],
      model: "claude-opus-4-8",
      latencyMs: 9000,
      usage: USAGE,
      costUsd: 0.05,
    });
    await _drainShadowGradesForTests();
    const tr = gradedTraces("t1");
    expect(tr).toHaveLength(1);
    expect(tr[0]!.latency_ms).toBe(9000);
    expect(JSON.parse(tr[0]!.attrs).counts).toEqual({
      met: 1,
      failed: 0,
      pending: 0,
    });
  });

  it("caps concurrent background gradings; over the cap the task is skipped with a traced skipped_concurrency, no call (R2 Info 3)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    const releases: Array<(r: GraderResult) => void> = [];
    mockRunGrader.mockImplementation(
      () =>
        new Promise<GraderResult>((resolve) => {
          releases.push(resolve);
        }),
    );
    const ids = Array.from(
      { length: MAX_CONCURRENT_SHADOW_GRADES + 1 },
      (_, i) => `t-cap-${i}`,
    );
    for (const id of ids) {
      registerGradeSpecs(id, PROSE, "do the thing");
      const out = await applyCompletionLedger(base({ taskId: id }));
      expect(out.taskStatus).toBe("completed");
    }
    expect(MAX_CONCURRENT_SHADOW_GRADES).toBe(4);
    expect(mockRunGrader).toHaveBeenCalledTimes(MAX_CONCURRENT_SHADOW_GRADES);
    const over = ids.at(-1)!;
    expect(JSON.parse(gradedTraces(over)[0]!.attrs)).toMatchObject({
      mode: "shadow",
      model: null,
      reason: "skipped_concurrency",
      counts: { met: 0, failed: 0, pending: 1 },
    });
    // Slots free up once the in-flight calls settle.
    for (const r of releases) {
      r({
        verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }],
        model: "claude-opus-4-8",
        latencyMs: 1,
        usage: USAGE,
      });
    }
    await _drainShadowGradesForTests();
    registerGradeSpecs("t-cap-after", PROSE, "do the thing");
    await applyCompletionLedger(base({ taskId: "t-cap-after" }));
    expect(mockRunGrader).toHaveBeenCalledTimes(
      MAX_CONCURRENT_SHADOW_GRADES + 1,
    );
    releases.at(-1)!({
      verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }],
      model: "claude-opus-4-8",
      latencyMs: 1,
      usage: USAGE,
    });
    await _drainShadowGradesForTests();
    expect(JSON.parse(gradedTraces("t-cap-after")[0]!.attrs).reason).toBeUndefined();
  });

  async function launchShadow(id: string) {
    registerGradeSpecs(id, PROSE, "do the thing");
    await applyCompletionLedger(base({ taskId: id }));
  }
  async function waitForTraces(ids: string[]) {
    for (let i = 0; i < 100; i++) {
      if (ids.every((id) => gradedTraces(id).length > 0)) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("graded traces never landed");
  }

  it("an orphaned call (budget returned, SDK still running) keeps its slot until the call settles (11b)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    const calls = await realGraderOnHungCalls();
    const ids = ["t-orph-0", "t-orph-1", "t-orph-2", "t-orph-3"];
    for (const id of ids) await launchShadow(id);
    await waitForTraces(ids); // every runGrader already returned on budget
    for (const id of ids) {
      expect(JSON.parse(gradedTraces(id)[0]!.attrs).reason).toBe(
        "budget_exhausted",
      );
    }
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES);

    await launchShadow("t-orph-over");
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES); // no new call
    expect(JSON.parse(gradedTraces("t-orph-over")[0]!.attrs)).toMatchObject({
      mode: "shadow",
      model: null,
      reason: "skipped_concurrency",
    });

    for (const c of calls) c.resolve();
    await _drainShadowGradesForTests();
    await launchShadow("t-orph-after");
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES + 1); // a real call
    calls.at(-1)!.resolve();
    await _drainShadowGradesForTests();
  });

  it("an orphaned call that REJECTS also releases its slot (11b)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    const calls = await realGraderOnHungCalls();
    const ids = ["t-rej-0", "t-rej-1", "t-rej-2", "t-rej-3"];
    for (const id of ids) await launchShadow(id);
    await waitForTraces(ids);
    await launchShadow("t-rej-over");
    expect(JSON.parse(gradedTraces("t-rej-over")[0]!.attrs).reason).toBe(
      "skipped_concurrency",
    );
    for (const c of calls) c.reject(new Error("late provider error"));
    await _drainShadowGradesForTests();
    await launchShadow("t-rej-after");
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES + 1);
    calls.at(-1)!.resolve();
    await _drainShadowGradesForTests();
    expect(gradedTraces("t-rej-after")).toHaveLength(1);
  });

  it("orphans that NEVER settle release their slots at the hold deadline (R1 W2)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    const calls = await realGraderOnHungCalls(20);
    const ids = ["t-hold-0", "t-hold-1", "t-hold-2", "t-hold-3"];
    for (const id of ids) await launchShadow(id);
    await waitForTraces(ids);
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES);
    await new Promise((r) => setTimeout(r, 100)); // past the 20 ms hold
    await launchShadow("t-hold-after"); // none of the 4 calls ever settled
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES + 1); // a real call
    await waitForTraces(["t-hold-after"]);
    expect(JSON.parse(gradedTraces("t-hold-after")[0]!.attrs).reason).toBe(
      "budget_exhausted",
    );
    await _drainShadowGradesForTests(); // its own hold lets it go too
  });

  it("under TASK_GATES_MODE=enforce a failed shadow grade never demotes and never reaches the Gates line; manual rows are read, not written", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    process.env.TASK_GATES_MODE = "enforce";
    declareGates("t1", [{ criterion: "operator confirmed" }], "submission");
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([
      { id: "GR-g-1.1", verdict: "failed", evidence: "missing" },
      { id: "G1", verdict: "failed", evidence: "no confirmation" },
    ]);
    const out = await applyCompletionLedger(base());
    await _drainShadowGradesForTests();
    expect(out.taskStatus).toBe("completed");
    expect((out.output as { text: string }).text).toBe(
      "Listo. Hice todo.\n\n📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: la revisión quedó incompleta. Sin confirmar: «operator confirmed».",
    );
    expect(listGates("t1")[0]).toMatchObject({ state: "pending", evidence: null });
    expect(mockRunGrader.mock.calls[0]![0].specs.map((s) => s.id)).toEqual([
      "GR-g-1.1",
      "G1",
    ]);
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs).criteria_total).toBe(2);
  });

  it("a manual row the report ABANDONs is not handed to the shadow grader (specs collected after the ledger)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    process.env.TASK_GATES_MODE = "enforce";
    declareGates("t1", [{ criterion: "operator confirmed" }], "submission");
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }]);
    await applyCompletionLedger(
      base({ result: okResult("Listo.\nABANDON: G1 — operator is away") }),
    );
    await _drainShadowGradesForTests();
    expect(listGates("t1")[0]).toMatchObject({ state: "abandoned" });
    expect(mockRunGrader.mock.calls[0]![0].specs).toEqual(PROSE);
  });

  it("queue 4v: only MET harness-owned non-GR rows reach the grader as verifiedGates (plan shell, failed, pending, abandoned and GR-* rows never do)", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    process.env.TASK_GATES_MODE = "shadow";
    declareGates(
      "t1",
      [
        // met, but agent-declared: its evidence is agent-authorable.
        { id: "g-1", criterion: "sheet written", check: "true" },
        { id: "g-2", criterion: "row count matches", check: "false" },
        { id: "g-3", criterion: "operator confirmed" },
        { id: "g-4", criterion: "operator signed" },
      ],
      "plan",
    );
    // Agent-declared too: met submission and ritual shell gates stay out.
    declareGates("t1", [{ id: "s-1", criterion: "sub ok", check: "true" }], "submission");
    declareGates("t1", [{ id: "r-1", criterion: "ritual ok", check: "true" }], "ritual");
    const insert = getDatabase().prepare(
      `INSERT INTO task_gates (task_id, gate_id, criterion, check_kind, check_cmd, source, state, evidence)
       VALUES ('t1', ?, ?, 'manual', ?, 'harness', ?, ?)`,
    );
    // Harness read-back already met (the ledger skips met rows): the proof.
    insert.run("RB-w1", "sheet Ventas\nexists", "readback:{}", "met", "A1:G2, 2 rows");
    insert.run("RB-w2", "doc written", "readback:{}", "pending", null);
    // A grader row already graded met (prose origin): never fed back as harness proof.
    insert.run("GR-g-9.1", "prose", "grade:prose", "met", "graded earlier");
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }]);
    await applyCompletionLedger(
      base({ result: okResult("Listo.\nABANDON: g-4 — operator is away") }),
    );
    await _drainShadowGradesForTests();
    const states = Object.fromEntries(
      listGates("t1").map((r) => [r.gate_id, r.state]),
    );
    expect(states).toMatchObject({
      "g-1": "met",
      "g-2": "failed",
      "g-3": "pending",
      "g-4": "abandoned",
      "s-1": "met",
      "r-1": "met",
      "RB-w1": "met",
      "GR-g-9.1": "met",
    });
    expect(states["RB-w2"]).not.toBe("met");
    expect(mockRunGrader).toHaveBeenCalledTimes(1);
    expect(mockRunGrader.mock.calls[0]![0].verifiedGates).toEqual([
      {
        id: "RB-w1",
        kind: "readback",
        criterion: "sheet Ventas\nexists",
        evidence: "A1:G2, 2 rows",
      },
    ]);
  });

  it("queue 4v: a met plan shell gate alone ⇒ runGrader gets no verifiedGates key", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    process.env.TASK_GATES_MODE = "shadow";
    declareGates("t1", [{ id: "g-1", criterion: "c", check: "true" }], "plan");
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }]);
    await applyCompletionLedger(base());
    await _drainShadowGradesForTests();
    expect(listGates("t1")[0]!.state).toBe("met");
    expect(mockRunGrader.mock.calls[0]![0]).not.toHaveProperty(
      "verifiedGates",
    );
  });

  it("a string output keeps its text, and the trace is still recorded", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }]);
    const out = await applyCompletionLedger(base({ result: okResult("plain report") }));
    await _drainShadowGradesForTests();
    expect(out.output).toBe("plain report");
    expect(gradedTraces("t1")).toHaveLength(1);
  });

  it("no gradeable spec ⇒ no call, no trace, output untouched", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    const out = await applyCompletionLedger(base());
    await _drainShadowGradesForTests();
    expect(mockRunGrader).not.toHaveBeenCalled();
    expect(gradedTraces("t1")).toEqual([]);
    expect(out.output as Record<string, unknown>).not.toHaveProperty("grader");
  });

  it("an interrupted (failed) task is not graded: trace with the interrupted reason only", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    registerGradeSpecs("t1", PROSE, "do the thing");
    const out = await applyCompletionLedger(
      base({
        result: { success: false, error: "boom\nstack", durationMs: 1, output: { text: "partial" } },
        taskStatus: "failed",
      }),
    );
    await _drainShadowGradesForTests();
    expect(mockRunGrader).not.toHaveBeenCalled();
    expect(out.taskStatus).toBe("failed");
    const attrs = JSON.parse(gradedTraces("t1")[0]!.attrs);
    expect(attrs).toMatchObject({
      mode: "shadow",
      model: null,
      reason: "interrupted — failed: boom stack",
      status_before: "failed",
    });
    expect(out.output as Record<string, unknown>).not.toHaveProperty("grader");
  });

  it("a grader that rejects (bug) is contained: no throw, passthrough + an error trace", async () => {
    process.env.TASK_GATES_GRADER = "shadow";
    registerGradeSpecs("t1", PROSE, "do the thing");
    mockRunGrader.mockRejectedValue(new Error("kaboom"));
    const out = await applyCompletionLedger(base());
    await _drainShadowGradesForTests();
    expect(out.taskStatus).toBe("completed");
    expect(out.output as Record<string, unknown>).not.toHaveProperty("grader");
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs)).toEqual({
      mode: "shadow",
      error: "kaboom",
    });
  });
});

describe("applyCompletionLedger — V9 W1 grader enforce", () => {
  beforeEach(() => {
    process.env.TASK_GATES_GRADER = "enforce";
    process.env.TASK_GATES_MODE = "enforce";
  });

  it("a seeded false-complete is demoted and the Gates block names the failed criterion", async () => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    expect(listGates("t1")[0]).toMatchObject({ gate_id: "GR-g-1.1", source: "harness", check_cmd: "grade:prose" });
    graderReturns([
      { id: "GR-g-1.1", verdict: "failed", evidence: "Conekta is missing" },
    ]);
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed_with_concerns");
    expect((out.output as { text: string }).text).toBe(
      "Listo. Hice todo.\n\n📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: no pasó la revisión. Falló la comprobación de: «every provider is listed».",
    );
    expect(listGates("t1")[0]).toMatchObject({
      state: "failed",
      evidence: "Conekta is missing",
    });
    expect(out.gates?.verdict).toBe("failed");
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs)).toMatchObject({
      mode: "enforce",
      model: "claude-opus-4-8",
      status_before: "completed",
      criteria: [{ id: "GR-g-1.1", verdict: "failed" }],
    });
  });

  it("met keeps completed and counts toward N/N; pending (budget) reads as unverified, never demotes", async () => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "all three listed" }]);
    const met = await applyCompletionLedger(base());
    expect(met.taskStatus).toBe("completed");
    expect((met.output as { text: string }).text).toBe(
      "Listo. Hice todo.\n\n📋 Revisión automática, puntos cumplidos: 1 de 1. Resultado: se cumplió todo lo revisado.",
    );

    registerGradeSpecs("t2", PROSE, "do the thing");
    graderReturns(
      [{ id: "GR-g-1.1", verdict: "pending", evidence: "grader budget exhausted after 90000 ms — not graded" }],
      { model: null, usage: null, costUsd: undefined, reason: "budget_exhausted" },
    );
    const pend = await applyCompletionLedger(base({ taskId: "t2" }));
    expect(pend.taskStatus).toBe("completed");
    expect((pend.output as { text: string }).text).toBe(
      "Listo. Hice todo.\n\n📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: la revisión quedó incompleta. Dejado de lado sin confirmar: «every provider is listed».",
    );
    expect(listGates("t2")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: budget",
      evidence: "grader budget exhausted after 90000 ms — not graded",
    });
    const tr = gradedTraces("t2")[0]!;
    expect(tr.cost_usd).toBeNull();
    expect(JSON.parse(tr.attrs)).toMatchObject({ reason: "budget_exhausted", model: null });
  });

  it("existing manual rows are graded in place; read-back rows are not handed to the grader", async () => {
    declareGates("t1", [{ criterion: "operator confirmed" }], "submission");
    declareGates(
      "t1",
      [{ id: "RB-w1", criterion: "write landed", kind: "manual", check: "readback:{}" }],
      "harness",
    );
    graderReturns([{ id: "G1", verdict: "met", evidence: "confirmation quoted" }]);
    await applyCompletionLedger(base());
    expect(mockRunGrader.mock.calls[0]![0].specs).toEqual([
      { id: "G1", criterion: "operator confirmed", origin: "manual" },
    ]);
    expect(listGates("t1").find((r) => r.gate_id === "G1")).toMatchObject({
      state: "met",
      evidence: "confirmation quoted",
    });
  });

  it("queue 4v: a harness row already met before the seam reaches the enforce grader as verifiedGates (wiring pin)", async () => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    getDatabase()
      .prepare(
        `INSERT INTO task_gates (task_id, gate_id, criterion, check_kind, check_cmd, source, state, evidence)
         VALUES ('t1', 'RB-w1', 'sheet written', 'manual', 'readback:{}', 'harness', 'met', 'A1:G2, 2 rows')`,
      )
      .run();
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }]);
    await applyCompletionLedger(base());
    expect(mockRunGrader).toHaveBeenCalledTimes(1);
    expect(mockRunGrader.mock.calls[0]![0].verifiedGates).toEqual([
      {
        id: "RB-w1",
        kind: "readback",
        criterion: "sheet written",
        evidence: "A1:G2, 2 rows",
      },
    ]);
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs).prompt_v).toBe(2);
  });

  it("an interrupted task surrenders its GR rows (abandoned, reason visible), no call", async () => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    const out = await applyCompletionLedger(
      base({
        result: { success: false, error: "sandbox died", durationMs: 1, output: { text: "partial" } },
        taskStatus: "failed",
      }),
    );
    expect(mockRunGrader).not.toHaveBeenCalled();
    expect(out.taskStatus).toBe("failed");
    expect(listGates("t1")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: interrupted",
    });
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs)).toMatchObject({
      reason: "interrupted — failed: sandbox died",
      status_before: "failed",
    });
  });

  it("a simple-class task is skipped at completion too (traced), rows closed as not graded", async () => {
    // Rows declared directly (a manual row from a submission); the task text is simple.
    declareGates("t1", [{ criterion: "typo gone" }], "submission");
    const out = await applyCompletionLedger(base({ taskDescription: "fix the typo in the README" }));
    expect(mockRunGrader).not.toHaveBeenCalled();
    expect(out.taskStatus).toBe("completed");
    expect(listGates("t1")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: simple",
    });
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs)).toMatchObject({ reason: "skipped_simple" });
  });

  it("a grader that throws (bug) is contained: rows closed as not graded, status untouched, error traced", async () => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    mockRunGrader.mockRejectedValue(new Error("kaboom"));
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect(listGates("t1")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: error",
    });
    expect(JSON.parse(gradedTraces("t1")[0]!.attrs)).toEqual({ mode: "enforce", error: "kaboom" });
  });

  it("shares the shadow pool's cap: over it the task is skipped (no call), its GR rows ABANDONED, never demoted; a freed slot grades again", async () => {
    const releases: Array<(r: GraderResult) => void> = [];
    mockRunGrader.mockImplementation(
      () =>
        new Promise<GraderResult>((resolve) => {
          releases.push(resolve);
        }),
    );
    const met = (): GraderResult => ({
      verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }],
      model: "claude-opus-4-8",
      latencyMs: 1,
      usage: USAGE,
    });
    const inFlight = Array.from(
      { length: MAX_CONCURRENT_SHADOW_GRADES },
      (_, i) => `t-ecap-${i}`,
    ).map((id) => {
      registerGradeSpecs(id, PROSE, "do the thing");
      return applyCompletionLedger(base({ taskId: id }));
    });
    await vi.waitFor(() =>
      expect(mockRunGrader).toHaveBeenCalledTimes(MAX_CONCURRENT_SHADOW_GRADES),
    );

    registerGradeSpecs("t-ecap-over", PROSE, "do the thing");
    let overDone = false;
    const overP = applyCompletionLedger(base({ taskId: "t-ecap-over" })).then(
      (o) => {
        overDone = true;
        return o;
      },
    );
    await vi.waitFor(() => expect(overDone).toBe(true));
    expect(mockRunGrader).toHaveBeenCalledTimes(MAX_CONCURRENT_SHADOW_GRADES);
    const over = await overP;
    expect(over.taskStatus).toBe("completed"); // a skipped grade never demotes
    expect(over.gates?.verdict).not.toBe("failed");
    expect(listGates("t-ecap-over")[0]).toMatchObject({
      gate_id: "GR-g-1.1",
      state: "abandoned",
    });
    expect(listGates("t-ecap-over")[0]!.abandon_reason).toMatch(
      /^not graded: capacity$/,
    );
    expect((over.output as { text: string }).text).toContain(
      "Dejado de lado sin confirmar: «every provider is listed».",
    );
    const tr = gradedTraces("t-ecap-over");
    expect(tr).toHaveLength(1); // the decision's own trace, no second one
    expect(JSON.parse(tr[0]!.attrs)).toMatchObject({
      mode: "enforce",
      model: null,
      reason: "skipped_concurrency",
    });

    // The in-flight calls settle → their slots free → the next task is graded.
    for (const r of releases) r(met());
    for (const o of await Promise.all(inFlight)) {
      expect(o.taskStatus).toBe("completed");
    }
    await _drainShadowGradesForTests();
    registerGradeSpecs("t-ecap-after", PROSE, "do the thing");
    const afterP = applyCompletionLedger(base({ taskId: "t-ecap-after" }));
    await vi.waitFor(() =>
      expect(mockRunGrader).toHaveBeenCalledTimes(
        MAX_CONCURRENT_SHADOW_GRADES + 1,
      ),
    );
    releases.at(-1)!(met());
    const after = await afterP;
    expect(after.taskStatus).toBe("completed");
    expect(listGates("t-ecap-after")[0]).toMatchObject({ state: "met" });
    expect(
      JSON.parse(gradedTraces("t-ecap-after")[0]!.attrs).reason,
    ).toBeUndefined();
  });

  it("an orphaned enforce call (budget returned, SDK still running) keeps its slot until the call settles", async () => {
    const calls = await realGraderOnHungCalls();
    const run = async (id: string) => {
      registerGradeSpecs(id, PROSE, "do the thing");
      return applyCompletionLedger(base({ taskId: id }));
    };
    for (let i = 0; i < MAX_CONCURRENT_SHADOW_GRADES; i++) {
      const o = await run(`t-eorph-${i}`); // returns on the 10 ms budget
      expect(o.taskStatus).toBe("completed");
      expect(JSON.parse(gradedTraces(`t-eorph-${i}`)[0]!.attrs).reason).toBe(
        "budget_exhausted",
      );
    }
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES);

    await run("t-eorph-over");
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES); // no new call
    expect(listGates("t-eorph-over")[0]).toMatchObject({ state: "abandoned" });
    expect(JSON.parse(gradedTraces("t-eorph-over")[0]!.attrs)).toMatchObject({
      mode: "enforce",
      reason: "skipped_concurrency",
    });

    for (const c of calls) c.resolve();
    await _drainShadowGradesForTests();
    await run("t-eorph-after");
    expect(calls).toHaveLength(MAX_CONCURRENT_SHADOW_GRADES + 1); // a real call
    expect(listGates("t-eorph-after")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: budget", // a real call, not the pool cap
    });
    calls.at(-1)!.resolve();
    await _drainShadowGradesForTests();
  });

  it("one pool across modes: shadow gradings in flight fill the cap an enforce task then hits (skipped, rows ABANDONED, never demoted)", async () => {
    const releases: Array<(r: GraderResult) => void> = [];
    mockRunGrader.mockImplementation(
      () =>
        new Promise<GraderResult>((resolve) => {
          releases.push(resolve);
        }),
    );
    process.env.TASK_GATES_GRADER = "shadow";
    for (let i = 0; i < MAX_CONCURRENT_SHADOW_GRADES; i++) {
      registerGradeSpecs(`t-pool-${i}`, PROSE, "do the thing");
      await applyCompletionLedger(base({ taskId: `t-pool-${i}` }));
    }
    await vi.waitFor(() =>
      expect(mockRunGrader).toHaveBeenCalledTimes(MAX_CONCURRENT_SHADOW_GRADES),
    );

    process.env.TASK_GATES_GRADER = "enforce";
    registerGradeSpecs("t-pool-enf", PROSE, "do the thing");
    let done = false;
    const enfP = applyCompletionLedger(base({ taskId: "t-pool-enf" })).then(
      (o) => {
        done = true;
        return o;
      },
    );
    // Settles on skip; a grader call (separate pool) would leave it pending.
    await vi.waitFor(() =>
      expect(
        done || mockRunGrader.mock.calls.length > MAX_CONCURRENT_SHADOW_GRADES,
      ).toBe(true),
    );
    expect(mockRunGrader, "enforce was not skipped").toHaveBeenCalledTimes(
      MAX_CONCURRENT_SHADOW_GRADES,
    );
    const out = await enfP;
    expect(out.taskStatus).toBe("completed");
    expect(listGates("t-pool-enf")[0]).toMatchObject({
      gate_id: "GR-g-1.1",
      state: "abandoned",
    });
    expect(listGates("t-pool-enf")[0]!.abandon_reason).toMatch(
      /^not graded: capacity$/,
    );
    const tr = gradedTraces("t-pool-enf");
    expect(tr).toHaveLength(1);
    expect(JSON.parse(tr[0]!.attrs)).toMatchObject({
      mode: "enforce",
      reason: "skipped_concurrency",
    });

    for (const r of releases) {
      r({
        verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }],
        model: "claude-opus-4-8",
        latencyMs: 1,
        usage: USAGE,
      });
    }
    await _drainShadowGradesForTests();
  });

  it("a verifying read-back is settled BEFORE the grader is asked and handed over as proof; a really failing one is not", async () => {
    _resetReadbacks();
    registerReadback("fake_write", async (data) => ({
      ok: data.lands === true,
      evidence: data.lands ? "2 rows read" : "0 rows read",
    }));
    declareReadbackGate("t1", "fake_write", "good", "good table", { lands: true });
    declareReadbackGate("t1", "fake_write", "bad", "bad table", { lands: false });
    registerGradeSpecs("t1", PROSE, "do the thing");
    let statesAtCall: string[] = [];
    mockRunGrader.mockImplementation(async () => {
      statesAtCall = listGates("t1").map((r) => `${r.criterion}: ${r.state}`);
      return {
        verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }],
        model: "claude-opus-4-8",
        latencyMs: 1,
        usage: USAGE,
      };
    });
    const out = await applyCompletionLedger(base());
    expect(statesAtCall).toEqual(
      expect.arrayContaining(["good table: met", "bad table: failed"]),
    );
    expect(
      mockRunGrader.mock.calls[0]![0].verifiedGates!.map((g) => [
        g.criterion,
        g.evidence,
      ]),
    ).toEqual([["good table", "2 rows read"]]);
    expect(out.taskStatus).toBe("completed_with_concerns");
    _resetReadbacks();
  });

  it("a simple-class task leaves no collected row pending, plain manual rows included", async () => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    declareGates("t1", [{ criterion: "operator confirmed" }], "submission");
    await applyCompletionLedger(base({ taskDescription: "fix the typo in the README" }));
    expect(mockRunGrader).not.toHaveBeenCalled();
    const rows = listGates("t1");
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r).toMatchObject({
        state: "abandoned",
        abandon_reason: "not graded: simple",
      });
    }
  });

  it.each([
    ["failed", { success: false, error: "x", durationMs: 1, output: { text: "partial" } }, null],
    ["needs_context", undefined, null],
    ["needs_context", undefined, "noted earlier"],
  ])("an interrupted run (%s) closes its grade rows and leaves a plain manual row as it was (case %#)", async (taskStatus, result, earlier) => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    declareGates("t1", [{ id: "M1", criterion: "operator confirmed" }], "submission");
    getDatabase()
      .prepare(`UPDATE task_gates SET evidence = ? WHERE gate_id = 'M1'`)
      .run(earlier);
    await applyCompletionLedger(base({ taskStatus, ...(result && { result }) }));
    expect(mockRunGrader).not.toHaveBeenCalled();
    const rows = listGates("t1");
    expect(rows.find((r) => r.gate_id === "GR-g-1.1")).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: interrupted",
    });
    expect(rows.find((r) => r.gate_id === "M1")).toMatchObject({
      state: "pending",
      abandon_reason: null,
      evidence: earlier,
      checked_at: null,
    });
  });

  it("a task continued after an interrupted run is graded again and ends met", async () => {
    const goals = [{ id: "g-1", completionCriteria: [PROSE[0]!.criterion] }];
    syncGradeSpecs("t1", newGradeSpecPlan(), goals, "do the thing");
    declareGates("t1", [{ id: "M1", criterion: "operator confirmed" }], "submission");
    await applyCompletionLedger(base({ taskStatus: "needs_context" }));

    // The resumed run plans afresh: the closed id is never reused.
    syncGradeSpecs("t1", newGradeSpecPlan(), goals, "do the thing");
    graderReturns([
      { id: "GR-g-1.2", verdict: "met", evidence: "all three listed" },
      { id: "M1", verdict: "met", evidence: "confirmation quoted" },
    ]);
    const out = await applyCompletionLedger(base());
    expect(
      Object.fromEntries(listGates("t1").map((r) => [r.gate_id, r.state])),
    ).toEqual({ "GR-g-1.1": "abandoned", "GR-g-1.2": "met", M1: "met" });
    expect(out.gates?.verdict).toBe("met");
    expect(out.taskStatus).toBe("completed");
  });

  it("on the budget path a plain manual row handed to the grader is closed with the budget cause", async () => {
    declareGates("t1", [{ id: "M1", criterion: "operator confirmed" }], "submission");
    graderReturns(
      [{ id: "M1", verdict: "pending", evidence: "grader budget exhausted" }],
      { model: null, usage: null, costUsd: undefined, reason: "budget_exhausted" },
    );
    await applyCompletionLedger(base());
    expect(mockRunGrader.mock.calls[0]![0].specs.map((s) => s.id)).toEqual(["M1"]);
    expect(listGates("t1")[0]).toMatchObject({
      gate_id: "M1",
      state: "abandoned",
      abandon_reason: "not graded: budget",
    });
  });

  it.each([
    ["budget", "budget_exhausted"],
    ["unavailable", "grader_unavailable"],
    ["undecided", "no_verdict"],
    ["undecided", undefined],
  ] as const)("a pending verdict closes the row, evidence kept, a graded row untouched: %s (%s)", async (cause, reason) => {
    registerGradeSpecs("t1", PROSE, "do the thing");
    declareGates("t1", [{ id: "G1", criterion: "operator confirmed" }], "submission");
    graderReturns(
      [
        { id: "GR-g-1.1", verdict: "pending", evidence: "cannot tell" },
        { id: "G1", verdict: "met", evidence: "confirmation quoted" },
      ],
      reason ? { reason } : {},
    );
    const out = await applyCompletionLedger(base());
    const rows = listGates("t1");
    expect(rows.find((r) => r.gate_id === "GR-g-1.1")).toMatchObject({
      state: "abandoned",
      abandon_reason: `not graded: ${cause}`,
      evidence: "cannot tell",
    });
    expect(rows.find((r) => r.gate_id === "G1")!.state).toBe("met");
    expect(out.gates?.verdict).toBe("unverified");
    expect(out.taskStatus).toBe("completed");
  });

  it("a throw or a full pool closes the plain manual rows too", async () => {
    declareGates("t1", [{ criterion: "operator confirmed" }], "submission");
    mockRunGrader.mockRejectedValue(new Error("kaboom"));
    await applyCompletionLedger(base());
    expect(listGates("t1")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not graded: error",
    });

    const releases: Array<(r: GraderResult) => void> = [];
    mockRunGrader.mockReset();
    mockRunGrader.mockImplementation(
      () => new Promise<GraderResult>((resolve) => releases.push(resolve)),
    );
    const inFlight = Array.from(
      { length: MAX_CONCURRENT_SHADOW_GRADES },
      (_, i) => {
        registerGradeSpecs(`t-mcap-${i}`, PROSE, "do the thing");
        return applyCompletionLedger(base({ taskId: `t-mcap-${i}` }));
      },
    );
    await vi.waitFor(() =>
      expect(mockRunGrader).toHaveBeenCalledTimes(MAX_CONCURRENT_SHADOW_GRADES),
    );
    declareGates("t2", [{ criterion: "operator confirmed" }], "submission");
    const over = applyCompletionLedger(base({ taskId: "t2" }));
    await vi.waitFor(() =>
      expect(listGates("t2")[0]).toMatchObject({
        state: "abandoned",
        abandon_reason: "not graded: capacity",
      }),
    );
    await over;
    for (const r of releases) {
      r({
        verdicts: [{ id: "GR-g-1.1", verdict: "met", evidence: "listed" }],
        model: "claude-opus-4-8",
        latencyMs: 1,
        usage: USAGE,
      });
    }
    await Promise.all(inFlight);
    await _drainShadowGradesForTests();
  });

  it("a read-back that could not be performed lowers `completed`, is told as unread and not as missing, and has its own count", async () => {
    _resetReadbacks();
    registerReadback("fake_write", async () => {
      throw new Error("HTTP 403");
    });
    declareReadbackGate("t1", "fake_write", "k", "table written", { a: 1 });
    const out = await applyCompletionLedger(base());
    expect(listGates("t1")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not re-read: error",
    });
    expect(out.taskStatus).toBe("completed_with_concerns");
    const text = (out.output as { text: string }).text;
    expect(text).toMatch(/Sin releer.*table written/);
    expect(text).not.toContain("No quedó");
    expect(
      (out.output as { gates: { readback: unknown } }).gates.readback,
    ).toMatchObject({ total: 1, failed: 0, pending: 0, withdrawn: 0, not_reread: 1 });
    expect(
      traceNames("t1").find((t) => t.name === "gates.readback")!.attrs,
    ).toMatchObject({ failed: 0, not_reread: 1, demoted: true });
    _resetReadbacks();
  });

  it("reverifyChildLedger ignores a child's failed GR row (v1 demotes only, never fails the goal)", async () => {
    declareGates("child", [{ criterion: "ok", check: "true" }], "plan");
    registerGradeSpecs("child", PROSE, "do the thing");
    getDatabase()
      .prepare(`UPDATE task_gates SET state='failed', evidence='x' WHERE gate_id='GR-g-1.1'`)
      .run();
    const v = await reverifyChildLedger("parent", "child", { text: "done" });
    expect(v?.verdict).toBe("met");
  });
});

describe("applyCompletionLedger — done-claim after a failed write (queue 2026-10-08 late item 10)", () => {
  const ERR = "Edit blocked: old_string not found in\nfile"; // as the registry records it (W2)
  const failedWrite = () => recordWriteOutcome("t1", "file_edit", false, ERR);
  const claims = () =>
    traceNames("t1").filter((t) => t.name === "write.failure_claim");

  it("off: nothing (no trace, status and text untouched) and the buffer is still taken + freed", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "off";
    failedWrite();
    mockTakeWrite.mockClear();
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
    expect(out.output).not.toHaveProperty("write_failure");
    expect(claims()).toEqual([]);
    expect(mockTakeWrite).toHaveBeenCalledWith("t1");
    expect(takeWriteOutcome("t1")).toBeUndefined();
  });

  it("shadow is the DEFAULT (env unset): trace with demoted:false; status, text and output untouched", async () => {
    failedWrite();
    const out = await applyCompletionLedger(base({ agentType: "heavy" }));
    expect(out.taskStatus).toBe("completed");
    expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
    expect(out.output).not.toHaveProperty("write_failure");
    expect(claims()).toEqual([
      {
        name: "write.failure_claim",
        attrs: { mode: "shadow", agent_type: "heavy", tool: "file_edit", error: ERR, demoted: false },
      },
    ]);
    expect(takeWriteOutcome("t1")).toBeUndefined();
  });

  it("enforce: demotes to completed_with_concerns, appends ONE «No quedó» ledger line, sets output.write_failure, trace demoted:true", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    failedWrite();
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed_with_concerns");
    const output = out.output as Record<string, unknown>;
    const added = String(output.text).split("\n\n").slice(1);
    expect(added).toEqual([
      "⚠️ No quedó: la última escritura (file_edit) falló — Edit blocked: old_string not found in file",
    ]);
    expect(isLedgerLine(added[0]!)).toBe(true);
    expect(output.write_failure).toEqual({ tool: "file_edit", error: ERR });
    expect(claims()[0]!.attrs).toMatchObject({ mode: "enforce", demoted: true, tool: "file_edit" });
  });

  it("an incoming completed_with_concerns or failed task is not this class: untouched, no trace", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    for (const taskStatus of ["completed_with_concerns", "failed"]) {
      failedWrite();
      const out = await applyCompletionLedger(base({ taskStatus }));
      expect(out.taskStatus).toBe(taskStatus);
      expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
      expect(out.output).not.toHaveProperty("write_failure");
    }
    expect(claims()).toEqual([]);
  });

  it("a failed write followed by a successful write of another tool (last wins): status stays completed and no last-write row, only the hidden row; a lone ok write: status stays completed, no row", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    failedWrite();
    recordWriteOutcome("t1", "file_write", true);
    expect((await applyCompletionLedger(base())).taskStatus).toBe("completed");
    recordWriteOutcome("t1", "file_edit", true);
    expect((await applyCompletionLedger(base())).taskStatus).toBe("completed");
    expect(claims()).toEqual([
      {
        name: "write.failure_claim",
        attrs: { mode: "enforce", agent_type: "fast", tool: "file_edit", hidden: true, hidden_count: 1, demoted: false },
      },
    ]);
  });

  it("a failing takeWriteOutcome: original status/output pass through, the failure is traced, the buffer is freed anyway", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    failedWrite();
    mockTakeWrite.mockImplementationOnce(() => {
      throw new Error("take boom");
    });
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed");
    expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
    expect(out.output).not.toHaveProperty("write_failure");
    expect(claims()).toEqual([
      { name: "write.failure_claim", attrs: { mode: "enforce", error: "take boom" } },
    ]);
    expect(takeWriteOutcome("t1")).toBeUndefined();
  });

  it("a failing emit: original status/output pass through (enforce)", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    failedWrite();
    const real = mockEmit.getMockImplementation()!;
    mockEmit.mockImplementation((ev) => {
      if (ev.name === "write.failure_claim" && ev.attrs && "tool" in ev.attrs)
        throw new Error("emit boom");
      return real(ev);
    });
    try {
      const out = await applyCompletionLedger(base());
      expect(out.taskStatus).toBe("completed");
      expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
      expect(out.output).not.toHaveProperty("write_failure");
      expect(claims()).toEqual([
        { name: "write.failure_claim", attrs: { mode: "enforce", error: "emit boom" } },
      ]);
    } finally {
      mockEmit.mockImplementation(real);
    }
  });

  it("W2: through the real registry, an {error} write result reaches the line, the trace and output.write_failure as clean text (no braces)", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    const { ToolRegistry } = await import("../../tools/registry.js");
    const { enterRunToolContext } = await import("../../tools/rule-of-two.js");
    const reg = new ToolRegistry();
    reg.register({
      name: "file_edit",
      definition: {
        type: "function",
        function: { name: "file_edit", description: "t", parameters: { type: "object", properties: {} } },
      },
      execute: async () => JSON.stringify({ error: "Edit blocked: path outside the allow-list" }),
    });
    await enterRunToolContext("t1", () => reg.execute("file_edit", { path: "/tmp/a.md" }));
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed_with_concerns");
    const output = out.output as Record<string, unknown>;
    expect(String(output.text).split("\n\n").pop()).toBe(
      "⚠️ No quedó: la última escritura (file_edit) falló — Edit blocked: path outside the allow-list",
    );
    expect(String(output.text)).not.toContain("{");
    expect(output.write_failure).toEqual({ tool: "file_edit", error: "Edit blocked: path outside the allow-list" });
    expect(claims()[0]!.attrs.error).toBe("Edit blocked: path outside the allow-list");
  });

  // A failed create, then a successful write of another tool on another target.
  const hiddenFailure = () => {
    recordWriteOutcome("t1", "wp_create_post", false, "rejected");
    recordWriteOutcome("t1", "jarvis_file_write", true, undefined, ["notes/a.md"]);
  };
  const hiddenRow = (mode: string) => ({
    name: "write.failure_claim",
    attrs: { mode, agent_type: "fast", tool: "wp_create_post", hidden: true, hidden_count: 1, demoted: false },
  });

  it("a failure a later write left unrepaired: shadow and enforce add ONE hidden row with exactly six attributes (no failure text); status and text untouched; freed", async () => {
    for (const mode of ["shadow", "enforce"]) {
      process.env.TASK_GATES_WRITE_FAILURE = mode;
      hiddenFailure();
      const out = await applyCompletionLedger(base());
      expect(out.taskStatus).toBe("completed");
      expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
      expect(out.output).not.toHaveProperty("write_failure");
      expect(takeHiddenWriteFailures("t1")).toBeUndefined();
    }
    expect(claims()).toEqual([hiddenRow("shadow"), hiddenRow("enforce")]);
  });

  it("mode off, a repaired failure, only successes, or an incoming non-completed status: no hidden row", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "off";
    hiddenFailure();
    expect((await applyCompletionLedger(base())).taskStatus).toBe("completed");
    expect(takeHiddenWriteFailures("t1")).toBeUndefined();
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    recordWriteOutcome("t1", "wp_create_post", false, "rejected");
    recordWriteOutcome("t1", "wp_create_post", true);
    await applyCompletionLedger(base());
    recordWriteOutcome("t1", "file_edit", false, "x", ["notes/a.md"]);
    recordWriteOutcome("t1", "jarvis_file_write", true, undefined, ["notes/a.md"]);
    await applyCompletionLedger(base());
    recordWriteOutcome("t1", "file_write", true, undefined, ["notes/a.md"]);
    recordWriteOutcome("t1", "gdocs_write", true, undefined, ["DOC12345678"]);
    await applyCompletionLedger(base());
    hiddenFailure();
    const out = await applyCompletionLedger(base({ taskStatus: "completed_with_concerns" }));
    expect(out.taskStatus).toBe("completed_with_concerns");
    expect(claims()).toEqual([]);
  });

  it("enforce, last write failed with an earlier unrepaired failure: the line, write_failure and first row unchanged, plus the hidden row counting only the earlier one", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    hiddenFailure();
    failedWrite();
    const out = await applyCompletionLedger(base());
    expect(out.taskStatus).toBe("completed_with_concerns");
    const output = out.output as Record<string, unknown>;
    expect(String(output.text).split("\n\n").slice(1)).toEqual([
      "⚠️ No quedó: la última escritura (file_edit) falló — Edit blocked: old_string not found in file",
    ]);
    expect(output.write_failure).toEqual({ tool: "file_edit", error: ERR });
    expect(claims()).toEqual([
      {
        name: "write.failure_claim",
        attrs: { mode: "enforce", agent_type: "fast", tool: "file_edit", error: ERR, demoted: true },
      },
      hiddenRow("enforce"),
    ]);
  });

  it("a failing hidden take or a failing hidden-row emit: the error is traced, the last-write branch and the output are as without it", async () => {
    process.env.TASK_GATES_WRITE_FAILURE = "enforce";
    failedWrite();
    mockTakeHidden.mockImplementationOnce(() => {
      throw new Error("hidden boom");
    });
    const first = await applyCompletionLedger(base());
    expect(first.taskStatus).toBe("completed_with_concerns");
    expect((first.output as Record<string, unknown>).write_failure).toEqual({ tool: "file_edit", error: ERR });
    expect(claims().map((c) => c.attrs)).toEqual([
      { mode: "enforce", agent_type: "fast", tool: "file_edit", error: ERR, demoted: true },
      { mode: "enforce", error: "hidden boom" },
    ]);
    expect(takeHiddenWriteFailures("t1")).toBeUndefined();
    hiddenFailure();
    const real = mockEmit.getMockImplementation()!;
    mockEmit.mockImplementation((ev) => {
      if (ev.name === "write.failure_claim" && ev.attrs && "hidden" in ev.attrs)
        throw new Error("emit boom");
      return real(ev);
    });
    try {
      const out = await applyCompletionLedger(base());
      expect(out.taskStatus).toBe("completed");
      expect((out.output as Record<string, unknown>).text).toBe("Listo. Hice todo.");
      expect(out.output).not.toHaveProperty("write_failure");
      expect(claims().map((c) => c.attrs).slice(2)).toEqual([{ mode: "enforce", error: "emit boom" }]);
    } finally {
      mockEmit.mockImplementation(real);
    }
  });
});

// Task 60c6bf31 (2026-10-12): the gates.evaluated trace judged the FULL
// ledger while the footer and output.gates re-judged it without read-back
// rows — `met` in the trace beside `Gates: 0/1 met` and `unverified`.
describe("applyCompletionLedger — ONE verdict for trace, footer and output.gates", () => {
  afterEach(() => _resetReadbacks());

  async function threeVerdicts(planGate: {
    criterion: string;
    check?: string;
  }) {
    process.env.TASK_GATES_MODE = "enforce";
    registerReadback("fake_write", async () => ({
      ok: true,
      evidence: "KB x.md releído (sha 1234)",
    }));
    declareGates("t1", [{ id: "G1", ...planGate }], "plan");
    expect(
      declareReadbackGate("t1", "fake_write", "kb:x.md", "KB x.md escrito", {
        path: "x.md",
      }),
    ).toBe(true);
    const out = await applyCompletionLedger(base());
    const text = (out.output as { text: string }).text;
    const footer = text.split("\n").find((l) => l.startsWith("📋 Revisión automática"));
    const trace = traceNames("t1").find((e) => e.name === "gates.evaluated");
    return {
      out,
      footer,
      footerOutcome: footer?.match(/Resultado: ([^.]+)\./)?.[1],
      jsonVerdict: (out.output as { gates: { verdict: string } }).gates.verdict,
      traceVerdict: trace?.attrs.verdict,
    };
  }

  it("1 plan gate ABANDONED by the shell guard + 1 met read-back → met everywhere", async () => {
    const r = await threeVerdicts({
      criterion: "report written",
      check: "echo x > /var/y; true",
    });
    const rows = listGates("t1");
    expect(rows.find((g) => g.gate_id === "G1")).toMatchObject({
      state: "abandoned",
      abandon_reason: expect.stringMatching(/^check rejected by shell guard: /),
    });
    expect(r.traceVerdict).toBe("met");
    expect(r.footerOutcome).toBe("se cumplió solo una parte; lo demás se dejó de lado");
    expect(r.jsonVerdict).toBe("met");
    expect(r.out.gates?.verdict).toBe("met");
    // Populations stay apart; the abandoned plan gate is still listed.
    expect(r.footer).toBe(
      "📋 Revisión automática, puntos cumplidos: 0 de 1. Cambios confirmados al releerlos: 1 de 1. Resultado: se cumplió solo una parte; lo demás se dejó de lado. Dejado de lado sin confirmar: «report written».",
    );
    expect(isLedgerLine(r.footer!)).toBe(true);
    expect(r.out.taskStatus).toBe("completed");
  });

  it("plan gate FAILED + met read-back → failed everywhere (and demoted)", async () => {
    const r = await threeVerdicts({ criterion: "tests green", check: "false" });
    expect(r.traceVerdict).toBe("failed");
    expect(r.footerOutcome).toBe("no pasó la revisión");
    expect(r.jsonVerdict).toBe("failed");
    expect(r.out.taskStatus).toBe("completed_with_concerns");
  });

  it("plan gate still pending (manual) + met read-back → unverified everywhere", async () => {
    const r = await threeVerdicts({ criterion: "reads well" });
    expect(r.traceVerdict).toBe("unverified");
    expect(r.footerOutcome).toBe("la revisión quedó incompleta");
    expect(r.jsonVerdict).toBe("unverified");
    expect(r.out.taskStatus).toBe("completed");
  });

  it("no rows → no ledger, no footer", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    const out = await applyCompletionLedger(base());
    expect(out.gates).toBeNull();
    expect((out.output as { text: string }).text).toBe("Listo. Hice todo.");
  });
});

describe("applyCompletionLedger — a mailbox password needs proof from this run", () => {
  const PW = "FakeTestPassWordXYZ2345";
  const STALE = "PriorTestPassWordQRS2345";
  const BOX = "box@example.test";
  const verifiedOut = (pw: string) =>
    JSON.stringify({
      stdout: `verified: IMAP login OK\npassword: ${pw}\nlogin: ${BOX}\n`,
      exit_code: 0,
    });
  // The mailbox tool printed and proved the value in an earlier task.
  const seenEarlier = (pw: string) =>
    registerMailboxResult("shell_exec", { command: "stalwart-inbox show box" }, verifiedOut(pw), "t0");
  const provedNow = (pw: string) =>
    registerMailboxResult("shell_exec", { command: "stalwart-inbox show box" }, verifiedOut(pw), "t1");
  const textOf = (o: RunnerOutput["output"]) =>
    typeof o === "string" ? o : (o as { text: string }).text;

  beforeEach(() => {
    _resetMailboxPasswords();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a stale value is withheld, one line is appended, logs and trace carry counts only", async () => {
    seenEarlier(STALE);
    const log = vi.mocked(console.log);
    const out = await applyCompletionLedger(
      base({ result: okResult({ text: `Listo: ${BOX}\n| clave | \`${STALE}\` |` }) }),
    );
    expect(textOf(out.output)).toBe(
      `Listo: ${BOX}\n| clave | \`${PASSWORD_WITHHELD_PLACEHOLDER}\` |\n\n${PASSWORD_WITHHELD_LINE}`,
    );
    const traces = traceNames("t1");
    expect(traces.find((t) => t.name === "password.checked")?.attrs).toEqual({ checked: 1, withheld: 1 });
    const lines = log.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => l.includes("password-gate"))).toEqual([
      "[v8-4] password-gate task=t1 checked=1 withheld=1",
    ]);
    const everything = JSON.stringify([out, traces, lines]);
    expect(everything).not.toContain(STALE);
    expect(everything).not.toContain(passwordFingerprint(STALE));
  });

  it("the numbers audit and the grader see the withheld text (a value with digit groups)", async () => {
    const DIG = "Fake2926Pass4455Test7788";
    seenEarlier(DIG);
    process.env.TASK_GATES_GRADER = "shadow";
    registerGradeSpecs("t1", PROSE, "do the thing");
    graderReturns([{ id: "GR-g-1.1", verdict: "met", evidence: "ok" }]);
    mockAuditNumbers.mockClear();
    const out = await applyCompletionLedger(base({ result: okResult({ text: `clave: ${DIG}` }) }));
    await _drainShadowGradesForTests();
    const delivered = `clave: ${PASSWORD_WITHHELD_PLACEHOLDER}\n\n${PASSWORD_WITHHELD_LINE}`;
    expect(textOf(out.output)).toBe(delivered);
    expect(mockAuditNumbers).toHaveBeenCalled();
    expect(mockAuditNumbers.mock.calls[0]![0]).toBe(delivered);
    expect(JSON.stringify(mockAuditNumbers.mock.calls)).not.toContain(DIG);
    expect(mockRunGrader).toHaveBeenCalledTimes(1);
    expect(mockRunGrader.mock.calls[0]![0].deliverable).toBe(delivered);
  });

  it("a value proven in this run passes untouched", async () => {
    seenEarlier(PW);
    provedNow(PW);
    const text = `Listo: ${BOX}\ncontraseña: \`${PW}\``;
    const out = await applyCompletionLedger(base({ result: okResult({ text }) }));
    expect(textOf(out.output)).toBe(text);
    expect(traceNames("t1").find((t) => t.name === "password.checked")?.attrs).toEqual({ checked: 1, withheld: 0 });
  });

  it("a value the user typed in this turn passes untouched", async () => {
    seenEarlier(STALE);
    recordUserPasswordProof("t1", `ponle esta: ${STALE}`);
    const text = `Listo, ${BOX} queda con ${STALE}`;
    const out = await applyCompletionLedger(base({ result: okResult({ text }) }));
    expect(textOf(out.output)).toBe(text);
  });

  it("a value seen in an earlier task and read back from a note by a file tool is withheld", async () => {
    seenEarlier(STALE);
    recordToolEvidence("t1", `notas: ${BOX} -> ${STALE}`);
    recordInjectedEvidence("t1", `[JME MEMORY]\n1. [fact] ${BOX}: ${STALE}`);
    const out = await applyCompletionLedger(base({ result: okResult({ text: `${BOX}: ${STALE}` }) }));
    expect(textOf(out.output)).toBe(`${BOX}: ${PASSWORD_WITHHELD_PLACEHOLDER}\n\n${PASSWORD_WITHHELD_LINE}`);
  });

  it("two values, one proven: checked 2, withheld 1", async () => {
    seenEarlier(STALE);
    provedNow(PW);
    const out = await applyCompletionLedger(
      base({ result: okResult({ text: `nueva: ${PW}\nanterior: ${STALE}` }) }),
    );
    expect(textOf(out.output)).toBe(
      `nueva: ${PW}\nanterior: ${PASSWORD_WITHHELD_PLACEHOLDER}\n\n${PASSWORD_WITHHELD_LINE}`,
    );
    expect(traceNames("t1").find((t) => t.name === "password.checked")?.attrs).toEqual({ checked: 2, withheld: 1 });
  });

  it("a reply with no seen value is byte-identical and leaves no trace", async () => {
    const text = `${BOX} contraseña: \`${STALE}\``;
    const out = await applyCompletionLedger(base({ result: okResult({ text }) }));
    expect(textOf(out.output)).toBe(text);
    expect(traceNames("t1").some((t) => t.name === "password.checked")).toBe(false);
  });

  describe("a JSON-encoded string carrier stays valid JSON, the line inside the text field", () => {
    const carriers: Array<[string, string, string]> = [
      ["a \\n escape", JSON.stringify({ text: `clave:\n${STALE}`, content: `resumen ${STALE}` }), "clave:\n"],
      ["a \\t escape", JSON.stringify({ text: `clave:\t${STALE}` }), "clave:\t"],
      ["a \\u00f1 escape", `{"text":"contrase\\u00f1a \\u00f1${STALE}"}`, "contraseña ñ"],
    ];
    it.each(carriers)("%s directly before the value", async (_name, carrier, before) => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult(carrier) }));
      expect(typeof out.output).toBe("string");
      expect(out.output as string).not.toContain(STALE);
      const parsed = JSON.parse(out.output as string) as { text: string; content?: string };
      expect(parsed.text).toBe(`${before}${PASSWORD_WITHHELD_PLACEHOLDER}\n\n${PASSWORD_WITHHELD_LINE}`);
      expect((out.output as string).split(PASSWORD_WITHHELD_LINE)).toHaveLength(2);
      if (parsed.content !== undefined) expect(parsed.content).toBe(`resumen ${PASSWORD_WITHHELD_PLACEHOLDER}`);
    });

    it("a proven value in such a carrier: output byte-identical to the input", async () => {
      seenEarlier(STALE);
      provedNow(STALE);
      const carrier = JSON.stringify({ text: `clave:\n${STALE}` });
      const out = await applyCompletionLedger(base({ result: okResult(carrier) }));
      expect(out.output).toBe(carrier);
    });

    it("a JSON carrier with no deliverable field takes the plain-text path: the value is gone", async () => {
      seenEarlier(STALE);
      const carrier = JSON.stringify({ answer: `clave: ${STALE}` });
      const out = await applyCompletionLedger(base({ result: okResult(carrier) }));
      expect(JSON.stringify(out.output)).not.toContain(STALE);
      expect(out.output).toBe(
        `${JSON.stringify({ answer: `clave: ${PASSWORD_WITHHELD_PLACEHOLDER}` })}\n\n${PASSWORD_WITHHELD_LINE}`,
      );
    });

    it("a string that starts with { but is not JSON takes the plain-text path", async () => {
      seenEarlier(STALE);
      const text = `{ clave:\n${STALE}`;
      const out = await applyCompletionLedger(base({ result: okResult(text) }));
      expect(out.output).toBe(`${`{ clave:\n${PASSWORD_WITHHELD_PLACEHOLDER}`}\n\n${PASSWORD_WITHHELD_LINE}`);
    });
  });

  describe("a value right after a literal backslash escape, in a text the JSON path does not parse", () => {
    const shapes: Array<[string, (v: string) => string]> = [
      ["no deliverable field", (v) => JSON.stringify({ answer: `clave:\n${v}` })],
      ["a top-level array", (v) => JSON.stringify([`clave:\n${v}`])],
      ["a doubly encoded string", (v) => JSON.stringify(JSON.stringify({ text: `clave:\n${v}` }))],
      ["plain text holding backslash + n", (v) => `clave:\\n${v}`],
      ["plain text holding a \\u00e9 escape", (v) => `clave:\\u00e9${v}`],
    ];
    it.each(shapes)("%s: withheld, the escape kept, the line once", async (_name, make) => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult(make(STALE)) }));
      expect(out.output).toBe(`${make(PASSWORD_WITHHELD_PLACEHOLDER)}\n\n${PASSWORD_WITHHELD_LINE}`);
    });

    it.each(shapes)("%s: proven, byte-identical", async (_name, make) => {
      seenEarlier(STALE);
      provedNow(STALE);
      const out = await applyCompletionLedger(base({ result: okResult(make(STALE)) }));
      expect(out.output).toBe(make(STALE));
    });
  });

  describe("an object with no deliverable text is checked leaf by leaf", () => {
    const shown = (o: unknown) => `${JSON.stringify(o)}\n\n${PASSWORD_WITHHELD_LINE}`;

    it("no canonical field: every string leaf loses the value; text = the checked dump + the line", async () => {
      seenEarlier(STALE);
      const output = {
        toolCalls: ["shell_exec"],
        data: { box: BOX, pass: STALE, list: [`x ${STALE}`, 7, null, true] },
      };
      const out = await applyCompletionLedger(base({ result: okResult(output) }));
      const leaves = {
        toolCalls: ["shell_exec"],
        data: {
          box: BOX,
          pass: PASSWORD_WITHHELD_PLACEHOLDER,
          list: [`x ${PASSWORD_WITHHELD_PLACEHOLDER}`, 7, null, true],
        },
      };
      expect(out.output).toEqual({ ...leaves, text: shown(leaves) });
      expect(JSON.stringify(out.output)).not.toContain(STALE);
      expect(textOf(out.output).split(PASSWORD_WITHHELD_LINE)).toHaveLength(2);
      expect(traceNames("t1").find((t) => t.name === "password.checked")?.attrs).toEqual({ checked: 2, withheld: 2 });
    });

    it("a canonical field holding an object is no deliverable text: checked the same way", async () => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult({ output: { pass: STALE } }) }));
      const leaves = { output: { pass: PASSWORD_WITHHELD_PLACEHOLDER } };
      expect(out.output).toEqual({ ...leaves, text: shown(leaves) });
    });

    it("a value right after an escape inside a leaf is withheld", async () => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult({ data: `a\\n${STALE}` }) }));
      const leaves = { data: `a\\n${PASSWORD_WITHHELD_PLACEHOLDER}` };
      expect(out.output).toEqual({ ...leaves, text: shown(leaves) });
    });

    it.each([
      ["a control character", "\u0001"],
      ["a lone surrogate", "\udc00"],
    ])("a leaf with %s right before the value (written as \\uXXXX in the dump) is withheld", async (_name, ch) => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult({ data: `${ch}${STALE}` }) }));
      const leaves = { data: `${ch}${PASSWORD_WITHHELD_PLACEHOLDER}` };
      expect(out.output).toEqual({ ...leaves, text: shown(leaves) });
      expect(JSON.stringify(out.output)).not.toContain(STALE);
    });

    it("a key that holds the value: the delivered text is checked whole", async () => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult({ [STALE]: 1 }) }));
      expect(textOf(out.output)).toBe(
        `${JSON.stringify({ [PASSWORD_WITHHELD_PLACEHOLDER]: 1 })}\n\n${PASSWORD_WITHHELD_LINE}`,
      );
    });

    it("past the depth bound the subtree is checked as one JSON text and replaced by it", async () => {
      seenEarlier(STALE);
      let deep: unknown = { pass: STALE };
      for (let i = 0; i < 12; i++) deep = { n: deep };
      const out = await applyCompletionLedger(base({ result: okResult({ deep }) }));
      expect(JSON.stringify(out.output)).not.toContain(STALE);
      expect(textOf(out.output).split(PASSWORD_WITHHELD_LINE)).toHaveLength(2);
      expect(textOf(out.output)).toContain(PASSWORD_WITHHELD_PLACEHOLDER);
    });

    it("past the size bound the remaining subtrees are still checked", async () => {
      seenEarlier(STALE);
      const rows = Array.from({ length: 5000 }, (_, i) => ({ i }));
      rows.push({ i: -1, pass: STALE } as { i: number });
      const out = await applyCompletionLedger(base({ result: okResult({ rows }) }));
      expect(JSON.stringify(out.output)).not.toContain(STALE);
      const kept = (out.output as { rows: unknown[] }).rows;
      expect(kept).toHaveLength(5001);
      expect(kept[0]).toEqual({ i: 0 });
      // Past the 2,000-container budget the row with the hit is its checked JSON text.
      const checkedRow = JSON.stringify({ i: -1, pass: PASSWORD_WITHHELD_PLACEHOLDER });
      expect(kept[5000]).toBe(checkedRow);
      expect(textOf(out.output)).toContain(JSON.stringify(checkedRow));
    });

    it("an object that is not plain (a Date) is checked as its JSON text and kept when clean", async () => {
      seenEarlier(STALE);
      const when = new Date(0);
      const out = await applyCompletionLedger(base({ result: okResult({ when, pass: STALE }) }));
      expect((out.output as { when: unknown }).when).toBe(when);
    });

    it("a top-level array (no field for the line) becomes its checked dump with the line", async () => {
      seenEarlier(STALE);
      const rows = [{ pass: STALE }, `x ${STALE}`];
      const out = await applyCompletionLedger(
        base({ result: okResult(rows as unknown as RunnerOutput["output"]) }),
      );
      expect(out.output).toBe(shown([{ pass: PASSWORD_WITHHELD_PLACEHOLDER }, `x ${PASSWORD_WITHHELD_PLACEHOLDER}`]));
    });

    it("a top-level array holding an object keyed by the value: the delivered dump is checked whole", async () => {
      seenEarlier(STALE);
      const rows = [{ [STALE]: 1 }];
      const out = await applyCompletionLedger(
        base({ result: okResult(rows as unknown as RunnerOutput["output"]) }),
      );
      expect(out.output).toBe(shown([{ [PASSWORD_WITHHELD_PLACEHOLDER]: 1 }]));
      expect(out.output as string).not.toContain(STALE);
    });

    it("a proven value: the object is returned as it came, no text added", async () => {
      seenEarlier(STALE);
      provedNow(STALE);
      const output = { data: { pass: STALE } };
      const out = await applyCompletionLedger(base({ result: okResult(output) }));
      expect(out.output).toEqual(output);
      expect(traceNames("t1").find((t) => t.name === "password.checked")?.attrs).toEqual({ checked: 1, withheld: 0 });
    });

    it("no seen value: unchanged and no trace", async () => {
      const output = { data: { pass: STALE } };
      const out = await applyCompletionLedger(base({ result: okResult(output) }));
      expect(out.output).toEqual(output);
      expect(traceNames("t1").some((t) => t.name === "password.checked")).toBe(false);
    });

    it("canonical fields present but empty (the router sends its failure line): leaves checked, no line", async () => {
      seenEarlier(STALE);
      const out = await applyCompletionLedger(base({ result: okResult({ text: "", extra: STALE }) }));
      expect(out.output).toEqual({ text: "", extra: PASSWORD_WITHHELD_PLACEHOLDER });
    });

    it("is idempotent: a second pass over its own output changes nothing", async () => {
      seenEarlier(STALE);
      const first = await applyCompletionLedger(base({ result: okResult({ data: { pass: STALE } }) }));
      const second = await applyCompletionLedger(
        base({ taskId: "t2", runId: "r2", result: okResult(first.output) }),
      );
      expect(textOf(second.output)).toBe(textOf(first.output));
      expect((second.output as { data: unknown }).data).toEqual({ pass: PASSWORD_WITHHELD_PLACEHOLDER });
    });
  });

  it("every text field of the output loses the value, not only the delivered one", async () => {
    seenEarlier(STALE);
    const out = await applyCompletionLedger(
      base({ result: okResult({ finalAnswer: `${BOX}: ${STALE}`, content: `resumen: ${STALE}` }) }),
    );
    expect(JSON.stringify(out.output)).not.toContain(STALE);
    expect(JSON.stringify(out.output).split(PASSWORD_WITHHELD_LINE)).toHaveLength(2);
  });

  it("an object whose text already carries the line and a new unproven value: the line stays once", async () => {
    seenEarlier(STALE);
    const out = await applyCompletionLedger(
      base({ result: okResult({ text: `nueva: ${STALE}\n\n${PASSWORD_WITHHELD_LINE}` }) }),
    );
    expect(textOf(out.output)).toBe(`nueva: ${PASSWORD_WITHHELD_PLACEHOLDER}\n\n${PASSWORD_WITHHELD_LINE}`);
    expect(textOf(out.output).split(PASSWORD_WITHHELD_LINE)).toHaveLength(2);
  });

  it("a plain string that already carries the line and a new unproven value: the line stays once", async () => {
    seenEarlier(STALE);
    const out = await applyCompletionLedger(
      base({ result: okResult(`nueva: ${STALE}\n\n${PASSWORD_WITHHELD_LINE}`) }),
    );
    expect(out.output).toBe(`nueva: ${PASSWORD_WITHHELD_PLACEHOLDER}\n\n${PASSWORD_WITHHELD_LINE}`);
    expect((out.output as string).split(PASSWORD_WITHHELD_LINE)).toHaveLength(2);
  });

  it("is idempotent: a second pass over its own output changes nothing", async () => {
    seenEarlier(STALE);
    const first = await applyCompletionLedger(base({ result: okResult({ text: `${BOX}: ${STALE}` }) }));
    const second = await applyCompletionLedger(
      base({ taskId: "t2", runId: "r2", result: okResult(first.output) }),
    );
    expect(textOf(second.output)).toBe(textOf(first.output));
  });

  it("the run's proven set is freed with its evidence", async () => {
    provedNow(PW);
    expect(provenPasswords("t1").size).toBe(1);
    await applyCompletionLedger(base());
    expect(provenPasswords("t1").size).toBe(0);
  });

  it("an internal failure passes the text through unchanged with one fixed warn line", async () => {
    seenEarlier(STALE);
    mockProven.mockImplementationOnce(() => {
      throw new Error("proof store unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const text = `${BOX}: ${STALE}`;
    const out = await applyCompletionLedger(base({ result: okResult({ text }) }));
    expect(textOf(out.output)).toBe(text);
    const lines = warn.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("password-gate"));
    expect(lines).toEqual(["[v8-4] password-gate task=t1 check failed — text passed through unchanged"]);
  });
});

// A durable store keeps only the placeholder (store-withhold.ts), so a reply
// built from stored text can repeat it with no value this check withholds:
// the line goes with every delivered placeholder, once.
describe("applyCompletionLedger — a delivered placeholder always comes with the line", () => {
  const P = PASSWORD_WITHHELD_PLACEHOLDER;
  const L = PASSWORD_WITHHELD_LINE;
  const BOX = "box@example.test";
  const lines = (s: string) => s.split(L).length - 1;
  const textOf = (o: RunnerOutput["output"]) =>
    typeof o === "string" ? o : (o as { text: string }).text;

  beforeEach(() => {
    _resetMailboxPasswords();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a plain string holding the placeholder gets the line once; no log line and no trace", async () => {
    const log = vi.mocked(console.log);
    const out = await applyCompletionLedger(base({ result: okResult(`${BOX}: ${P}`) }));
    expect(out.output).toBe(`${BOX}: ${P}\n\n${L}`);
    expect(lines(out.output as string)).toBe(1);
    expect(traceNames("t1").some((t) => t.name === "password.checked")).toBe(false);
    expect(log.mock.calls.map((c) => c.join(" ")).filter((l) => l.includes("password-gate"))).toEqual([]);
  });

  it("an object's delivered field gets the line once; the other fields are untouched", async () => {
    const out = await applyCompletionLedger(
      base({ result: okResult({ finalAnswer: `${BOX}: ${P}`, content: "resumen" }) }),
    );
    expect(out.output).toEqual({
      finalAnswer: `${BOX}: ${P}\n\n${L}`,
      content: "resumen",
      numbers_audit: expect.anything(),
    });
  });

  it("a JSON-encoded carrier stays valid JSON with the line inside its text field", async () => {
    const out = await applyCompletionLedger(
      base({ result: okResult(JSON.stringify({ text: `clave:\n${P}` })) }),
    );
    expect(JSON.parse(out.output as string)).toEqual({ text: `clave:\n${P}\n\n${L}` });
    expect(lines(out.output as string)).toBe(1);
  });

  it("an object with no deliverable text: text = its dump + the line", async () => {
    const output = { data: { pass: P } };
    const out = await applyCompletionLedger(base({ result: okResult(output) }));
    expect(out.output).toEqual({ ...output, text: `${JSON.stringify(output)}\n\n${L}` });
    expect(lines(textOf(out.output))).toBe(1);
  });

  it("a top-level array becomes its dump + the line", async () => {
    const rows = [`x ${P}`];
    const out = await applyCompletionLedger(
      base({ result: okResult(rows as unknown as RunnerOutput["output"]) }),
    );
    expect(out.output).toBe(`${JSON.stringify(rows)}\n\n${L}`);
  });

  it("a text that already carries the line is byte-identical (the line stays once)", async () => {
    const text = `${BOX}: ${P}\n\n${L}`;
    const asString = await applyCompletionLedger(base({ result: okResult(text) }));
    expect(asString.output).toBe(text);
    const asObject = await applyCompletionLedger(
      base({ taskId: "t2", runId: "r2", result: okResult({ text }) }),
    );
    expect(textOf(asObject.output)).toBe(text);
  });

  it("a text that carries the line in the middle is left as it is: present anywhere counts", async () => {
    const text = `${BOX}: ${P}\n\n${L}\n\nOtro párrafo.`;
    const asString = await applyCompletionLedger(base({ result: okResult(text) }));
    expect(asString.output).toBe(text);
    const asObject = await applyCompletionLedger(
      base({ taskId: "t2", runId: "r2", result: okResult({ text }) }),
    );
    expect(textOf(asObject.output)).toBe(text);
  });

  it("a placeholder only in a field that is not delivered: no line", async () => {
    const output = { finalAnswer: "Listo.", content: `resumen ${P}` };
    const out = await applyCompletionLedger(base({ result: okResult(output) }));
    expect(out.output).toEqual({ ...output, numbers_audit: expect.anything() });
  });

  it.each<[string, RunnerOutput["output"]]>([
    ["a plain string", `${BOX}: Listo.`],
    ["a JSON carrier", JSON.stringify({ text: `${BOX}: Listo.` })],
    ["an object with no deliverable text", { data: { box: BOX } }],
  ])("%s with no placeholder is passed on unchanged", async (_name, output) => {
    const out = await applyCompletionLedger(base({ result: okResult(output) }));
    expect(out.output).toBe(output);
  });

  it("an object with no placeholder: its text is unchanged (only the numbers audit is added, as before)", async () => {
    const output = { text: `${BOX}: Listo.` };
    const out = await applyCompletionLedger(base({ result: okResult(output) }));
    expect(out.output).toEqual({ ...output, numbers_audit: expect.anything() });
  });

  it("the user typing the placeholder string: a reply that repeats it gets the line", async () => {
    recordUserPasswordProof("t1", `¿qué significa ${P}?`);
    const out = await applyCompletionLedger(base({ result: okResult(`Significa ${P}.`) }));
    expect(out.output).toBe(`Significa ${P}.\n\n${L}`);
  });
});
