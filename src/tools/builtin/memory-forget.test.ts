import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";

const pg = vi.hoisted(() => ({
  pgDelete: vi.fn(async () => true),
  isPgvectorEnabled: vi.fn(() => true),
}));
vi.mock("../../db/pgvector.js", () => pg);

/** The info lines of the tools' own logger; every other logger stays real. */
const journal = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const logger = actual.createLogger(module);
      return module === "memory-tools" ? Object.assign(logger, { info: journal }) : logger;
    },
  };
});

import { addTriple, getEntityHistory, queryTriples } from "../../memory/knowledge-graph.js";
import { CORRECTION_PATH_RE, memoryForgetTool } from "./memory.js";

beforeEach(() => {
  initDatabase(":memory:");
  pg.pgDelete.mockClear();
  journal.mockClear();
  pg.isPgvectorEnabled.mockReturnValue(true);
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

describe("memory_forget", () => {
  it("is confirm-gated, deferred and classified as a sensitive write", () => {
    expect(memoryForgetTool.requiresConfirmation).toBe(true);
    expect(memoryForgetTool.riskTier).toBe("high");
    expect(memoryForgetTool.deferred).toBe(true);
    expect(memoryForgetTool.destructiveHint).toBe(true);
    expect(memoryForgetTool.untrustedInputHint).toBe(false);
    expect(memoryForgetTool.sensitiveAccessHint).toBe(true);
  });

  it("invalidates the subject's active facts but keeps their history", async () => {
    addTriple("Cuatro Flor", "status_is", "paused");
    addTriple("Cuatro Flor", "owner_is", "operator");
    addTriple("Other", "status_is", "live");
    const out = JSON.parse(
      await memoryForgetTool.execute({ subject: "cuatro flor", reason: "wrong project" }),
    );
    expect(out.invalidated).toBe(2);
    expect(queryTriples({ subject: "cuatro flor" })).toHaveLength(0);
    expect(getEntityHistory("cuatro flor")).toHaveLength(2);
    expect(queryTriples({ subject: "other" })).toHaveLength(1);
  });

  it("narrows to one predicate when given", async () => {
    addTriple("Cuatro Flor", "status_is", "paused");
    addTriple("Cuatro Flor", "owner_is", "operator");
    const out = JSON.parse(
      await memoryForgetTool.execute({
        subject: "cuatro flor",
        predicate: "status_is",
        reason: "status wrong",
      }),
    );
    expect(out.invalidated).toBe(1);
    expect(queryTriples({ subject: "cuatro flor" })).toHaveLength(1);
  });

  it("deletes only correction-loop paths and never calls pgDelete for anything else", async () => {
    const bad = JSON.parse(
      await memoryForgetTool.execute({ correction_path: "notes/secret.md", reason: "x" }),
    );
    expect(bad.error).toMatch(/corrections\/<12 hex>/);
    expect(pg.pgDelete).not.toHaveBeenCalled();

    const ok = JSON.parse(
      await memoryForgetTool.execute({
        correction_path: "corrections/3386ce090f4b.md",
        reason: "wrong intent mapping",
      }),
    );
    expect(ok.correction_deleted).toBe(true);
    expect(pg.pgDelete).toHaveBeenCalledWith("corrections/3386ce090f4b.md");
    expect(CORRECTION_PATH_RE.test("corrections/3386ce090f4b.md")).toBe(true);
    expect(CORRECTION_PATH_RE.test("corrections/../x.md")).toBe(false);
    // Anchoring pins (qa-audit W-4: an unanchored mutant passed the suite).
    expect(CORRECTION_PATH_RE.test("evil/corrections/3386ce090f4b.md")).toBe(false);
    expect(CORRECTION_PATH_RE.test("corrections/3386ce090f4b.md/../../directives/core.md")).toBe(false);
    expect(CORRECTION_PATH_RE.test("corrections/3386ce090f4b.md\nnotes/secret.md")).toBe(false);
  });

  it("reports a disabled KB instead of pretending to delete", async () => {
    pg.isPgvectorEnabled.mockReturnValue(false);
    const out = JSON.parse(
      await memoryForgetTool.execute({ correction_path: "corrections/3386ce090f4b.md", reason: "x" }),
    );
    expect(out.correction_deleted).toBe(false);
    expect(pg.pgDelete).not.toHaveBeenCalled();
  });

  it("refuses a call with neither subject nor correction_path", async () => {
    const out = JSON.parse(await memoryForgetTool.execute({ reason: "x" }));
    expect(out.error).toMatch(/subject/);
  });
});

function addFact(text: string): number {
  return Number(
    getDatabase()
      .prepare(
        "INSERT INTO jme_facts (source_task, ts, fact_text, category, confidence) VALUES ('t-1', ?, ?, 'project', 0.9)",
      )
      .run(Date.parse("2026-03-14T18:00:00Z"), text).lastInsertRowid,
  );
}

function addExchange(content: string, bank = "mc-jarvis"): number {
  return Number(
    getDatabase()
      .prepare(
        "INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES (?, '[]', ?, 2, 'agent', '2026-03-14 18:00:00')",
      )
      .run(bank, content).lastInsertRowid,
  );
}

const rowsHeld = (): unknown[] =>
  ["jme_facts", "conversations"].map((t) => getDatabase().prepare(`SELECT id FROM ${t} ORDER BY id`).pluck().all());

describe("memory_forget by id", () => {
  it("case 10 and 11: one fact goes, the rest is counted after it, and no text is given back or logged", async () => {
    const [id] = [addFact("vivero esmeralda con helechos"), addFact("vivero dos"), addFact("vivero tres")];
    addExchange("User: riega el vivero");
    const text = await memoryForgetTool.execute({ fact_id: id, topic: " vivero ", reason: "ya no aplica" });
    expect(JSON.parse(text)).toEqual({
      reason: "ya no aplica",
      forgot: { store: "facts", id, day: "[2026-03-14]" },
      remaining: { profile: 0, facts: 2, exchanges: 1, notes: 0, archived: { facts: 0, exchanges: 0 } },
      still_held: [
        "archive_of_older_versions",
        "knowledge_graph",
        "other_internal_records",
        "past_task_records",
        "recall_log",
        "turns_not_yet_processed",
        "hosted_copies",
        "this_conversation",
      ],
    });
    expect(text).not.toMatch(/vivero|esmeralda|helechos/);
    expect(journal.mock.calls).toEqual([[{ store: "facts", id }, "memory_forget: one row deleted"]]);
  });

  it("an exchange goes the same way, by an id given as digits in a text", async () => {
    const id = addExchange("User: riega el vivero");
    const out = JSON.parse(
      await memoryForgetTool.execute({ exchange_id: String(id), fact_id: null, topic: "vivero", reason: "x" }),
    );
    expect(out.forgot).toEqual({ store: "exchanges", id, day: "[2026-03-14]" });
    expect(out.remaining.exchanges).toBe(0);
    expect(journal.mock.calls).toEqual([[{ store: "exchanges", id }, "memory_forget: one row deleted"]]);
  });

  it("remaining says when its numbers are lower bounds", async () => {
    for (let n = 0; n < 303; n++) addFact(`vivero ${n}`);
    const out = JSON.parse(await memoryForgetTool.execute({ fact_id: 1, topic: "vivero", reason: "x" }));
    expect(out.remaining).toMatchObject({ facts: 301, capped: true });
  });

  it.each([
    ["both ids", { fact_id: 1, exchange_id: 1 }, /^One row per call/],
    ["an id and a subject", { fact_id: 1, subject: "vivero" }, /^One row per call/],
    ["an id and a predicate", { fact_id: 1, predicate: "status_is" }, /^One row per call/],
    ["an id and a correction path", { exchange_id: 1, correction_path: "corrections/3386ce090f4b.md" }, /^One row per call/],
    ["an id without a topic", { fact_id: 1, topic: undefined }, /^An id needs reason and topic/],
    ["an id with a topic of two characters", { fact_id: 1, topic: " vi " }, /^An id needs reason and topic/],
    ["an id without a reason", { fact_id: 1, reason: " " }, /^An id needs reason and topic/],
    ["id 0", { fact_id: 0 }, /whole number/],
    ["id -1", { exchange_id: -1 }, /whole number/],
    ["id 1.5", { fact_id: 1.5 }, /whole number/],
    ["a word as id", { exchange_id: "uno" }, /whole number/],
    ["an empty id", { fact_id: "" }, /whole number/],
    ["a list of ids", { fact_id: [1] }, /whole number/],
    // Both would put the digits past the characters the operator's yes is tied to.
    ["an id behind zeros", { fact_id: "01" }, /whole number/],
    ["an id behind a space", { fact_id: " 1" }, /whole number/],
    ["an id of 16 digits", { fact_id: "1000000000000001" }, /whole number/],
    ["a topic without an id", { subject: "vivero" }, /^topic goes only with/],
    ["a topic alone", {}, /^topic goes only with/],
  ])("case 8: %s is refused and nothing is deleted", async (_name, args, error) => {
    addFact("vivero uno");
    addExchange("vivero uno");
    addTriple("vivero", "status_is", "open");
    const before = rowsHeld();
    const out = JSON.parse(await memoryForgetTool.execute({ topic: "vivero", reason: "x", ...args }));
    expect(out).toEqual({ error: expect.stringMatching(error) });
    expect(rowsHeld()).toEqual(before);
    expect(queryTriples({ subject: "vivero" })).toHaveLength(1);
    expect(pg.pgDelete).not.toHaveBeenCalled();
  });

  it("the three refusals of the store are an error with a fixed text and log nothing", async () => {
    const fact = addFact("taller uno");
    const kept = addExchange("vivero uno", "mc-system");
    const before = rowsHeld();
    const call = async (ids: Record<string, unknown>) =>
      JSON.parse(await memoryForgetTool.execute({ ...ids, topic: "vivero", reason: "x" }));
    expect(await call({ fact_id: 77 })).toEqual({
      error: "No row with that id is held now: nothing was deleted. List the topic again with memory_inspect.",
    });
    expect(await call({ exchange_id: kept })).toEqual({
      error: "That exchange is in the system bank, which is always kept: nothing was deleted.",
    });
    expect(await call({ fact_id: fact })).toEqual({
      error:
        "The row with that id does not hold this topic: nothing was deleted. List the topic again with memory_inspect.",
    });
    expect(rowsHeld()).toEqual(before);
    expect(journal).not.toHaveBeenCalled();
  });
});

// Description pins: the tool's whole description text as registered, and the exact text of the parameters pinned below.
describe("tool description texts", () => {
  it("memory_forget carries exactly this description", () => {
    expect(memoryForgetTool.definition.function.description).toBe(
      [
        "Retract a WRONG memory: ONE listed row by id, KG facts by subject, corrections/<hash>.md; not for user facts or files.",
        "",
        "Deletes ONE extracted fact or past exchange that memory_inspect listed, or invalidates the ACTIVE knowledge-graph facts about a subject and/or deletes a rephrase-correction entry from the KB so it is never injected again.",
        'After an id call, tell the user what is still held: "remaining" counts the rows about the topic ("capped": counting stopped at its limit, more may exist), "still_held" names places an id call does not clear.',
        "",
        "USE WHEN:",
        "- memory_inspect listed a fact or exchange that is wrong or that the user wants forgotten: give its id (fact_id or exchange_id) and the same topic, ONE row per call. To correct it, forget the old row; the user's right statement is then remembered the normal way.",
        "- The user says a remembered fact is wrong (\"eso no es así\", \"olvida eso\", \"borra ese recuerdo\") and names the subject.",
        "- A correction stored by the correction loop (path corrections/<hash>.md) is wrong. Until now removing one needed a manual database delete.",
        "",
        "DO NOT USE WHEN:",
        "- The fact is a personal fact about the user (name, birthday, preference) or a listed profile entry → use user_fact_delete when it is among your tools.",
        "- The user wants to delete a KB note or file, listed or not → use jarvis_file_delete when it is among your tools.",
        "",
        "Knowledge-graph invalidation is temporal (valid_to is stamped, history is kept). Deleting a row or a correction is permanent. Always confirm with the user first.",
      ].join("\n"),
    );
  });

  it("the deferred catalog's cut of 120 characters keeps the whole first line", () => {
    expect(memoryForgetTool.definition.function.description.split("\n")[0]!.length).toBeLessThanOrEqual(120);
  });

  it("the properties of the id form carry exactly these types and texts", () => {
    const { properties } = memoryForgetTool.definition.function.parameters as {
      properties: Record<string, unknown>;
    };
    expect(properties).toMatchObject({
      fact_id: {
        type: "integer",
        description: "Id of ONE extracted fact, as memory_inspect lists it under facts. Needs topic; goes with no other target.",
      },
      exchange_id: {
        type: "integer",
        description: "Id of ONE past exchange, as memory_inspect lists it under exchanges. Needs topic; goes with no other target.",
      },
      topic: {
        type: "string",
        description: "Only with an id: the topic given to memory_inspect. The row is deleted only if it still holds this text.",
      },
    });
  });

  it("memory_forget property subject carries exactly this text", () => {
    const props = (
      memoryForgetTool.definition.function.parameters as {
        properties: Record<string, { description?: string }>;
      }
    ).properties;
    expect(props.subject?.description).toBe(
      "Knowledge-graph subject whose active facts to invalidate (case-insensitive, e.g. 'acme website'). Add predicate to narrow to one relation.",
    );
  });

  it("memory_forget property correction_path carries exactly this text", () => {
    const props = (
      memoryForgetTool.definition.function.parameters as {
        properties: Record<string, { description?: string }>;
      }
    ).properties;
    expect(props.correction_path?.description).toBe(
      "KB path of the correction entry to delete, exactly 'corrections/<12 lowercase hex chars>.md'.",
    );
  });
});
