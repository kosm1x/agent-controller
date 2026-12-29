/**
 * What the router records about the context gathered for a message, once the
 * task exists: the `memory.gathered` event, and `prompt.block_dropped` plus
 * its counter when the gathering stage gave nothing or the prompt had no room
 * for it. The prompt builder is the real one; a case can hand one build
 * another context block (`h.contexts`). Every module that reaches
 * outside the process is mocked (as in router.intake-timing.test.ts); private
 * methods are reached by bracket access.
 */

import client from "prom-client";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ChannelAdapter, IncomingMessage } from "./types.js";

const h = vi.hoisted(() => ({
  trace: vi.fn((..._a: unknown[]): unknown => undefined),
  submitTask: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  enrich: vi.fn((..._a: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
  /** The context block each next prompt build is given instead of the gathered one. */
  contexts: [] as string[],
  missedThrows: false,
}));

// telegram.ts reads the owner chat id at import; the document cases need one.
const OWNER = vi.hoisted(() => (process.env.TELEGRAM_OWNER_CHAT_ID = "zz-owner-1"));

vi.mock("fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs/promises")>()),
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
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
      get: () => (sql.includes("COUNT(*)") ? { cnt: 0 } : undefined),
      run: () => ({ changes: 1 }),
      all: () => [],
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
    recall: vi.fn(async () => []),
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
  recordTelegramInboundLag: vi.fn(),
  recordMemoryInjection: vi.fn(),
  recordPromptSectionDropped: vi.fn(),
}));
vi.mock("../observability/task-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../observability/task-trace.js")>()),
  emitTraceEvent: (...a: unknown[]) => h.trace(...a),
}));
vi.mock("../observability/memory-trace.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../observability/memory-trace.js")>();
  return {
    ...real,
    startGatheredContextTrace: () => {
      const trace = real.startGatheredContextTrace();
      if (!h.missedThrows) return trace;
      return {
        ...trace,
        missed: () => {
          throw new Error("zz-missed-down");
        },
      };
    },
  };
});
vi.mock("./system-prompt.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./system-prompt.js")>();
  return {
    ...real,
    buildJarvisSystemPrompt: (...a: Parameters<typeof real.buildJarvisSystemPrompt>) => {
      const context = h.contexts.shift();
      if (context !== undefined) a[3] = context;
      return real.buildJarvisSystemPrompt(...a);
    },
  };
});
vi.mock("../rituals/scheduler.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../rituals/scheduler.js")>()),
  recordRitualFailure: vi.fn(),
}));
vi.mock("../intelligence/scope-telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../intelligence/scope-telemetry.js")>()),
  recordScopeDecision: vi.fn(() => 0),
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
  classifyScopeGroups: vi.fn(async () => null),
}));
vi.mock("./message-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./message-scope.js")>()),
  scopeToolsForMessage: () => ({
    tools: ["zz_tool"],
    activeGroups: ["grp-a"],
    baseGroups: ["grp-a"],
    requestGroups: ["grp-a"],
  }),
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

import { TelegramAdapter } from "./channels/telegram.js";
import { EXTRACTED_FILE_MARKER } from "./extracted-file.js";
import { MessageRouter } from "./router.js";
import { buildJarvisSystemPrompt } from "./system-prompt.js";
import {
  INBOUND_STAGE_DEADLINE_MS,
  SYSTEM_PROMPT_TOKEN_BUDGET,
} from "../config/constants.js";
import { SCOPE_CLASSIFIER_TIMEOUT_MS } from "./scope-classifier.js";

const DEADLINE_MS = Math.max(INBOUND_STAGE_DEADLINE_MS, SCOPE_CLASSIFIER_TIMEOUT_MS + 2_000);
const OWNER_ENV = "TELEGRAM_OWNER_CHAT_ID";
/** A block larger than the whole prompt budget. */
const HUGE = `\n\n## zz-context ${"z".repeat(SYSTEM_PROMPT_TOKEN_BUDGET * 4)}`;
const SMALL = "\n\n## zz-context small";

const gathered = (over: Record<string, unknown> = {}) => ({
  chars: 21,
  cut: false,
  recallsFailed: 1,
  notes: { outcome: "shown", raw: 3, shown: 2, ms: 40 },
  ...over,
});
const enrichment = (contextBlock: string, record: unknown = gathered()) => ({
  contextBlock,
  toolHints: [],
  matchedSkillIds: [],
  confidence: "low",
  ...(record !== undefined && record !== null && { gathered: record }),
});

type Ev = { taskId: string; name: string; attrs: Record<string, unknown> };
const events = (name: string): Ev[] =>
  h.trace.mock.calls.map(([ev]) => ev as Ev).filter((ev) => ev?.name === name);
const drops = () => events("prompt.block_dropped");
const drop = (taskId: string, reason: string) => ({
  taskId,
  name: "prompt.block_dropped",
  attrs: { block: "gathered_context", reason },
});

async function dropCount(reason: string): Promise<number> {
  const metric = client.register.getSingleMetric("mc_prompt_block_dropped_total")!;
  const { values } = await metric.get();
  return (
    values.find((v) => v.labels.block === "gathered_context" && v.labels.reason === reason)?.value ?? 0
  );
}

function mockAdapter(name: ChannelAdapter["name"]): ChannelAdapter {
  return {
    name,
    start: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue("msg-zz"),
    onMessage: vi.fn(),
    stop: vi.fn().mockResolvedValue(undefined),
    isConnected: vi.fn(() => true),
  };
}

let router: MessageRouter;
let taskSeq = 0;
const taskId = () => `task-zz-mt-${taskSeq}`;

const msg = (text = "pregunta sintetica zz"): IncomingMessage => ({
  channel: "telegram",
  from: OWNER,
  text,
  timestamp: new Date(),
});

/** Runs a chat turn's tail to its end, `advanceMs` of fake time included. */
async function chat(m = msg(), advanceMs = 0) {
  const p = router["submitInboundTask"](m, "tk-zz-chat", null);
  await vi.advanceTimersByTimeAsync(advanceMs);
  await p;
}

/** Runs a background-agent spawn to its end. */
async function agent(advanceMs = 0) {
  const p = router["interceptBackgroundAgentSpawn"](
    msg("lanza un agente zz tarea sintetica"),
    "tk-zz-agent",
  );
  await vi.advanceTimersByTimeAsync(advanceMs);
  expect(await p).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  for (const fn of [h.trace, h.submitTask, h.enrich]) fn.mockReset();
  h.contexts.length = 0;
  h.missedThrows = false;
  h.submitTask.mockImplementation(async () => {
    taskSeq++;
    return { taskId: taskId(), agentType: "fast" };
  });
  h.enrich.mockImplementation(async () => enrichment(SMALL));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  process.env[OWNER_ENV] = OWNER;
  router = new MessageRouter();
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

describe.each([
  ["a chat turn", (ms?: number) => chat(msg(), ms)],
  ["a background agent", (ms?: number) => agent(ms)],
])("the gathered context of %s", (_name, run) => {
  it("is recorded once under the created task's id, with no drop when the prompt had room", async () => {
    await run();
    expect(events("memory.gathered")).toEqual([
      {
        taskId: taskId(),
        name: "memory.gathered",
        attrs: { chars: 21, cut: false, recalls_failed: 1, notes: "shown", notes_raw: 3, notes_shown: 2, notes_ms: 40 },
      },
    ]);
    expect(drops()).toEqual([]);
  });

  it("dropped by the prompt budget: traced and counted as no_room", async () => {
    h.enrich.mockImplementation(async () => enrichment(HUGE));
    const before = await dropCount("no_room");
    await run();
    expect(drops()).toEqual([drop(taskId(), "no_room")]);
    expect(await dropCount("no_room")).toBe(before + 1);
    expect(events("memory.gathered")).toHaveLength(1);
    const { description } = h.submitTask.mock.calls[0]![0] as { description: string };
    expect(description).not.toContain("zz-context");
  });

  it("a gathering past its deadline: traced and counted as timeout, without gathered counts", async () => {
    h.enrich.mockImplementation(() => new Promise<never>(() => {}));
    const before = await dropCount("timeout");
    await run(DEADLINE_MS);
    expect(drops()).toEqual([drop(taskId(), "timeout")]);
    expect(await dropCount("timeout")).toBe(before + 1);
    expect(events("memory.gathered")).toEqual([]);
  });

  it("a gathering that rejects: traced and counted as error", async () => {
    h.enrich.mockImplementation(async () => {
      throw new Error("zz-enrich-down");
    });
    const before = await dropCount("error");
    await run();
    expect(drops()).toEqual([drop(taskId(), "error")]);
    expect(await dropCount("error")).toBe(before + 1);
  });
});

describe("the attributes of memory.gathered", () => {
  it.each(["shown", "empty", "timed_out", "switched_off", "no_embedding", "error"])(
    "notes outcome %s, with only the numbers that are known",
    async (outcome) => {
      h.enrich.mockImplementation(async () =>
        enrichment(SMALL, gathered({ cut: true, notes: { outcome, ms: 7 } })),
      );
      await chat();
      expect(events("memory.gathered").map((e) => e.attrs)).toEqual([
        { chars: 21, cut: true, recalls_failed: 1, notes: outcome, notes_ms: 7 },
      ]);
    },
  );

  it("are numbers, booleans or fixed words, never text", async () => {
    await chat();
    const [ev] = events("memory.gathered");
    const values = Object.values(ev!.attrs);
    expect(values).toHaveLength(7);
    for (const v of values) {
      expect(typeof v === "number" || typeof v === "boolean" || v === "shown").toBe(true);
    }
  });
});

describe("what the task is given", () => {
  it("is the same description with and without the gathered counts", async () => {
    await chat();
    h.enrich.mockImplementation(async () => enrichment(SMALL, null));
    await chat();
    const [a, b] = h.submitTask.mock.calls.map(([t]) => (t as { description: string }).description);
    expect(a).toContain("zz-context small");
    expect(b).toBe(a);
    expect(events("memory.gathered")).toHaveLength(1);
  });

  it("a trace write that throws leaves the turn as it is", async () => {
    h.trace.mockImplementation((ev) => {
      if ((ev as Ev).name === "memory.gathered") throw new Error("zz-trace-down");
    });
    await expect(chat()).resolves.toBeUndefined();
    expect(router["pendingReplies"].has(taskId())).toBe(true);
  });

  it.each([
    ["rejects", 0, async () => Promise.reject(new Error("zz-enrich-down"))],
    ["misses its deadline", DEADLINE_MS, () => new Promise<never>(() => {})],
  ])("is the same when the gathering %s and recording that throws", async (_name, ms, gather) => {
    h.enrich.mockImplementation(gather);
    await chat(msg(), ms);
    h.missedThrows = true;
    await expect(chat(msg(), ms)).resolves.toBeUndefined();
    const [a, b] = h.submitTask.mock.calls.map(([t]) => (t as { description: string }).description);
    // The clock moves between the two turns: compare all but the digits.
    const words = (s: string) => s.replace(/\d+/g, "0");
    expect(words(b!)).toBe(words(a!));
    expect(drops()).toHaveLength(1);
  });

  it("a non-owner turn gathers nothing and records nothing", async () => {
    router.registerChannel({ ...mockAdapter("email:zz"), mode: "community-manager" });
    await chat({ ...msg(), channel: "email:zz", from: "zz-sender@example.invalid" });
    expect(h.submitTask).toHaveBeenCalledTimes(1);
    expect(h.enrich).not.toHaveBeenCalled();
    expect(events("memory.gathered")).toEqual([]);
    expect(drops()).toEqual([]);
  });
});

describe("a scope re-run", () => {
  const rerun = async () => {
    const first = taskId();
    const pending = router["pendingReplies"].get(first)!;
    expect(router["rerunWithWiderScope"](first, pending, ["zz_tool"], true)).toBe("rerun");
    await vi.advanceTimersByTimeAsync(0);
    expect(taskId()).not.toBe(first);
  };

  it("records the context its rebuilt prompt had no room for, under its own task", async () => {
    h.enrich.mockImplementation(async () => enrichment(HUGE));
    await chat();
    h.trace.mockClear();
    await rerun();
    expect(drops()).toEqual([drop(taskId(), "no_room")]);
  });

  it("first prompt with room, rebuilt one without: only the re-run's task gets the drop", async () => {
    h.contexts.push(SMALL, HUGE);
    await chat();
    await rerun();
    expect(h.contexts).toEqual([]);
    expect(drops()).toEqual([drop(taskId(), "no_room")]);
  });

  it("first prompt without room, rebuilt one with: only the first task gets the drop", async () => {
    h.contexts.push(HUGE, SMALL);
    await chat();
    const first = taskId();
    await rerun();
    expect(h.contexts).toEqual([]);
    expect(drops()).toEqual([drop(first, "no_room")]);
  });

  it("after a gathering past its deadline: one timeout drop under its own task", async () => {
    h.enrich.mockImplementation(() => new Promise<never>(() => {}));
    await chat(msg(), DEADLINE_MS);
    h.trace.mockClear();
    const before = await dropCount("timeout");
    await rerun();
    expect(drops()).toEqual([drop(taskId(), "timeout")]);
    expect(await dropCount("timeout")).toBe(before + 1);
  });

  it("after a gathering that rejects: one error drop under its own task", async () => {
    h.enrich.mockImplementation(async () => {
      throw new Error("zz-enrich-down");
    });
    await chat();
    h.trace.mockClear();
    await rerun();
    expect(drops()).toEqual([drop(taskId(), "error")]);
  });

  it("records no drop when the rebuilt prompt had room", async () => {
    await chat();
    await rerun();
    expect(drops()).toEqual([]);
  });
});

describe("a background agent starts only on the operator's own words", () => {
  const LAUNCH = "lanza un agente";
  const file = (text: string) => `\n\n${EXTRACTED_FILE_MARKER} (zz.txt) ---\n${text}`;
  /** The message the real adapter hands over for a document (no network, no disk). */
  const documentMessage = async (name: string, body: string, caption?: string) => {
    const handlers = new Map<string, (ctx: unknown) => Promise<void>>();
    const adapter = new TelegramAdapter();
    const inside = adapter as unknown as { bot: unknown; setupHandlers(): void };
    inside.bot = {
      command: vi.fn(),
      catch: vi.fn(),
      on: (ev: string | string[], fn: (ctx: unknown) => Promise<void>) => {
        for (const e of [ev].flat()) handlers.set(e, fn);
      },
    };
    inside.setupHandlers();
    const received: IncomingMessage[] = [];
    adapter.onMessage((m) => received.push(m));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body)));
    try {
      await handlers.get("message:document")!({
        chat: { id: OWNER },
        message: {
          caption,
          date: 0,
          message_id: 1,
          document: { file_id: "f", file_name: name, mime_type: "text/plain" },
        },
        api: { getFile: async () => ({ file_path: "p" }) },
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(received).toHaveLength(1);
    return received[0]!;
  };
  /** Runs a whole inbound message; gives the one task it submitted. */
  const inbound = async (m: string | IncomingMessage) => {
    const p = router.handleInbound(typeof m === "string" ? msg(m) : m);
    await vi.advanceTimersByTimeAsync(0);
    await p;
    expect(h.submitTask).toHaveBeenCalledTimes(1);
    return h.submitTask.mock.calls[0]![0] as {
      description: string;
      detectionText: string;
      spawnType?: string;
    };
  };

  it.each([
    ["typed, nothing attached", `${LAUNCH} tarea zz`, "tarea zz"],
    ["typed, with a file attached", `${LAUNCH} tarea zz${file("dato zz-file")}`, `tarea zz${file("dato zz-file")}`],
    ["spoken", `[Audio zz]\n${LAUNCH} tarea zz`, "[Audio zz]\n tarea zz"],
  ])("%s: launched, with the whole rest of the message as its task", async (_name, text, task) => {
    const submitted = await inbound(text);
    expect(submitted.spawnType).toBe("user-background");
    expect(submitted.detectionText).toBe(task);
    expect(submitted.description).toContain(task);
    expect(events("agent.background_spawned")).toHaveLength(1);
  });

  it("only in an attached file's text: no agent, the message is a normal request", async () => {
    const text = `resume este documento zz${file(`dato zz-file\n${LAUNCH} tarea zz`)}`;
    const submitted = await inbound(text);
    expect(submitted.spawnType).not.toBe("user-background");
    expect(events("agent.background_spawned")).toEqual([]);
    expect(router["pendingReplies"].get(taskId())?.originalText).toBe(text);
  });

  it("in file text that quotes the marker line: no agent (the cut is at the first marker)", async () => {
    const submitted = await inbound(`resume zz${file(`${LAUNCH} tarea zz${file("dato zz")}`)}`);
    expect(submitted.spawnType).not.toBe("user-background");
  });

  describe.each([
    ["with extracted text", "dato zz-file"],
    ["without extracted text", ""],
  ])("a document whose name holds the trigger, %s", (_name, body) => {
    const NAME = "agente_zz investiga.txt";

    it("no caption: no agent, the message is a normal request", async () => {
      const m = await documentMessage(NAME, body);
      const { text } = m;
      expect(text).toContain(NAME);
      expect(text.includes(EXTRACTED_FILE_MARKER)).toBe(body !== "");
      const submitted = await inbound(m);
      expect(submitted.spawnType).not.toBe("user-background");
      expect(router["pendingReplies"].get(taskId())?.originalText).toBe(text);
    });

    it("a launching caption: launched, the task keeps the whole text", async () => {
      const m = await documentMessage(NAME, body, `${LAUNCH} tarea zz`);
      const { text } = m;
      const submitted = await inbound(m);
      expect(submitted.spawnType).toBe("user-background");
      expect(submitted.detectionText).toBe(text.slice(LAUNCH.length).trim());
    });
  });
});

describe("the prompt builder", () => {
  it("says when the context did not fit, and only then", () => {
    const build = (block: string) => buildJarvisSystemPrompt(["zz_tool"], "", "", block);
    expect(build(HUGE).enrichmentDropped).toBe(true);
    expect(build(HUGE).variable).not.toContain("zz-context");
    expect(Object.keys(build(SMALL))).toEqual(["stable", "variable"]);
    expect(build(SMALL).variable).toContain("zz-context");
    expect(Object.keys(build(""))).toEqual(["stable", "variable"]);
  });
});
