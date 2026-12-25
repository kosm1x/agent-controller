/**
 * An earlier long reply that names its task, in the text each consumer of a
 * conversation builds for the model: the fast runner's messages and SDK prompt,
 * and the prompt of the single-text runners. The SDK call records its prompt
 * and then fails, which ends the run. Every module that reads a store is a
 * stand-in, as in fast-runner.earlier-turns.test.ts.
 */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ConversationTurn } from "./types.js";

const h = vi.hoisted(() => ({
  sdk: vi.fn(async (_q: { prompt: string }) => {
    throw new Error("synthetic end of run");
  }),
  precedent: vi.fn((_turns: unknown) => ""),
  built: [] as { role: string; content: unknown }[],
}));

vi.mock("./fast-runner-messages.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("./fast-runner-messages.js")>();
  return {
    ...original,
    buildFastRunnerMessages: async (...args: Parameters<typeof original.buildFastRunnerMessages>) => {
      const messages = await original.buildFastRunnerMessages(...args);
      h.built = messages.map(({ role, content }) => ({ role, content }));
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
vi.mock("../messaging/precedent.js", () => ({ buildPrecedentBlock: h.precedent }));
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
    throw new Error("reply-pointer test: database access");
  },
}));

import { pointerLine } from "../lib/turn-text.js";
import { renderConversationContext } from "./conversation-context.js";
import { fastRunner } from "./fast-runner.js";

const taskId = "0a1b2c3d-1111-4222-8333-abcdefabcdef";
const long = `${"a".repeat(3000)}…`;
const head = `${"a".repeat(1200)}…\n\n${pointerLine(taskId)}`;
const turns = (extra: Partial<ConversationTurn>): ConversationTurn[] => [
  { role: "user", content: "zz-q1" },
  { role: "assistant", content: long, ...extra },
  { role: "user", content: "zz-q2" },
  { role: "assistant", content: long, ...extra },
  { role: "user", content: "zz-current" },
];
const marked = turns({ taskId, replyCut: true });

const run = async (conversationHistory: ConversationTurn[]) => {
  h.sdk.mockClear();
  h.precedent.mockClear();
  await fastRunner.execute({
    taskId: "task-zz-pointer",
    runId: "run-zz-pointer",
    title: "zz-title",
    description: "zz-description",
    interactive: false,
    tools: ["zz_tool"],
    conversationHistory,
  });
  expect(h.sdk).toHaveBeenCalledTimes(1);
  return h.sdk.mock.calls[0]![0].prompt;
};

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("the fast runner's messages hold the older reply's opening and pointer, and the newest reply whole", async () => {
  await run(marked);
  expect(h.built.slice(-5)).toEqual([
    { role: "user", content: "zz-q1" },
    { role: "assistant", content: head },
    { role: "user", content: "zz-q2" },
    { role: "assistant", content: long },
    { role: "user", content: "zz-current" },
  ]);
});

it("the SDK prompt holds the same text", async () => {
  expect(await run(marked)).toContain(
    ["zz-q1", `[Previous response]: ${head}`, "Usuario: zz-q2", `[Previous response]: ${long}`, "zz-current"].join("\n\n"),
  );
});

it("the prompt of the single-text runners holds both replies as they are", () => {
  expect(renderConversationContext(marked)).toContain(
    `Usuario: zz-q1\nJarvis: ${long}\nUsuario: zz-q2\nJarvis: ${long}\nUsuario: zz-current`,
  );
  expect(renderConversationContext(marked)).toBe(renderConversationContext(turns({})));
});

it("the precedent helper gets the turns uncut by the opening", async () => {
  await run(marked);
  const given = h.precedent.mock.calls[0]![0] as ConversationTurn[];
  expect(given.map((t) => t.content)).toEqual(turns({}).map((t) => t.content));
});

it("a history without ids gives every consumer the replies as they are", async () => {
  expect(await run(turns({}))).toContain(`[Previous response]: ${long}\n\nUsuario: zz-q2`);
  expect(renderConversationContext(turns({}))).toContain(`Jarvis: ${long}\nUsuario: zz-q2`);
});
