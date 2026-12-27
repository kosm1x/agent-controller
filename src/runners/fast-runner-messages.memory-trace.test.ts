/**
 * The trace events the chat message assembly writes about memory: the block
 * of recent fragments (`memory.fragments`) and the size of the conversation
 * thread (`memory.thread`). Every module that reads a store is a stand-in and
 * a database access throws.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ConversationTurn, RunnerInput } from "./types.js";

const h = vi.hoisted(() => ({
  trace: vi.fn((..._a: unknown[]): void => undefined),
  essentials: "",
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
  buildKnowledgeBaseSections: () => ({ stable: null, variable: null }),
}));
vi.mock("../messaging/precedent.js", () => ({ buildPrecedentBlock: () => "" }));
vi.mock("../memory/essentials.js", () => ({
  getEssentialFacts: () => h.essentials,
}));
vi.mock("../memory/jme.js", () => ({
  queryMemory: async () => [],
  orderForInjection: (f: unknown[]) => f,
  jmeRecallQuery: () => null,
}));
vi.mock("../jev/shadow-kb.js", () => ({ shadowKbRows: vi.fn() }));
vi.mock("../jev/shadow.js", () => ({ shadowMemoryRecall: vi.fn() }));
vi.mock("../db/index.js", () => ({
  getDatabase: () => {
    throw new Error("memory-trace test: database access");
  },
}));

import { buildFastRunnerMessages } from "./fast-runner-messages.js";
import { traceThreadSize } from "../observability/memory-trace.js";

const FRAGMENTS = "synthetic fragments header\n• synthetic fragment";
const oneTurn: ConversationTurn[] = [{ role: "user", content: "zz-question" }];
const threeTurns: ConversationTurn[] = [
  { role: "user", content: "12345" },
  { role: "assistant", content: "1234567" },
  { role: "user", content: "zz-current" },
];
const OPENING = "zz-opening of the invented reply";
const LONG = `${OPENING} ${"plain invented words ".repeat(200)}`.trim();
const question: ConversationTurn = { role: "user", content: "12345" };
const uncutReply: ConversationTurn = {
  role: "assistant",
  content: LONG,
  taskId: "0a1b2c3d-1111-2222-3333-0123456789ab",
};
const longReply: ConversationTurn = { ...uncutReply, replyCut: true };
const shortReply: ConversationTurn = { role: "assistant", content: "1234567" };
const current: ConversationTurn = { role: "user", content: "zz-current" };

type Ev = { taskId: string; name: string; attrs: Record<string, unknown> };
const events = (name: string): Ev[] =>
  h.trace.mock.calls.map(([ev]) => ev as Ev).filter((ev) => ev.name === name);

const build = (
  conversationHistory: ConversationTurn[] | undefined,
  extra: Partial<RunnerInput> = {},
) =>
  buildFastRunnerMessages(
    {
      taskId: "task-zz-mt",
      runId: "run-zz-mt",
      title: "zz-title",
      description: "zz-description",
      tools: ["zz_tool"],
      conversationHistory,
      ...extra,
    } as RunnerInput,
    null,
  );

beforeEach(() => {
  h.trace.mockReset();
  h.essentials = "";
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("memory.fragments", () => {
  it("shown: the block is among the messages and its characters are counted", async () => {
    h.essentials = FRAGMENTS;
    const messages = await build(oneTurn);
    expect(messages.some((m) => m.content === FRAGMENTS)).toBe(true);
    expect(events("memory.fragments")).toEqual([
      { taskId: "task-zz-mt", name: "memory.fragments", attrs: { outcome: "shown", chars: FRAGMENTS.length } },
    ]);
  });

  it("empty: the reader returned nothing", async () => {
    await build(oneTurn);
    expect(events("memory.fragments").map((e) => e.attrs)).toEqual([{ outcome: "empty", chars: 0 }]);
  });

  it("thread_loaded: earlier turns leave the block out", async () => {
    h.essentials = FRAGMENTS;
    const messages = await build(threeTurns);
    expect(messages.some((m) => m.content === FRAGMENTS)).toBe(false);
    expect(events("memory.fragments").map((e) => e.attrs)).toEqual([{ outcome: "thread_loaded", chars: 0 }]);
  });

  it("an external caller and a task without a conversation write no event", async () => {
    h.essentials = FRAGMENTS;
    await build(oneTurn, { external: { maxRounds: 2 } });
    await build(undefined);
    expect(events("memory.fragments")).toEqual([]);
  });
});

describe("memory.thread", () => {
  it("counts the turns before the current message and their characters", async () => {
    await build(threeTurns);
    expect(events("memory.thread")).toEqual([
      { taskId: "task-zz-mt", name: "memory.thread", attrs: { turns: 2, chars: 12, images: 0, pointers: 0 } },
    ]);
  });

  it("a first message has no earlier turn", async () => {
    await build(oneTurn);
    expect(events("memory.thread").map((e) => e.attrs)).toEqual([{ turns: 0, chars: 0, images: 0, pointers: 0 }]);
  });

  it("counts the images of user turns, the current one included", async () => {
    const imageUrl = "data:image/png;base64,AAAA";
    const messages = await build([
      { role: "user", content: "123", imageUrl },
      { role: "assistant", content: "45", imageUrl },
      { role: "user", content: "zz-current", imageUrl },
    ]);
    expect(messages.filter((m) => Array.isArray(m.content))).toHaveLength(2);
    expect(events("memory.thread").map((e) => e.attrs)).toEqual([{ turns: 2, chars: 5, images: 2, pointers: 0 }]);
  });

  it("counts an earlier reply the model is shown as an opening with a pointer", async () => {
    const messages = await build([question, longReply, shortReply, current]);
    const texts = messages.map((m) => m.content).filter((c) => typeof c === "string");
    const shown = texts.filter((c) => c.includes(OPENING));
    expect(shown).toHaveLength(1);
    expect(shown[0].length).toBeLessThan(LONG.length);
    expect(texts).not.toContain(LONG);
    expect(events("memory.thread").map((e) => e.attrs)).toEqual([
      { turns: 3, chars: 5 + LONG.length + 7, images: 0, pointers: 1 },
    ]);
  });

  it("the newest reply is not counted", async () => {
    await build([question, longReply, current]);
    expect(events("memory.thread").map((e) => e.attrs.pointers)).toEqual([0]);
  });

  it("a long reply that is not marked as cut is not counted", async () => {
    await build([question, uncutReply, shortReply, current]);
    expect(events("memory.thread").map((e) => e.attrs.pointers)).toEqual([0]);
  });

  it("counts every earlier reply shown that way", async () => {
    const secondLongReply: ConversationTurn = {
      role: "assistant",
      content: `zz-start of another reply ${"other invented words ".repeat(200)}`.trim(),
      taskId: "9f8e7d6c-4444-5555-6666-ba9876543210",
      replyCut: true,
    };
    await build([question, longReply, question, secondLongReply, shortReply, current]);
    expect(events("memory.thread").map((e) => e.attrs.pointers)).toEqual([2]);
  });

  it("a last element that is a reply makes the one before it an earlier reply", async () => {
    await build([question, longReply, shortReply]);
    expect(events("memory.thread").map((e) => e.attrs.pointers)).toEqual([1]);
  });

  it("a turn whose content cannot be read records nothing and does not throw", () => {
    const unreadable: ConversationTurn = {
      ...longReply,
      get content(): string {
        throw new Error("zz-unreadable");
      },
    };
    expect(() => traceThreadSize("task-zz-mt", [question, unreadable, shortReply, current])).not.toThrow();
    expect(events("memory.thread")).toEqual([]);
  });

  it("a turn whose cut mark cannot be read records nothing and does not throw", () => {
    const unreadable: ConversationTurn = {
      ...longReply,
      get replyCut(): true {
        throw new Error("zz-unreadable");
      },
    };
    expect(() => traceThreadSize("task-zz-mt", [question, unreadable, shortReply, current])).not.toThrow();
    expect(events("memory.thread")).toEqual([]);
  });

  it("a task without a conversation writes no event", async () => {
    await build(undefined);
    expect(events("memory.thread")).toEqual([]);
  });
});

it("every attribute of both events is a number or a fixed word", async () => {
  h.essentials = FRAGMENTS;
  await build(oneTurn);
  await build(threeTurns);
  const seen = [...events("memory.fragments"), ...events("memory.thread")];
  expect(seen).toHaveLength(4);
  for (const v of seen.flatMap((e) => Object.values(e.attrs))) {
    expect(typeof v === "number" || ["shown", "empty", "thread_loaded"].includes(v as string)).toBe(true);
  }
});

it("an emit that throws leaves the messages as they are", async () => {
  h.essentials = FRAGMENTS;
  const expected = await build(oneTurn);
  h.trace.mockImplementation(() => {
    throw new Error("zz-trace-down");
  });
  expect(await build(oneTurn)).toEqual(expected);
});
