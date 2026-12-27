/** The six numbers of `gates.evaluated` that name the kind of an open check. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { applyCompletionLedger, openGateKinds } from "./consumer.js";
import {
  declareGates,
  isGradeRow,
  listGates,
  type GateRow,
  type GateState,
} from "./gates.js";
import {
  _resetReadbacks,
  declareReadbackGate,
  isReadbackRow,
  registerReadback,
} from "./readback.js";

beforeEach(() => {
  initDatabase(":memory:");
});
afterEach(() => {
  vi.unstubAllEnvs();
  _resetReadbacks();
  closeDatabase();
});

it("the emitted check record carries the six numbers", async () => {
  vi.stubEnv("TASK_GATES_MODE", "shadow");
  vi.stubEnv("TASK_GATES_GRADER", undefined);
  registerReadback("fake_write", async () => ({ ok: false, evidence: "not there" }));
  declareReadbackGate("t1", "fake_write", "kb:x.md", "x.md written", { path: "x.md" });
  declareGates("t1", [{ criterion: "looks right" }, { criterion: "reads well" }], "plan");
  await applyCompletionLedger({
    taskId: "t1",
    runId: "r1",
    agentType: "fast",
    tags: [],
    taskDescription: "do the thing",
    result: { success: true, status: "DONE", output: { text: "Done." }, durationMs: 1 },
    taskStatus: "completed",
  });
  const rows = getDatabase()
    .prepare("SELECT attrs FROM task_trace_events WHERE task_id = 't1' AND name = 'gates.evaluated'")
    .all() as Array<{ attrs: string }>;
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0].attrs)).toMatchObject({
    failed: 1,
    pending: 2,
    failed_readback: 1,
    failed_grade: 0,
    failed_other: 0,
    pending_readback: 0,
    pending_grade: 0,
    pending_other: 2,
  });
});

it("counts failed and pending rows by kind, and no row of another state", () => {
  registerReadback("fake_write", async () => ({ ok: true, evidence: "seen" }));
  declareReadbackGate("t1", "fake_write", "kb:x.md", "x.md written", { path: "x.md" });
  const readback = listGates("t1")[0];
  const other: GateRow = {
    ...readback,
    gate_id: "G1",
    check_kind: "shell",
    check_cmd: "true",
    source: "plan",
  };
  const grade: GateRow = {
    ...readback,
    gate_id: "GR-1",
    check_kind: "manual",
    check_cmd: "grade:g1",
    source: "harness",
  };
  expect([readback, grade, other].map((r) => [isReadbackRow(r), isGradeRow(r)])).toEqual([
    [true, false],
    [false, true],
    [false, false],
  ]);

  const rows = (row: GateRow, state: GateState, n: number): GateRow[] =>
    Array.from({ length: n }, () => ({ ...row, state }));
  expect(
    openGateKinds([
      ...rows(readback, "failed", 1),
      ...rows(grade, "failed", 2),
      ...rows(other, "failed", 3),
      ...rows(readback, "pending", 4),
      ...rows(grade, "pending", 5),
      ...rows(other, "pending", 6),
      ...[readback, grade, other].flatMap((r) => [...rows(r, "met", 1), ...rows(r, "abandoned", 1)]),
    ]),
  ).toEqual({
    failed_readback: 1,
    failed_grade: 2,
    failed_other: 3,
    pending_readback: 4,
    pending_grade: 5,
    pending_other: 6,
  });
});
