/**
 * constructBriefing pins: every step of the orchestrator is held by a case
 * that fails when the step is skipped, reordered, handed another value or
 * left un-awaited. infer() and submitReport() are mocked; the database is
 * in-memory.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";

const inferMock = vi.fn();
vi.mock("../inference/adapter.js", () => ({
  infer: (...a: unknown[]) => inferMock(...a),
}));

const submitMock = vi.fn();
vi.mock("../audit/submit-report.js", () => ({
  submitReport: (...a: unknown[]) => submitMock(...a),
}));

// Call-through spies: the real checks and the real insert run, and their
// call order is visible next to the mocks'.
vi.mock("./schema.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./schema.js")>();
  return {
    ...actual,
    validateBriefingInvariants: vi.fn(actual.validateBriefingInvariants),
  };
});
vi.mock("./storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./storage.js")>();
  return {
    ...actual,
    insertProposedBriefing: vi.fn(actual.insertProposedBriefing),
  };
});

import { constructBriefing } from "./construct.js";
import { BriefingSchema, validateBriefingInvariants } from "./schema.js";
import {
  getProposedBriefing,
  insertProposedBriefing,
  transitionBriefing,
} from "./storage.js";
import { linkEpisodic } from "../events/general-events.js";
import { SONNET_MODEL_ID } from "../inference/claude-sdk.js";

/** An LLM-shaped judgment (no `signal_id`: the orchestrator assigns it). */
function judgment(overrides: Record<string, unknown> = {}) {
  return {
    kind: "stalled_project",
    subject: "subj-zz-1",
    posture: "at_risk",
    confidence: "yellow",
    confidence_reason: "reason-zz-long-enough",
    why: "why-zz-one: a synthetic reason that is long enough",
    evidence_indices: [0],
    ...overrides,
  };
}

const USAGE = {
  prompt_tokens: 11,
  completion_tokens: 7,
  total_tokens: 18,
  cost_usd: 0.25,
  cache_read_tokens: 3,
  cache_creation_tokens: 5,
};

function inferReturns(payload: unknown): void {
  inferMock.mockResolvedValue({
    content: JSON.stringify(payload),
    usage: USAGE,
    provider: "mock",
    latency_ms: 1,
  });
}

function s2Passes(): void {
  submitMock.mockResolvedValue({
    ok: true,
    report: {
      critic_verdict: "fail_returned_anyway",
      concerns: [{ type: "other", detail: "concern-zz-critic" }],
    },
  });
}

/** Cursor at 1 with a SQLite-format timestamp, and three tasks (ids 1..3). */
function seedCursorAndTasks(): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO reflection_cursors (cursor_name, last_event_id, updated_at)
     VALUES ('morning_brief', 1, '2026-01-01 00:00:00')`,
  ).run();
  const ins = db.prepare(
    `INSERT INTO tasks (task_id, title, description, status, updated_at)
     VALUES (?, ?, ?, 'completed', datetime('now'))`,
  );
  ins.run("task-zz-1", "title-zz-1", "episodic-zz-token");
  ins.run("task-zz-2", "title-zz-2", "desc-zz-2");
  ins.run("task-zz-3", "title-zz-3", "desc-zz-3");
}

/** Two active projects. */
function seedProjects(): void {
  const ins = getDatabase().prepare(
    "INSERT INTO projects (id, slug, name, description, status) VALUES (?, ?, ?, ?, 'active')",
  );
  ins.run("p-zz-a", "zzalpha", "Zzalpha", "desc-zz-alpha");
  ins.run("p-zz-b", "zzbravo", "Zzbravo", "desc-zz-bravo");
}

/** One day-log; `mentionsBoth` false leaves zzbravo unmentioned (one signal). */
function seedDayLog(mentionsBoth: boolean): void {
  getDatabase()
    .prepare(
      "INSERT INTO jarvis_files (id, path, title, content) VALUES (?, ?, ?, ?)",
    )
    .run(
      "f-zz-1",
      "logs/day-logs/2026-01-02.md",
      "day-zz",
      mentionsBoth ? "worked on zzalpha and zzbravo" : "worked on zzalpha",
    );
}

/** Three ongoing general events under zzalpha; the oldest links task-zz-1. */
function seedEvents(): void {
  const ins = getDatabase().prepare(
    `INSERT INTO general_events (event_id, level, title, summary, goal_context_id, start_at)
     VALUES (?, 'general', ?, ?, 'zzalpha', ?)`,
  );
  ins.run("ev-zz-one", "event-zz-one", "sum-zz-1", "2025-01-01T00:00:00.000Z");
  ins.run("ev-zz-two", "event-zz-two", "sum-zz-2", "2025-02-01T00:00:00.000Z");
  ins.run(
    "ev-zz-three",
    "event-zz-three",
    "sum-zz-3",
    "2025-03-01T00:00:00.000Z",
  );
  linkEpisodic("ev-zz-one", "task", "task-zz-1");
}

/** Five active cohort members, most salient first by number. */
function seedCohort(): void {
  const ins = getDatabase().prepare(
    `INSERT INTO self_defining_cohort (member_id, member_kind, label, source_ref, salience)
     VALUES (?, 'project', ?, ?, ?)`,
  );
  for (let i = 1; i <= 5; i++) {
    ins.run(`project:zz-c${i}`, `cohort-zz-${i}`, `ref/zz${i}`, 60 - i * 10);
  }
}

function costRows(): Record<string, unknown>[] {
  return getDatabase()
    .prepare(
      `SELECT task_id, agent_type, model, prompt_tokens, completion_tokens,
              cost_usd, cache_read_tokens, cache_creation_tokens
         FROM cost_ledger WHERE agent_type LIKE 'reflection:%'`,
    )
    .all() as Record<string, unknown>[];
}

function storedCount(): number {
  return (
    getDatabase()
      .prepare("SELECT COUNT(*) AS c FROM proposed_briefings")
      .get() as { c: number }
  ).c;
}

beforeEach(() => {
  initDatabase(":memory:");
  inferMock.mockReset();
  submitMock.mockReset();
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

/** Every marker occurs in `text`, each first occurrence after the previous one. */
function expectInOrder(text: string, markers: string[]): void {
  const positions = markers.map((m) => text.indexOf(m));
  for (const p of positions) expect(p).toBeGreaterThanOrEqual(0);
  expect([...positions].sort((p, q) => p - q)).toEqual(positions);
  expect(new Set(positions).size).toBe(positions.length);
}

describe("constructBriefing pins: every input reaches its place", () => {
  it("builds the prompt, request, cost row, candidate, S2 draft and stored row from the assembled inputs", async () => {
    seedCursorAndTasks();
    seedProjects();
    seedDayLog(false);
    seedEvents();
    seedCohort();
    inferReturns({
      judgments: [
        judgment(),
        judgment({
          subject: "subj-zz-2",
          posture: "highest_leverage",
          why: "why-zz-two: another synthetic reason long enough",
          evidence_indices: [1, 2],
        }),
      ],
    });
    s2Passes();

    const result = await constructBriefing({ surface: "weekly" });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.detail);
    const b = result.briefing;

    // Request sent to the model.
    expect(inferMock).toHaveBeenCalledTimes(1);
    const req = inferMock.mock.calls[0]![0] as {
      messages: { role: string; content: string }[];
    };
    expect(req).toMatchObject({
      temperature: 0.3,
      max_tokens: 4000,
      effort: "high",
      costLedger: false,
    });
    expect(req.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(req.messages[0]!.content.length).toBeGreaterThan(0);
    const user = req.messages[1]!.content;
    for (const token of [
      "WEEKLY",
      "Zzalpha",
      "desc-zz-bravo",
      "cohort-zz-3",
      "event-zz-two",
      "sum-zz-3",
      "episodic-zz-token",
      "[3] ",
    ]) {
      expect(user).toContain(token);
    }
    expect(user).not.toContain("[4] ");
    // Once as an active project, once as the one detection signal.
    expect(user.split("Zzbravo").length - 1).toBe(2);

    // Cost row for this surface, with every usage figure.
    expect(costRows()).toEqual([
      {
        task_id: "briefing:weekly",
        agent_type: "reflection:weekly",
        model: SONNET_MODEL_ID,
        prompt_tokens: 11,
        completion_tokens: 7,
        cost_usd: 0.25,
        cache_read_tokens: 3,
        cache_creation_tokens: 5,
      },
    ]);

    // Candidate fields.
    expect(b.surface).toBe("weekly");
    expect(b.source_window).toEqual({
      cursor_start_event_id: 1,
      cursor_end_event_id: 3,
      wall_start: "2026-01-01T00:00:00.000Z",
      wall_end: b.generated_at,
    });
    expect(b.active_objective_ids).toEqual(["zzalpha", "zzbravo"]);
    expect(b.self_defining_grounding).toEqual([
      "project:zz-c1",
      "project:zz-c2",
      "project:zz-c3",
      "project:zz-c4",
      "project:zz-c5",
    ]);
    expect(b.general_events_used).toEqual([
      "ev-zz-three",
      "ev-zz-two",
      "ev-zz-one",
    ]);
    const cites = b.verified_against as unknown as Record<string, unknown>[];
    expect(cites.map((c) => [c.type, c.table, c.row_count, c.queried_at])).toEqual(
      [
        ["sqlite", "jarvis_files", 1, b.generated_at],
        ["sqlite", "projects", 2, b.generated_at],
        ["sqlite", "general_events", 3, b.generated_at],
        ["sqlite", "self_defining_cohort", 5, b.generated_at],
      ],
    );
    expect(new Set(cites.map((c) => c.query_sha)).size).toBe(4);
    for (const c of cites) expect(c.query_sha).toMatch(/^[0-9a-f]{64}$/);
    expect(b.sample_n).toBe(4);
    expect(b.judgments.map((j) => j.subject)).toEqual([
      "subj-zz-1",
      "subj-zz-2",
    ]);
    expect(b.highest_leverage_pick).toBe(b.judgments[1]!.signal_id);
    expect(b.critic_verdict).toBe("fail_returned_anyway");
    expect(b.concerns).toEqual([{ type: "other", detail: "concern-zz-critic" }]);

    // S2 draft.
    expect(submitMock).toHaveBeenCalledTimes(1);
    const draft = submitMock.mock.calls[0]![0] as Record<string, unknown>;
    const stored = getProposedBriefing(b.briefing_id);
    expect(stored).not.toBeNull();
    expect(draft.report_id).toBe(stored!.s2ReportId);
    expect(draft.report_id).not.toBe(b.briefing_id);
    expect(draft.started_at).toBe(b.generated_at);
    expect(draft.surface).toBe("morning_brief");
    expect(draft.verified_against).toEqual(b.verified_against);
    expect(draft.sample_n).toBe(4);
    expect(draft.window).toEqual({
      start: "2026-01-01T00:00:00.000Z",
      end: b.generated_at,
    });
    expect(draft.claims).toEqual([
      {
        statement: "why-zz-one: a synthetic reason that is long enough",
        evidence_index: [0],
      },
      {
        statement: "why-zz-two: another synthetic reason long enough",
        evidence_index: [1, 2],
      },
    ]);
    expect(draft.concerns).toEqual([]);

    // Stored row.
    expect(stored!.status).toBe("pending");
    expect(stored!.briefing).toEqual(b);
  });

  it("feeds a recently discarded subject into the next prompt", async () => {
    inferReturns({ judgments: [judgment({ subject: "subj-zz-gone" })] });
    s2Passes();
    const first = await constructBriefing();
    if (!first.ok) throw new Error(first.detail);
    expect(inferMock.mock.calls[0]![0].messages[1].content).not.toContain(
      "subj-zz-gone",
    );
    expect(transitionBriefing(first.briefing.briefing_id, "discarded")).toBe(
      true,
    );

    inferMock.mockClear();
    inferReturns({ judgments: [judgment()] });
    const second = await constructBriefing();
    expect(second.ok).toBe(true);
    expect(inferMock.mock.calls[0]![0].messages[1].content).toContain(
      "subj-zz-gone",
    );
  });

  it("keeps the input order of projects, cohort, events and episodic samples in the prompt", async () => {
    seedCursorAndTasks();
    seedProjects();
    getDatabase()
      .prepare(
        "INSERT INTO projects (id, slug, name, description, status) VALUES (?, ?, ?, ?, 'active')",
      )
      .run("p-zz-c", "zzcharlie", "Zzcharlie", "desc-zz-charlie");
    seedDayLog(true);
    seedEvents();
    linkEpisodic("ev-zz-two", "task", "task-zz-2");
    linkEpisodic("ev-zz-three", "task", "task-zz-3");
    seedCohort();
    inferReturns({ judgments: [judgment()] });
    s2Passes();

    const result = await constructBriefing();
    if (!result.ok) throw new Error(result.detail);
    const b = result.briefing;
    const user = inferMock.mock.calls[0]![0].messages[1].content as string;

    // Projects in the order the inputs hold them.
    expect(b.active_objective_ids).toEqual(["zzalpha", "zzbravo", "zzcharlie"]);
    expectInOrder(user, ["desc-zz-alpha", "desc-zz-bravo", "desc-zz-charlie"]);
    // Cohort members, most salient first.
    expect(b.self_defining_grounding).toEqual([
      "project:zz-c1",
      "project:zz-c2",
      "project:zz-c3",
      "project:zz-c4",
      "project:zz-c5",
    ]);
    expectInOrder(user, [
      "cohort-zz-1",
      "cohort-zz-2",
      "cohort-zz-3",
      "cohort-zz-4",
      "cohort-zz-5",
    ]);
    // Events, newest first.
    expect(b.general_events_used).toEqual([
      "ev-zz-three",
      "ev-zz-two",
      "ev-zz-one",
    ]);
    expectInOrder(user, ["event-zz-three", "event-zz-two", "event-zz-one"]);
    // Episodic samples follow their events: task 3, task 2, task 1.
    expectInOrder(user, ["desc-zz-3", "desc-zz-2", "episodic-zz-token"]);
  });
});

describe("constructBriefing pins: producer concerns per empty source", () => {
  it("no general events alone gives stale_data", async () => {
    seedProjects();
    seedDayLog(false);
    inferReturns({ judgments: [judgment()] });
    s2Passes();
    const result = await constructBriefing();
    expect(result.ok).toBe(true);
    const draft = submitMock.mock.calls[0]![0] as Record<string, unknown>;
    expect((draft.concerns as { type: string }[]).map((c) => c.type)).toEqual(
      ["stale_data"],
    );
    expect(draft.sample_n).toBe(1);
  });

  it("no detection signals alone gives small_sample", async () => {
    seedProjects();
    seedDayLog(true);
    seedEvents();
    inferReturns({ judgments: [judgment()] });
    s2Passes();
    const result = await constructBriefing();
    expect(result.ok).toBe(true);
    const draft = submitMock.mock.calls[0]![0] as Record<string, unknown>;
    expect((draft.concerns as { type: string }[]).map((c) => c.type)).toEqual(
      ["small_sample"],
    );
    expect(draft.sample_n).toBe(3);
  });

  it("no projects gives small_sample then incomplete_coverage, events kept", async () => {
    seedEvents();
    inferReturns({ judgments: [judgment()] });
    s2Passes();
    const result = await constructBriefing();
    expect(result.ok).toBe(true);
    const draft = submitMock.mock.calls[0]![0] as Record<string, unknown>;
    expect((draft.concerns as { type: string }[]).map((c) => c.type)).toEqual(
      ["small_sample", "incomplete_coverage"],
    );
    expect(draft.sample_n).toBe(3);
  });
});

describe("constructBriefing pins: order and failure handling", () => {
  it("records the inference cost before a parse failure", async () => {
    inferMock.mockResolvedValue({
      content: "no-json-zz",
      usage: USAGE,
      provider: "mock",
      latency_ms: 1,
    });
    const result = await constructBriefing();
    expect(result).toMatchObject({ ok: false, stage: "parse" });
    expect(costRows()).toHaveLength(1);
    expect(submitMock).not.toHaveBeenCalled();
  });

  it("a throwing retrieval read maps to the assembly stage before any inference", async () => {
    getDatabase().exec(
      "DROP TABLE general_event_episodic_links; DROP TABLE general_events;",
    );
    const result = await constructBriefing();
    expect(result).toMatchObject({ ok: false, stage: "assembly" });
    if (result.ok) throw new Error("expected a failure");
    expect(result.detail).toContain("general_events");
    expect(inferMock).not.toHaveBeenCalled();
    expect(costRows()).toHaveLength(0);
  });

  it("a throwing discarded-subjects read propagates before any inference", async () => {
    getDatabase().exec("DROP TABLE proposed_briefings;");
    inferReturns({ judgments: [judgment()] });
    s2Passes();
    await expect(constructBriefing()).rejects.toThrow(/proposed_briefings/);
    expect(inferMock).not.toHaveBeenCalled();
    expect(costRows()).toHaveLength(0);
  });

  it("a failing briefing insert propagates after the S2 pass and the cost row", async () => {
    getDatabase().exec(
      `CREATE TRIGGER zz_refuse_insert BEFORE INSERT ON proposed_briefings
       BEGIN SELECT RAISE(ABORT, 'zz insert refused'); END;`,
    );
    inferReturns({ judgments: [judgment()] });
    s2Passes();
    await expect(constructBriefing()).rejects.toThrow(/zz insert refused/);
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(costRows()).toHaveLength(1);
  });

  it("an S2 rejection stores nothing", async () => {
    inferReturns({ judgments: [judgment()] });
    submitMock.mockResolvedValue({
      ok: false,
      kind: "schema",
      issues: ["issue-zz-a", "issue-zz-b"],
      draft: {},
    });
    const result = await constructBriefing();
    expect(result).toEqual({
      ok: false,
      stage: "s2",
      detail: "schema: issue-zz-a; issue-zz-b",
    });
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(storedCount()).toBe(0);
  });

  it("an inference reply without usage figures rejects with no cost row and no S2 call", async () => {
    inferMock.mockResolvedValue({
      content: JSON.stringify({ judgments: [judgment()] }),
      provider: "mock",
      latency_ms: 1,
    });
    s2Passes();
    await expect(constructBriefing()).rejects.toThrow(TypeError);
    expect(costRows()).toHaveLength(0);
    expect(submitMock).not.toHaveBeenCalled();
    expect(storedCount()).toBe(0);
  });

  it("a rejected infer() maps to the inference stage with no cost row", async () => {
    inferMock.mockRejectedValue(new Error("down-zz"));
    const result = await constructBriefing();
    expect(result).toMatchObject({
      ok: false,
      stage: "inference",
      detail: "down-zz",
    });
    expect(costRows()).toHaveLength(0);
    expect(submitMock).not.toHaveBeenCalled();
  });
});

describe("constructBriefing pins: validation, S2 pass and persist", () => {
  it("a candidate the schema rejects maps to the schema stage with nothing submitted or stored", async () => {
    inferReturns({ judgments: [judgment({ confidence: "purple-zz" })] });
    s2Passes();
    const result = await constructBriefing();
    expect(result).toMatchObject({ ok: false, stage: "schema" });
    if (result.ok) throw new Error("expected a failure");
    expect(result.detail).toContain("judgments.0.confidence: ");
    expect(submitMock).not.toHaveBeenCalled();
    expect(storedCount()).toBe(0);
    expect(costRows()).toHaveLength(1);
  });

  it("a candidate that breaks an invariant maps to the invariants stage with nothing submitted or stored", async () => {
    inferReturns({ judgments: [judgment({ evidence_indices: [7] })] });
    s2Passes();
    const result = await constructBriefing();
    expect(result).toEqual({
      ok: false,
      stage: "invariants",
      detail:
        "judgments[0].evidence_indices: 7 out of range (verified_against has 4)",
    });
    expect(submitMock).not.toHaveBeenCalled();
    expect(storedCount()).toBe(0);
  });

  it("a rejected S2 call propagates and stores nothing", async () => {
    inferReturns({ judgments: [judgment()] });
    submitMock.mockRejectedValue(new Error("s2-zz-down"));
    await expect(constructBriefing()).rejects.toThrow("s2-zz-down");
    expect(submitMock).toHaveBeenCalledTimes(1);
    expect(storedCount()).toBe(0);
  });

  it("runs the schema check, the invariants check, the S2 call and the persist in that order", async () => {
    const parseSpy = vi.spyOn(BriefingSchema, "safeParse");
    vi.mocked(validateBriefingInvariants).mockClear();
    vi.mocked(insertProposedBriefing).mockClear();
    inferReturns({ judgments: [judgment()] });
    s2Passes();
    const result = await constructBriefing();
    expect(result.ok).toBe(true);
    const onlyCall = (m: { mock: { invocationCallOrder: number[] } }) => {
      expect(m.mock.invocationCallOrder).toHaveLength(1);
      return m.mock.invocationCallOrder[0]!;
    };
    const steps = [
      onlyCall(parseSpy),
      onlyCall(vi.mocked(validateBriefingInvariants)),
      onlyCall(submitMock),
      onlyCall(vi.mocked(insertProposedBriefing)),
    ];
    expect([...steps].sort((p, q) => p - q)).toEqual(steps);
  });
});
