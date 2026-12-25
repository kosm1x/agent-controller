/**
 * The time a conversation turn carries is shown to the model as a tag on the
 * operator's earlier turns and nowhere else. Every module that reads a store
 * is a stand-in and a database access throws (as in
 * fast-runner-messages.memory-trace.test.ts).
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationTurn, RunnerInput } from "./types.js";

const h = vi.hoisted(() => ({
  infer: vi.fn(async (..._a: unknown[]) => ({ content: "zz-reply" })),
  trace: vi.fn((..._a: unknown[]): void => undefined),
  recallQuery: vi.fn((_text: string): string | null => null),
  shadowKbRows: vi.fn((..._a: unknown[]): void => undefined),
  shadowMemoryRecall: vi.fn((..._a: unknown[]): void => undefined),
}));

vi.mock("../inference/adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/adapter.js")>()),
  infer: (...a: unknown[]) => h.infer(...a),
}));
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: (...a: unknown[]) => h.trace(...a),
}));
vi.mock("../observability/prometheus.js", () => ({
  recordMemoryInjection: vi.fn(),
}));
vi.mock("../lib/v8-4/numbers.js", () => ({ recordInjectedEvidence: vi.fn() }));
vi.mock("../inference/guards.js", () => ({ isReadOnlyTool: () => false }));
vi.mock("../messaging/kb-injection.js", () => ({
  buildKnowledgeBaseSection: () => null,
  buildKnowledgeBaseSections: () => ({
    stable: "zz-kb-stable",
    variable: "zz-kb-variable",
  }),
}));
vi.mock("../memory/essentials.js", () => ({ getEssentialFacts: () => "" }));
vi.mock("../memory/jme.js", () => ({
  // Reached only when `recallQuery` gives a text.
  queryMemory: async () => [{ category: "zz-cat", factText: "zz-fact", ts: 1_767_236_645_000 }],
  orderForInjection: (f: unknown[]) => f,
  jmeRecallQuery: (text: string) => h.recallQuery(text),
}));
vi.mock("../jev/shadow-kb.js", () => ({ shadowKbRows: h.shadowKbRows }));
vi.mock("../jev/shadow.js", () => ({ shadowMemoryRecall: h.shadowMemoryRecall }));
vi.mock("../db/index.js", () => ({
  getDatabase: () => {
    throw new Error("exchange-time test: database access");
  },
}));

import { silenceLine, turnTagNote } from "../lib/turn-text.js";
import { fastPathRespond } from "../messaging/fast-path.js";
import { renderConversationContext } from "./conversation-context.js";
import { buildFastRunnerMessages } from "./fast-runner-messages.js";

const imageUrl = "data:image/png;base64,AAAA";
const without: ConversationTurn[] = [
  { role: "user", content: "zz-first /zz/dir/file.md" },
  { role: "assistant", content: "zz-reply-one" },
  { role: "user", content: "zz-second", imageUrl },
  { role: "assistant", content: "zz-reply-two" },
  { role: "user", content: "zz-current" },
];
const EXCHANGE_AT = 1_767_236_645_000;
const withTimes: ConversationTurn[] = without.map((t, i) =>
  i === without.length - 1 ? t : { ...t, exchangeAt: EXCHANGE_AT + i },
);

/** EXCHANGE_AT is 2026-01-01 03:04 UTC: still the last day of 2025 in Mexico City. */
const TAG = "[2025-12-31 21:04] ";

const build = (conversationHistory: ConversationTurn[]) =>
  buildFastRunnerMessages(
    {
      taskId: "task-zz-et",
      runId: "run-zz-et",
      title: "zz-title",
      description: "zz-description",
      tools: ["zz_tool"],
      conversationHistory,
    } as RunnerInput,
    null,
  );

beforeEach(() => {
  h.infer.mockClear();
  h.trace.mockClear();
  h.recallQuery.mockClear();
  vi.useFakeTimers({ toFake: ["Date"], now: EXCHANGE_AT + 60_000 });
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a history with exchange times", () => {
  it("in the chat messages: the tag opens the operator's earlier turns, everything else is as without times", async () => {
    const plain = await build(without);
    const timed = await build(withTimes);
    expect(timed.filter((m) => m.role !== "system")).toStrictEqual([
      { role: "user", content: `${TAG}zz-first /zz/dir/file.md` },
      { role: "assistant", content: "zz-reply-one" },
      {
        role: "user",
        content: [
          { type: "text", text: `${TAG}zz-second` },
          { type: "image_url", image_url: { url: imageUrl } },
        ],
      },
      { role: "assistant", content: "zz-reply-two" },
      { role: "user", content: "zz-current" },
    ]);
    const rest = timed.filter((m) => m.content !== turnTagNote(withTimes));
    expect(JSON.stringify(rest).replaceAll(TAG, "")).toBe(JSON.stringify(plain));
    expect(JSON.stringify(timed)).not.toContain("exchangeAt");
  });

  it("puts the explaining line once, uncached, directly before the turns; every piece before it is byte-identical", async () => {
    const plain = await build(without);
    const timed = await build(withTimes);
    const at = timed.findIndex((m) => m.role !== "system") - 1;
    expect(timed[at]).toStrictEqual({ role: "system", content: turnTagNote(withTimes), cacheable: false });
    expect(JSON.stringify(timed).split("HH:MM")).toHaveLength(2);
    expect(JSON.stringify(timed.slice(0, at))).toBe(JSON.stringify(plain.slice(0, at)));
    expect(plain[at]!.role).toBe("user");
    // The part kept for reuse is not empty, and nothing in it comes after the line.
    const kept = timed.filter((m) => m.role === "system" && m.cacheable !== false);
    expect(JSON.stringify(kept)).toContain("zz-kb-stable");
    expect(kept).toStrictEqual(timed.slice(0, at).filter((m) => m.cacheable !== false));
  });

  it("the explaining line is absent when no turn shows a time", async () => {
    const seconds = withTimes.map((t) => ({ ...t, exchangeAt: EXCHANGE_AT / 1000 }));
    for (const history of [[{ ...without[4]!, exchangeAt: EXCHANGE_AT }], without, seconds]) {
      expect(JSON.stringify(await build(history))).not.toContain("HH:MM");
    }
  });

  it("whose time field holds text gives the chat messages of a history without times", async () => {
    const bad = without.map((t) => ({ ...t, exchangeAt: "2026-01-01 03:04:05" }));
    expect(await build(bad as unknown as ConversationTurn[])).toStrictEqual(await build(without));
  });

  it("is only read: the turns keep their text, and the facts query gets it in every build", async () => {
    // Without the current message, the last operator turn is an earlier one.
    const turns = structuredClone(withTimes.slice(0, 4));
    const before = structuredClone(turns);
    await build(turns);
    await build(turns);
    expect(turns).toStrictEqual(before);
    expect(h.recallQuery.mock.calls).toEqual([["zz-second"], ["zz-second"]]);
  });

  it("a line about a long silence before the current message reaches the model and not the facts query, cut included", async () => {
    const silence = silenceLine(withTimes, EXCHANGE_AT + 5 * 3_600_000);
    expect(silence).not.toBe("");
    const text = "z".repeat(3_000);
    for (const line of ["", silence]) {
      const current: ConversationTurn = { role: "user", content: `[Hoy: zz]${line}\n\n${text}` };
      const messages = await build([...withTimes.slice(0, -1), current]);
      expect(messages.at(-1)).toStrictEqual(current);
    }
    const [plain, asked] = h.recallQuery.mock.calls;
    expect(plain![0]).toHaveLength(2_000);
    expect(asked).toEqual(plain);
  });

  it.each([
    ["knowledge-rows", h.shadowKbRows],
    ["memory-recall", h.shadowMemoryRecall],
  ])("a line about a long silence before the current message is not in the text the %s shadow gets", async (_name, shadow) => {
    h.recallQuery.mockReturnValueOnce("zz-query");
    shadow.mockClear();
    const content = `[Hoy: zz]${silenceLine(withTimes, EXCHANGE_AT + 5 * 3_600_000)}\n\nzz-current`;
    expect(content).toContain("Intercambio anterior");
    const messages = await build([...withTimes.slice(0, -1), { role: "user", content }]);
    expect(messages.at(-1)!.content).toBe(content);
    expect(shadow.mock.calls.map(([, text]) => text)).toEqual(["[Hoy: zz]\n\nzz-current"]);
  });

  it("gives the same trace event of the thread", async () => {
    await build(without);
    const plain = h.trace.mock.calls.slice();
    h.trace.mockClear();
    await build(withTimes);
    expect(plain.length).toBeGreaterThan(0);
    expect(h.trace.mock.calls).toEqual(plain);
  });

  it("in the prompt text of the single-prompt runners: the same two tags, the line that explains them and nothing else", () => {
    const text = renderConversationContext(withTimes);
    expect(text.split(TAG)).toHaveLength(3);
    expect(text.replaceAll(TAG, "").replace(`${turnTagNote(withTimes)}\n`, "")).toBe(
      renderConversationContext(without),
    );
  });

  it("gives the same request of the short direct reply", async () => {
    await fastPathRespond("zz-hola", without);
    await fastPathRespond("zz-hola", withTimes);
    const [plain, timed] = h.infer.mock.calls.map(([request]) => request);
    expect(JSON.stringify(timed)).toContain("zz-reply-two");
    expect(timed).toStrictEqual(plain);
  });
});
