/**
 * Fast runner, chat-API path — the block with the message the operator answers
 * is part of the current message the model reads. Everything else the runner
 * takes from that message is the same as for a message without the block. The
 * inference call is a stand-in that ends at its round limit. Every module that
 * reads a store is a stand-in (as in fast-runner.silence-line.test.ts).
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../inference/adapter.js";
import type { ConversationTurn } from "./types.js";

const h = vi.hoisted(() => ({
  infer: vi.fn(async (..._a: unknown[]): Promise<unknown> => undefined),
  writeCheckpoint: vi.fn((..._a: unknown[]): void => undefined),
  recallQuery: vi.fn((_text: string): string => "zz-query"),
  shadowKbRows: vi.fn((..._a: unknown[]): void => undefined),
  shadowMemoryRecall: vi.fn((..._a: unknown[]): void => undefined),
  kbSections: vi.fn((..._a: unknown[]) => ({ stable: "zz-kb-stable", variable: null })),
  evidence: vi.fn((..._a: unknown[]): void => undefined),
  guard: vi.fn((..._a: unknown[]): boolean => false),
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
vi.mock("./hallucination-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./hallucination-guard.js")>()),
  detectsHallucinatedExecution: h.guard,
}));
vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));
vi.mock("../observability/prometheus.js", () => ({
  recordFastRetryOutcome: vi.fn(),
  recordMemoryInjection: vi.fn(),
}));
vi.mock("../lib/v8-4/numbers.js", () => ({ recordInjectedEvidence: h.evidence }));
vi.mock("../inference/guards.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/guards.js")>()),
  isReadOnlyTool: () => false,
}));
vi.mock("../messaging/kb-injection.js", () => ({
  buildKnowledgeBaseSection: () => null,
  buildKnowledgeBaseSections: h.kbSections,
  conditionMatches: () => false,
}));
vi.mock("../memory/essentials.js", () => ({ getEssentialFacts: () => "" }));
vi.mock("../memory/jme.js", () => ({
  queryMemory: async () => [{ category: "zz-cat", factText: "zz-fact", ts: 1_767_236_645_000 }],
  orderForInjection: (f: unknown[]) => f,
  jmeRecallQuery: h.recallQuery,
}));
vi.mock("../jev/shadow-kb.js", () => ({ shadowKbRows: h.shadowKbRows }));
vi.mock("../jev/shadow.js", () => ({ shadowMemoryRecall: h.shadowMemoryRecall }));
vi.mock("../db/index.js", () => ({
  getDatabase: () => {
    throw new Error("quoted test: database access");
  },
}));

import { quotedBlock, silenceLine } from "../lib/turn-text.js";
import { fastRunner } from "./fast-runner.js";

const exchangeAt = Date.UTC(2026, 2, 15, 3, 7);
const earlier: ConversationTurn[] = [
  { role: "user", content: "zz-first /zz/dir/first.md", exchangeAt },
  { role: "assistant", content: "zz-reply", exchangeAt },
];
const LINE = silenceLine([...earlier, { role: "user", content: "" }], exchangeAt + 5 * 3_600_000);
const HEAD = `[Hoy: 2026-03-15 (domingo), 02:07 CDMX]${LINE}`;
const OWN_TEXT = "[Hoy: 2026-03-15 (domingo), 02:07 CDMX]\n\nzz";
const BLOCK = quotedBlock({
  text: "zz-citado: revisa el reporte de estado, 987,654 pesos, /zz/dir/citado.md https://zz.example/citado",
  own: true,
});

/** Runs a short message with the given block before it; returns what each reader got. */
const run = async (block: string) => {
  for (const fn of Object.values(h)) fn.mockClear();
  await fastRunner.execute({
    taskId: "task-zz-quoted",
    runId: "run-zz-quoted",
    title: "zz-title",
    description: "zz-description",
    interactive: false,
    tools: ["zz_tool"],
    conversationHistory: [...earlier, { role: "user", content: `${HEAD}\n\n${block}zz` }],
  });
  const [messages, , , options] = h.infer.mock.calls[0]! as [
    ChatMessage[],
    unknown,
    unknown,
    { skipToolNudge: boolean },
  ];
  const at = messages.map((m) => m.role).lastIndexOf("user");
  return {
    current: messages[at]!.content,
    otherMessages: messages.filter((_, i) => i !== at),
    skipToolNudge: options.skipToolNudge,
    factsQuery: h.recallQuery.mock.calls.map(([text]) => text),
    knowledgeShadow: h.shadowKbRows.mock.calls.map(([, text]) => text),
    memoryShadow: h.shadowMemoryRecall.mock.calls.map(([, text]) => text),
    knowledgeSelection: h.kbSections.mock.calls.map(([, text]) => text),
    evidence: h.evidence.mock.calls,
    guard: h.guard.mock.calls.map(([, , text]) => text),
    checkpoint: h.writeCheckpoint.mock.calls.map(
      ([saved]) => (saved as { userMessage: string }).userMessage,
    ),
  };
};

beforeEach(() => {
  h.infer.mockResolvedValue({
    content: "zz-partial",
    messages: [],
    totalUsage: { prompt_tokens: 1, completion_tokens: 1 },
    toolRepairs: [],
    exitReason: "max_rounds",
    roundsCompleted: 1,
    contextPressure: 0,
  });
  for (const m of ["log", "warn", "error"] as const)
    vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("fast runner: a current message with the message it answers", () => {
  it("the model reads the block whole", async () => {
    expect(BLOCK).toContain("987,654");
    expect((await run(BLOCK)).current).toBe(`${HEAD}\n\n${BLOCK}zz`);
  });

  it.each([
    ["the facts query", "factsQuery", [OWN_TEXT]],
    ["the knowledge-rows shadow", "knowledgeShadow", [OWN_TEXT]],
    ["the memory-recall shadow", "memoryShadow", [OWN_TEXT]],
    ["the checkpoint of a capped run", "checkpoint", [OWN_TEXT]],
    ["the short-message test", "skipToolNudge", true],
    ["the selection of knowledge rows", "knowledgeSelection", [`${HEAD}\n\nzz`]],
  ] as const)("%s gets the operator's text alone", async (_name, reader, expected) => {
    expect((await run(BLOCK))[reader]).toEqual(expected);
  });

  it.each([
    ["the short-message test", "skipToolNudge", true],
    ["the checkpoint of a capped run", "checkpoint", [OWN_TEXT]],
    ["the facts query", "factsQuery", [OWN_TEXT]],
  ] as const)("%s gets the operator's text alone when the quoted text is the line about a long silence", async (_name, reader, expected) => {
    const block = quotedBlock({ text: LINE.trim(), own: true });
    expect(block).toContain(`\n${LINE.trim()}\n`);
    expect((await run(block))[reader]).toEqual(expected);
  });

  it("the claimed-write guard gets the operator's text alone", async () => {
    const { guard } = await run(BLOCK);
    expect(guard.length).toBeGreaterThan(0);
    expect(new Set(guard)).toEqual(new Set([`${HEAD}\n\nzz`]));
  });

  it("the evidence and every other message to the model are the same as without the block", async () => {
    const plain = await run("");
    const quoted = await run(BLOCK);
    expect(plain.evidence).toHaveLength(1);
    expect(quoted.evidence).toEqual(plain.evidence);
    expect(JSON.stringify(plain.otherMessages)).toContain("first.md");
    expect(quoted.otherMessages).toEqual(plain.otherMessages);
  });
});
