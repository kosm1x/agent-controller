/**
 * Usability Phase 2 — read-back gates: declared by write tools, run by the
 * harness at completion, enforced for write classes even under `shadow`.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { declareGates, listGates } from "./gates.js";
import { evaluateLedger } from "./gate-check.js";
import { applyCompletionLedger } from "./consumer.js";
import type { RunnerOutput } from "../../runners/types.js";
import {
  _resetReadbacks,
  declareReadbackGate,
  formatNoQuedo,
  formatVerificado,
  isReadbackRow,
  isWithdrawnReadback,
  parseReadback,
  readbackGateId,
  registerReadback,
  runReadback,
  settleReadbacks,
  sha8,
  withdrawReadbackGate,
} from "./readback.js";
import {
  pinConfirmedFigures,
  bindTaskConfirmedFigures,
  _resetThreadPins,
} from "../../messaging/thread-pins.js";

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  initDatabase(":memory:");
  _resetReadbacks();
  saved.mode = process.env.TASK_GATES_MODE;
  delete process.env.TASK_GATES_MODE;
});
afterEach(() => {
  closeDatabase();
  _resetReadbacks();
  if (saved.mode === undefined) delete process.env.TASK_GATES_MODE;
  else process.env.TASK_GATES_MODE = saved.mode;
});

const okResult = (text: string): RunnerOutput => ({
  success: true,
  status: "DONE",
  output: { text },
  durationMs: 1,
});

describe("declareReadbackGate", () => {
  it("stores a harness-owned manual row keyed by ARTIFACT with the readback payload", () => {
    registerReadback("jarvis_file_write", async () => ({
      ok: true,
      evidence: "x",
    }));
    expect(
      declareReadbackGate(
        "t1",
        "jarvis_file_write",
        "kb:a.md",
        "KB a.md escrito",
        { path: "a.md", sha8: "abc" },
      ),
    ).toBe(true);
    expect(
      declareReadbackGate(
        "t1",
        "jarvis_file_write",
        "kb:b.md",
        "KB b.md escrito",
        { path: "b.md", sha8: "def" },
      ),
    ).toBe(true);
    const rows = listGates("t1");
    expect(rows.map((r) => r.gate_id).sort()).toEqual(
      [readbackGateId("kb:a.md"), readbackGateId("kb:b.md")].sort(),
    );
    const a = rows.find((r) => r.gate_id === readbackGateId("kb:a.md"))!;
    expect(a.check_kind).toBe("manual");
    expect(a.source).toBe("harness");
    expect(isReadbackRow(a)).toBe(true);
    expect(parseReadback(a)).toEqual({
      tool: "jarvis_file_write",
      data: { path: "a.md", sha8: "abc" },
    });
  });

  it("R1 audit C1: a second write to the SAME artifact supersedes the first gate — one proof, the final state", () => {
    registerReadback("jarvis_file_write", async () => ({
      ok: true,
      evidence: "x",
    }));
    registerReadback("jarvis_file_update", async () => ({
      ok: true,
      evidence: "x",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:x.md",
      "KB x.md escrito",
      { path: "x.md", sha8: "first" },
    );
    // simulate an evaluation having run on the first gate
    getDatabase()
      .prepare(
        "UPDATE task_gates SET state='failed', evidence='old' WHERE task_id='t1'",
      )
      .run();
    declareReadbackGate(
      "t1",
      "jarvis_file_update",
      "kb:x.md",
      "KB x.md actualizado",
      { path: "x.md", must_contain: "sección 2" },
    );
    const rows = listGates("t1");
    expect(rows).toHaveLength(1);
    expect(rows[0].state).toBe("pending");
    expect(rows[0].evidence).toBeNull();
    expect(rows[0].criterion).toBe("KB x.md actualizado");
    expect(parseReadback(rows[0])).toEqual({
      tool: "jarvis_file_update",
      data: { path: "x.md", must_contain: "sección 2" },
    });
  });

  it("never re-points a row the harness did not author, even with the same id", () => {
    registerReadback("jarvis_file_write", async () => ({
      ok: true,
      evidence: "x",
    }));
    const id = readbackGateId("kb:a.md");
    // The RB- namespace is reserved at the declare door (R2 audit W5), so a
    // non-harness row with this id can only exist by direct DB write — seed it.
    getDatabase()
      .prepare(
        `INSERT INTO task_gates (task_id, gate_id, criterion, check_kind, check_cmd, source) VALUES ('t1', ?, 'operator gate', 'shell', 'true', 'submission')`,
      )
      .run(id);
    expect(
      declareReadbackGate("t1", "jarvis_file_write", "kb:a.md", "KB", {
        path: "a.md",
      }),
    ).toBe(false);
    expect(listGates("t1")[0]).toMatchObject({
      source: "submission",
      criterion: "operator gate",
    });
  });

  it("R1 audit C1: a same-task delete withdraws the gate (harness-abandoned, rendered silently)", () => {
    registerReadback("schedule_task", async () => ({
      ok: true,
      evidence: "x",
    }));
    declareReadbackGate(
      "t1",
      "schedule_task",
      "schedule:abc",
      "Schedule creado",
      { schedule_id: "abc" },
    );
    expect(
      withdrawReadbackGate(
        "t1",
        "schedule_task",
        "schedule:abc",
        "deleted in the same task",
      ),
    ).toBe(true);
    const row = listGates("t1")[0];
    expect(row.state).toBe("abandoned");
    expect(isWithdrawnReadback(row)).toBe(true);
    expect(formatNoQuedo([row])).toBe("");
    expect(formatVerificado([row])).toBe("");
    expect(
      withdrawReadbackGate("t1", "schedule_task", "schedule:nope", "x"),
    ).toBe(false);
  });

  it("is a no-op without a task id or without a verifier for the tool", () => {
    expect(
      declareReadbackGate(null, "jarvis_file_write", "kb:c", "c", {}),
    ).toBe(false);
    expect(
      declareReadbackGate("t1", "tool_without_verifier", "kb:c", "c", {}),
    ).toBe(false);
    expect(listGates("t1")).toHaveLength(0);
  });

  it("R1 audit W1: a readback payload from a NON-harness source keeps NO check text", () => {
    declareGates(
      "t2",
      [
        {
          criterion: "c",
          kind: "manual",
          check: 'readback:{"tool":"gsheets_write","data":{}}',
        },
      ],
      "submission",
    );
    expect(listGates("t2")[0].check_cmd).toBeNull();
    declareGates(
      "t3",
      [{ criterion: "c", kind: "manual", check: "rm -rf /" }],
      "submission",
    );
    expect(listGates("t3")[0].check_cmd).toBeNull();
  });
});

describe("runReadback", () => {
  it("dispatches to the registered verifier and caps evidence at 400 chars", async () => {
    registerReadback("gsheets_write", async (d) => ({
      ok: true,
      evidence: "x".repeat(1000) + String(d.range),
    }));
    declareReadbackGate("t1", "gsheets_write", "sheet:s|Hoja", "Sheet", {
      range: "A1",
    });
    const v = await runReadback(listGates("t1")[0]);
    expect(v.ok).toBe(true);
    expect(v.evidence.length).toBe(400);
  });

  it("R1 audit W4: an unknown verifier, a throw and a timeout all FAIL with a phone-ready Spanish reason — never raw API text", async () => {
    registerReadback("slow", () => new Promise(() => {}));
    registerReadback("boom", async () => {
      throw new Error(
        'Google API 403: {"error":{"code":403,"message":"The caller does not have permission"}}',
      );
    });
    declareReadbackGate("t1", "slow", "a:1", "c", {});
    declareReadbackGate("t1", "boom", "a:2", "c", {});
    const rows = listGates("t1");
    const slow = rows.find((r) => parseReadback(r)?.tool === "slow")!;
    const boom = rows.find((r) => parseReadback(r)?.tool === "boom")!;
    expect((await runReadback(slow, 20)).evidence).toContain("sin respuesta");
    const b = await runReadback(boom);
    expect(b.ok).toBe(false);
    expect(b.evidence).toBe("no pude releerlo (permiso denegado HTTP 403)");
    expect(b.evidence).not.toContain("Google API");
    expect(
      await runReadback({ check_cmd: 'readback:{"tool":"gone","data":{}}' }),
    ).toMatchObject({ ok: false });
    expect(await runReadback({ check_cmd: "readback:not-json" })).toMatchObject(
      { ok: false },
    );
  });
});

describe("evaluateLedger runs read-back rows", () => {
  it("met with evidence on ok, failed with evidence on mismatch", async () => {
    registerReadback("jarvis_file_write", async (d) =>
      d.path === "ok.md"
        ? { ok: true, evidence: "KB ok.md (sha 1234)" }
        : { ok: false, evidence: "KB bad.md: no existe" },
    );
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:ok.md",
      "KB ok.md escrito",
      { path: "ok.md" },
    );
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:bad.md",
      "KB bad.md escrito",
      { path: "bad.md" },
    );
    const res = await evaluateLedger({
      taskId: "t1",
      outputText: "Listo.",
      shellGatesRunnable: false,
    });
    expect(res.ran).toBe(2);
    const rows = listGates("t1").sort((a, b) =>
      a.criterion.localeCompare(b.criterion),
    );
    expect(rows.map((r) => [r.state, r.evidence])).toEqual([
      ["failed", "KB bad.md: no existe"],
      ["met", "KB ok.md (sha 1234)"],
    ]);
    expect(formatNoQuedo(rows)).toBe(
      "⚠️ No quedó: KB bad.md escrito — KB bad.md: no existe",
    );
    expect(formatVerificado(rows)).toBe("✔ Verificado: KB ok.md (sha 1234)");
  });
});

describe("evaluateLedger — R1 audit C2: a model ABANDON line cannot void a read-back", () => {
  it("ABANDON: RB-… in the report is ignored; the verifier still runs and fails the gate", async () => {
    registerReadback("jarvis_file_write", async () => ({
      ok: false,
      evidence: "KB ghost.md: no existe tras la escritura",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:ghost.md",
      "KB ghost.md escrito",
      { path: "ghost.md" },
    );
    const id = readbackGateId("kb:ghost.md");
    await evaluateLedger({
      taskId: "t1",
      outputText: `Listo, ya actualicé el KB.\nABANDON: ${id} no pude escribirlo`,
      shellGatesRunnable: false,
    });
    const row = listGates("t1")[0];
    expect(row.state).toBe("failed");
    expect(row.abandon_reason).toBeNull();
  });
});

describe("applyCompletionLedger — write-class enforce under shadow", () => {
  it("a failed read-back demotes completed → completed_with_concerns and appends «No quedó» even in shadow mode", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    registerReadback("gsheets_write", async () => ({
      ok: false,
      evidence: "Sheet A1:C3: col 2 dice «12», escribí «16»",
    }));
    declareReadbackGate(
      "t1",
      "gsheets_write",
      "sheet:s|Hoja",
      "Sheet A1:C3 contiene las filas escritas",
      { range: "A1:C3" },
    );
    const out = await applyCompletionLedger({
      taskId: "t1",
      runId: "r1",
      agentType: "fast",
      tags: [],
      taskDescription: "x",
      result: okResult("Listo. Sheet actualizado con el modelo confirmado."),
      taskStatus: "completed",
    });
    expect(out.taskStatus).toBe("completed_with_concerns");
    const text = (out.output as { text: string }).text;
    expect(text).toContain(
      "⚠️ No quedó: Sheet A1:C3 contiene las filas escritas — Sheet A1:C3: col 2 dice «12», escribí «16»",
    );
    const trace = getDatabase()
      .prepare(
        "SELECT name, attrs FROM task_trace_events WHERE task_id='t1' AND name='gates.readback'",
      )
      .get() as { attrs: string };
    expect(JSON.parse(trace.attrs)).toMatchObject({
      total: 1,
      failed: 1,
      demoted: true,
    });
  });

  it("a met read-back keeps the status and appends one «Verificado» line", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    registerReadback("jarvis_file_write", async () => ({
      ok: true,
      evidence: "KB x.md (sha 9f3a)",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:x.md",
      "KB x.md escrito",
      { path: "x.md", sha8: "9f3a" },
    );
    const out = await applyCompletionLedger({
      taskId: "t1",
      runId: "r1",
      agentType: "fast",
      tags: [],
      taskDescription: "x",
      result: okResult("KB actualizado."),
      taskStatus: "completed",
    });
    expect(out.taskStatus).toBe("completed");
    expect((out.output as { text: string }).text).toBe(
      "KB actualizado.\n\n✔ Verificado: KB x.md (sha 9f3a)",
    );
  });

  it("R1 audit C3: under `enforce` the Spanish lines still render and no ledger block mentions the read-back", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    registerReadback("jarvis_file_write", async () => ({
      ok: false,
      evidence: "KB ghost.md: no existe tras la escritura",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:ghost.md",
      "KB ghost.md escrito y legible",
      { path: "ghost.md" },
    );
    const out = await applyCompletionLedger({
      taskId: "t1",
      runId: "r1",
      agentType: "fast",
      tags: [],
      taskDescription: "x",
      result: okResult("Listo, ya actualicé el KB."),
      taskStatus: "completed",
    });
    expect(out.taskStatus).toBe("completed_with_concerns");
    const text = (out.output as { text: string }).text;
    expect(text).toContain(
      "⚠️ No quedó: KB ghost.md escrito y legible — KB ghost.md: no existe tras la escritura",
    );
    expect(text).not.toContain("Revisión automática");
    expect(text).not.toContain("Falló la comprobación");
  });

  it("R2 audit C1: under `enforce`, one failed read-back + one met shell gate → no contradictory headline, JSON populations agree", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    registerReadback("jarvis_file_update", async () => ({
      ok: false,
      evidence: "KB x.md: el texto agregado no aparece",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_update",
      "kb:x.md",
      "KB x.md actualizado y legible",
      { path: "x.md" },
    );
    declareGates(
      "t1",
      [{ id: "G1", criterion: "tests green", check: "true" }],
      "submission",
    );
    const out = await applyCompletionLedger({
      taskId: "t1",
      runId: "r1",
      agentType: "fast",
      tags: [],
      taskDescription: "x",
      result: okResult("Listo."),
      taskStatus: "completed",
    });
    const text = (out.output as { text: string }).text;
    expect(out.taskStatus).toBe("completed_with_concerns");
    expect(text).toContain("⚠️ No quedó: KB x.md actualizado y legible");
    // The block counts the populations apart and states the ONE ledger
    // verdict (task 60c6bf31): `failed`, the same as «No quedó» and the trace…
    expect(text).toContain(
      "📋 Revisión automática, puntos cumplidos: 1 de 1. Cambios confirmados al releerlos: 0 de 1. Resultado: no pasó la revisión.",
    );
    // …and the stored JSON carries that verdict, counts per population.
    const gates = (out.output as { gates: Record<string, unknown> }).gates;
    expect(gates).toMatchObject({
      total: 1,
      met: 1,
      failed: 0,
      verdict: "failed",
      readback: { total: 1, failed: 1 },
    });
  });

  it("R2 audit W6: a read-back the ledger could not run renders as «Sin releer», never silently", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    registerReadback("jarvis_file_write", async () => ({
      ok: true,
      evidence: "unreachable",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:x.md",
      "KB x.md escrito",
      { path: "x.md" },
    );
    // A read-back never run stays `pending`.
    const { formatSinReleer } = await import("./readback.js");
    expect(formatSinReleer(listGates("t1"))).toBe(
      "⏳ Sin releer (no alcancé a verificar): KB x.md escrito",
    );
    // Through the consumer: the read-back is tried first and its verifier
    // throws; a slow shell gate then burns the whole ledger budget — the
    // line must still reach the deliverable (R3 audit W2).
    registerReadback("jarvis_file_write", async () => {
      throw new Error("unreachable");
    });
    getDatabase().prepare("DELETE FROM task_gates WHERE task_id='t1'").run();
    declareGates(
      "t1",
      [{ id: "G1", criterion: "slow", check: "sleep 0.3" }],
      "submission",
    );
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:x.md",
      "KB x.md escrito",
      { path: "x.md" },
    );
    process.env.TASK_GATES_LEDGER_BUDGET_MS = "50";
    try {
      const out = await applyCompletionLedger({
        taskId: "t1",
        runId: "r1",
        agentType: "fast",
        tags: [],
        taskDescription: "x",
        result: okResult("Listo."),
        taskStatus: "completed",
      });
      const text = (out.output as { text: string }).text;
      expect(text).toContain(
        "⏳ Sin releer (no alcancé a verificar): KB x.md escrito",
      );
      expect(text).not.toContain("✔ Verificado");
    } finally {
      delete process.env.TASK_GATES_LEDGER_BUDGET_MS;
    }
  });

  it("R2 audit W5: a submission/plan gate cannot claim the RB- namespace", () => {
    expect(() =>
      declareGates(
        "t1",
        [{ id: "RB-deadbeef", criterion: "x", check: "true" }],
        "submission",
      ),
    ).toThrow(/reserved/);
    expect(() =>
      declareGates(
        "t1",
        [{ id: "RB-deadbeef", criterion: "x", check: "true" }],
        "plan",
      ),
    ).toThrow(/reserved/);
  });

  it("R1 audit W14: a run with an EMPTY deliverable still carries the «No quedó» line", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    registerReadback("jarvis_file_write", async () => ({
      ok: false,
      evidence: "KB ghost.md: no existe tras la escritura",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:ghost.md",
      "KB ghost.md escrito",
      { path: "ghost.md" },
    );
    const out = await applyCompletionLedger({
      taskId: "t1",
      runId: "r1",
      agentType: "fast",
      tags: [],
      taskDescription: "x",
      result: {
        success: true,
        status: "DONE",
        output: { text: "" },
        durationMs: 1,
      },
      taskStatus: "completed",
    });
    expect((out.output as { text: string }).text).toContain("⚠️ No quedó");
  });

  it("mode off: read-backs are not run (nothing appended, status untouched)", async () => {
    process.env.TASK_GATES_MODE = "off";
    registerReadback("jarvis_file_write", async () => ({
      ok: false,
      evidence: "nope",
    }));
    declareReadbackGate(
      "t1",
      "jarvis_file_write",
      "kb:x.md",
      "KB x.md escrito",
      { path: "x.md" },
    );
    const out = await applyCompletionLedger({
      taskId: "t1",
      runId: "r1",
      agentType: "fast",
      tags: [],
      taskDescription: "x",
      result: okResult("KB actualizado."),
      taskStatus: "completed",
    });
    expect(out.taskStatus).toBe("completed");
    expect((out.output as { text: string }).text).toBe("KB actualizado.");
  });
});

describe("reverifyChildLedger — R3 audit W3", () => {
  it("a failed read-back on a child does not fail the parent's verdict (other gates decide); read-backs are not re-run", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    let calls = 0;
    registerReadback("jarvis_file_write", async () => {
      calls++;
      return { ok: false, evidence: "KB x.md: no existe tras la escritura" };
    });
    declareReadbackGate(
      "child",
      "jarvis_file_write",
      "kb:x.md",
      "KB x.md escrito",
      { path: "x.md" },
    );
    declareGates(
      "child",
      [{ id: "G1", criterion: "ok", check: "true" }],
      "plan",
    );
    const { reverifyChildLedger } = await import("./consumer.js");
    const v = await reverifyChildLedger("parent", "child", { text: "done" });
    expect(v?.verdict).toBe("met");
    expect(v?.total).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(1);
  });
});

describe("settleReadbacks", () => {
  const declare = (tool: string, key = tool) =>
    declareReadbackGate("t1", tool, key, `wrote ${key}`, { key });
  const byCriterion = () =>
    Object.fromEntries(listGates("t1").map((r) => [r.criterion, r]));

  it("ends every open row met, failed or closed with the cause; settled rows and other gates untouched", async () => {
    registerReadback("ok", async () => ({ ok: true, evidence: "seen" }));
    registerReadback("bad", async () => ({ ok: false, evidence: "absent" }));
    registerReadback("boom", async () => {
      throw new Error("down");
    });
    registerReadback("mute", async () => ({ ok: true, evidence: " " }));
    registerReadback("gone", async () => ({ ok: true, evidence: "x" }));
    for (const t of ["ok", "bad", "boom", "mute", "gone"]) declare(t);
    declare("ok", "retry");
    declare("ok", "deleted");
    withdrawReadbackGate("t1", "ok", "deleted", "deleted in the same task");
    declareGates("t1", [{ id: "G1", criterion: "plain" }], "submission");
    declareGates(
      "t1",
      [{ id: "RB-x", criterion: "garbled", kind: "manual", check: "readback:no" }],
      "harness",
    );
    const db = getDatabase();
    db.prepare(
      "UPDATE task_gates SET state='failed', evidence='old' WHERE criterion='wrote retry'",
    ).run();
    db.prepare(
      `UPDATE task_gates SET check_cmd='readback:{"tool":"nobody","data":{}}' WHERE criterion='wrote gone'`,
    ).run();

    expect(await settleReadbacks("t1")).toEqual({
      met: 2,
      failed: 1,
      notReread: 4,
    });
    const rows = byCriterion();
    expect(rows["wrote ok"]).toMatchObject({ state: "met", evidence: "seen" });
    expect(rows["wrote retry"]).toMatchObject({ state: "met", evidence: "seen" });
    expect(rows["wrote bad"]).toMatchObject({ state: "failed", evidence: "absent" });
    for (const [criterion, cause] of [
      ["wrote boom", "error"],
      ["wrote mute", "no evidence"],
      ["wrote gone", "no verifier"],
      ["garbled", "unreadable"],
    ]) {
      expect(rows[criterion!]).toMatchObject({
        state: "abandoned",
        abandon_reason: `not re-read: ${cause}`,
      });
      expect(isWithdrawnReadback(rows[criterion!]!)).toBe(false);
    }
    expect(isWithdrawnReadback(rows["wrote deleted"]!)).toBe(true);
    expect(rows["plain"]!.state).toBe("pending");
  });

  it("a verifier that never answers is closed as a time limit, not as a failed write", async () => {
    registerReadback("slow", () => new Promise(() => {}));
    declare("slow");
    expect(await settleReadbacks("t1", 20)).toEqual({
      met: 0,
      failed: 0,
      notReread: 1,
    });
    expect(listGates("t1")[0]).toMatchObject({
      state: "abandoned",
      abandon_reason: "not re-read: timeout",
    });
  });

  it("once the budget is spent no further row is started; it is closed with the budget cause", async () => {
    let clock = 0;
    const started: unknown[] = [];
    registerReadback("w", async (d) => {
      started.push(d.key);
      clock += 1000;
      return { ok: true, evidence: "seen" };
    });
    declare("w", "first");
    declare("w", "second");
    expect(await settleReadbacks("t1", 1000, () => clock)).toEqual({
      met: 1,
      failed: 0,
      notReread: 1,
    });
    expect(started).toHaveLength(1);
    expect(
      listGates("t1")
        .map((r) => `${r.state} ${r.abandon_reason}`)
        .sort(),
    ).toEqual(["abandoned not re-read: budget", "met null"]);
  });

  it("does not throw when the store itself refuses", async () => {
    registerReadback("w", async () => ({ ok: true, evidence: "seen" }));
    declare("w");
    getDatabase().exec("DROP TABLE task_gates");
    expect(await settleReadbacks("t1")).toEqual({
      met: 0,
      failed: 0,
      notReread: 0,
    });
  });
});

describe("sha8", () => {
  it("is stable and 8 hex chars", () => {
    expect(sha8("hola")).toMatch(/^[0-9a-f]{8}$/);
    expect(sha8("hola")).toBe(sha8("hola"));
    expect(sha8("hola")).not.toBe(sha8("hola "));
  });
});

describe("formatVerificado / formatNoQuedo caps", () => {
  it("shows at most 3 evidences and counts the rest (both lines — R1 audit W5)", () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({
      task_id: "t",
      gate_id: `R-${i + 1}`,
      criterion: `c${i}`,
      check_kind: "manual" as const,
      check_cmd: 'readback:{"tool":"x","data":{}}',
      expect: null,
      state: "met" as const,
      evidence: `e${i}`,
      abandon_reason: null,
      source: "harness" as const,
      frozen_at: null,
      checked_at: null,
      created_at: "",
    }));
    expect(formatVerificado(rows)).toBe("✔ Verificado: e0 · e1 · e2 · y 4 más");
    const failed = rows.map((r) => ({ ...r, state: "failed" as const }));
    const nq = formatNoQuedo(failed);
    expect(nq.split("\n")).toHaveLength(3);
    expect(nq.endsWith(" · y 4 más")).toBe(true);
  });
});

describe("Phase 2.3 — confirmed figures ride the read-back payload", () => {
  it("declareReadbackGate embeds __confirmed from the task's thread binding", () => {
    registerReadback("gsheets_write", async () => ({
      ok: true,
      evidence: "x",
    }));
    _resetThreadPins();
    pinConfirmedFigures("th-23", "Confirmo", "Margen bruto: 34%");
    bindTaskConfirmedFigures("t-conf", "th-23");
    expect(
      declareReadbackGate("t-conf", "gsheets_write", "sheet:S1!A1", "crit", {
        spreadsheet_id: "S1",
        range: "A1",
      }),
    ).toBe(true);
    const row = getDatabase()
      .prepare("SELECT check_cmd FROM task_gates WHERE task_id = 't-conf'")
      .get() as { check_cmd: string };
    const payload = parseReadback(row);
    expect(payload).not.toBeNull();
    const confirmed = payload!.data.__confirmed as Array<{ raw: string }>;
    expect(confirmed[0].raw).toBe("34%");
    _resetThreadPins();
  });

  it("a task with no confirmed binding gets an untouched payload", () => {
    registerReadback("gsheets_write", async () => ({
      ok: true,
      evidence: "x",
    }));
    _resetThreadPins();
    declareReadbackGate("t-plain", "gsheets_write", "sheet:S2!A1", "crit", {
      spreadsheet_id: "S2",
      range: "A1",
    });
    const row = getDatabase()
      .prepare("SELECT check_cmd FROM task_gates WHERE task_id = 't-plain'")
      .get() as { check_cmd: string };
    const payload = parseReadback(row);
    expect(payload!.data.__confirmed).toBeUndefined();
  });
});

describe("Phase 2.3 — declare→verifier wiring (S3)", () => {
  it("runReadback hands the verifier the __confirmed the declare embedded", async () => {
    let seen: Record<string, unknown> | null = null;
    registerReadback("gsheets_write", async (data) => {
      seen = data;
      return { ok: true, evidence: "x" };
    });
    _resetThreadPins();
    pinConfirmedFigures("th-s3", "Confirmo", "Margen bruto: 34%");
    bindTaskConfirmedFigures("t-s3", "th-s3");
    declareReadbackGate("t-s3", "gsheets_write", "sheet:S9!A1", "crit", {
      spreadsheet_id: "S9",
      range: "A1",
    });
    const row = getDatabase()
      .prepare(
        "SELECT check_kind, check_cmd FROM task_gates WHERE task_id = 't-s3'",
      )
      .get() as { check_kind: string; check_cmd: string };
    const verdict = await runReadback(row as never);
    expect(verdict?.ok).toBe(true);
    expect(seen).not.toBeNull();
    const confirmed = (seen as unknown as Record<string, unknown>)
      .__confirmed as Array<{ raw: string }>;
    expect(confirmed[0].raw).toBe("34%");
    _resetThreadPins();
  });

  it("an oversize payload sheds __confirmed but keeps the read-back data", () => {
    registerReadback("gsheets_write", async () => ({
      ok: true,
      evidence: "x",
    }));
    _resetThreadPins();
    pinConfirmedFigures("th-big", "Confirmo", "Margen bruto: 34%");
    bindTaskConfirmedFigures("t-big", "th-big");
    declareReadbackGate("t-big", "gsheets_write", "sheet:SB!A1", "crit", {
      spreadsheet_id: "SB",
      range: "A1",
      first_row: ["x".repeat(1900)],
    });
    const row = getDatabase()
      .prepare("SELECT check_cmd FROM task_gates WHERE task_id = 't-big'")
      .get() as { check_cmd: string };
    const payload = parseReadback(row);
    expect(payload!.data.__confirmed).toBeUndefined();
    expect(payload!.data.spreadsheet_id).toBe("SB");
    _resetThreadPins();
  });
});
