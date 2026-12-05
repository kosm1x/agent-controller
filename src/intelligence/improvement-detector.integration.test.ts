/**
 * detectImprovements' task, read-back and repetition queries and its scan
 * record on the real schema. The sibling test stubs the database by SQL
 * text, so a wrong column or window there passes.
 * The journal read is a child process: here it is a stub that never spawns
 * and rejects like an unavailable journal, so only the database-derived
 * candidates are produced. One case reads the routine's source text to hold
 * the detector's title constants against the routine's title line.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const journal = vi.hoisted(() => ({
  calls: [] as unknown[][],
  stdinEnd: vi.fn(),
}));

// The module promisifies execFile; util.promisify takes the custom form. The
// plain form throws so a call that bypasses promisify can never spawn.
vi.mock("child_process", () => {
  const execFile = () => {
    throw new Error("execFile must not be called directly in tests");
  };
  Object.defineProperty(execFile, Symbol.for("nodejs.util.promisify.custom"), {
    value: (...args: unknown[]) => {
      journal.calls.push(args);
      return Object.assign(
        Promise.reject(new Error("journal unavailable in tests")),
        { child: { stdin: { end: journal.stdinEnd } } },
      );
    },
  });
  return { execFile };
});

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { _resetReadbacks, registerReadback } from "../lib/v8-4/readback.js";
import {
  RECENTLY_TRIED_SQL,
  ROUTINE_TITLE_ACTION_CHARS,
  ROUTINE_TITLE_PREFIX,
  detectImprovements,
  formatCandidates,
  type ImprovementCandidate,
} from "./improvement-detector.js";

const TOOL = "synthetic_write";

/** The title the routine gives a task whose top candidate has this action. */
const routineTitle = (action: string) =>
  ROUTINE_TITLE_PREFIX + action.slice(0, ROUTINE_TITLE_ACTION_CHARS);

const gateCmd = (tool: string) =>
  `readback:${JSON.stringify({ tool, data: {} })}`;

/** A read-back gate row (TOOL unless checkCmd says otherwise), aged by the database clock. */
function insertReadbackGate(
  gateId: string,
  state: string,
  ageHours: number,
  checkCmd = `readback:${JSON.stringify({ tool: TOOL, data: {} })}`,
): void {
  getDatabase()
    .prepare(
      `INSERT INTO task_gates (task_id, gate_id, criterion, check_kind, check_cmd, state, source, created_at)
       VALUES ('g-task', ?, 'c', 'manual', ?, ?, 'harness', datetime('now', '-' || ? || ' hours'))`,
    )
    .run(gateId, checkCmd, state, ageHours);
}

/** A completed task with a given title and description. */
function insertTitledTask(
  taskId: string,
  title: string,
  description: string,
  ageHours: number,
): void {
  getDatabase()
    .prepare(
      `INSERT INTO tasks (task_id, title, description, status, created_at)
       VALUES (?, ?, ?, 'completed', datetime('now', '-' || ? || ' hours'))`,
    )
    .run(taskId, title, description, ageHours);
}

const readbackOf = (out: ImprovementCandidate[]) =>
  out.filter((c) => c.description.startsWith("Read-back failed for "));

/** A task row whose age comes from the database clock, like the queries' window. */
function insertTask(
  taskId: string,
  status: string,
  error: string,
  ageHours: number,
): void {
  getDatabase()
    .prepare(
      `INSERT INTO tasks (task_id, title, description, status, error, created_at)
       VALUES (?, 't', 'd', ?, ?, datetime('now', '-' || ? || ' hours'))`,
    )
    .run(taskId, status, error, ageHours);
}

const MISSED = "Required tools not called: jarvis_dev";

beforeEach(() => {
  initDatabase(":memory:");
  registerReadback(TOOL, async () => ({ ok: true, evidence: "" }));
  journal.calls = [];
  // Recurring failure: three in the window, one older, plus rows the query excludes.
  insertTask("f-1", "failed", "ECONNRESET upstream", 1);
  insertTask("f-2", "failed", "ECONNRESET upstream", 2);
  insertTask("f-3", "failed", "ECONNRESET upstream", 3);
  insertTask("f-old", "failed", "ECONNRESET upstream", 30);
  insertTask("f-done", "completed", "ECONNRESET upstream", 1);
  insertTask("s-1", "failed", "Service shutdown", 1);
  insertTask("s-2", "failed", "Service shutdown", 2);
  insertTask("once", "failed", "a one-off error", 1);
  // Missed required tools: the runner suffix is grouped away.
  insertTask("m-1", "completed", `${MISSED} — runner: ran out of turns`, 1);
  insertTask("m-2", "completed", MISSED, 2);
  insertTask("m-old", "completed", MISSED, 30);
});

afterEach(() => {
  _resetReadbacks();
  closeDatabase();
});

describe("detectImprovements on the real schema", () => {
  it("ranks recurring failures and missed required tools from the window only", async () => {
    const out = await detectImprovements(24);
    expect(out).toEqual([
      {
        type: "task-failure",
        description:
          "Recurring task failure: 3 failed tasks with one identical error in 24h",
        frequency: 3,
        severity: "medium",
        suggestedAction: "Investigate the recurring task failure",
      },
      {
        type: "scope-miss",
        description: MISSED,
        frequency: 2,
        severity: "medium",
        suggestedAction:
          "Check tool descriptions — LLM may not understand when to call required tools",
      },
    ]);
    // The stub, not a real journal, answered the one child call.
    expect(journal.calls).toHaveLength(1);
    expect(journal.calls[0]![0]).toBe("journalctl");
  });

  it("widens both windows with hoursBack", async () => {
    const out = await detectImprovements(48);
    expect(out.map((c) => [c.type, c.frequency])).toEqual([
      ["task-failure", 4],
      ["scope-miss", 3],
    ]);
  });

  it("I1 counts failed read-backs of a verified tool inside the 72h window only", async () => {
    insertReadbackGate("RB-1", "failed", 1);
    insertReadbackGate("RB-2", "failed", 50);
    insertReadbackGate("RB-3", "pending", 2);
    insertReadbackGate("RB-4", "met", 2);
    insertReadbackGate("RB-5", "failed", 100);
    // A second verified tool with one failed row inside the window.
    registerReadback("second_write", async () => ({ ok: true, evidence: "" }));
    insertReadbackGate("RB-6", "failed", 1, gateCmd("second_write"));
    expect(readbackOf(await detectImprovements(24))).toEqual([
      {
        type: "tool-failure",
        description: `Read-back failed for ${TOOL}: 2 times in 72h`,
        frequency: 2,
        severity: "low",
        suggestedAction: `Check the ${TOOL} write handler and its read-back verifier`,
      },
    ]);
  });

  it("I3 a task of the last 7 days with the title the routine would give the candidate suppresses it; an older one, a title with text before the prefix or after the cut, another tool's title, or the candidate only listed in a description does not", async () => {
    insertReadbackGate("RB-1", "failed", 1);
    insertReadbackGate("RB-2", "failed", 2);
    const kept = async () =>
      readbackOf(await detectImprovements(24)).length;
    const [candidate] = readbackOf(await detectImprovements(24));
    expect({ unsuppressedCandidate: candidate !== undefined }).toEqual({
      unsuppressedCandidate: true,
    });
    const title = routineTitle(candidate!.suggestedAction);

    insertTitledTask("older", title, "d", 24 * 10);
    expect({ afterOlder: await kept() }).toEqual({ afterOlder: 1 });

    insertTitledTask("text-before", `x ${title}`, "d", 1);
    expect({ afterTextBeforePrefix: await kept() }).toEqual({
      afterTextBeforePrefix: 1,
    });

    insertTitledTask(
      "other-tool",
      routineTitle("Check the other_write write handler and its read-back verifier"),
      "d",
      1,
    );
    expect({ afterOtherToolTitle: await kept() }).toEqual({
      afterOtherToolTitle: 1,
    });

    insertTitledTask(
      "listed",
      routineTitle("Investigate the recurring task failure"),
      formatCandidates([candidate!]),
      24,
    );
    expect({ afterListedInDescription: await kept() }).toEqual({
      afterListedInDescription: 1,
    });

    insertTitledTask("longer", `${title}x`, "d", 24);
    expect({ afterLongerTitle: await kept() }).toEqual({ afterLongerTitle: 1 });

    insertTitledTask("exact", title, "d", 48);
    expect({ afterExactTitle: await kept() }).toEqual({ afterExactTitle: 0 });
  });

  it("I5 the real trace writer stores one scan record under a task id that has no task row", async () => {
    insertReadbackGate("RB-1", "failed", 1);
    insertReadbackGate("RB-2", "failed", 2);
    // A tool with no registered verifier.
    insertReadbackGate("RB-3", "failed", 1, gateCmd("unregistered_write"));
    insertReadbackGate("RB-4", "failed", 2, gateCmd("unregistered_write"));
    await detectImprovements(24);
    const rows = getDatabase()
      .prepare(
        `SELECT task_id,
                json_extract(attrs, '$.hours') AS hours,
                json_extract(attrs, '$.signal_hours') AS signal_hours,
                json_extract(attrs, '$.found') AS found,
                json_extract(attrs, '$.handed') AS handed,
                json_extract(attrs, '$.suppressed') AS suppressed,
                json_extract(attrs, '$.unverified') AS unverified
         FROM task_trace_events WHERE name = 'improvement.scanned'`,
      )
      .all();
    expect(rows).toEqual([
      {
        task_id: "improvement-detector",
        hours: 24,
        signal_hours: 72,
        found: 3,
        handed: 3,
        suppressed: 0,
        unverified: 1,
      },
    ]);
    expect(
      getDatabase()
        .prepare("SELECT COUNT(*) AS n FROM tasks WHERE task_id = ?")
        .get("improvement-detector"),
    ).toEqual({ n: 0 });
  });

  it("I6 one malformed read-back row beside two good ones does not fail the query", async () => {
    insertReadbackGate("RB-1", "failed", 1);
    insertReadbackGate("RB-2", "failed", 2);
    insertReadbackGate("RB-bad", "failed", 1, "readback:{not json");
    expect(
      readbackOf(await detectImprovements(24)).map((c) => c.frequency),
    ).toEqual([2]);
  });

  it("the title query searches the tasks title index", () => {
    const plan = (
      getDatabase()
        .prepare(`EXPLAIN QUERY PLAN ${RECENTLY_TRIED_SQL}`)
        .all("t") as Array<{ detail: string }>
    )
      .map((r) => r.detail)
      .join(" | ");
    expect(plan).toContain("idx_tasks_title_status");
    expect(plan).toMatch(/^SEARCH tasks USING /);
    expect(plan).not.toContain("SCAN tasks");
  });

  it("the routine's title line holds the prefix and the cut the detector builds its title from", () => {
    const text = readFileSync(
      join(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "rituals",
        "autonomous-improvement.ts",
      ),
      "utf-8",
    );
    const fragment =
      "title: `" +
      ROUTINE_TITLE_PREFIX +
      "${topCandidate.suggestedAction.slice(0, " +
      ROUTINE_TITLE_ACTION_CHARS +
      ")}`";
    expect({ titleLineMatches: text.includes(fragment) }).toEqual({
      titleLineMatches: true,
    });
  });
});
