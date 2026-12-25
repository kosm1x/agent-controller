/**
 * Pins for the stages of SqliteMemoryBackend's hybrid recall: the tag filter
 * in every layer, stored tags and trust tier read back, the decay score, the
 * fetch caps, the order in which the stages read the store, and which
 * "nothing left" warning names the cause. Real in-memory schema behind the
 * mocked getDatabase; embed is a stand-in.
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

vi.mock("../db/index.js", () => ({
  getDatabase: vi.fn(() => {
    throw new Error("no db in test");
  }),
  writeWithRetry: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock("./recall-utility.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./recall-utility.js")>()),
  logRecall: vi.fn(),
}));

const traceSpy = vi.fn();
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: (...args: unknown[]) => traceSpy(...args),
}));

vi.mock("../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => t,
}));

const embedSpy = vi.fn(async (..._args: unknown[]): Promise<Float32Array | null> => null);
vi.mock("./embeddings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./embeddings.js")>()),
  embed: (...a: unknown[]) => embedSpy(...a),
}));

// The backend's own logger: its info lines are recorded, other modules log as usual.
const logInfo = vi.hoisted(() => vi.fn());
vi.mock("../lib/logger.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../lib/logger.js")>();
  return {
    ...orig,
    createLogger: (m: string) => {
      const child = orig.createLogger(m);
      if (m === "sqlite-backend") child.info = logInfo as never;
      return child;
    },
  };
});

import { SqliteMemoryBackend, clearVectorCache } from "./sqlite-backend.js";
import { clearTombstoneCache } from "./tombstones.js";
import { getDatabase } from "../db/index.js";
import { serializeEmbedding } from "./embeddings.js";
import type { MemoryItem, RecallOptions } from "./types.js";

type Db = ReturnType<typeof getDatabase>;
let db: Db;
const BANK = "mc-jarvis";
const prev = { floor: process.env.MEMORY_RECALL_FLOOR, tomb: process.env.MEMORY_TOMBSTONES };

type Row = { content: string; tags?: string | null; tier?: number; at?: string };
const stamp = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString().replace("T", " ").slice(0, 19);
const seed = (rows: Row[]) => {
  const ins = db.prepare(
    "INSERT INTO conversations (bank, tags, content, trust_tier, source, created_at) VALUES (?, ?, ?, ?, 'agent', ?)",
  );
  rows.forEach((r, i) => ins.run(BANK, r.tags === undefined ? "[]" : r.tags, r.content, r.tier ?? 2, r.at ?? stamp(i)));
};
const FILLER: Row[] = Array.from({ length: 20 }, (_, i) => ({ content: `Usuario: reunion ${i} con el equipo de ventas` }));
const idOf = (content: string) =>
  (db.prepare("SELECT id FROM conversations WHERE content = ?").get(content) as { id: number }).id;
const VEC = new Float32Array([1, 0, 0]);
const embedRows = (contents: string[]) => {
  const put = db.prepare("INSERT INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)");
  for (const c of contents) put.run(idOf(c), serializeEmbedding(VEC));
};
const opts = (extra: Partial<RecallOptions> = {}): RecallOptions =>
  ({ bank: BANK, maxResults: 5, ...extra }) as RecallOptions;
const recall = (q: string, extra: Partial<RecallOptions> = {}) => new SqliteMemoryBackend(false).recall(q, opts(extra));
const contents = (items: MemoryItem[]) => items.map((m) => m.content).sort();

/** Records every statement's SQL in prepare order, and the arguments of each `.all` call. */
const recordStatements = () => {
  const sqls: string[] = [];
  const alls: Array<{ sql: string; args: unknown[] }> = [];
  const prepare = db.prepare.bind(db);
  const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
    sqls.push(sql);
    const stmt = prepare(sql);
    const all = stmt.all.bind(stmt);
    (stmt as unknown as { all: (...a: unknown[]) => unknown }).all = (...args: unknown[]) => {
      alls.push({ sql, args });
      return all(...args);
    };
    return stmt;
  }) as typeof db.prepare);
  return { sqls, alls, restore: () => spy.mockRestore() };
};

beforeAll(async () => {
  const real = await vi.importActual<typeof import("../db/index.js")>("../db/index.js");
  db = real.initDatabase(":memory:");
});
beforeEach(() => {
  vi.clearAllMocks();
  embedSpy.mockResolvedValue(null);
  db.exec("DELETE FROM conversation_embeddings");
  db.exec("DELETE FROM conversations");
  db.exec("DELETE FROM memory_tombstones");
  clearVectorCache();
  clearTombstoneCache();
  delete process.env.MEMORY_RECALL_FLOOR;
  delete process.env.MEMORY_TOMBSTONES;
  vi.mocked(getDatabase).mockReturnValue(db);
});
afterEach(() => {
  vi.mocked(getDatabase).mockImplementation(() => {
    throw new Error("no db in test");
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const [k, v] of [["MEMORY_RECALL_FLOOR", prev.floor], ["MEMORY_TOMBSTONES", prev.tomb]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("recallHybrid lift pins — tag filter in every layer", () => {
  const A = "Usuario: el inventario norte quedo listo";
  const B = "Usuario: el inventario sur tiene faltantes";
  beforeEach(() => seed([...FILLER, { content: A, tags: '["proj-a"]' }, { content: B, tags: '["proj-b","otro"]' }]));

  it("FTS layer: only rows carrying a requested tag", async () => {
    expect(contents(await recall("inventario"))).toEqual([A, B].sort());
    expect(contents(await recall("inventario", { tags: ["proj-a"] }))).toEqual([A]);
    expect(contents(await recall("inventario", { tags: ["proj-b"] }))).toEqual([B]);
    expect(contents(await recall("inventario", { tags: ["proj-a", "proj-b"] }))).toEqual([A, B].sort());
  });

  it("LIKE layer: only rows carrying a requested tag", async () => {
    // "inventa" is no FTS token of any row: FTS finds nothing, LIKE matches.
    expect(contents(await recall("inventa"))).toEqual([A, B].sort());
    expect(contents(await recall("inventa", { tags: ["proj-b"] }))).toEqual([B]);
  });

  it("newest-rows fallback: only rows carrying a requested tag", async () => {
    expect(contents(await recall("factura pendiente", { tags: ["proj-a"] }))).toEqual([A]);
    expect(contents(await recall("factura pendiente", { tags: ["otro"] }))).toEqual([B]);
  });

  it("embedding layer: only rows carrying a requested tag", async () => {
    embedRows([A, B, FILLER[0]!.content]);
    embedSpy.mockResolvedValue(VEC);
    expect(contents(await recall("zzz qqq"))).toEqual([A, B, FILLER[0]!.content].sort());
    expect(contents(await recall("zzz qqq", { tags: ["proj-b"] }))).toEqual([B]);
  });

  it("each layer binds the bank, the tags and its own cap (3 x maxResults, or maxResults for the newest rows)", async () => {
    embedRows([A]);
    embedSpy.mockResolvedValue(VEC);
    let rec = recordStatements();
    try {
      await recall("inventario", { tags: ["proj-a"], maxResults: 4 });
    } finally {
      rec.restore();
    }
    const fts = rec.alls.find((c) => c.sql.includes("ORDER BY f.rank"))!;
    expect(fts.args.slice(1)).toEqual([BANK, "proj-a", 12]);
    const emb = rec.alls.find((c) => c.sql.includes("FROM conversation_embeddings e"))!;
    expect(emb.args).toEqual([BANK, "proj-a"]);

    embedSpy.mockResolvedValue(null);
    rec = recordStatements();
    try {
      await recall("inventa", { tags: ["proj-a"], maxResults: 4 });
      await recall("factura pendiente", { tags: ["proj-a"], maxResults: 4 });
    } finally {
      rec.restore();
    }
    const like = rec.alls.find((c) => c.sql.includes("CASE WHEN content LIKE ?"))!;
    expect(like.args).toEqual(["%inventa%", BANK, "proj-a", "%inventa%", 12]);
    const newest = rec.alls.find((c) => c.sql.includes("ORDER BY created_at DESC") && !c.sql.includes("LIKE"))!;
    expect(newest.args).toEqual([BANK, "proj-a", 4]);
  });
});

describe("recallHybrid — the createdFrom bound in every layer", () => {
  const OLD = "Usuario: el inventario norte quedo listo";
  const EDGE = "Usuario: el inventario sur tiene faltantes";
  const OTHER = "Usuario: el inventario este se movio";
  const BOUND = { tags: ["zz-tg"], createdFrom: "2026-01-05 10:00:01" };
  beforeEach(() =>
    seed([
      ...FILLER,
      { content: OLD, tags: '["zz-tg"]', at: "2026-01-05 10:00:00" },
      { content: EDGE, tags: '["zz-tg"]', at: "2026-01-05 10:00:01" },
      { content: OTHER, tags: '["zz-wa"]', at: "2026-01-04 00:00:00" },
    ]),
  );

  it.each([
    ["FTS", "inventario", false],
    ["embedding", "zzz qqq", true],
    ["LIKE", "inventa", false],
    ["newest-rows", "factura pendiente", false],
  ])("%s layer: rows from the bound's second on, and all of them without a bound", async (_layer, query, embedded) => {
    if (embedded) {
      embedRows([OLD, EDGE, OTHER]);
      embedSpy.mockResolvedValue(VEC);
    }
    expect(contents(await recall(query, BOUND))).toEqual([EDGE]);
    expect(contents(await recall(query, { tags: ["zz-tg"] }))).toEqual([OLD, EDGE].sort());
    expect(contents(await recall(query, { tags: ["zz-wa"] }))).toEqual([OTHER]);
  });

  it("holds without a tag, in the statements with the alias and in those without it", async () => {
    const createdFrom = BOUND.createdFrom;
    for (const query of ["inventario", "inventa", "factura pendiente"]) {
      expect(contents(await recall(query, { createdFrom })), query).toEqual([EDGE]);
    }
  });

  it("is applied before the row limit: better-ranked rows under the bound take no place", async () => {
    seed(
      Array.from({ length: 6 }, (_, i) => ({
        content: `inventario inventario inventario ${i}`,
        tags: '["zz-tg"]',
        at: "2026-01-05 09:00:00",
      })),
    );
    expect(contents(await recall("inventario", { ...BOUND, maxResults: 1 }))).toEqual([EDGE]);
    expect(contents(await recall("inventa", { ...BOUND, maxResults: 1 }))).toEqual([EDGE]);
  });

  it("adds one clause and one parameter after the tags; without it the statements have neither", async () => {
    embedRows([EDGE]);
    const read = async (extra: Partial<RecallOptions>) => {
      const rec = recordStatements();
      try {
        embedSpy.mockResolvedValue(VEC);
        await recall("inventario", extra);
        embedSpy.mockResolvedValue(null);
        await recall("inventa", extra);
        await recall("factura pendiente", extra);
      } finally {
        rec.restore();
      }
      const one = (needle: string) => rec.alls.find((c) => c.sql.includes(needle))!;
      return [
        one("ORDER BY f.rank"),
        one("FROM conversation_embeddings e"),
        one("CASE WHEN content LIKE ?"),
        rec.alls.find((c) => c.sql.includes("ORDER BY created_at DESC") && !c.sql.includes("LIKE"))!,
      ];
    };
    const [bare, bound] = [await read({ tags: ["zz-tg"] }), await read(BOUND)];
    const clauses = [" AND c.created_at >= ?", " AND c.created_at >= ?", " AND created_at >= ?", " AND created_at >= ?"];
    bound.forEach((statement, i) => {
      expect(bare[i]!.sql).not.toContain("created_at >=");
      expect(statement.sql.split(clauses[i]!)).toHaveLength(2);
      expect(statement.sql.replace(clauses[i]!, "")).toBe(bare[i]!.sql);
      const tagAt = statement.args.indexOf("zz-tg");
      expect(statement.args[tagAt + 1]).toBe(BOUND.createdFrom);
      expect(statement.args.filter((_, n) => n !== tagAt + 1)).toEqual(bare[i]!.args);
    });
  });
});

describe("recallHybrid lift pins — stored tags and trust tier read back", () => {
  const TAGGED = "Usuario: el inventario mixto se reviso";
  const BAD_JSON = "Usuario: el inventario roto se perdio";
  const NOT_ARRAY = "Usuario: el inventario objeto se movio";
  const NULL_TAGS = "Usuario: el inventario vacio se cerro";
  beforeEach(() =>
    seed([
      ...FILLER,
      { content: TAGGED, tags: '["proj-a", 7, "x"]', tier: 9 },
      { content: BAD_JSON, tags: "not json", tier: 1 },
      { content: NOT_ARRAY, tags: '{"a":1}', tier: 4 },
      { content: NULL_TAGS, tags: null, tier: 0 },
    ]),
  );
  const shape = (items: MemoryItem[]) =>
    Object.fromEntries(items.map((m) => [m.content, { tags: m.tags, trustTier: m.trustTier }]));
  const WANT = {
    [TAGGED]: { tags: ["proj-a", "x"], trustTier: 3 },
    [BAD_JSON]: { tags: [], trustTier: 1 },
    [NOT_ARRAY]: { tags: [], trustTier: 4 },
    [NULL_TAGS]: { tags: [], trustTier: 3 },
  };

  it("FTS path", async () => {
    expect(shape(await recall("inventario"))).toEqual(WANT);
  });

  it("LIKE path", async () => {
    expect(shape(await recall("inventa"))).toEqual(WANT);
  });

  it("newest-rows fallback", async () => {
    db.exec("DELETE FROM conversations WHERE content LIKE 'Usuario: reunion%'");
    expect(shape(await recall("factura pendiente"))).toEqual(WANT);
  });
});

describe("recallHybrid lift pins — decay score", () => {
  it("merged path: relevance = merged score + the tier's decay at the recall's clock", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    seed([
      ...FILLER,
      { content: "Usuario: el zafiro llego", tier: 2, at: "2026-02-19 00:00:00" },
      { content: "Usuario: la esmeralda llego", tier: 9, at: "2026-02-19 00:00:00" },
    ]);
    const [z] = await recall("zafiro");
    expect(z!.relevance).toBeCloseTo(0.5 + 0.8 * Math.pow(0.5, 10 / 180), 10);
    const [e] = await recall("esmeralda");
    expect(e!.relevance).toBeCloseTo(0.5 + 0.6 * Math.pow(0.5, 10 / 90), 10);
    vi.setSystemTime(new Date("2026-05-30T00:00:00Z"));
    const [later] = await recall("zafiro");
    expect(later!.relevance).toBeCloseTo(0.5 + 0.8 * Math.pow(0.5, 100 / 180), 10);
  });

  it("LIKE path: decay by tier outranks the newer row of equal match count", async () => {
    const OLD_T1 = "Usuario: el inventario viejo verificado";
    const NEW_T4 = "Usuario: el inventario nuevo sin verificar";
    seed([...FILLER, { content: OLD_T1, tier: 1, at: "2026-01-01 00:00:00" }, { content: NEW_T4, tier: 4, at: "2026-01-01 00:01:00" }]);
    const out = await recall("inventa");
    expect(out.map((m) => m.content)).toEqual([OLD_T1, NEW_T4]);
    expect(out.map((m) => m.trustTier)).toEqual([1, 4]);
  });
});

describe("recallHybrid lift pins — stage order and counts", () => {
  const A = "Usuario: el inventario norte quedo listo";
  const B = "Usuario: el inventario sur tiene faltantes";

  it("reads the store in stage order: rare-term count, tombstones, FTS, embeddings", async () => {
    seed([...FILLER, { content: A }, { content: B }]);
    embedRows([A]);
    embedSpy.mockResolvedValue(VEC);
    process.env.MEMORY_RECALL_FLOOR = "shadow";
    process.env.MEMORY_TOMBSTONES = "on";
    const rec = recordStatements();
    try {
      await recall("inventario");
    } finally {
      rec.restore();
    }
    const at = (needle: string) => rec.sqls.findIndex((s) => s.includes(needle));
    const order = [
      at("COUNT(*) AS n FROM conversations WHERE bank"),
      at("FROM memory_tombstones"),
      at("ORDER BY f.rank"),
      at("FROM conversation_embeddings e"),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });

  it("a failed rare-term lookup is traced before a failed tombstone load", async () => {
    seed([...FILLER, { content: A }]);
    process.env.MEMORY_RECALL_FLOOR = "shadow";
    process.env.MEMORY_TOMBSTONES = "on";
    db.exec("ALTER TABLE memory_tombstones RENAME TO memory_tombstones_x");
    const prepare = db.prepare.bind(db);
    const spy = vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
      if (sql.includes("COUNT(*) AS n FROM conversations WHERE bank")) throw new Error("synthetic lookup failure");
      return prepare(sql);
    }) as typeof db.prepare);
    try {
      expect(contents(await recall("inventario"))).toEqual([A]);
    } finally {
      spy.mockRestore();
      db.exec("ALTER TABLE memory_tombstones_x RENAME TO memory_tombstones");
      clearTombstoneCache();
    }
    expect(traceSpy.mock.calls.map((c) => (c[0] as { name: string }).name)).toEqual([
      "memory.recall_floor",
      "memory.tombstone",
    ]);
  });

  it("the hybrid line counts FTS rows, embedding rows capped at 3 x maxResults, and merged rows", async () => {
    seed([...FILLER, { content: A }, { content: B }]);
    embedRows(FILLER.slice(0, 10).map((r) => r.content));
    embedSpy.mockResolvedValue(VEC);
    await recall("inventario", { maxResults: 2 });
    const line = logInfo.mock.calls.map((c) => String(c[0])).find((l) => l.includes("Hybrid recall"))!;
    expect(line).toContain("FTS5=2, embed=6, merged=8,");
  });
});

describe("recallHybrid lift pins — which warning names an empty merge", () => {
  it("tombstones silenced every merged row: the warning names the tombstones and their count", async () => {
    seed([
      ...FILLER,
      { content: "Usuario: el porton abre con 5821", at: "2026-01-09 00:00:00" },
      { content: "Usuario: el porton viejo usa 5821", at: "2026-01-09 00:00:00" },
    ]);
    db.prepare(
      "INSERT INTO memory_tombstones (created_at, fact_id, reason, terms, new_terms) VALUES (?, 1, 'superseded', ?, ?)",
    ).run("2026-01-10 00:00:00", JSON.stringify(["5821"]), JSON.stringify(["7394"]));
    clearTombstoneCache();
    process.env.MEMORY_TOMBSTONES = "on";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await recall("porton")).toEqual([]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual(["[memory] Tombstones silenced all 2 results (old values)"]);
  });

  it("every merged row under the relevance threshold: the warning names the filter and the merged count", async () => {
    seed([{ content: "Usuario: proyecto" }, { content: "Usuario: proyecto" }, { content: "Usuario: proyecto proyecto" }]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await recall("proyecto")).toEqual([]);
    expect(warn.mock.calls.map((c) => String(c[0]))).toEqual([
      "[memory] Relevance filter discarded all 2 results (threshold=0.12)",
    ]);
  });
});
