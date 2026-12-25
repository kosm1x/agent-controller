/**
 * Fast runner — the messages it assembles for the model, pinned by digest.
 *
 * Each case runs one shape of task through `fastRunner.execute` on the
 * tool-loop path and records two things at the moment the model would be
 * called: the sha256 of `JSON.stringify` of the messages array, and the
 * ordered calls the run made to the recording stand-ins below (their names
 * as a readable list; their arguments, together with those of the
 * essentials and precedent reads, as a second sha256; an error counts as
 * its message, a function as a placeholder). The messages digest covers the
 * system and user texts the runner adds (the system texts, the status
 * suffix, the recall block header and fact lines, the task template, the
 * data-guard texts, the vision content shape and the cache flags) together
 * with the synthetic fixtures of this file.
 *
 * A deliberate change of any of those texts, or of the order or flags of the
 * messages, turns the digests red with two hashes and no readable diff. The
 * maintainer then re-derives the digests from the values the failure output
 * reports as received; the repository's rule for prompt changes applies to
 * the change itself.
 *
 * Faked for the whole file: the tool-loop and SDK calls, the config, the tool
 * registry, the dispatcher, trace, metrics, the drop counter, the evidence
 * record, telemetry, checkpoint, prompt dump, the knowledge-base, precedent,
 * essentials and recall modules, the recall deadline (no real timer), the two
 * shadow modules, the read-only tool rule, the data-guard helpers, the
 * confirmation verbs, the secret scrub, and the database (an access throws
 * and fails the test).
 */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "../inference/adapter.js";
import type { ConversationTurn, RunnerInput } from "./types.js";

interface Fixture {
  definitions: number;
  essentials: string;
  kbSingle: string;
  kbSplit: { stable: string | null; variable: string | null };
  kbDrop: boolean;
  precedent: string;
  recallQuery: string | null;
  facts: Array<{ category: string; factText: string; ts: number }>;
  recall: "ok" | "timeout" | "error";
  shadowRecallThrows: boolean;
  guard: "off" | "advisory" | "full" | "none";
}

const h = vi.hoisted(() => {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const inputs: Record<string, unknown[]> = {};
  return {
    calls,
    inputs,
    rec: (name: string, args: unknown[]) => {
      calls.push({ name, args });
    },
    fx: {} as Fixture,
  };
});
const dbGuard = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("messages-digest test: database access");
  }),
);

vi.mock("../dispatch/dispatcher.js", () => ({ registerRunner: vi.fn() }));
vi.mock("../config.js", () => ({
  getConfig: vi.fn(() => ({
    inferencePrimaryProvider: "openai",
    inferencePrimaryUrl: "http://127.0.0.1:1",
    inferencePrimaryKey: "test-key",
    inferencePrimaryModel: "test-model",
    inferenceContextLimit: 200_000,
    compressionThreshold: 0.85,
    inferenceTimeoutMs: 30_000,
    inferenceMaxTokens: 4096,
    inferenceMaxRetries: 1,
  })),
}));
vi.mock("../tools/registry.js", async (importOriginal) => ({
  writeTargetKeys: (
    await importOriginal<typeof import("../tools/registry.js")>()
  ).writeTargetKeys,
  toolRegistry: {
    getDefinitions: vi.fn(),
    getDeferredCatalog: vi.fn(),
    get: vi.fn(() => undefined),
    has: vi.fn(() => false),
    findClosest: vi.fn(() => null),
  },
}));
vi.mock("../inference/adapter.js", async (importOriginal) => ({
  inferWithTools: vi.fn(),
  sdkLastline: vi.fn(() => null),
  lastlineEligible: (
    await importOriginal<typeof import("../inference/adapter.js")>()
  ).lastlineEligible,
  inferWithToolsLastline: vi.fn(),
}));
vi.mock("../inference/claude-sdk.js", () => ({
  queryClaudeSdk: vi.fn(),
  toolSearchEnabled: () => false,
}));
vi.mock("../intelligence/scope-telemetry.js", () => ({
  recordToolExecution: vi.fn(),
  recordToolRepairs: vi.fn(),
}));
vi.mock("./checkpoint.js", () => ({ writeCheckpoint: vi.fn() }));
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: (...a: unknown[]) => h.rec("emitTraceEvent", a),
}));
vi.mock("./prompt-dump.js", () => ({ dumpPrompt: vi.fn() }));
vi.mock("../observability/prometheus.js", () => ({
  recordFastRetryOutcome: vi.fn(),
  recordMemoryInjection: (...a: unknown[]) => h.rec("recordMemoryInjection", a),
}));
vi.mock("../observability/failure-counters.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../observability/failure-counters.js")
  >()),
  notePromptBlockDropped: (...a: unknown[]) =>
    h.rec("notePromptBlockDropped", a),
}));
vi.mock("../lib/v8-4/numbers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/v8-4/numbers.js")>()),
  recordInjectedEvidence: (...a: unknown[]) =>
    h.rec("recordInjectedEvidence", a),
}));
vi.mock("../inference/guards.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/guards.js")>()),
  isReadOnlyTool: (name: string) => name.startsWith("read_"),
}));
vi.mock("../messaging/kb-injection.js", () => ({
  buildKnowledgeBaseSection: (...a: unknown[]) => {
    h.rec("buildKnowledgeBaseSection", a);
    return h.fx.kbSingle;
  },
  buildKnowledgeBaseSections: (...a: unknown[]) => {
    h.rec("buildKnowledgeBaseSections", a);
    if (h.fx.kbDrop)
      (a[4] as (block: string, reason: string) => void)(
        "synthetic-block",
        "synthetic-reason",
      );
    return { ...h.fx.kbSplit };
  },
  conditionMatches: vi.fn(() => false),
}));
vi.mock("../messaging/precedent.js", () => ({
  buildPrecedentBlock: (...a: unknown[]) => {
    h.inputs.precedent = a;
    return h.fx.precedent;
  },
}));
vi.mock("../memory/essentials.js", () => ({
  getEssentialFacts: (...a: unknown[]) => {
    h.inputs.essentials = a;
    return h.fx.essentials;
  },
}));
vi.mock("../memory/jme.js", () => ({
  queryMemory: (...a: unknown[]) => {
    h.rec("queryMemory", a);
    return h.fx.recall === "error"
      ? Promise.reject(new Error("synthetic recall failure"))
      : Promise.resolve(h.fx.facts);
  },
  orderForInjection: <T>(facts: T[]) => [...facts].reverse(),
  jmeRecallQuery: (text: string) =>
    h.fx.recallQuery === null ? null : `${h.fx.recallQuery}:${text}`,
}));
vi.mock("../lib/with-timeout.js", () => ({
  withTimeout: (p: Promise<unknown>, ms: number, label: string) => {
    h.rec("withTimeout", [ms, label]);
    return h.fx.recall === "timeout"
      ? Promise.reject(new Error(`${label} timeout`))
      : p;
  },
}));
vi.mock("../jev/shadow-kb.js", () => ({
  shadowKbRows: (...a: unknown[]) => h.rec("shadowKbRows", a),
}));
vi.mock("../jev/shadow.js", () => ({
  shadowMemoryRecall: (...a: unknown[]) => {
    h.rec("shadowMemoryRecall", a);
    if (h.fx.shadowRecallThrows) throw new Error("synthetic shadow failure");
  },
}));
vi.mock("./denue-guard.js", () => ({
  denueGuardText: (input: { title: string }) => `guard check: ${input.title}`,
  mentionsDenue: (text: string) => {
    h.rec("mentionsDenue", [text]);
    return h.fx.guard !== "off";
  },
  highStakesGuardVariant: (...a: unknown[]) => {
    h.rec("highStakesGuardVariant", a);
    return h.fx.guard;
  },
}));
vi.mock("../messaging/confirmation-verbs.js", () => ({
  buildConfirmRegex: vi.fn(() => /confirma/i),
}));
vi.mock("../lib/secret-refs.js", () => ({
  scrubSecrets: (t: string) => t,
  scrubJsonText: (t: string) => t,
  scrubStructured: (v: unknown) => v,
  SecretScrubUnavailableError: class extends Error {},
}));
vi.mock("../db/index.js", () => ({ getDatabase: dbGuard }));

import { fastRunner } from "./fast-runner.js";
import { inferWithTools } from "../inference/adapter.js";
import { toolRegistry } from "../tools/registry.js";
import { CACHE_BREAK_MARKER } from "../messaging/cache-marker.js";
import { turnTagNote } from "../lib/turn-text.js";

const CATALOG = "[DEFERRED TOOLS] synthetic catalog";

const def = (name: string) => ({
  type: "function" as const,
  function: {
    name,
    description: `${name} (synthetic)`,
    parameters: { type: "object", properties: {}, required: [] },
  },
});

const mockInfer = vi.mocked(inferWithTools);
const mockGetDefinitions = vi.mocked(toolRegistry.getDefinitions);
const mockGetCatalog = vi.mocked(toolRegistry.getDeferredCatalog);

const inferResult = () => ({
  content: "STATUS: DONE\nReady.",
  messages: [] as ChatMessage[],
  totalUsage: { prompt_tokens: 1000, completion_tokens: 100 },
  toolRepairs: [] as Array<{ original: string; repaired: string }>,
  exitReason: "done",
  roundsCompleted: 1,
  contextPressure: 0.1,
  compactionApplied: undefined,
  model: "test-model",
});

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");
const argsText = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) => {
    if (v === undefined) return "<undefined>";
    if (typeof v === "function") return "<function>";
    if (v instanceof Error) return { error: v.message };
    return v;
  });

const baseFixture = (): Fixture => ({
  definitions: 3,
  essentials: "",
  kbSingle: "",
  kbSplit: { stable: null, variable: null },
  kbDrop: false,
  precedent: "",
  recallQuery: null,
  facts: [],
  recall: "ok",
  shadowRecallThrows: false,
  guard: "off",
});

const twoFacts = [
  { category: "preference", factText: "synthetic preference fact", ts: Date.UTC(2026, 2, 14, 18) },
  { category: "project", factText: "synthetic project fact", ts: Date.UTC(2026, 2, 15, 18) },
];
const wideFacts = Array.from({ length: 8 }, (_, i) => ({
  category: "note",
  ts: Date.UTC(2026, 2, 1 + i, 18),
  factText: `synthetic wide fact ${i} ${"lorem ".repeat(170)}`,
}));
const oneTurn: ConversationTurn[] = [
  { role: "user", content: "a synthetic question" },
];
const threeTurns: ConversationTurn[] = [
  { role: "user", content: "first synthetic question" },
  { role: "assistant", content: "first synthetic answer" },
  { role: "user", content: "second synthetic question" },
];
const datedTurns: ConversationTurn[] = threeTurns.map((t, i) =>
  i < 2 ? { ...t, exchangeAt: Date.UTC(2026, 2, 15, 3, 7) } : t,
);
const splitDescription = `stable synthetic persona${CACHE_BREAK_MARKER}variable synthetic persona`;

interface Shape {
  name: string;
  input: Partial<RunnerInput>;
  fx: Partial<Fixture>;
  calls: string[];
  digests: readonly [messages: string, calls: string];
}

const SHAPES: Shape[] = [
  {
    name: "chat turn with earlier turns, both knowledge parts, a precedent, recalled facts and a deferred catalog",
    input: {
      description: splitDescription,
      tools: ["read_notes", "write_notes"],
      conversationHistory: threeTurns,
    },
    fx: {
      definitions: 7,
      essentials: "synthetic essentials",
      kbSplit: { stable: "synthetic stable rows", variable: "synthetic conditional rows" },
      kbDrop: true,
      precedent: "synthetic precedent block",
      recallQuery: "query",
      facts: twoFacts,
    },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent prompt.block_dropped",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "recordMemoryInjection",
      "shadowMemoryRecall",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "efd5ef5d20ecaa286c8e7a5ef2a4bf926ce9aded5763c71eb560aee1b265826c",
      "d4ac755f6907e4e3eb4bb62c59336e5ff94692ee9b9048e93d4460925b8fcefe",
    ],
  },
  {
    name: "first chat turn with fragments, both knowledge parts and recalled facts",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: oneTurn,
    },
    fx: {
      essentials: "synthetic fragments header\n• [2026-03-13] synthetic fragment",
      kbSplit: { stable: "synthetic stable rows", variable: "synthetic conditional rows" },
      recallQuery: "query",
      facts: twoFacts,
    },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "recordMemoryInjection",
      "shadowMemoryRecall",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "0cd6a9965b50621febb053b283bfc42c3e740870ce9f90bab1335030f262b22a",
      "8d2b29a4d192ad22a6f59009a51ea81be77e2b025947fa9270ccd583e9439674",
    ],
  },
  {
    name: "chat turn with every optional part absent",
    input: {
      description: "synthetic persona without a marker",
      tools: ["write_notes"],
      conversationHistory: oneTurn,
    },
    fx: {},
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "e3a474c5f1e88393044baf7000dc91944c4d4e410882e4eb54e715e84f130c61",
      "850994186c4777d203d7583c6f8cdf256a6be994977d32fe7c84b3a82272834a",
    ],
  },
  {
    name: "chat turn whose recall misses its deadline",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: oneTurn,
    },
    fx: { recallQuery: "query", facts: twoFacts, recall: "timeout" },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "notePromptBlockDropped",
      "emitTraceEvent prompt.block_dropped",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "7c40adffce247becb4640bb42047219cf754e1c3f99a78261751116c084f6899",
      "3e91106eb046d36eebd784623a15cd9f33b6fe5c1123ab66f167aecad59f825c",
    ],
  },
  {
    name: "chat turn whose recall fails",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: oneTurn,
    },
    fx: { recallQuery: "query", recall: "error" },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "notePromptBlockDropped",
      "emitTraceEvent prompt.block_dropped",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "7c40adffce247becb4640bb42047219cf754e1c3f99a78261751116c084f6899",
      "a8ff7b29476feb58cf46aaa9727a67dc77381e274167a0ff51429f5940a16c6d",
    ],
  },
  {
    name: "chat turn where a throw after the recall block leaves the block in",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: oneTurn,
    },
    fx: { recallQuery: "query", facts: twoFacts, shadowRecallThrows: true },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "recordMemoryInjection",
      "shadowMemoryRecall",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "074c56f14745a2823a0c7b74f4817d0ed0af18c596e4532476933b8515ab0718",
      "11c1f967b40191da2944b3257f378c18b09b11559a86f8e7b090badfc1cd4bec",
    ],
  },
  {
    name: "chat turn whose recalled facts exceed the block budget and whose message exceeds the query cap",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: [
        { role: "user", content: `a long synthetic question ${"ipsum ".repeat(420)}` },
      ],
    },
    fx: { recallQuery: "query", facts: wideFacts },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "recordMemoryInjection",
      "shadowMemoryRecall",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "00cdf7a59c342a48ceefb59c4857ef6035a27da619dcd1255b4d6e6264395858",
      "5da70a6efccacec966d04bf021d06b0a5a93e873938a9bcc03e0515a26b0299c",
    ],
  },
  {
    name: "chat turn with an image on a user turn and on an assistant turn",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: [
        { role: "user", content: "look at this synthetic picture", imageUrl: "data:image/png;base64,AAAA" },
        { role: "assistant", content: "a synthetic description", imageUrl: "data:image/png;base64,BBBB" },
        { role: "user", content: "and now?" },
      ],
    },
    fx: { precedent: "synthetic precedent block" },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "cc16b0d852493d17258c1d062436bb0ccdccef08776d6d85f923ae64dfddcb7e",
      "4074f45c3a1af404026d801bde6947a405e145428cfb2617aad346afb7cc59d2",
    ],
  },
  {
    name: "chat turn whose tools are all read-only",
    input: {
      description: splitDescription,
      tools: ["read_notes", "read_files"],
      conversationHistory: oneTurn,
    },
    fx: {
      kbSingle: "synthetic single section",
      recallQuery: "query",
      facts: twoFacts,
    },
    calls: [
      "buildKnowledgeBaseSection",
      "emitTraceEvent memory.fragments",
      "queryMemory",
      "withTimeout",
      "recordMemoryInjection",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "c7b73871610036fb22cffa4c1277e858780f3b186c14ff8f184b505c63217363",
      "6287472c1247286adda523115ad54657523bab292f6afd92e0989d165b124497",
    ],
  },
  {
    name: "chat turn from an external caller",
    input: {
      description: splitDescription,
      tools: ["read_notes"],
      conversationHistory: threeTurns,
      external: { maxRounds: 2 },
    },
    fx: {
      essentials: "synthetic essentials",
      kbSplit: { stable: "synthetic stable rows", variable: "synthetic conditional rows" },
      precedent: "synthetic precedent block",
      recallQuery: "query",
      facts: twoFacts,
    },
    calls: ["buildKnowledgeBaseSections", "recordInjectedEvidence", "emitTraceEvent memory.thread", "mentionsDenue"],
    digests: [
      "fb18bc04ea27a45fdc66c90856547a062b1ed67cf805bd1160dd8a44a09a5314",
      "09078473ad9aa2fd4ec2423f84984a0fdfb6ae31e052c2332d08c47d2165e729",
    ],
  },
  {
    name: "chat turn with a dated earlier exchange and recalled facts",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: datedTurns,
    },
    fx: { recallQuery: "query", facts: twoFacts },
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "queryMemory",
      "withTimeout",
      "recordMemoryInjection",
      "shadowMemoryRecall",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "48089370c5201b99548571b0e036ef135d065108d7923b88e862040db189b251",
      "8610547dcf4a728fb0d436420fd4ac9f689b305069697eba138f9f6d3948d987",
    ],
  },
  {
    name: "chat turn with a dated earlier exchange and no recalled fact",
    input: {
      description: splitDescription,
      tools: ["write_notes"],
      conversationHistory: datedTurns,
    },
    fx: {},
    calls: [
      "buildKnowledgeBaseSections",
      "emitTraceEvent memory.fragments",
      "shadowKbRows",
      "recordInjectedEvidence",
      "emitTraceEvent memory.thread",
      "mentionsDenue",
    ],
    digests: [
      "5f118867e941fe5c4b0310faa56c411ea15166e5bddadd053ae81564a286ec90",
      "bb2ceffcfcd24b4948986feaff57406d531704342cb208755f4262b1e1cc2f6f",
    ],
  },
  {
    name: "task without a conversation, with a deferred catalog and a marker in its description",
    input: { description: splitDescription, tools: ["write_notes"] },
    fx: { definitions: 7 },
    calls: ["mentionsDenue"],
    digests: [
      "9e6e972dcdcd61d79bad6a8ba1bdac37fb61c5f14ed166fc9d1fd0329c3ebe1a",
      "023aad22095530c25dd5333d72c597fda2d64330ea99526fe9e7dd454904842e",
    ],
  },
  {
    name: "task without a conversation and without a deferred catalog",
    input: { description: "a synthetic task description", tools: ["write_notes"] },
    fx: {},
    calls: ["mentionsDenue"],
    digests: [
      "b011efc63e440792455531ec2df74c2959fb19b1055c5d5e9250eaef4692aa11",
      "023aad22095530c25dd5333d72c597fda2d64330ea99526fe9e7dd454904842e",
    ],
  },
  {
    name: "task given the short data-guard text",
    input: { description: "a synthetic task description", tools: ["write_notes"] },
    fx: { guard: "advisory" },
    calls: ["mentionsDenue", "highStakesGuardVariant"],
    digests: [
      "d1b5598bae630e18bd02ea67dc4c6c711859c156283a7a89e9f0b9055e68c637",
      "a859439bafc57d817fe9f6d3cc23ae3d637116ab64b156ea6cc856e844d2dd42",
    ],
  },
  {
    name: "task given the long data-guard text",
    input: { description: "a synthetic task description", tools: ["write_notes"] },
    fx: { guard: "full" },
    calls: ["mentionsDenue", "highStakesGuardVariant"],
    digests: [
      "14da741d4683ecb82a9004bdb49f39703804402e4a592461399bf6aee3f26b2c",
      "a859439bafc57d817fe9f6d3cc23ae3d637116ab64b156ea6cc856e844d2dd42",
    ],
  },
  {
    name: "task where the data guard is triggered but no guard text applies",
    input: { description: "a synthetic task description", tools: ["write_notes"] },
    fx: { guard: "none" },
    calls: ["mentionsDenue", "highStakesGuardVariant"],
    digests: [
      "b011efc63e440792455531ec2df74c2959fb19b1055c5d5e9250eaef4692aa11",
      "a859439bafc57d817fe9f6d3cc23ae3d637116ab64b156ea6cc856e844d2dd42",
    ],
  },
];

let logSpy: { mockRestore: () => void };
let atModel: { messages: string; calls: Array<{ name: string; args: unknown[] }> }[];

beforeEach(() => {
  vi.clearAllMocks();
  h.calls.length = 0;
  for (const k of Object.keys(h.inputs)) delete h.inputs[k];
  atModel = [];
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  mockGetCatalog.mockImplementation(() => CATALOG);
  mockInfer.mockImplementation(async (messages) => {
    atModel.push({ messages: JSON.stringify(messages), calls: [...h.calls] });
    return inferResult();
  });
});

afterEach(() => {
  logSpy.mockRestore();
  expect(dbGuard).not.toHaveBeenCalled();
});

describe("fast runner — the assembled messages, pinned by digest", () => {
  for (const shape of SHAPES) {
    it(shape.name, async () => {
      h.fx = { ...baseFixture(), ...shape.fx };
      mockGetDefinitions.mockImplementation(() =>
        Array.from({ length: h.fx.definitions }, (_, i) => def(`tool_${i}`)),
      );
      const r = await fastRunner.execute({
        taskId: "task-md",
        runId: "run-md",
        title: "Synthetic task title",
        description: "",
        interactive: false,
        ...shape.input,
      });
      expect(r.success).toBe(true);
      expect(atModel).toHaveLength(1);
      const seen = atModel[0]!;
      expect
        .soft(
          seen.calls.map((c) =>
            c.name === "emitTraceEvent"
              ? `emitTraceEvent ${(c.args[0] as { name: string }).name}`
              : c.name,
          ),
          "calls",
        )
        .toEqual(shape.calls);
      expect.soft(sha256(seen.messages), "messages").toBe(shape.digests[0]);
      expect
        .soft(
          sha256(argsText({ ordered: seen.calls, inputs: h.inputs })),
          "call arguments",
        )
        .toBe(shape.digests[1]);
    });
  }
});

describe("fast runner — dated blocks of a chat turn", () => {
  const FRAGMENTS = "synthetic fragments header\n• [2026-03-13] synthetic fragment";
  /** Runs one chat turn; returns the message texts and the calls seen at the model. */
  const chat = async (conversationHistory: ConversationTurn[], fx: Partial<Fixture>) => {
    h.fx = { ...baseFixture(), ...fx };
    mockGetDefinitions.mockImplementation(() => [def("tool_0")]);
    await fastRunner.execute({
      taskId: "task-md",
      runId: "run-md",
      title: "Synthetic task title",
      description: splitDescription,
      interactive: false,
      tools: ["write_notes"],
      conversationHistory,
    });
    const seen = atModel[0]!;
    const texts = (JSON.parse(seen.messages) as Array<{ content: unknown }>).map((m) => m.content);
    return { texts, calls: seen.calls };
  };

  it("the facts query is named chat-facts", async () => {
    const { calls } = await chat(oneTurn, { recallQuery: "query", facts: twoFacts });
    expect(calls.filter((c) => c.name === "queryMemory").map((c) => c.args)).toEqual([
      ["query:a synthetic question", { k: 8, minScore: 0.25, caller: "chat-facts" }],
    ]);
  });

  it("the shown facts carry their day, the evidence for the numbers audit is the same lines without it", async () => {
    const { texts, calls } = await chat(oneTurn, { recallQuery: "query", facts: twoFacts });
    const shown = texts.filter((t) => String(t).includes("synthetic project fact"));
    expect(shown).toHaveLength(1);
    expect(String(shown[0]).split("\n").slice(-2)).toEqual([
      "1. [2026-03-15] [project] synthetic project fact",
      "2. [2026-03-14] [preference] synthetic preference fact",
    ]);
    const evidence = calls.filter((c) => c.name === "recordInjectedEvidence");
    expect(evidence).toHaveLength(1);
    const evidenceText = JSON.stringify(evidence[0]!.args);
    expect(evidenceText).toContain(
      "1. [project] synthetic project fact\\n2. [preference] synthetic preference fact",
    );
    expect(evidenceText).not.toMatch(/\[\d{4}-\d{2}-\d{2}\]/);
  });

  it("over the budget, the evidence holds exactly the shown lines' text, cut at the same place, without the days", async () => {
    const words = (name: string) =>
      Array.from({ length: 250 }, (_, i) => `${name}-${i}`).join(" ");
    const { texts, calls } = await chat(oneTurn, {
      recallQuery: "query",
      facts: [
        { category: "note", factText: words("ciruela"), ts: Date.UTC(2026, 2, 16, 18) },
        { category: "note", factText: words("manzana"), ts: Date.UTC(2026, 2, 15, 18) },
        { category: "note", factText: words("naranja"), ts: Date.UTC(2026, 2, 14, 18) },
      ],
    });
    const message = String(texts.find((t) => String(t).includes("naranja-0")));
    const shown = message.slice(message.indexOf("1. [2026-03-14] "));
    expect(shown).toHaveLength(6000);
    const undated = shown
      .replace("1. [2026-03-14] ", "1. ")
      .replace("2. [2026-03-15] ", "2. ")
      .replace("3. [2026-03-16] ", "3. ");
    expect(undated).toHaveLength(6000 - 3 * 13);
    const evidenceText = JSON.stringify(
      calls.find((c) => c.name === "recordInjectedEvidence")!.args,
    );
    expect(evidenceText).toContain(JSON.stringify(undated).slice(1, -1));
    expect(evidenceText).not.toMatch(/\[\d{4}-\d{2}-\d{2}\]/);
    const factWords = (text: string) => text.match(/(?:ciruela|manzana|naranja)-\d*/g);
    expect(factWords(evidenceText)).toEqual(factWords(shown));
    expect(shown).not.toContain("ciruela-249");
  });

  it("a fact without a usable time is shown without a bracket", async () => {
    const { texts } = await chat(oneTurn, {
      recallQuery: "query",
      facts: [{ category: "note", factText: "synthetic undatable fact", ts: NaN }],
    });
    const shown = texts.filter((t) => String(t).includes("synthetic undatable fact"));
    expect(shown).toHaveLength(1);
    expect(String(shown[0]).split("\n").at(-1)).toBe("1. [note] synthetic undatable fact");
  });

  it("a turn's time adds its explaining line after every other block, the facts block included, and changes none of them", async () => {
    const fx = { recallQuery: "query", facts: twoFacts };
    const dated = (await chat(datedTurns, fx)).texts;
    atModel.length = 0;
    const plain = (await chat(threeTurns, fx)).texts;
    const at = plain.length - threeTurns.length;
    expect(dated.slice(0, at)).toEqual(plain.slice(0, at));
    expect(String(dated[at - 1])).toContain("synthetic project fact");
    expect(dated[at]).toBe(turnTagNote(datedTurns));
    expect(dated).toHaveLength(plain.length + 1);
  });

  it("a history with one turn gets the dated fragments block", async () => {
    const { texts } = await chat(oneTurn, { essentials: FRAGMENTS });
    expect(texts.filter((t) => t === FRAGMENTS)).toHaveLength(1);
    expect(h.inputs.essentials).toEqual(["mc-jarvis"]);
  });

  it("a history with earlier turns neither reads nor gets the fragments block", async () => {
    const { texts } = await chat(threeTurns, { essentials: FRAGMENTS });
    expect(texts.some((t) => String(t).includes("synthetic fragment"))).toBe(false);
    expect(h.inputs.essentials).toBeUndefined();
  });
});
