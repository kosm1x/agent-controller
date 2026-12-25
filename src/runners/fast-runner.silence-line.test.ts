/**
 * Fast runner, chat-API path — the line about a long silence is part of the
 * current message the model reads, and of neither text the runner takes from
 * that message for itself: the one that decides whether it is a short
 * conversational message, and the one a capped run's checkpoint stores. The
 * inference call is a stand-in that ends at its round limit. Every module that
 * reads a store is a stand-in (as in fast-runner.earlier-turns.test.ts).
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../inference/adapter.js";
import type { ConversationTurn } from "./types.js";

const h = vi.hoisted(() => ({
  infer: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  writeCheckpoint: vi.fn((..._a: unknown[]): void => undefined),
}));

vi.mock("../dispatch/dispatcher.js", () => ({ registerRunner: vi.fn() }));
vi.mock("../config.js", () => ({
  getConfig: () => ({
    inferencePrimaryProvider: "openai",
    inferenceContextLimit: 200_000,
    compressionThreshold: 0.85,
  }),
}));
vi.mock("../tools/registry.js", () => ({
  writeTargetKeys: () => [],
  toolRegistry: {
    getDefinitions: () => [
      {
        type: "function",
        function: { name: "zz_tool", description: "zz", parameters: { type: "object", properties: {} } },
      },
    ],
    getDeferredCatalog: () => null,
    get: () => undefined,
    has: () => false,
    findClosest: () => null,
  },
}));
vi.mock("../inference/adapter.js", () => ({
  inferWithTools: h.infer,
  inferWithToolsLastline: vi.fn(),
  sdkLastline: () => null,
  lastlineEligible: () => false,
}));
vi.mock("../inference/claude-sdk.js", () => ({
  queryClaudeSdk: vi.fn(),
  toolSearchEnabled: () => false,
}));
vi.mock("../intelligence/scope-telemetry.js", () => ({
  recordToolExecution: vi.fn(),
  recordToolRepairs: vi.fn(),
}));
vi.mock("./checkpoint.js", () => ({ writeCheckpoint: h.writeCheckpoint }));
vi.mock("./prompt-dump.js", () => ({ dumpPrompt: vi.fn() }));
vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));
vi.mock("../observability/prometheus.js", () => ({
  recordFastRetryOutcome: vi.fn(),
  recordMemoryInjection: vi.fn(),
}));
vi.mock("../lib/v8-4/numbers.js", () => ({ recordInjectedEvidence: vi.fn() }));
vi.mock("../inference/guards.js", () => ({ isReadOnlyTool: () => false }));
vi.mock("../messaging/kb-injection.js", () => ({
  buildKnowledgeBaseSection: () => null,
  buildKnowledgeBaseSections: () => ({ stable: "zz-kb-stable", variable: null }),
  conditionMatches: () => false,
}));
vi.mock("../messaging/precedent.js", () => ({ buildPrecedentBlock: () => "" }));
vi.mock("../memory/essentials.js", () => ({ getEssentialFacts: () => "" }));
vi.mock("../memory/jme.js", () => ({
  queryMemory: async () => [],
  orderForInjection: (f: unknown[]) => f,
  jmeRecallQuery: () => null,
}));
vi.mock("../jev/shadow-kb.js", () => ({ shadowKbRows: vi.fn() }));
vi.mock("../jev/shadow.js", () => ({ shadowMemoryRecall: vi.fn() }));
vi.mock("../db/index.js", () => ({
  getDatabase: () => {
    throw new Error("silence-line test: database access");
  },
}));

import { silenceLine } from "../lib/turn-text.js";
import { fastRunner } from "./fast-runner.js";

const exchangeAt = Date.UTC(2026, 2, 15, 3, 7);
const earlier: ConversationTurn[] = [
  { role: "user", content: "zz-first", exchangeAt },
  { role: "assistant", content: "zz-reply", exchangeAt },
];
const LINE = silenceLine([...earlier, { role: "user", content: "" }], exchangeAt + 5 * 3_600_000);
const TIME_LINE = "[Hoy: 2026-03-15 (domingo), 02:07 CDMX]";

/** Runs a short message after the time line and the given silence line; returns what the inference call got. */
const run = async (line: string) => {
  await fastRunner.execute({
    taskId: "task-zz-silence",
    runId: "run-zz-silence",
    title: "zz-title",
    description: "zz-description",
    interactive: false,
    tools: ["zz_tool"],
    conversationHistory: [...earlier, { role: "user", content: `${TIME_LINE}${line}\n\nzz` }],
  });
  const [messages, , , options] = h.infer.mock.calls[0]! as [
    ChatMessage[],
    unknown,
    unknown,
    { skipToolNudge: boolean },
  ];
  return { current: messages.filter((m) => m.role === "user").at(-1)!.content, options };
};

beforeEach(() => {
  h.infer.mockReset().mockResolvedValue({
    content: "zz-partial",
    messages: [],
    totalUsage: { prompt_tokens: 1, completion_tokens: 1 },
    toolRepairs: [],
    exitReason: "max_rounds",
    roundsCompleted: 1,
    contextPressure: 0,
  });
  h.writeCheckpoint.mockReset();
  for (const m of ["log", "warn", "error"] as const)
    vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("fast runner: a current message with the line about a long silence", () => {
  it.each([
    ["without the line", ""],
    ["with it", LINE],
  ])("a short message counts as conversational %s, and the model reads it whole", async (_name, line) => {
    const { current, options } = await run(line);
    expect(LINE).not.toBe("");
    expect(current).toBe(`${TIME_LINE}${line}\n\nzz`);
    expect(options.skipToolNudge).toBe(true);
  });

  it("the checkpoint of a capped run stores the message without the line", async () => {
    await run(LINE);
    expect(h.writeCheckpoint).toHaveBeenCalledTimes(1);
    expect(h.writeCheckpoint.mock.calls[0]![0]).toMatchObject({
      exitReason: "max_rounds",
      userMessage: `${TIME_LINE}\n\nzz`,
    });
  });
});
