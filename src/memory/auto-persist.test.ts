import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// Ruling 3c (audit R3 S2): one synthetic stored value stands in for the
// secret store; the memory service and the file store are spies.
const SCRUB_SYN = vi.hoisted(() => "syn" + "p".repeat(14));
vi.mock("../lib/secret-refs.js", () => ({
  scrubSecrets: (t: string) => t.replaceAll(SCRUB_SYN, "[oculto]"),
}));
const retainSpy = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./index.js", () => ({
  getMemoryService: () => ({ retain: retainSpy }),
}));
const upsertFileSpy = vi.hoisted(() => vi.fn());
vi.mock("../db/jarvis-fs.js", () => ({ upsertFile: upsertFileSpy }));
vi.mock("./outcome-tag.js", () => ({ getOutcomeTag: () => "outcome:success" }));

import {
  shouldAutoPersist,
  deriveTopicSlug,
  autoPersistConversation,
  readAutoPersistHeader,
} from "./auto-persist.js";
import type { AutoPersistInput } from "./auto-persist.js";
import * as dbIndex from "../db/index.js";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { threadTaskTags } from "../lib/thread-reply.js";
import {
  PASSWORD_WITHHELD_PLACEHOLDER,
  passwordFingerprint,
} from "../lib/v8-4/password-gate.js";
import {
  _resetStoreWithhold,
  setStoreSeenCheck,
} from "../lib/v8-4/store-withhold.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function input(overrides: Partial<AutoPersistInput> = {}): AutoPersistInput {
  return {
    userText: "test message",
    responseText: "short response",
    toolCalls: [],
    channel: "telegram-123",
    taskId: "task-1",
    ...overrides,
  };
}

describe("shouldAutoPersist", () => {
  it("returns false for short simple exchanges", () => {
    expect(shouldAutoPersist(input())).toBe(false);
  });

  it("returns true for response >2K + >3 tools", () => {
    expect(
      shouldAutoPersist(
        input({
          responseText: "x".repeat(2001),
          toolCalls: ["a", "b", "c", "d"],
        }),
      ),
    ).toBe(true);
  });

  it("returns false for response >2K but only 3 tools (not >3)", () => {
    expect(
      shouldAutoPersist(
        input({
          responseText: "x".repeat(2001),
          toolCalls: ["a", "b", "c"],
        }),
      ),
    ).toBe(false);
  });

  it("returns true for Playwright tool", () => {
    expect(
      shouldAutoPersist(
        input({
          toolCalls: ["web_search", "playwright__goto", "playwright__click"],
        }),
      ),
    ).toBe(true);
  });

  it("returns true for browser_ prefixed tool", () => {
    expect(
      shouldAutoPersist(
        input({
          toolCalls: ["browser_goto"],
        }),
      ),
    ).toBe(true);
  });

  it("returns true for question + response >1K", () => {
    expect(
      shouldAutoPersist(
        input({
          userText: "How does the scope system work?",
          responseText: "x".repeat(1001),
        }),
      ),
    ).toBe(true);
  });

  it("returns true for Spanish question + response >1K", () => {
    expect(
      shouldAutoPersist(
        input({
          userText: "Cómo funciona el sistema de scope?",
          responseText: "x".repeat(1001),
        }),
      ),
    ).toBe(true);
  });

  it("returns true for message ending with ? + response >1K", () => {
    expect(
      shouldAutoPersist(
        input({
          userText: "tell me about the budget system?",
          responseText: "x".repeat(1001),
        }),
      ),
    ).toBe(true);
  });

  it("returns false for question + short response", () => {
    expect(
      shouldAutoPersist(
        input({
          userText: "How does it work?",
          responseText: "It works fine.",
        }),
      ),
    ).toBe(false);
  });
});

describe("deriveTopicSlug (v6.2 S4)", () => {
  it("extracts first 3 significant words", () => {
    // "dame" is not a stop word, "un" is too short, "resumen" "del" filtered, "pipeline" kept
    expect(deriveTopicSlug("Dame un resumen del pipeline de ventas")).toBe(
      "dame-resumen-pipeline",
    );
  });

  it("filters stop words", () => {
    expect(deriveTopicSlug("Cómo es el sistema de scope?")).toBe(
      "sistema-scope",
    );
  });

  it("returns 'misc' for empty/stop-word-only input", () => {
    expect(deriveTopicSlug("")).toBe("misc");
    expect(deriveTopicSlug("el la los")).toBe("misc");
  });

  it("handles English text", () => {
    expect(deriveTopicSlug("Show me the dashboard for revenue")).toBe(
      "show-dashboard-revenue",
    );
  });

  it("strips special characters", () => {
    // "qué" is stop word, "hay" is 3 chars (filtered by >2), "el" is stop
    // → "misc" because no significant words remain
    expect(deriveTopicSlug("¿Qué hay en el KB?")).toBe("misc");
  });

  it("lowercases output", () => {
    expect(deriveTopicSlug("ANÁLISIS del PIPELINE")).toBe("análisis-pipeline");
  });
});

describe("autoPersistConversation — ruling 3c (audit R3 S2)", () => {
  it("writes the title, the topic path and the summary with stored credential values scrubbed", async () => {
    await autoPersistConversation(
      input({
        userText: `${SCRUB_SYN} explica por qué falla el acceso?`,
        responseText: `Probé con ${SCRUB_SYN}. ` + "x".repeat(1200),
      }),
    );
    expect(upsertFileSpy).toHaveBeenCalledTimes(1);
    const [path, title, summary] = upsertFileSpy.mock.calls[0]!;
    expect(title).toBe("[oculto] explica por qué falla el acceso?");
    expect(summary).toContain("User: [oculto] explica");
    expect(summary).toContain("Response: Probé con [oculto].");
    for (const written of [
      JSON.stringify(upsertFileSpy.mock.calls),
      JSON.stringify(retainSpy.mock.calls),
    ]) {
      expect(written).not.toContain(SCRUB_SYN);
    }
    expect(String(path)).not.toContain(SCRUB_SYN.slice(0, 10));
  });
});

describe("readAutoPersistHeader", () => {
  const stored = async (over: Partial<AutoPersistInput>): Promise<string> => {
    retainSpy.mockClear();
    await autoPersistConversation(input({ toolCalls: ["browser_goto", "zz_tool"], ...over }));
    return String((retainSpy.mock.calls[0] as unknown[])[0]);
  };

  it.each([
    ["a short text", "zz hola"],
    ["a text cut at 200", "zz ".repeat(100)],
    ["a text of several lines", "zz uno\nzz dos\n\nzz tres"],
    ["an empty text", ""],
  ])("gives back the task id and the text the writer stored: %s", async (_l, userText) => {
    const content = await stored({ userText, taskId: "zz-task-7" });
    expect(readAutoPersistHeader(content)).toEqual({ taskId: "zz-task-7", userText: userText.slice(0, 200) });
  });

  it("gives nothing for a row that is no such copy", async () => {
    const content = await stored({ userText: "zz hola" });
    for (const other of ["", "User: zz hola\nJarvis: zz", `User: zz\nJarvis: ${content}`, content.slice(0, 20)]) {
      expect(readAutoPersistHeader(other)).toBeUndefined();
    }
  });
});

// Mailbox-password store rule: each text is withheld before its cut, so a
// value standing across a cut leaves no 16-character piece in what is kept.
describe("autoPersistConversation — mailbox-password store rule", () => {
  const PW = "FakeTestPassWordXYZ2345";
  const KEPT = 20;
  const across = (cut: number) =>
    "a ".repeat(cut).slice(0, cut - KEPT - 1) + ` ${PW} fin`;
  const fragments = (stored: string) =>
    Array.from({ length: PW.length - 15 }, (_, i) => PW.slice(i, i + 16)).filter(
      (f) => stored.includes(f),
    );
  const written = () =>
    JSON.stringify(upsertFileSpy.mock.calls) + JSON.stringify(retainSpy.mock.calls);
  const head = PASSWORD_WITHHELD_PLACEHOLDER.slice(0, 15);

  afterEach(() => {
    _resetStoreWithhold();
    upsertFileSpy.mockClear();
    retainSpy.mockClear();
  });

  it.each([
    ["the title (60)", { userText: across(60) }],
    ["the summary's user line (200)", { userText: across(200) }],
    ["the summary's response (2000)", { responseText: across(2000) }],
  ])("%s is cut after the rule", async (_l, over) => {
    const fp = passwordFingerprint(PW);
    setStoreSeenCheck({ size: () => 1, has: (f) => f === fp });
    // Long answer + several tools: worth persisting (shouldAutoPersist).
    const tools = ["file_read", "web_search", "shell_exec", "file_write"];
    await autoPersistConversation(
      input({ responseText: "x ".repeat(1100), toolCalls: tools, ...over }),
    );
    expect(upsertFileSpy).toHaveBeenCalledTimes(1);
    expect(fragments(written())).toEqual([]);
    expect(written()).toContain(head);
  });
});

// The router stores every exchange in the same bank: one it stored gets no
// second row here. The lookup runs on a fresh in-memory database.
describe("autoPersistConversation — an exchange the router stored", () => {
  const TASK = "00000000-0000-4000-8000-00000000000a";
  const OTHER_TASK = "00000000-0000-4000-8000-00000000000b";

  /** One stored row: the router's own row of TASK, of now, unless told otherwise. */
  const seed = (
    r: { bank?: string; source?: string; tags?: string[]; ageMinutes?: number } = {},
  ) =>
    getDatabase()
      .prepare(
        "INSERT INTO conversations (bank, tags, content, source, created_at) VALUES (?, ?, 'zz stored', ?, datetime('now', '-' || ? || ' minutes'))",
      )
      .run(
        r.bank ?? "mc-jarvis",
        JSON.stringify(["zz-channel", ...(r.tags ?? threadTaskTags(TASK))]),
        r.source ?? "router",
        r.ageMinutes ?? 0,
      );
  const persist = (taskId = TASK) =>
    autoPersistConversation(input({ taskId, toolCalls: ["browser_goto"] }));
  const expectWrites = (bankRows: number) => {
    expect(retainSpy).toHaveBeenCalledTimes(bankRows);
    expect(upsertFileSpy).toHaveBeenCalledTimes(1);
  };

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    initDatabase(":memory:");
    retainSpy.mockClear();
    upsertFileSpy.mockClear();
  });
  afterEach(() => {
    closeDatabase();
  });

  it("writes the file but no bank row when the router's row is there", async () => {
    seed();
    await persist();
    expectWrites(0);
  });

  it("writes both when no row is there", async () => {
    await persist();
    expectWrites(1);
  });

  it.each([
    ["is of another task", { tags: threadTaskTags(OTHER_TASK) }],
    ["has another source", { source: "zz-source" }],
    ["is in another bank", { bank: "zz-bank" }],
    ["is older than an hour", { ageMinutes: 61 }],
    [
      "only holds the tag inside a longer one",
      { tags: threadTaskTags(TASK).map((t) => `zz-${t}-zz`) },
    ],
  ])("writes both when the row %s", async (_l, row) => {
    seed(row);
    await persist();
    expectWrites(1);
  });

  it("writes both when the lookup throws", async () => {
    seed();
    const prepare = vi.spyOn(getDatabase(), "prepare").mockImplementation(() => {
      throw new Error("zz lookup failed");
    });
    await persist();
    expect(prepare).toHaveBeenCalledTimes(1);
    expectWrites(1);
  });

  it("writes both, and asks the database nothing, when the id is no task id", async () => {
    seed({ tags: threadTaskTags("zz-task-8") });
    const prepare = vi.spyOn(getDatabase(), "prepare");
    await persist("zz-task-8");
    expect(prepare).not.toHaveBeenCalled();
    expectWrites(1);
  });

  it("writes both when there is no database to ask", async () => {
    const handle = vi.spyOn(dbIndex, "getDatabase").mockImplementation(() => {
      throw new Error("zz no database");
    });
    await expect(persist()).resolves.toBeUndefined();
    expect(handle).toHaveBeenCalledTimes(1);
    expectWrites(1);
  });

  it("writes the same file with and without the bank row", async () => {
    await persist();
    expectWrites(1);
    const [withRow] = upsertFileSpy.mock.calls;
    retainSpy.mockClear();
    upsertFileSpy.mockClear();
    seed();
    await persist();
    expectWrites(0);
    expect(upsertFileSpy.mock.calls[0]).toStrictEqual(withRow);
  });

  it("hands the bank row's options over whole", async () => {
    await persist();
    expectWrites(1);
    expect((retainSpy.mock.calls[0] as unknown[])[1]).toStrictEqual({
      bank: "mc-jarvis",
      tags: ["telegram-123", "auto-persist", "noteworthy", "outcome:success"],
      async: true,
      trustTier: 2,
      source: "auto-persist",
    });
  });
});
