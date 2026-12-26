/**
 * listHeld over a scratch database: which rows each store lists, the scrubbed
 * decision, the counts, and that a call writes nothing; then the delete of one
 * row by its id. Invented text only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { setUserFact } from "../db/user-facts.js";
import { resetSecretRefsForTest, scrubSecrets, secretPlaceholder } from "../lib/secret-refs.js";
import { memorySearchTool } from "../tools/builtin/memory.js";
import { userFactListTool } from "../tools/builtin/user-facts.js";
import { deserializeEmbedding, serializeEmbedding } from "./embeddings.js";
import { countHeld, forgetExchange, forgetFact, listHeld, type Held } from "./held.js";
import { clearVectorCache, SqliteMemoryBackend } from "./sqlite-backend.js";

// No embedding call; the reads that miss the vector cache are counted (case 2 of the delete).
vi.mock("./embeddings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./embeddings.js")>();
  return {
    ...actual,
    embed: vi.fn(async () => new Float32Array([1, 0])),
    deserializeEmbedding: vi.fn(actual.deserializeEmbedding),
  };
});

// The real scrub, with its calls counted (case O2).
vi.mock("../lib/secret-refs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/secret-refs.js")>();
  return { ...actual, scrubSecrets: vi.fn(actual.scrubSecrets) };
});

// Synthetic, assembled at runtime.
const VALUE = "syn-zafiro77-" + "v".repeat(8);
const SHORT_VALUE = "qzj" + "xv";
const HIDDEN = secretPlaceholder("SECRET_PROJECTS_BLOG_PASSWORD");
const HOUR = 3_600_000;
const FACT_TS = Date.parse("2026-03-14T18:00:00Z");

beforeEach(() => {
  initDatabase(":memory:");
  resetSecretRefsForTest();
});

afterEach(() => {
  closeDatabase();
  resetSecretRefsForTest();
});

function addExchange(content: string, createdAt = "2026-03-14 18:00:00", bank = "mc-jarvis"): number {
  return Number(
    getDatabase()
      .prepare(
        "INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES (?, '[]', ?, 2, 'agent', ?)",
      )
      .run(bank, content, createdAt).lastInsertRowid,
  );
}

function addFact(text: string, expiresAt: number | null = null, ts = FACT_TS): number {
  return Number(
    getDatabase()
      .prepare(
        "INSERT INTO jme_facts (source_task, ts, fact_text, category, expires_at, confidence) VALUES ('t-1', ?, ?, 'project', ?, 0.9)",
      )
      .run(ts, text, expiresAt).lastInsertRowid,
  );
}

function addArchivedFact(text: string): void {
  getDatabase()
    .prepare(
      "INSERT INTO jme_facts_archive (fact_id, source_task, ts, fact_text, category, confidence, archived_at, reason) VALUES (900, 't-1', ?, ?, 'project', 0.9, ?, 'expired')",
    )
    .run(FACT_TS, text, FACT_TS);
}

/** Only `content` matters here: every other required column of the archive gets a 1. */
function addArchivedExchange(content: string): void {
  const db = getDatabase();
  const required = (
    db.prepare("PRAGMA table_info(conversations_archive)").all() as Array<{
      name: string;
      notnull: number;
      dflt_value: unknown;
    }>
  )
    .filter((c) => c.notnull === 1 && c.dflt_value === null && c.name !== "content")
    .map((c) => c.name);
  db.prepare(
    `INSERT INTO conversations_archive (content, ${required.join(", ")}) VALUES (?, ${required.map(() => "1").join(", ")})`,
  ).run(content);
}

function addNote(path: string, title: string, content: string): void {
  getDatabase()
    .prepare("INSERT INTO jarvis_files (id, path, title, content) VALUES (?, ?, ?, ?)")
    .run(path, path, title, content);
}

const times = <T>(count: number, add: (n: number) => T): T[] => Array.from({ length: count }, (_, n) => add(n));

type Rows = {
  [S in "profile" | "facts" | "exchanges" | "notes"]: Extract<Held[S], { shown: unknown }>["shown"];
};

/** A store's shown rows; fails the case when the store reports an error. */
function shown<K extends keyof Rows>(held: Held, store: K): Rows[K] {
  const entry = held[store];
  if ("error" in entry) throw new Error(`${store} is unavailable`);
  return entry.shown as Rows[K];
}

const NOTHING: Held = {
  profile: { shown: [], more: 0 },
  facts: { shown: [], more: 0 },
  exchanges: { shown: [], more: 0 },
  notes: { shown: [] },
  archived: { facts: 0, exchanges: 0 },
};

describe("listHeld", () => {
  it("case 1: each store lists its matching row with its fields; other rows are absent", () => {
    setUserFact("projects", "vivero", "el vivero esmeralda abre en marzo");
    setUserFact("projects", "taller", "el taller abre en mayo");
    getDatabase().prepare("UPDATE user_facts SET updated_at = '2026-03-15 03:00:00'").run();
    const fact = addFact("El vivero esmeralda vende helechos");
    addFact("El taller repara bicicletas");
    const exchange = addExchange("User: riega el vivero esmeralda\nJarvis: anotado");
    addExchange("User: abre el taller\nJarvis: anotado");
    addNote("notes/vivero.md", "Plan del vivero", "Riego del vivero esmeralda cada lunes");
    addNote("notes/taller.md", "Plan del taller", "Llaves del taller");

    const held = listHeld("  vivero esmeralda ", 5);
    expect(held.profile).toEqual({
      shown: [
        // 03:00 UTC is still the day before in Mexico City.
        { category: "projects", key: "vivero", day: "[2026-03-14]", preview: "el vivero esmeralda abre en marzo" },
      ],
      more: 0,
    });
    expect(held.facts).toEqual({
      shown: [{ id: fact, day: "[2026-03-14]", category: "project", preview: "El vivero esmeralda vende helechos" }],
      more: 0,
    });
    expect(held.exchanges).toEqual({
      shown: [
        {
          id: exchange,
          day: "[2026-03-14]",
          bank: "jarvis",
          preview: "User: riega el vivero esmeralda Jarvis: anotado",
        },
      ],
      more: 0,
    });
    const notes = shown(held, "notes");
    expect(notes).toHaveLength(1);
    expect(Object.keys(notes[0]!).sort()).toEqual(["path", "snippet", "title"]);
    expect(notes[0]).toMatchObject({ path: "notes/vivero.md", title: "Plan del vivero" });
    expect(notes[0]!.snippet).toContain("esmeralda");
    expect(held.archived).toEqual({ facts: 0, exchanges: 0 });
  });

  it("case 1: a profile fact is also found by its key and by its category", () => {
    setUserFact("projects", "vivero", "abre en marzo");
    expect(shown(listHeld("vivero", 5), "profile")).toHaveLength(1);
    expect(shown(listHeld("projects", 5), "profile")).toHaveLength(1);
  });

  it("case 2: A-Z match in either case; a letter with an accent matches only itself", () => {
    const add = (text: string): void => {
      setUserFact("projects", `clave${text.length}`, text);
      addFact(text);
      addExchange(text);
    };
    add("Casa ÁRBOL uno");
    add("casa arbol dos tres");
    const counts = (topic: string): number[] => {
      const held = listHeld(topic, 5);
      return [shown(held, "profile").length, shown(held, "facts").length, shown(held, "exchanges").length];
    };
    expect(counts("CASA")).toEqual([2, 2, 2]);
    expect(counts("cAsA Árbol")).toEqual([1, 1, 1]);
    expect(counts("casa ARBOL")).toEqual([1, 1, 1]);
    expect(counts("casa árbol")).toEqual([0, 0, 0]);
  });

  it("case 3: a topic only inside a stored credential value finds nothing and counts nothing", () => {
    setUserFact("projects", "blog_password", VALUE);
    const text = `la clave es ${VALUE} desde ayer`;
    addFact(text);
    addFact(text, Date.now() - HOUR);
    addExchange(text);
    addArchivedFact(text);
    addArchivedExchange(text);
    addNote("notes/blog.md", "Blog", text);
    expect(listHeld("zafiro77", 5)).toEqual(NOTHING);
    expect(listHeld(VALUE, 5)).toEqual(NOTHING);
    // The rows are there: a visible word of the same text finds each of them.
    const held = listHeld("desde ayer", 5);
    expect(shown(held, "facts")).toHaveLength(1);
    expect(shown(held, "exchanges")).toHaveLength(1);
    expect(shown(held, "notes")).toHaveLength(1);
    expect(held.archived).toEqual({ facts: 2, exchanges: 1 });
    expect(JSON.stringify(held)).not.toContain(VALUE);
  });

  it("case 4: an exchange with the topic and a stored value near it shows the placeholder", () => {
    setUserFact("projects", "blog_password", VALUE);
    addExchange(`User: el vivero usa ${VALUE} hoy`);
    const [row] = shown(listHeld("vivero", 5), "exchanges");
    expect(row!.preview).toBe(`User: el vivero usa ${HIDDEN} hoy`);
  });

  it("case 4: a value across the end or the start of the cut leaves no piece of itself", () => {
    setUserFact("projects", "blog_password", VALUE);
    addExchange(`vivero ${"x".repeat(140)} ${VALUE} fin`, "2026-03-14 18:00:00");
    addExchange(`${VALUE} ${"y".repeat(30)} vivero`, "2026-03-13 18:00:00");
    const [end, start] = shown(listHeld("vivero", 5), "exchanges");
    expect(end!.preview).toHaveLength(160);
    expect(end!.preview).not.toContain(VALUE.slice(0, 5));
    expect(end!.preview.slice(148)).toBe(HIDDEN.slice(0, 12));
    expect(start!.preview).not.toContain(VALUE.slice(-5));
    expect(start!.preview).toMatch(/y{30} vivero$/);
  });

  it("a preview starts at most 40 characters before the first match and is at most 160 long", () => {
    addExchange(`${"a".repeat(100)}vivero${"b".repeat(300)}`);
    const [row] = shown(listHeld("vivero", 5), "exchanges");
    expect(row!.preview).toBe("a".repeat(40) + "vivero" + "b".repeat(114));
  });

  it("case 5: a credential-style profile fact is shown as the profile list tool shows it", async () => {
    setUserFact("projects", "blog_password", VALUE);
    // Too short for the scrub: only the profile list's own rule hides it.
    setUserFact("projects", "ftp_password", SHORT_VALUE);
    const rows = shown(listHeld("password", 5), "profile");
    const list = await userFactListTool.execute({});
    expect(rows.map((r) => r.key).sort()).toEqual(["blog_password", "ftp_password"]);
    for (const r of rows) expect(list).toContain(`[projects] ${r.key}: ${r.preview} (`);
    expect(rows.find((r) => r.key === "blog_password")!.preview).toBe(HIDDEN);
    expect(JSON.stringify(rows)).not.toContain(SHORT_VALUE);
    expect(listHeld(SHORT_VALUE, 5)).toEqual(NOTHING);
  });

  it("case 5: a stored value in a profile fact's key or category is shown in no field and matches no topic", () => {
    setUserFact("projects", "blog_password", VALUE);
    setUserFact("projects", `nota ${VALUE}`, "el vivero abre en marzo");
    setUserFact(`grupo ${VALUE}`, "taller", "el taller abre en mayo");
    const byKey = shown(listHeld("vivero", 5), "profile");
    const byCategory = shown(listHeld("taller", 5), "profile");
    expect(byKey).toMatchObject([{ category: "projects", key: `nota ${HIDDEN}`, preview: "el vivero abre en marzo" }]);
    expect(byCategory).toMatchObject([
      { category: `grupo ${HIDDEN}`, key: "taller", preview: "el taller abre en mayo" },
    ]);
    expect(JSON.stringify([byKey, byCategory])).not.toContain(VALUE);
    expect(listHeld("zafiro77", 5)).toEqual(NOTHING);
  });

  it("case 6: a fact no longer live is not shown and is counted as archived, an archive row too, a live one not", () => {
    const forever = addFact("vivero uno", null, FACT_TS);
    const later = addFact("vivero dos", Date.now() + HOUR, FACT_TS + HOUR);
    addFact("vivero tres", Date.now() - HOUR);
    addArchivedFact("vivero cuatro");
    addArchivedExchange("vivero cinco");
    addFact("taller", Date.now() - HOUR);
    const held = listHeld("vivero", 5);
    expect(shown(held, "facts").map((f) => f.id)).toEqual([later, forever]);
    expect(held.archived).toEqual({ facts: 2, exchanges: 1 });
  });

  it("case 7: seven matches and five shown: newest first, more is 2, in each paged store", () => {
    const exchanges: number[] = [];
    const facts: number[] = [];
    for (let day = 1; day <= 7; day++) {
      exchanges.push(addExchange(`vivero ${day}`, `2026-03-0${day} 18:00:00`));
      facts.push(addFact(`vivero ${day}`, null, FACT_TS + day * HOUR));
      setUserFact("projects", `vivero_${day}`, "abierto");
      getDatabase()
        .prepare("UPDATE user_facts SET updated_at = ? WHERE key = ?")
        .run(`2026-03-0${day} 18:00:00`, `vivero_${day}`);
    }
    const held = listHeld("vivero", 5);
    expect(shown(held, "exchanges").map((r) => r.id)).toEqual(exchanges.slice(2).reverse());
    expect(shown(held, "facts").map((r) => r.id)).toEqual(facts.slice(2).reverse());
    expect(shown(held, "profile").map((r) => r.key)).toEqual([7, 6, 5, 4, 3].map((d) => `vivero_${d}`));
    for (const store of ["exchanges", "facts", "profile"] as const) expect(held[store]).toHaveProperty("more", 2);
    expect(listHeld("vivero", 7).exchanges).toHaveProperty("more", 0);
  });

  it("case O1: past 300 matching rows, more is a lower bound and says so; at 300 it is exact", () => {
    const ids = times(300, (n) => addExchange(`vivero ${n}`));
    expect(listHeld("vivero", 5).exchanges).toEqual({ shown: expect.any(Array), more: 295 });
    ids.push(...times(5, (n) => addExchange(`vivero otra vez ${n}`)));
    const held = listHeld("vivero", 5);
    expect(held.exchanges).toEqual({ shown: expect.any(Array), more: 296, more_capped: true });
    expect(shown(held, "exchanges").map((r) => r.id)).toEqual(ids.slice(-5).reverse());
  });

  it("case O2: at most 301 of 400 matching exchanges are scrubbed", () => {
    times(400, (n) => addExchange(`vivero ${n}`));
    vi.mocked(scrubSecrets).mockClear();
    listHeld("vivero", 5);
    const scrubbed = vi.mocked(scrubSecrets).mock.calls.filter(([text]) => String(text).startsWith("vivero "));
    expect(scrubbed).toHaveLength(301);
  });

  it("case O3: live facts are capped the same way", () => {
    times(305, (n) => addFact(`vivero ${n}`));
    const held = listHeld("vivero", 5);
    expect(held.facts).toEqual({ shown: expect.any(Array), more: 296, more_capped: true });
    expect(held.archived).toEqual({ facts: 0, exchanges: 0 });
  });

  it.each([
    ["expired facts", (n: number) => addFact(`vivero ${n}`, Date.now() - HOUR), { facts: 301, exchanges: 0 }],
    ["archived facts", (n: number) => addArchivedFact(`vivero ${n}`), { facts: 301, exchanges: 0 }],
    ["archived exchanges", (n: number) => addArchivedExchange(`vivero ${n}`), { facts: 0, exchanges: 301 }],
  ])("case O3: the count of %s is capped and says so", (_name, add, counts) => {
    times(305, add);
    expect(listHeld("vivero", 5).archived).toEqual({ ...counts, capped: true });
  });

  it("case O4: a capped store neither shows nor counts a row that matches only inside a withheld value", () => {
    setUserFact("projects", "blog_password", VALUE);
    const ids = times(304, (n) => addExchange(`zafiro77 ${n}`));
    // The newest row, so it is among the rows read.
    addExchange(`la clave es ${VALUE}`, "2026-03-15 18:00:00");
    const held = listHeld("zafiro77", 5);
    expect(held.exchanges).toEqual({ shown: expect.any(Array), more: 295, more_capped: true });
    expect(shown(held, "exchanges").map((r) => r.id)).toEqual(ids.slice(-5).reverse());
    expect(JSON.stringify(held)).not.toContain(VALUE);
  });

  it("case 8: a mapped bank prints the search tool's word, any other stored value prints other", () => {
    const words = (
      memorySearchTool.definition.function.parameters as { properties: { bank: { enum: string[] } } }
    ).properties.bank.enum;
    for (const word of words) addExchange(`vivero ${word}`, "2026-03-14 18:00:00", `mc-${word}`);
    addExchange("vivero raro", "2026-03-13 18:00:00", "syn-bank");
    const held = listHeld("vivero", 10);
    expect(shown(held, "exchanges").map((r) => [r.preview, r.bank])).toEqual([
      ...[...words].reverse().map((w) => [`vivero ${w}`, w]),
      ["vivero raro", "other"],
    ]);
    expect(JSON.stringify(held)).not.toMatch(/syn-bank|mc-/);
  });

  it.each([
    ["conversations", ["exchanges"]],
    ["jme_facts", ["facts", "archived"]],
    ["jme_facts_archive", ["archived"]],
    ["jarvis_files", ["notes"]],
  ] as const)("case 10: without the table %s only the entries that read it are unavailable", (table, lost) => {
    setUserFact("projects", "vivero", "abre en marzo");
    addFact("vivero uno");
    addExchange("vivero dos");
    addArchivedExchange("vivero tres");
    addNote("notes/vivero.md", "Vivero", "Riego del vivero");
    const before = listHeld("vivero", 5);
    expect(JSON.stringify(before)).not.toContain("unavailable");
    getDatabase().exec(`ALTER TABLE ${table} RENAME TO ${table}_gone`);
    expect(listHeld("vivero", 5)).toEqual({
      ...before,
      ...Object.fromEntries(lost.map((store) => [store, { error: "unavailable" }])),
    });
  });

  it("case 11: a call writes no row in any table", () => {
    setUserFact("projects", "vivero", "abre en marzo");
    addFact("vivero uno");
    addExchange("vivero dos");
    addNote("notes/vivero.md", "Vivero", "Riego del vivero");
    const db = getDatabase();
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>
    ).map((t) => t.name);
    expect(tables).toEqual(
      expect.arrayContaining(["conversations", "jarvis_files", "jme_facts", "recall_audit", "user_facts"]),
    );
    const state = () => ({
      changes: db.prepare("SELECT total_changes() AS n").get(),
      rows: tables.map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get()]),
    });
    const before = state();
    listHeld("vivero", 5);
    expect(state()).toEqual(before);
  });
});

describe("listHeld on a note without body text", () => {
  it("N2: a stored value in its title or path is shown in no field", () => {
    setUserFact("projects", "blog_password", VALUE);
    addNote(`notes/${VALUE}.md`, `Vivero ${VALUE}`, "");
    const held = listHeld("vivero", 5);
    expect(shown(held, "notes")).toEqual([
      { path: `notes/${HIDDEN}.md`, title: `Vivero ${HIDDEN}`, snippet: expect.stringContaining(HIDDEN) },
    ]);
    expect(JSON.stringify(held)).not.toContain(VALUE);
  });
});

/**
 * The number of rows per table. Of a search index only the table with one row per indexed
 * row counts: the index itself reads its rows from the table it indexes.
 */
function rowCounts(): Record<string, number> {
  const db = getDatabase();
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  return Object.fromEntries(
    names
      .filter((n) => !n.includes("_fts") || n.endsWith("_fts_docsize"))
      .map((n) => [n, db.prepare(`SELECT COUNT(*) FROM "${n}"`).pluck().get() as number]),
  );
}

const idsOf = (table: "jme_facts" | "conversations"): number[] =>
  getDatabase().prepare(`SELECT id FROM ${table} ORDER BY id`).pluck().all() as number[];

const addVector = (id: number, vector: number[]): void => {
  getDatabase()
    .prepare("INSERT INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)")
    .run(id, serializeEmbedding(new Float32Array(vector)));
};

const DAY = "[2026-03-14]";

describe("forgetFact and forgetExchange", () => {
  it("case 1: a forgotten fact leaves its table and nothing else changes", () => {
    const other = addFact("El vivero vende macetas");
    const id = addFact("El vivero esmeralda vende helechos");
    addExchange("vivero esmeralda");
    const before = rowCounts();
    expect(before).toHaveProperty("jme_facts_archive", 0);
    expect(forgetFact(id, " Vivero ESMERALDA ")).toEqual({ status: "forgotten", day: DAY });
    expect(rowCounts()).toEqual({ ...before, jme_facts: 1, jme_facts_fts_docsize: 1 });
    expect(idsOf("jme_facts")).toEqual([other]);
  });

  it("case 2: a forgotten exchange takes its vector row and its cached vector", async () => {
    const other = addExchange("User: riega el vivero");
    const id = addExchange("User: cierra el vivero");
    addVector(other, [1, 0]);
    addVector(id, [1, 0]);
    /** How many vectors one recall reads from the table instead of from its cache. */
    const vectorsRead = async (): Promise<number> => {
      vi.mocked(deserializeEmbedding).mockClear();
      await new SqliteMemoryBackend(false).recall("vivero", { bank: "mc-jarvis" });
      return vi.mocked(deserializeEmbedding).mock.calls.length;
    };
    clearVectorCache();
    expect(await vectorsRead()).toBe(2);
    expect(await vectorsRead()).toBe(0);

    const before = rowCounts();
    expect(forgetExchange(id, "vivero")).toEqual({ status: "forgotten", day: DAY });
    expect(rowCounts()).toEqual({
      ...before,
      conversations: 1,
      conversations_fts_docsize: 1,
      conversation_embeddings: 1,
    });
    expect(idsOf("conversations")).toEqual([other]);
    expect(await vectorsRead()).toBe(1);
  });

  it("case 2: the vector row goes by name, also where the cascade is off", () => {
    const id = addExchange("vivero uno");
    addVector(id, [1, 0]);
    getDatabase().pragma("foreign_keys = OFF");
    forgetExchange(id, "vivero");
    expect(rowCounts()).toMatchObject({ conversations: 0, conversation_embeddings: 0 });
  });

  it("N3: when the exchange row cannot be deleted, its vector row stays too and the call throws", () => {
    const id = addExchange("vivero uno");
    addVector(id, [1, 0]);
    getDatabase().exec(
      "CREATE TRIGGER syn_abort BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'syn abort'); END",
    );
    const before = rowCounts();
    expect(before).toMatchObject({ conversations: 1, conversation_embeddings: 1 });
    expect(() => forgetExchange(id, "vivero")).toThrow("syn abort");
    expect(rowCounts()).toEqual(before);
  });

  it("case 3: the same number in both stores: only the named store's row goes", () => {
    const [first, second] = [addFact("vivero uno"), addFact("vivero dos")];
    expect([addExchange("vivero uno"), addExchange("vivero dos")]).toEqual([first, second]);
    forgetFact(first!, "vivero");
    expect([idsOf("jme_facts"), idsOf("conversations")]).toEqual([[second], [first, second]]);
    forgetExchange(second!, "vivero");
    expect([idsOf("jme_facts"), idsOf("conversations")]).toEqual([[second], [first]]);
  });

  it.each([
    ["fact", addFact, forgetFact],
    ["exchange", addExchange, forgetExchange],
  ])("case 4: an %s whose visible text does not hold the topic stays", (_name, add, forget) => {
    setUserFact("projects", "blog_password", VALUE);
    const id = add(`la clave es ${VALUE} desde ayer`);
    const before = rowCounts();
    // Another word; a topic only inside the withheld value; one too short to vouch for the row.
    for (const topic of ["vivero", "zafiro77", VALUE, "la", " la ", ""]) {
      expect(forget(id, topic), topic).toEqual({ status: "topic_no_match", day: expect.any(String) });
    }
    expect(rowCounts()).toEqual(before);
    expect(forget(id, "desde ayer").status).toBe("forgotten");
  });

  it.each([
    ["fact", addFact, forgetFact],
    ["exchange", addExchange, forgetExchange],
  ])("K2: an %s is not vouched for by a word that only the placeholder holds", (_name, add, forget) => {
    setUserFact("projects", "blog_password", VALUE);
    const text = `la clave es ${VALUE} desde ayer`;
    const words = scrubSecrets(VALUE).toLowerCase().match(/[a-z]{3,}/g) ?? [];
    const word = words.find((w) => !text.includes(w))!;
    expect(word).toBeDefined();
    expect(scrubSecrets(text).toLowerCase()).toContain(word);
    const id = add(text);
    const before = rowCounts();
    expect(forget(id, word)).toEqual({ status: "topic_no_match", day: expect.any(String) });
    expect(rowCounts()).toEqual(before);
    expect(forget(id, "desde ayer").status).toBe("forgotten");
  });

  it("case 5: an unknown id and a fact no longer live are not found", () => {
    const expired = addFact("vivero uno", Date.now() - HOUR);
    addExchange("vivero dos");
    const before = rowCounts();
    for (const outcome of [forgetFact(expired, "vivero"), forgetFact(77, "vivero"), forgetExchange(77, "vivero")]) {
      expect(outcome).toEqual({ status: "not_found", day: null });
    }
    expect(rowCounts()).toEqual(before);
    expect(forgetFact(addFact("vivero tres", Date.now() + HOUR), "vivero").status).toBe("forgotten");
  });

  it("case 6: an exchange of the kept bank stays", () => {
    const id = addExchange("vivero uno", "2026-03-14 18:00:00", "mc-system");
    expect(forgetExchange(id, "vivero")).toEqual({ status: "protected", day: DAY });
    expect(idsOf("conversations")).toEqual([id]);
  });

  it("case 7: an id given to a newer exchange does not delete that one under the old topic", () => {
    addExchange("taller uno");
    const old = addExchange("vivero uno");
    expect(shown(listHeld("vivero", 5), "exchanges").map((r) => r.id)).toEqual([old]);
    forgetExchange(old, "vivero");
    expect(addExchange("taller dos")).toBe(old);
    expect(forgetExchange(old, "vivero").status).toBe("topic_no_match");
    expect(idsOf("conversations")).toContain(old);
  });

  it.each([
    ["jme_facts", addFact, forgetFact],
    ["conversations", addExchange, forgetExchange],
  ])("J8: a delete on %s that changes no row is not reported as forgotten", (table, add, forget) => {
    const id = add("vivero uno");
    getDatabase().exec(`CREATE TRIGGER syn_keep BEFORE DELETE ON ${table} BEGIN SELECT RAISE(IGNORE); END`);
    expect(forget(id, "vivero")).toEqual({ status: "not_found", day: null });
  });
});

describe("countHeld", () => {
  it("counts every store as numbers only, past what a listing shows", () => {
    setUserFact("projects", "vivero", "abre en marzo");
    times(12, (n) => addFact(`vivero ${n}`));
    times(11, (n) => addExchange(`vivero ${n}`));
    times(13, (n) => addNote(`notes/v${n}.md`, "Vivero", "Riego del vivero"));
    addArchivedFact("vivero viejo");
    addArchivedExchange("vivero viejo");
    expect(countHeld("vivero")).toEqual({
      profile: 1,
      facts: 12,
      exchanges: 11,
      notes: 13,
      archived: { facts: 1, exchanges: 1 },
    });
  });

  it.each([
    ["facts", (n: number) => addFact(`vivero ${n}`), { facts: 301 }],
    ["exchanges", (n: number) => addExchange(`vivero ${n}`), { exchanges: 301 }],
    ["notes", (n: number) => addNote(`notes/v${n}.md`, "Vivero", "Riego"), { notes: 300 }],
    ["archived facts", (n: number) => addArchivedFact(`vivero ${n}`), { archived: { facts: 301, exchanges: 0 } }],
  ])("says that a capped count of %s is a lower bound", (_name, add, counts) => {
    times<unknown>(305, add);
    expect(countHeld("vivero")).toMatchObject({ ...counts, capped: true });
  });

  it("a store that cannot be read is unavailable, never a number", () => {
    addExchange("vivero uno");
    getDatabase().exec("ALTER TABLE jme_facts RENAME TO jme_facts_gone");
    expect(countHeld("vivero")).toEqual({
      profile: 0,
      facts: { error: "unavailable" },
      exchanges: 1,
      notes: 0,
      archived: { error: "unavailable" },
    });
  });
});
