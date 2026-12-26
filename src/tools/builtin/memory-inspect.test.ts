/**
 * memory_inspect: the shape of its result, the refused and clamped arguments,
 * where it is registered, and its model-read texts pinned whole. Which rows a
 * store lists is covered in src/memory/held.test.ts. Invented text only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { setUserFact } from "../../db/user-facts.js";
import { resetSecretRefsForTest, secretPlaceholder } from "../../lib/secret-refs.js";
import { CORE_TOOLS } from "../../messaging/scope.js";
import { ToolRegistry } from "../registry.js";
import { RULE_OF_TWO_CLASSIFICATION } from "../rule-of-two.js";
import { MemoryToolSource } from "../sources/memory.js";
import { memoryInspectTool } from "./memory-inspect.js";

// Synthetic, assembled at runtime.
const VALUE = "syn-zafiro77-" + "v".repeat(8);

beforeEach(() => {
  initDatabase(":memory:");
  resetSecretRefsForTest();
});

afterEach(() => {
  closeDatabase();
  resetSecretRefsForTest();
});

const inspect = async (args: Record<string, unknown>) => JSON.parse(await memoryInspectTool.execute(args));

function addExchanges(count: number, text = "vivero"): void {
  const ins = getDatabase().prepare(
    "INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES ('mc-jarvis', '[]', ?, 2, 'agent', '2026-03-14 18:00:00')",
  );
  for (let i = 0; i < count; i++) ins.run(`${text} ${i}`);
}

describe("memory_inspect", () => {
  it("a topic nothing holds: every store is listed empty, with the places it does not read", async () => {
    expect(await inspect({ topic: "  vivero " })).toEqual({
      topic: "vivero",
      profile: { shown: [], more: 0 },
      facts: { shown: [], more: 0 },
      exchanges: { shown: [], more: 0 },
      notes: { shown: [] },
      archived: { facts: 0, exchanges: 0 },
      not_listed: [
        "hosted_note_copies",
        "knowledge_graph",
        "other_internal_records",
        "past_task_records",
        "recall_log",
        "turns_not_yet_processed",
      ],
    });
  });

  it("case 3: a stored credential value given as the topic is not in the result", async () => {
    setUserFact("projects", "blog_password", VALUE);
    addExchanges(1, `la clave es ${VALUE}`);
    const out = await memoryInspectTool.execute({ topic: VALUE });
    expect(out).not.toContain(VALUE);
    expect(JSON.parse(out)).toMatchObject({
      topic: secretPlaceholder("SECRET_PROJECTS_BLOG_PASSWORD"),
      profile: { shown: [], more: 0 },
      exchanges: { shown: [], more: 0 },
    });
  });

  it.each([
    [undefined, 5],
    ["7", 5],
    [NaN, 5],
    [5, 5],
    [2.9, 2],
    [0, 1],
    [-4, 1],
    [99, 10],
  ])("case 7: max_per_store %s shows %i of twelve and counts the rest", async (max_per_store, rows) => {
    addExchanges(12);
    const { exchanges } = await inspect({ topic: "vivero", max_per_store });
    expect(exchanges.shown).toHaveLength(rows);
    expect(exchanges.more).toBe(12 - rows);
  });

  it.each([["ab"], ["  ab  "], [""], ["    "], [undefined], [null], [12345], [["vivero"]]])(
    "case 9: the topic %j is refused",
    async (topic) => {
      expect(await inspect({ topic })).toEqual({ error: "topic must be a text of at least 3 characters" });
    },
  );

  it("case 10: a store that fails leaves the other entries in the result", async () => {
    addExchanges(1);
    getDatabase().exec("ALTER TABLE conversations_archive RENAME TO conversations_archive_gone");
    const out = await inspect({ topic: "vivero" });
    expect(out.archived).toEqual({ error: "unavailable" });
    expect(out.exchanges.shown).toHaveLength(1);
    expect(out.not_listed).toHaveLength(6);
  });
});

describe("case 12: memory_inspect flags and registration", () => {
  it("is deferred and read-only, and never asks", () => {
    expect(memoryInspectTool).toMatchObject({
      name: "memory_inspect",
      deferred: true,
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(memoryInspectTool.requiresConfirmation).toBeUndefined();
  });

  it.each(["all", "backend_independent"] as const)("is registered by the memory source in mode %s", async (mode) => {
    const registry = new ToolRegistry();
    expect(await new MemoryToolSource(mode).registerTools(registry)).toContain("memory_inspect");
    // An out-of-range number reaches the tool, which clamps it.
    expect(registry.validate("memory_inspect", { topic: "vivero", max_per_store: 99 })).toEqual({ success: true });
    expect(registry.validate("memory_inspect", {}).success).toBe(false);
  });

  it("is a core tool of class B", () => {
    expect(CORE_TOOLS).toContain("memory_inspect");
    expect(RULE_OF_TWO_CLASSIFICATION.memory_inspect).toEqual({ untrustedInput: false, sensitiveAccess: true });
  });
});

describe("case 13: memory_inspect texts", () => {
  const FIRST =
    "List what is remembered about a topic, per store: profile, extracted facts, past exchanges and notes, with ids and days.";

  it("carries exactly this description", () => {
    expect(memoryInspectTool.definition.function.description).toBe(
      [
        FIRST,
        "",
        'It changes nothing. "more" is how many further rows match (a lower bound when "more_capped" is true), archived rows come as counts only, and "not_listed" names the places this tool does not read. A listed fact or exchange is removed with memory_forget, by its id and the same topic; exchanges of the system bank are always kept.',
        "",
        "USE WHEN:",
        '- The user asks what is remembered or stored about something ("qué recuerdas de...", "qué tienes guardado sobre...")',
        "- You need to know where something is stored",
        "- You are about to correct something remembered and need to see every place that holds it",
        "",
        "DO NOT USE WHEN:",
        "- You want the answer to a question from memory (use memory_search when it is among your tools)",
        "- You want the full text of a note (use jarvis_file_read when it is among your tools)",
        "- You want only the user's profile facts (use user_fact_list when it is among your tools)",
      ].join("\n"),
    );
  });

  it("the catalog line holds the whole first sentence and exactly these phrases", () => {
    const registry = new ToolRegistry();
    registry.register(memoryInspectTool);
    expect(registry.getDeferredCatalog()!.split("\n").at(-1)).toBe(
      `- **memory_inspect**: ${FIRST} [triggers: qué recuerdas de, qué tienes guardado sobre, dónde está guardado, what do you remember about, what is stored about]`,
    );
  });

  it("carries exactly these parameters", () => {
    expect(memoryInspectTool.definition.function.parameters).toEqual({
      type: "object",
      properties: {
        topic: {
          type: "string",
          description:
            "A name, word or short phrase, at least 3 characters, e.g. 'acme website'. A row matches when it holds this exact text; upper and lower case are the same. Notes match by their words instead.",
        },
        max_per_store: {
          type: "integer",
          description: "Maximum rows shown per store (1-10). Default: 5.",
        },
      },
      required: ["topic"],
    });
  });
});
