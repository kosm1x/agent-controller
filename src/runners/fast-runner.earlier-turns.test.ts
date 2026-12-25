/**
 * Fast runner, SDK path — how the conversation's earlier turns read in the
 * one prompt string the SDK gets: the operator's turns are dated and
 * labelled, the agent's carry their own label only, and the current message
 * stays as it was written. The SDK call records its prompt and then fails,
 * which ends the run. Every module that reads a store is a stand-in.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationTurn } from "./types.js";

const h = vi.hoisted(() => ({
  sdk: vi.fn(async (_q: { prompt: string; systemPrompt?: string; images?: unknown[] }) => {
    throw new Error("synthetic end of run");
  }),
  /** A second text block for every message with content blocks; none by default. */
  secondBlock: "",
}));

vi.mock("./fast-runner-messages.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./fast-runner-messages.js")>();
  return {
    ...original,
    buildFastRunnerMessages: async (...args: Parameters<typeof original.buildFastRunnerMessages>) => {
      const messages = await original.buildFastRunnerMessages(...args);
      for (const { content } of messages) {
        if (h.secondBlock && Array.isArray(content)) content.push({ type: "text", text: h.secondBlock });
      }
      return messages;
    },
  };
});

vi.mock("../dispatch/dispatcher.js", () => ({ registerRunner: vi.fn() }));
vi.mock("../config.js", () => ({
  getConfig: () => ({
    inferencePrimaryProvider: "claude-sdk",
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
  inferWithTools: vi.fn(),
  inferWithToolsLastline: vi.fn(),
  sdkLastline: () => null,
  lastlineEligible: () => false,
}));
vi.mock("../inference/claude-sdk.js", () => ({
  queryClaudeSdk: h.sdk,
  toolSearchEnabled: () => false,
}));
vi.mock("../intelligence/scope-telemetry.js", () => ({
  recordToolExecution: vi.fn(),
  recordToolRepairs: vi.fn(),
}));
vi.mock("./checkpoint.js", () => ({ writeCheckpoint: vi.fn() }));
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
    throw new Error("earlier-turns test: database access");
  },
}));

import { turnTagNote } from "../lib/turn-text.js";
import { fastRunner } from "./fast-runner.js";

/** 2026-03-15 03:07 UTC is still 2026-03-14 in Mexico City. */
const exchangeAt = Date.UTC(2026, 2, 15, 3, 7);
const dated: ConversationTurn[] = [
  { role: "user", content: "zz-first", exchangeAt },
  { role: "assistant", content: "zz-reply-one", exchangeAt },
  { role: "user", content: "zz-picture", imageUrl: "data:image/png;base64,AAAA", exchangeAt },
  { role: "assistant", content: "zz-reply-two", exchangeAt },
  { role: "user", content: "zz-undated" },
  { role: "assistant", content: "zz-reply-three" },
  { role: "user", content: "zz-current" },
];

const sdkCall = async (conversationHistory: ConversationTurn[]) => {
  h.sdk.mockClear();
  await fastRunner.execute({
    taskId: "task-zz-turns",
    runId: "run-zz-turns",
    title: "zz-title",
    description: "zz-description",
    interactive: false,
    tools: ["zz_tool"],
    conversationHistory,
  });
  expect(h.sdk).toHaveBeenCalledTimes(1);
  return h.sdk.mock.calls[0]![0];
};

beforeEach(() => {
  h.secondBlock = "";
  for (const m of ["log", "warn", "error"] as const)
    vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("fast runner, SDK prompt: earlier turns", () => {
  it("names the speaker of every earlier turn and dates the operator's", async () => {
    const { prompt, images } = await sdkCall(dated);
    expect(prompt.slice(prompt.indexOf("[2026-"))).toBe(
      [
        "[2026-03-14 21:07] Usuario: zz-first",
        "[Previous response]: zz-reply-one",
        "[2026-03-14 21:07] Usuario: zz-picture",
        "[Previous response]: zz-reply-two",
        "Usuario: zz-undated",
        "[Previous response]: zz-reply-three",
        "zz-current",
      ].join("\n\n"),
    );
    expect(images).toHaveLength(1);
  });

  it("explains the dates once, directly before the turns; the system prompt is byte-identical without dates", async () => {
    const one = await sdkCall(dated);
    const plain = await sdkCall(dated.map(({ exchangeAt: _at, ...turn }) => turn));
    const note = turnTagNote(dated);
    expect(one.prompt.split(note)).toHaveLength(2);
    expect(one.prompt).toContain(`${note}\n\n[2026-03-14 21:07] Usuario: zz-first`);
    expect(plain.prompt).not.toContain("HH:MM");
    expect(one.systemPrompt).toContain("zz-kb-stable");
    expect(one.systemPrompt).toBe(plain.systemPrompt);
    expect(one.prompt.replace(`${note}\n\n`, "").replaceAll("[2026-03-14 21:07] ", "")).toBe(plain.prompt);
  });

  it("labels the first text block of an earlier turn only", async () => {
    h.secondBlock = "zz-second-block";
    const { prompt } = await sdkCall(dated);
    expect(prompt).toContain("[2026-03-14 21:07] Usuario: zz-picture\n\nzz-second-block\n\n[Previous response]: zz-reply-two");
  });

  it("a first message has neither label nor tag nor explaining line", async () => {
    const { prompt } = await sdkCall([{ role: "user", content: "zz-current", exchangeAt }]);
    expect(prompt.endsWith("zz-current")).toBe(true);
    expect(prompt).not.toContain("Usuario");
    expect(prompt).not.toContain("HH:MM");
  });
});
