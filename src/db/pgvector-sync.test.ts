/**
 * settlePgvectorSyncs (2026-10-20): operator scripts drain the fire-and-forget
 * pgvector writes before closeDatabase. pgvector + embeddings are mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const pg = vi.hoisted(() => ({
  upsert: vi.fn(),
  del: vi.fn(),
}));
vi.mock("./pgvector.js", () => ({
  pgUpsert: pg.upsert,
  pgDelete: pg.del,
  pgFindByHash: vi.fn(async () => null),
  pgReinforce: vi.fn(async () => {}),
  isPgvectorEnabled: () => true,
  contentHash: (c: string) => `h-${c.length}`,
  coerceKbQualifier: (q: string) => q,
}));
vi.mock("../inference/embeddings.js", () => ({ generateEmbedding: vi.fn(async () => null) }));

import { settlePgvectorSyncs, syncDeleteToPgvector, syncToPgvector } from "./pgvector-sync.js";
import { pgFindByHash, pgReinforce } from "./pgvector.js";
import { generateEmbedding } from "../inference/embeddings.js";
import { _resetWriteFailureThrottle, writeFailuresTotal } from "../observability/failure-counters.js";

const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

describe("settlePgvectorSyncs", () => {
  beforeEach(() => {
    pg.upsert.mockReset();
    pg.del.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves at once when nothing is in flight", async () => {
    await expect(settlePgvectorSyncs()).resolves.toBeUndefined();
  });

  it("waits for an in-flight upsert, and for one started while waiting", async () => {
    const release: Array<() => void> = [];
    pg.upsert.mockImplementation(() => new Promise<void>((r) => release.push(r)));
    syncToPgvector("knowledge/a.md", "A", "body");
    let settled = false;
    const done = settlePgvectorSyncs().then(() => (settled = true));
    await vi.waitFor(() => expect(release).toHaveLength(1));
    syncToPgvector("knowledge/b.md", "B", "body");
    release[0]!();
    await vi.waitFor(() => expect(release).toHaveLength(2));
    await ticks(20);
    expect(settled).toBe(false);
    release[1]!();
    await done;
    expect(pg.upsert).toHaveBeenCalledTimes(2);
  });

  it("a failed upsert or delete still settles (never rejects)", async () => {
    pg.upsert.mockRejectedValue(new Error("boom"));
    pg.del.mockRejectedValue(new Error("boom"));
    syncToPgvector("knowledge/a.md", "A", "body");
    syncDeleteToPgvector("knowledge/a.md");
    await expect(settlePgvectorSyncs()).resolves.toBeUndefined();
    expect(pg.del).toHaveBeenCalledOnce();
  });
});

describe("what a sync hands to the vector copy", () => {
  beforeEach(() => {
    pg.upsert.mockReset();
    vi.mocked(generateEmbedding).mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The real write over a faked network: the row's request is what counts.
  it.each([
    ["its own vector", [0.1, 0.2], "[0.1,0.2]"],
    ["no vector column when the embedding fails", null, undefined],
  ])("the same content at another path: the other row is reinforced, this one is sent with %s", async (_name, vector, want) => {
    const real = await vi.importActual<typeof import("./pgvector.js")>("./pgvector.js");
    const fetchStub = vi.fn(async (_url: string, _init: { body: string }) => ({ ok: true, json: async () => [] }));
    vi.stubGlobal("fetch", fetchStub);
    vi.stubEnv("COMMIT_DB_KEY", "test-key");
    vi.mocked(pgReinforce).mockClear();
    vi.mocked(pgFindByHash).mockResolvedValueOnce({ path: "knowledge/a.md", confidence: 1 });
    vi.mocked(generateEmbedding).mockResolvedValueOnce(vector);
    pg.upsert.mockImplementation((entry) => real.pgUpsert(entry, { skipCascade: true }));
    try {
      syncToPgvector("knowledge/b.md", "B", "a body long enough to be stored");
      await settlePgvectorSyncs();
      expect(vi.mocked(pgReinforce).mock.calls).toEqual([["knowledge/a.md"]]);
      expect(fetchStub).toHaveBeenCalledOnce();
      const row = JSON.parse(fetchStub.mock.calls[0]![1].body);
      expect(row.path).toBe("knowledge/b.md");
      expect("embedding" in row).toBe(want !== undefined);
      expect(row.embedding).toBe(want);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("a failed embedding: the entry is still written, without a vector", async () => {
    syncToPgvector("knowledge/a.md", "A", "body");
    await settlePgvectorSyncs();
    expect(generateEmbedding).toHaveBeenCalledOnce();
    expect(pg.upsert).toHaveBeenCalledOnce();
    expect(pg.upsert.mock.calls[0]![0].embedding).toBeUndefined();
  });
});

describe("syncDeleteToPgvector counts a delete that did not happen", () => {
  const counted = async () =>
    (await writeFailuresTotal.get()).values.find((v) => v.labels.site === "embedding")?.value ?? 0;

  beforeEach(() => {
    pg.del.mockReset();
    _resetWriteFailureThrottle();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["a rejected delete counts once", () => Promise.reject(new Error("boom")), 1],
    ["a refused delete counts once", () => Promise.resolve(false), 1],
    ["a successful delete counts nothing", () => Promise.resolve(true), 0],
  ])("%s", async (_name, del, want) => {
    const before = await counted();
    pg.del.mockImplementation(del);
    syncDeleteToPgvector("knowledge/a.md");
    await settlePgvectorSyncs();
    expect(pg.del).toHaveBeenCalledOnce();
    expect((await counted()) - before).toBe(want);
  });
});
