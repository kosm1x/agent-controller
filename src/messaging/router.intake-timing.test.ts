/**
 * Wiring of the intake row (`task.intake`) in the router's inbound tail: one
 * row per created chat task with the created task's id, the two bounded
 * stages' own durations, and no row when the task creation rejects. Every
 * module that reaches outside the process is mocked (as in
 * router.lift-pins.test.ts); the private tail is reached by bracket access.
 *
 * Clock: vitest fake timers fake setTimeout/setInterval, `Date` and
 * `performance`, so the stage mocks settle at exact fake times (a 300 ms and a
 * 700 ms timer) and both the router's `Date.now()` and the intake clock's
 * `performance.now()` read the same controlled time.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
  dbGet: vi.fn((..._a: unknown[]): unknown => undefined),
  dbRun: vi.fn((..._a: unknown[]): unknown => undefined),
  dbAll: vi.fn((..._a: unknown[]): unknown[] => []),
  trace: vi.fn((..._a: unknown[]): unknown => undefined),
  scopeTools: vi.fn((..._a: unknown[]): unknown => undefined),
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  enrich: vi.fn((..._a: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  classify: vi.fn((..._a: unknown[]): Promise<unknown> => Promise.resolve(null)),
  recordScope: vi.fn((..._a: unknown[]): unknown => 0),
  placeholder: vi.fn((..._a: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  stageCalls: [] as Array<[string, number]>,
  /** When set, every stage callback handed out by the clock throws. */
  throwingStage: false,
  /** Wall-clock time at which the task.intake row was written. */
  intakeWallAt: [] as number[],
}));

vi.mock("./index.js", () => ({ getRouter: () => null }));
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: (...a: unknown[]) => h.submitTask(...a),
  cancelTask: vi.fn(() => true),
}));
vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    subscribe: vi.fn(() => ({ id: "sub-zz", unsubscribe: vi.fn() })),
    emit: vi.fn(),
    emitEvent: vi.fn(),
  }),
}));
vi.mock("../db/index.js", () => ({
  getDatabase: () => ({
    prepare: (sql: string) => ({
      get: (...a: unknown[]) => h.dbGet(...a),
      run: (...a: unknown[]) => {
        h.dbRun(sql, ...a);
        return { changes: 1 };
      },
      all: (...a: unknown[]) => h.dbAll(...a),
    }),
    exec: () => undefined,
    transaction:
      (fn: (...a: unknown[]) => unknown) =>
      (...a: unknown[]) =>
        fn(...a),
  }),
}));
vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({
    backend: "sqlite",
    retain: vi.fn(async () => undefined),
    recall: vi.fn(async () => ({ memories: [] })),
  }),
  initMemoryService: vi.fn().mockResolvedValue(undefined),
  resetMemoryService: vi.fn(),
}));
vi.mock("../memory/outcome-tag.js", () => ({
  getOutcomeTag: vi.fn(() => "outcome:zz"),
  statusToOutcomeTag: vi.fn(() => "outcome:zz"),
}));
vi.mock("../memory/jme.js", () => ({
  writeEpisodic: vi.fn(),
  queryMemory: vi.fn().mockResolvedValue([]),
}));
vi.mock("../observability/prometheus.js", () => ({
  recordCommunityGateVerdict: vi.fn(),
  recordMemoryInjection: vi.fn(),
  recordPromptSectionDropped: vi.fn(),
}));
vi.mock("../observability/task-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/task-trace.js")>()),
  emitTraceEvent: (...a: unknown[]) => h.trace(...a),
}));
vi.mock("../rituals/scheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rituals/scheduler.js")>()),
  recordRitualFailure: vi.fn(),
}));
vi.mock("../intelligence/scope-telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/scope-telemetry.js")>()),
  recordScopeDecision: (...a: unknown[]) => h.recordScope(...a),
  linkScopeToTask: vi.fn(),
  linkFeedbackToScope: vi.fn(),
}));
vi.mock("../intelligence/outcome-tracker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/outcome-tracker.js")>()),
  checkFeedbackWindow: vi.fn(() => null),
  trackTaskOutcome: vi.fn(),
  recordTaskFeedback: vi.fn(),
}));
vi.mock("../intelligence/enrichment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/enrichment.js")>()),
  enrichContext: (...a: unknown[]) => h.enrich(...a),
}));
vi.mock("../intelligence/execution-patterns.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/execution-patterns.js")>()),
  findRelevantPatterns: vi.fn(() => ""),
  extractPattern: vi.fn(async () => {}),
}));
vi.mock("./scope-classifier.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./scope-classifier.js")>()),
  classifyScopeGroups: (...a: unknown[]) => h.classify(...a),
}));
vi.mock("./message-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-scope.js")>()),
  scopeToolsForMessage: (...a: unknown[]) => h.scopeTools(...a),
}));
vi.mock("./system-prompt.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./system-prompt.js")>()),
  buildJarvisSystemPrompt: vi.fn(() => ({
    stable: "zz-stable",
    variable: "zz-variable",
  })),
}));
vi.mock("./completion-learning.js", () => ({
  startCompletionLearning: vi.fn(),
}));
vi.mock("./critical-data.js", () => ({
  ensureCriticalDataPersisted: vi.fn(),
}));
vi.mock("./day-log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./day-log.js")>()),
  appendDayLog: vi.fn(),
}));
vi.mock("../runners/checkpoint.js", () => ({
  findRecentCheckpoint: vi.fn(() => null),
  clearCheckpoint: vi.fn(),
  writeCheckpoint: vi.fn(),
  pruneExpiredCheckpoints: vi.fn(() => 0),
}));
vi.mock("./community-reply-gate.js", () => ({
  gateCommunityReply: vi.fn(),
  COMMUNITY_REPLY_FALLBACK: "zz-fallback",
}));
vi.mock("../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => t,
}));
// The real clock, with each stage callback's calls counted; one case makes
// the stage callbacks throw (`h.throwingStage`).
vi.mock("./intake-clock.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./intake-clock.js")>();
  return {
    ...real,
    startIntakeClock: () => {
      const clock = real.startIntakeClock();
      return {
        ...clock,
        stage: (key: Parameters<typeof clock.stage>[0]) => {
          const cb = clock.stage(key);
          return (ms: number) => {
            h.stageCalls.push([key, ms]);
            if (h.throwingStage) throw new Error("zz-stage-callback");
            cb(ms);
          };
        },
      };
    },
  };
});
// A stream controller whose placeholder send is the awaited acknowledgement;
// every other method is a no-op.
vi.mock("./channels/telegram-stream.js", () => ({
  TelegramStreamController: function TelegramStreamController() {
    return new Proxy(
      { sendPlaceholder: (...a: unknown[]) => h.placeholder(...a) },
      {
        get: (t: Record<string, unknown>, p: string | symbol) =>
          p in t ? t[p as string] : p === "then" ? undefined : () => undefined,
      },
    );
  },
}));

import { MessageRouter } from "./router.js";
import { INBOUND_STAGE_DEADLINE_MS } from "../config/constants.js";
import { SCOPE_CLASSIFIER_TIMEOUT_MS } from "./scope-classifier.js";

const DEADLINE_MS = Math.max(
  INBOUND_STAGE_DEADLINE_MS,
  SCOPE_CLASSIFIER_TIMEOUT_MS + 2_000,
);
const OWNER_ENV = "TELEGRAM_OWNER_CHAT_ID";
const OWNER = "zz-owner-1";
const EMPTY_ENRICHMENT = {
  contextBlock: "",
  toolHints: [],
  matchedSkillIds: [],
  confidence: "low",
};

function mockAdapter(name: "whatsapp" | "telegram"): ChannelAdapter {
  return {
    name,
    start: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue("msg-zz"),
    onMessage: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn(() => true),
  };
}

const after = <T>(ms: number, value: T): Promise<T> =>
  new Promise((r) => setTimeout(() => r(value), ms));

type Row = {
  taskId: string;
  name: string;
  latencyMs: number;
  attrs: Record<string, number>;
};
const intakeRows = (): Row[] =>
  h.trace.mock.calls
    .map(([ev]) => ev as Row)
    .filter((ev) => ev.name === "task.intake");

let router: MessageRouter;
let taskSeq = 0;

const msg = (from: string, sentAgoMs = 0): IncomingMessage => ({
  channel: "telegram",
  from,
  text: "pregunta sintetica zz",
  timestamp: new Date(Date.now() - sentAgoMs),
});

/**
 * Runs the tail (first `preAdvanceMs` of fake time, for an awaited
 * acknowledgement) until both stages were started, then `advanceMs` more.
 */
async function runTail(m: IncomingMessage, advanceMs: number, preAdvanceMs = 0) {
  const p = router["submitInboundTask"](m, `tk-zz-${++taskSeq}`, null);
  const outcome = p.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err }),
  );
  if (preAdvanceMs > 0) await vi.advanceTimersByTimeAsync(preAdvanceMs);
  await vi.waitFor(() => expect(h.classify).toHaveBeenCalled());
  await vi.advanceTimersByTimeAsync(advanceMs);
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
  for (const fn of [h.dbGet, h.dbRun, h.dbAll, h.trace, h.scopeTools, h.submitTask, h.enrich, h.classify, h.recordScope, h.placeholder]) {
    fn.mockReset();
  }
  h.stageCalls.length = 0;
  h.throwingStage = false;
  h.intakeWallAt.length = 0;
  h.trace.mockImplementation((ev) => {
    if ((ev as Row).name === "task.intake") h.intakeWallAt.push(Date.now());
    return undefined;
  });
  h.recordScope.mockImplementation(() => 0);
  h.dbAll.mockImplementation(() => []);
  h.scopeTools.mockImplementation(() => ({
    tools: ["zz_tool"],
    activeGroups: ["grp-a"],
    baseGroups: ["grp-a"],
    requestGroups: ["grp-a"],
  }));
  h.submitTask.mockImplementation(async () => ({
    taskId: `task-zz-intake-${taskSeq}`,
    agentType: "fast",
  }));
  h.enrich.mockImplementation(() => after(300, EMPTY_ENRICHMENT));
  h.classify.mockImplementation(() => after(700, null));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.env[OWNER_ENV] = OWNER;
  router = new MessageRouter();
  router.registerChannel(mockAdapter("whatsapp"));
  router.registerChannel(mockAdapter("telegram"));
});

afterEach(() => {
  for (const p of router["pendingReplies"].values()) {
    clearTimeout(p.interimTimer);
    clearTimeout(p.finalTimer);
    clearTimeout(p.abandonTimer);
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete process.env[OWNER_ENV];
});

describe("the task.intake row of an inbound chat turn", () => {
  it("an owner turn writes ONE row under the created task's id with both stage durations and ordered marks", async () => {
    const m = msg(OWNER, 2_000);
    const outcome = await runTail(m, 1_000);

    expect(outcome).toEqual({ ok: true });
    expect(h.enrich).toHaveBeenCalledTimes(1);
    const rows = intakeRows();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.taskId).toBe(`task-zz-intake-${taskSeq}`);
    expect(row.attrs.enrich_ms).toBe(300);
    expect(row.attrs.classify_ms).toBe(700);
    expect(row.attrs.staged_ms).toBeGreaterThanOrEqual(700);
    expect(row.attrs.ack_ms).toBeLessThanOrEqual(row.attrs.staged_ms);
    expect(row.attrs.staged_ms).toBeLessThanOrEqual(row.attrs.presubmit_ms);
    expect(row.attrs.presubmit_ms).toBeLessThanOrEqual(row.latencyMs);
    // Wall clock only: the time the row was written minus the send time.
    expect(h.intakeWallAt).toHaveLength(1);
    expect(row.attrs.since_sent_ms).toBe(h.intakeWallAt[0] - m.timestamp.getTime());
    expect(row.attrs.since_sent_ms).toBeGreaterThanOrEqual(2_000);
    expect(h.stageCalls).toEqual([
      ["enrich_ms", 300],
      ["classify_ms", 700],
    ]);
  });

  it("a non-owner turn writes the row without enrich_ms", async () => {
    // A community-manager mailbox: every sender there is a non-owner.
    router.registerChannel({
      ...mockAdapter("whatsapp"),
      name: "email:zz",
      mode: "community-manager",
    });
    const outcome = await runTail(
      { ...msg("zz-sender@example.invalid"), channel: "email:zz" },
      1_000,
    );

    expect(outcome).toEqual({ ok: true });
    expect(h.enrich).not.toHaveBeenCalled();
    const rows = intakeRows();
    expect(rows).toHaveLength(1);
    expect("enrich_ms" in rows[0].attrs).toBe(false);
    expect(rows[0].attrs.classify_ms).toBe(700);
  });

  it("a rejected task creation writes no row and rejects with the same error", async () => {
    const boom = new Error("zz-submit-down");
    h.submitTask.mockImplementation(async () => {
      throw boom;
    });

    const outcome = await runTail(msg(OWNER), 1_000);

    expect(outcome).toEqual({ ok: false, err: boom });
    expect(intakeRows()).toHaveLength(0);
  });

  it("a stage cut at the deadline and a stage that rejects are each recorded once", async () => {
    h.classify.mockImplementation(() => new Promise<never>(() => {}));
    h.enrich.mockImplementation(
      () =>
        new Promise<never>((_r, reject) =>
          setTimeout(() => reject(new Error("zz-enrich-down")), 200),
        ),
    );

    const outcome = await runTail(msg(OWNER), DEADLINE_MS);

    expect(outcome).toEqual({ ok: true });
    expect(h.stageCalls).toEqual([
      ["enrich_ms", 200],
      ["classify_ms", DEADLINE_MS],
    ]);
    const [row] = intakeRows();
    expect(row.attrs.enrich_ms).toBe(200);
    expect(row.attrs.classify_ms).toBe(DEADLINE_MS);
    expect(row.attrs.staged_ms).toBeGreaterThanOrEqual(DEADLINE_MS);
  });
});

describe("the intake clock never changes the turn, and its marks sit where they belong", () => {
  it("a stage callback that throws leaves the turn as before: one task, both stage values used", async () => {
    h.throwingStage = true;
    h.enrich.mockImplementation(() =>
      after(300, { ...EMPTY_ENRICHMENT, matchedSkillIds: ["zz-skill"] }),
    );
    h.classify.mockImplementation(() => after(700, ["zz-grp-semantic"]));

    const outcome = await runTail(msg(OWNER), 1_000);

    expect(outcome).toEqual({ ok: true });
    expect(h.stageCalls).toEqual([
      ["enrich_ms", 300],
      ["classify_ms", 700],
    ]);
    expect(h.submitTask).toHaveBeenCalledTimes(1);
    const submitted = h.submitTask.mock.calls[0][0] as { tags: string[] };
    expect(submitted.tags).toContain("skill:zz-skill");
    expect(
      JSON.stringify([h.scopeTools.mock.calls, h.recordScope.mock.calls]),
    ).toContain("zz-grp-semantic");
    const rows = intakeRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].taskId).toBe(`task-zz-intake-${taskSeq}`);
  });

  it("the acknowledgement mark comes after an awaited acknowledgement send", async () => {
    const telegram = { ...mockAdapter("telegram"), getBot: () => ({}) };
    router.registerChannel(telegram);
    h.placeholder.mockImplementation(() => after(250, undefined));

    const outcome = await runTail(msg(OWNER), 1_000, 250);

    expect(outcome).toEqual({ ok: true });
    expect(h.placeholder).toHaveBeenCalledTimes(1);
    const [row] = intakeRows();
    expect(row.attrs.ack_ms).toBeGreaterThanOrEqual(250);
    expect(row.attrs.ack_ms).toBeLessThanOrEqual(row.attrs.staged_ms);
  });

  it("the presubmit mark comes before the task creation's own wait", async () => {
    h.submitTask.mockImplementation(() =>
      after(100, { taskId: `task-zz-intake-${taskSeq}`, agentType: "fast" }),
    );

    const outcome = await runTail(msg(OWNER), 1_000);

    expect(outcome).toEqual({ ok: true });
    const [row] = intakeRows();
    expect(row.taskId).toBe(`task-zz-intake-${taskSeq}`);
    expect(row.latencyMs - row.attrs.presubmit_ms).toBeGreaterThanOrEqual(100);
  });
});
