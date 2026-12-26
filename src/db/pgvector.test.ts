import { describe, it, expect, vi, afterEach } from "vitest";
import {
  contentHash,
  isPgvectorEnabled,
  pgCascadeStale,
  validateKbEntry,
  coerceKbType,
  coerceKbQualifier,
  KB_ENTRY_TYPES,
  KB_QUALIFIERS,
} from "./pgvector.js";

// Mock fetch globally for all pgvector tests
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// Save original env for restoration
const originalCommitDbKey = process.env.COMMIT_DB_KEY;

afterEach(() => {
  vi.restoreAllMocks();
  mockFetch.mockReset();
  // Restore env
  if (originalCommitDbKey !== undefined) {
    process.env.COMMIT_DB_KEY = originalCommitDbKey;
  } else {
    delete process.env.COMMIT_DB_KEY;
  }
});

describe("contentHash", () => {
  it("produces consistent SHA-256 hex", () => {
    const hash = contentHash("hello world");
    expect(hash).toBe(
      "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
    );
  });

  it("different content produces different hash", () => {
    expect(contentHash("a")).not.toBe(contentHash("b"));
  });

  it("same content produces same hash", () => {
    expect(contentHash("test")).toBe(contentHash("test"));
  });
});

describe("isPgvectorEnabled", () => {
  it("returns false without COMMIT_DB_KEY", () => {
    const original = process.env.COMMIT_DB_KEY;
    delete process.env.COMMIT_DB_KEY;
    expect(isPgvectorEnabled()).toBe(false);
    if (original) process.env.COMMIT_DB_KEY = original;
  });

  it("returns true with COMMIT_DB_KEY", () => {
    const original = process.env.COMMIT_DB_KEY;
    process.env.COMMIT_DB_KEY = "test-key";
    expect(isPgvectorEnabled()).toBe(true);
    if (original) process.env.COMMIT_DB_KEY = original;
    else delete process.env.COMMIT_DB_KEY;
  });
});

describe("pgUpsert", () => {
  it("sends correct POST to kb_entries with merge-duplicates", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    // Upsert POST response
    mockFetch.mockResolvedValueOnce({ ok: true });
    // Cascade stale search (fire-and-forget, returns no related entries)
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [],
    });

    const { pgUpsert } = await import("./pgvector.js");
    const result = await pgUpsert({
      path: "test/file.md",
      title: "Test File",
      content: "This is a valid test entry for pgvector upsert verification",
      embedding: [0.1, 0.2, 0.3],
    });

    expect(result).toBe(true);
    // First call is the upsert POST
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain("/kb_entries");
    expect(opts.method).toBe("POST");
    expect(opts.headers.Prefer).toBe("resolution=merge-duplicates");
    const body = JSON.parse(opts.body);
    expect(body.path).toBe("test/file.md");
    expect(body.content_hash).toBeTruthy();
    expect(body.embedding).toBe("[0.1,0.2,0.3]");
  });

  it("an entry without a vector sends no vector column, so the stored one is kept", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true, json: async () => [] });

    const { pgUpsert } = await import("./pgvector.js");
    const result = await pgUpsert({
      path: "test/file.md",
      title: "Test File",
      content: "This is a valid test entry for pgvector upsert verification",
      embedding: undefined,
    });

    expect(result).toBe(true);
    const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
    expect(body.path).toBe("test/file.md");
    expect(body).not.toHaveProperty("embedding");
  });

  it("returns false when API key missing", async () => {
    delete process.env.COMMIT_DB_KEY;
    const { pgUpsert } = await import("./pgvector.js");
    const result = await pgUpsert({
      path: "test.md",
      title: "Test",
      content: "Hello",
    });
    expect(result).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("returns false on API error", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: () => Promise.resolve("Internal error"),
    });

    const { pgUpsert } = await import("./pgvector.js");
    const result = await pgUpsert({
      path: "test.md",
      title: "Test",
      content:
        "A sufficiently long content string that passes the quality gate for API error testing",
    });
    expect(result).toBe(false);
    expect(mockFetch).toHaveBeenCalled(); // Quality gate passed, API call made
  });
});

describe("pgDelete", () => {
  it("sends DELETE with path filter", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({ ok: true });

    const { pgDelete } = await import("./pgvector.js");
    const result = await pgDelete("test/file.md");

    expect(result).toBe(true);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain("path=eq.test%2Ffile.md");
    expect(opts.method).toBe("DELETE");
  });
});

describe("pgReadTextRows", () => {
  const row = (path: string) => ({
    path,
    title: "a title",
    content: "a text",
    tags: ["k"],
    condition: null,
  });
  /** One page's answer; `total` counts the rows after the cursor. */
  const answer = (rows: unknown, total: number | null) => ({
    ok: true,
    status: 200,
    headers: new Headers(
      total === null ? {} : { "content-range": `0-1/${total}` },
    ),
    json: async () => rows,
  });
  const limits = { page: 2, maxPages: 3 };
  const urls = () => mockFetch.mock.calls.map((c) => String(c[0]));

  it("a short first page ends the read; the embedding is not asked for", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce(answer([row("a.md")], 1));

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows()).toEqual({
      rows: [row("a.md")],
      detailColumns: true,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain(
      "/kb_entries?select=path,title,content,tags,condition,related_to,section_path,parent_doc_id&order=path&limit=500",
    );
    expect(opts.method).toBeUndefined();
    expect(opts.headers.Prefer).toBe("count=exact");
  });

  it("a full page continues after the last path, encoded, until a short page", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch
      .mockResolvedValueOnce(answer([row("a.md"), row("b/c&d.md")], 4))
      .mockResolvedValueOnce(answer([row("e.md"), row("f.md")], 2))
      .mockResolvedValueOnce(answer([], 0));

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows(limits)).toEqual({
      rows: ["a.md", "b/c&d.md", "e.md", "f.md"].map(row),
      detailColumns: true,
    });
    expect(urls().map((u) => u.split("&order=path")[1])).toEqual([
      "&limit=2",
      "&path=gt.b%2Fc%26d.md&limit=2",
      "&path=gt.f.md&limit=2",
    ]);
  });

  it("a 400 on the first page is asked again without the optional columns, and the answer says so", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 400 })
      .mockResolvedValueOnce(answer([row("a.md"), row("b.md")], 3))
      .mockResolvedValueOnce(answer([row("c.md")], 1));

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows(limits)).toEqual({
      rows: ["a.md", "b.md", "c.md"].map(row),
      detailColumns: false,
    });
    const base = "path,title,content,tags,condition";
    expect(urls().map((u) => u.split("?select=")[1])).toEqual([
      `${base},related_to,section_path,parent_doc_id&order=path&limit=2`,
      `${base}&order=path&limit=2`,
      `${base}&order=path&path=gt.b.md&limit=2`,
    ]);
  });

  it("a second 400, a 400 on a later page, or another status on the first page is not asked again", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const { pgReadTextRows } = await import("./pgvector.js");
    const no = (status: number) => ({ ok: false, status });
    for (const [answers, status] of [
      [[no(400), no(400)], 400],
      [[answer([row("a.md"), row("b.md")], 3), no(400)], 400],
      [[no(401)], 401],
    ] as const) {
      mockFetch.mockClear();
      for (const a of answers) mockFetch.mockResolvedValueOnce(a);
      expect(await pgReadTextRows(limits)).toEqual({ status });
      expect(mockFetch).toHaveBeenCalledTimes(answers.length);
    }
  });

  it("a non-ok answer on any page gives its status, no rows", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch
      .mockResolvedValueOnce(answer([row("a.md"), row("b.md")], 3))
      .mockResolvedValueOnce({ ok: false, status: 503 });

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows(limits)).toEqual({ status: 503 });
  });

  it("a thrown request is incomplete, no rows", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch
      .mockResolvedValueOnce(answer([row("a.md"), row("b.md")], 3))
      .mockRejectedValueOnce(new Error("timeout"));

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows(limits)).toEqual({ incomplete: true });
  });

  it("a row without a text path, a body that is no list, or no total is incomplete", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const { pgReadTextRows } = await import("./pgvector.js");
    for (const bad of [
      answer([{ ...row("a.md"), path: null }], 1),
      answer([null], 1),
      answer({ message: "no" }, 1),
      answer([row("a.md")], null),
    ]) {
      mockFetch.mockResolvedValueOnce(bad);
      expect(await pgReadTextRows(limits)).toEqual({ incomplete: true });
    }
  });

  it("a page cut short by the server, below its own total, is incomplete", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce(answer([row("a.md")], 5));

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows(limits)).toEqual({ incomplete: true });
  });

  it("the page cap reached on a full page is incomplete", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockImplementation(async () =>
      answer([row("a.md"), row("b.md")], 9),
    );

    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows(limits)).toEqual({ incomplete: true });
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it("no key gives null and asks nothing", async () => {
    delete process.env.COMMIT_DB_KEY;
    const { pgReadTextRows } = await import("./pgvector.js");
    expect(await pgReadTextRows()).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe("pgHybridSearch", () => {
  it("calls RPC endpoint with correct parameters", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve([
          {
            id: "uuid-1",
            path: "test.md",
            title: "Test",
            content: "Hello",
            type: "fact",
            qualifier: "reference",
            similarity: 0.85,
            fts_rank: 0.5,
            combined_score: 0.72,
            salience: 0.5,
            confidence: 1.0,
            stale: false,
          },
        ]),
    });

    const { pgHybridSearch } = await import("./pgvector.js");
    const results = await pgHybridSearch([0.1, 0.2], "test query", 5, 0.3);

    expect(results).toHaveLength(1);
    expect(results[0].path).toBe("test.md");
    expect(results[0].combined_score).toBe(0.72);

    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain("/rpc/kb_hybrid_search");
    const body = JSON.parse(opts.body);
    expect(body.query_text).toBe("test query");
    expect(body.match_count).toBe(5);
  });

  it("a thrown request reaches the caller, warned once", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch.mockRejectedValueOnce(new Error("timeout"));

    const { pgHybridSearch } = await import("./pgvector.js");
    await expect(pgHybridSearch([0.1], "test", 5)).rejects.toThrow("timeout");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("a refused response reaches the caller as a failure, warned once", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503 });

    const { pgHybridSearch } = await import("./pgvector.js");
    await expect(pgHybridSearch([0.1], "test", 5)).rejects.toThrow("503");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("no match and no key both give an empty list; without a key nothing is requested", async () => {
    const { pgHybridSearch } = await import("./pgvector.js");
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [] });
    await expect(pgHybridSearch([0.1], "test", 5)).resolves.toEqual([]);
    delete process.env.COMMIT_DB_KEY;
    await expect(pgHybridSearch([0.1], "test", 5)).resolves.toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("pgFindByHash", () => {
  it("returns match when hash exists", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve([{ path: "existing.md", confidence: 0.8 }]),
    });

    const { pgFindByHash } = await import("./pgvector.js");
    const result = await pgFindByHash("abc123");
    expect(result).toEqual({ path: "existing.md", confidence: 0.8 });
  });

  it("returns null when no match", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve([]),
    });

    const { pgFindByHash } = await import("./pgvector.js");
    const result = await pgFindByHash("nonexistent");
    expect(result).toBeNull();
  });
});

describe("pgReinforce", () => {
  it("calls atomic RPC function for reinforcement", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    // Single RPC call (C2 audit fix: atomic server-side update)
    mockFetch.mockResolvedValueOnce({ ok: true });

    const { pgReinforce } = await import("./pgvector.js");
    const result = await pgReinforce("test.md");

    expect(result).toBe(true);
    expect(mockFetch).toHaveBeenCalledOnce();

    // Verify RPC call to kb_reinforce
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain("/rpc/kb_reinforce");
    const body = JSON.parse(opts.body);
    expect(body.p_path).toBe("test.md");
  });
});

// ---------------------------------------------------------------------------
// Cascading staleness (v6.4 G1)
// ---------------------------------------------------------------------------

describe("pgCascadeStale", () => {
  it("marks related entries stale when source path changes", async () => {
    process.env.COMMIT_DB_KEY = "test-key";

    // First call: search for entries with related_to containing the path
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { path: "derived/entry1.md" },
        { path: "derived/entry2.md" },
      ],
    });

    // Second call: PATCH to mark them stale
    mockFetch.mockResolvedValueOnce({ ok: true });

    const count = await pgCascadeStale("source/original.md");
    expect(count).toBe(2);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    // Verify PATCH call
    const [, patchOpts] = mockFetch.mock.calls[1];
    expect(patchOpts.method).toBe("PATCH");
    const body = JSON.parse(patchOpts.body);
    expect(body.stale).toBe(true);
  });

  it("returns 0 when no related entries found", async () => {
    process.env.COMMIT_DB_KEY = "test-key";

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [],
    });

    const count = await pgCascadeStale("source/no-deps.md");
    expect(count).toBe(0);
    // Only search call, no PATCH
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("returns 0 when no API key", async () => {
    delete process.env.COMMIT_DB_KEY;
    const count = await pgCascadeStale("source/test.md");
    expect(count).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // 4n: related_to is jsonb — the filter must be a JSON array, not a
  // Postgres array literal (`cs.{path}` → HTTP 400 invalid json).
  it("search URL filters related_to with a JSON-array containment value", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [] });

    await pgCascadeStale("source/original.md");

    const [url] = mockFetch.mock.calls[0];
    const decoded = decodeURIComponent(url as string);
    expect(decoded).toContain('related_to=cs.["source/original.md"]');
    expect(decoded).toContain("stale=is.false");
    expect(decoded).not.toContain("cs.{");
  });

  it("PATCH URL carries the same JSON-array containment filter", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ path: "derived/entry1.md" }],
    });
    mockFetch.mockResolvedValueOnce({ ok: true });

    await pgCascadeStale("source/original.md");

    const [patchUrl, patchOpts] = mockFetch.mock.calls[1];
    expect(patchOpts.method).toBe("PATCH");
    const decoded = decodeURIComponent(patchUrl as string);
    expect(decoded).toContain('related_to=cs.["source/original.md"]');
    expect(decoded).toContain("stale=is.false");
    expect(decoded).not.toContain("cs.{");
  });

  it("encodes reserved characters in the path so the query is not split", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => [] });
    const p = 'projects/a b/x,y&"q"#.md';

    await pgCascadeStale(p);

    const [url] = mockFetch.mock.calls[0];
    const parsed = new URL(url as string);
    expect(parsed.searchParams.get("related_to")).toBe(
      "cs." + JSON.stringify([p]),
    );
    expect([...parsed.searchParams.keys()]).toEqual([
      "related_to",
      "stale",
      "updated_at",
      "select",
    ]);
  });

  it("returns null and warns once with the status when the PATCH reply is not ok", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ path: "derived/entry1.md" }],
    });
    mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });

    const count = await pgCascadeStale("source/original.md");

    expect(count).toBeNull();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledOnce();
    const msg = String(warnSpy.mock.calls[0][0]);
    expect(msg).toContain("403");
    expect(msg).toContain("patch");
  });

  it("returns null and warns once when the search reply is not ok", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      text: async () => "invalid input syntax for type json",
      json: async () => ({}),
    });

    const count = await pgCascadeStale("source/original.md");

    expect(count).toBeNull();
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledOnce();
    const msg = String(warnSpy.mock.calls[0][0]);
    expect(msg).toContain("400");
    expect(msg).toContain("search");
    expect(msg).not.toContain("invalid input syntax");
  });
});

// ---------------------------------------------------------------------------
// validateKbEntry (SAGE quality gate)
// ---------------------------------------------------------------------------

describe("validateKbEntry", () => {
  const validEntry: import("./pgvector.js").KbEntry = {
    path: "test/entry.md",
    title: "Test Entry",
    content: "This is a valid KB entry with enough content to pass the gate.",
    type: "fact",
    confidence: 0.9,
  };

  it("accepts valid entries", () => {
    expect(validateKbEntry(validEntry)).toBeNull();
  });

  it("rejects content too short (<20 chars)", () => {
    const result = validateKbEntry({ ...validEntry, content: "too short" });
    expect(result).toContain("too short");
  });

  it("allows shorter corrections (>10 chars)", () => {
    const result = validateKbEntry({
      ...validEntry,
      content: "X means Y fix",
      type: "correction",
    });
    expect(result).toBeNull();
  });

  it("rejects corrections under 10 chars", () => {
    const result = validateKbEntry({
      ...validEntry,
      content: "short",
      type: "correction",
    });
    expect(result).toContain("too short");
  });

  it("rejects empty title", () => {
    const result = validateKbEntry({ ...validEntry, title: "" });
    expect(result).toContain("empty title");
  });

  it("rejects greeting noise patterns (exact match)", () => {
    // Exact noise phrases anchored with $ — must match the full content
    expect(
      validateKbEntry({ ...validEntry, content: "no action taken" }),
    ).toContain("too short"); // 15 chars, hits length gate
    expect(validateKbEntry({ ...validEntry, content: "recibido" })).toContain(
      "too short",
    ); // 8 chars, hits length gate
  });

  it("does NOT reject noise-prefixed legitimate content", () => {
    // Tightened patterns: "user said hi to the team about..." is legitimate
    expect(
      validateKbEntry({
        ...validEntry,
        content: "user said hi to the team and discussed the deployment plan",
      }),
    ).toBeNull();
    expect(
      validateKbEntry({
        ...validEntry,
        content: "recibido el archivo de ventas Q3 con 50 registros",
      }),
    ).toBeNull();
  });

  it("rejects short greetings via length gate", () => {
    // Short greetings hit length gate first (<20 chars)
    expect(validateKbEntry({ ...validEntry, content: "hola" })).toContain(
      "too short",
    );
    expect(
      validateKbEntry({ ...validEntry, content: "session started" }),
    ).toContain("too short");
  });

  it("rejects facts with low confidence (<0.3)", () => {
    const result = validateKbEntry({
      ...validEntry,
      type: "fact",
      confidence: 0.2,
    });
    expect(result).toContain("confidence too low");
  });

  it("allows non-fact types with low confidence", () => {
    // Confidence gate only fires on type='fact'. Other types (workflow,
    // pattern, etc.) bypass the threshold by design.
    const result = validateKbEntry({
      ...validEntry,
      type: "workflow",
      confidence: 0.2,
    });
    expect(result).toBeNull();
  });

  it("does not reject legitimate content", () => {
    expect(
      validateKbEntry({
        ...validEntry,
        content:
          "ShellExec fails with ENOENT for npm — use full path /usr/bin/npm",
      }),
    ).toBeNull();
    expect(
      validateKbEntry({
        ...validEntry,
        content: "Mexico City timezone is UTC-6, no DST since 2022 reform",
      }),
    ).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // 2026-04-14: Tool-narrative rejection — closes the extractor feedback loop
  // that contributed to task 2378 (Rumi poem delivery gap).
  // ---------------------------------------------------------------------------

  describe("tool-narrative rejection", () => {
    it("rejects 'Task X was executed using tools Y, Z'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "A task on 8 new vulnerabilities was executed using web_read and file_read tools",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'used tools: X, Y, Z' listings", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Task involving chat about offer overview used tools: jarvis_file_read, web_search, web_read, jarvis_file_write",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'user has recurring workflow pattern using X'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "User has recurring workflow pattern using file_read, jarvis_file_read, and jarvis_file_write tools",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'patrón recurrente de herramientas'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Usuario tiene patrón recurrente de herramientas para tareas diarias usando web_search",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'N tools at X% success rate'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "30 tools all at 100% success rate; top tools: web_search (89 uses), web_read (67 uses)",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'top tools: X (N uses)' telemetry", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Top tools: web_search (89 uses), jarvis_file_read (64 uses) used in last 7 days",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'Fast runner processed N tasks with X% success'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Fast runner processed 415 tasks with 97.8% success rate over 7 days",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'system tools and skills are operating optimally'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "System tools and skills are operating optimally with no failures this week",
        }),
      ).toContain("noise pattern");
    });

    it("does NOT reject legitimate lesson about tool ORDER (not inventory)", () => {
      // Approach-level lessons about WHEN/WHY to use a tool are still valid.
      // Only tool-inventory narratives are rejected.
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "When editing code, always read the file before making an edit — blind edits fail on whitespace mismatches",
        }),
      ).toBeNull();
    });

    it("does NOT reject legitimate user fact that happens to mention a tool name", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Fede prefers gdocs_replace over gdocs_write for formatting review because of review history",
        }),
      ).toBeNull();
    });

    // v7.7.2 audit widening — catch more extractor paraphrase variants

    it("rejects 'invoked tools: X, Y'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Session invoked tools: web_search, jarvis_file_read, and jarvis_memory_query across 4 tasks",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'pulled tools:' listings", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "Task pulled tools: web_search, jarvis_file_read, web_read for multi-source research",
        }),
      ).toContain("noise pattern");
    });

    it("rejects 'consumed tools:' listings", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "The reasoning chain consumed tools: jarvis_propose_directive, jarvis_file_read at each step",
        }),
      ).toContain("noise pattern");
    });

    it("rejects Spanish 'llamó a las herramientas' listings", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "El runner llamó a las herramientas: web_read, jarvis_file_read, y web_search para cada paso",
        }),
      ).toContain("noise pattern");
    });

    it("rejects Spanish 'ejecutó herramientas' listings", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "La tarea ejecutó herramientas: gmail_send, gdrive_upload, calendar_create en secuencia",
        }),
      ).toContain("noise pattern");
    });

    // v7.7.2 audit tightening — the old `was executed with` regex was too
    // broad; legitimate user facts that happen to contain the phrase now pass.

    it("does NOT reject 'the contract was executed with the new terms'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "The 2026 renewal contract was executed with the new terms after legal review",
        }),
      ).toBeNull();
    });

    it("does NOT reject 'the SOP was executed with exceptions'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "The Rumi delivery SOP was executed with exceptions logged for manual review",
        }),
      ).toBeNull();
    });

    it("still rejects 'task was executed using jarvis_file_read tool'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "The enrichment task was executed using jarvis_file_read tool on every turn",
        }),
      ).toContain("noise pattern");
    });

    it("still rejects 'was executed with fast-runner and web_read'", () => {
      expect(
        validateKbEntry({
          ...validEntry,
          content:
            "The reasoning goal was executed with fast-runner and web_read against cached sources",
        }),
      ).toContain("noise pattern");
    });
  });
});

// ---------------------------------------------------------------------------
// Allow-list contract — TS unions + boundary coercion (audit W6)
// ---------------------------------------------------------------------------

describe("KB_ENTRY_TYPES / KB_QUALIFIERS contract", () => {
  it("KB_ENTRY_TYPES includes the values used by typed call sites", () => {
    // These literals appear in typed pgUpsert calls. If any are removed
    // from the array, those call sites must also be updated — this test
    // pins the contract.
    expect(KB_ENTRY_TYPES).toContain("fact");
    expect(KB_ENTRY_TYPES).toContain("correction"); // src/intelligence/correction-loop.ts
    expect(KB_ENTRY_TYPES).toContain("ingested"); // src/kb/pdf-structured-ingest.ts
    expect(KB_ENTRY_TYPES).toContain("pattern");
  });

  it("KB_QUALIFIERS includes the values used by typed call sites", () => {
    expect(KB_QUALIFIERS).toContain("reference");
    expect(KB_QUALIFIERS).toContain("conditional"); // correction-loop
    expect(KB_QUALIFIERS).toContain("pdf"); // pdf-structured-ingest
    expect(KB_QUALIFIERS).toContain("workspace");
  });
});

describe("coerceKbType", () => {
  // Note: console.warn spy isolates from the warning emission so test
  // output stays clean. The warning behavior itself is verified in the
  // "warns on unknown" test.
  let warnSpy: ReturnType<typeof vi.spyOn>;
  afterEach(() => {
    warnSpy?.mockRestore();
  });

  it("returns the input when it is a valid KbEntryType", () => {
    expect(coerceKbType("fact")).toBe("fact");
    expect(coerceKbType("correction")).toBe("correction");
    expect(coerceKbType("ingested")).toBe("ingested");
  });

  it("defaults to 'fact' for unknown values", () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(coerceKbType("garbage")).toBe("fact");
    expect(coerceKbType("observation")).toBe("fact"); // legacy literal
  });

  it("defaults to 'fact' silently for null/undefined/empty", () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(coerceKbType(null)).toBe("fact");
    expect(coerceKbType(undefined)).toBe("fact");
    expect(coerceKbType("")).toBe("fact");
    expect(warnSpy).not.toHaveBeenCalled(); // empty is not drift, just absence
  });

  it("warns on unknown non-empty value so drift surfaces in journalctl", () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    coerceKbType("future_type");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"future_type"'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("KB_ENTRY_TYPES"),
    );
  });
});

describe("coerceKbQualifier", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  afterEach(() => {
    warnSpy?.mockRestore();
  });

  it("returns the input when it is a valid KbQualifier", () => {
    expect(coerceKbQualifier("reference")).toBe("reference");
    expect(coerceKbQualifier("conditional")).toBe("conditional");
    expect(coerceKbQualifier("pdf")).toBe("pdf");
  });

  it("defaults to 'reference' for unknown values", () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(coerceKbQualifier("garbage")).toBe("reference");
  });

  it("defaults to 'reference' silently for null/undefined/empty", () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(coerceKbQualifier(null)).toBe("reference");
    expect(coerceKbQualifier(undefined)).toBe("reference");
    expect(coerceKbQualifier("")).toBe("reference");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("warns on unknown non-empty value", () => {
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    coerceKbQualifier("future_qualifier");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('"future_qualifier"'),
    );
  });
});

// 4o: lineage is preserved on re-upsert — merge-duplicates overwrites only
// the columns in the body, so `related_to` must be absent when not passed.
describe("related_to body contract (4o)", () => {
  const valid = {
    path: "lineage/a.md",
    title: "A",
    content: "a body that clears the twenty char gate",
  };

  it("pgUpsert omits related_to when the caller did not pass it", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true, json: async () => [] });
    const { pgUpsert } = await import("./pgvector.js");
    await pgUpsert(valid);
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body).not.toHaveProperty("related_to");
    expect(body.stale).toBe(false);
  });

  it("pgUpsert sends related_to when passed", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true, json: async () => [] });
    const { pgUpsert } = await import("./pgvector.js");
    await pgUpsert({ ...valid, related_to: ["src/m.md"] });
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.related_to).toEqual(["src/m.md"]);
  });

  it("pgBatchUpsert omits related_to when undefined, sends it when passed", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true });
    const { pgBatchUpsert } = await import("./pgvector.js");
    await pgBatchUpsert([valid]);
    await pgBatchUpsert([{ ...valid, related_to: ["src/m.md"] }]);
    const first = JSON.parse(mockFetch.mock.calls[0][1].body);
    const second = JSON.parse(mockFetch.mock.calls[1][1].body);
    expect(first[0]).not.toHaveProperty("related_to");
    expect(first[0].stale).toBe(false);
    expect(second[0].related_to).toEqual(["src/m.md"]);
  });
});

describe("pgUpsert cascade (4o)", () => {
  const entry = {
    path: "lineage/manifest.md",
    title: "M",
    content: "docSlug: x\nchunks: 3\nsha256: deadbeef",
  };

  it("default: no hash read, cascade fire-and-forget after the POST", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true, json: async () => [] });
    const { pgUpsert } = await import("./pgvector.js");
    await pgUpsert(entry);
    expect(mockFetch.mock.calls[0][1].method).toBe("POST");
    expect(mockFetch.mock.calls[1][0]).toContain("related_to=cs.");
  });

  it("skipCascade: only the POST", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true, json: async () => [] });
    const { pgUpsert } = await import("./pgvector.js");
    await pgUpsert(entry, { skipCascade: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(mockFetch).toHaveBeenCalledOnce();
  });
});

describe("pgUpsertLineageSource (4o)", () => {
  const entry = {
    path: "lineage/manifest.md",
    title: "M",
    content: "docSlug: x\nchunks: 3\nsha256: deadbeef",
  };

  /** Stub: stored hash, search/PATCH status; records a label per call. */
  function stub(opts: {
    stored: Array<{ content_hash: string }>;
    searchStatus?: number;
    patchStatus?: number;
  }): string[] {
    const seen: string[] = [];
    mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (method === "GET" && url.includes("select=content_hash")) {
        seen.push("hash");
        return { ok: true, json: async () => opts.stored };
      }
      if (method === "GET") {
        seen.push("search");
        const status = opts.searchStatus ?? 200;
        return {
          ok: status < 300,
          status,
          json: async () => [{ path: "d/1" }],
        };
      }
      if (method === "PATCH") {
        seen.push("patch");
        const status = opts.patchStatus ?? 200;
        return { ok: status < 300, status };
      }
      seen.push("post");
      return { ok: true, json: async () => [] };
    });
    return seen;
  }

  it("changed hash: cascade search + PATCH run BEFORE the manifest POST", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const seen = stub({ stored: [{ content_hash: "older" }] });
    const { pgUpsertLineageSource } = await import("./pgvector.js");
    expect(await pgUpsertLineageSource(entry)).toBe("written");
    expect(seen).toEqual(["hash", "search", "patch", "post"]);
  });

  it("new row (no stored hash): cascade runs, then the POST", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const seen = stub({ stored: [] });
    const { pgUpsertLineageSource } = await import("./pgvector.js");
    expect(await pgUpsertLineageSource(entry)).toBe("written");
    expect(seen).toEqual(["hash", "search", "patch", "post"]);
  });

  it("unchanged hash: no cascade, POST only", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const seen = stub({
      stored: [{ content_hash: contentHash(entry.content) }],
    });
    const { pgUpsertLineageSource } = await import("./pgvector.js");
    expect(await pgUpsertLineageSource(entry)).toBe("unchanged");
    expect(seen).toEqual(["hash", "post"]);
  });

  it("cascade PATCH 500: manifest NOT written (old hash kept for the retry)", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen = stub({
      stored: [{ content_hash: "older" }],
      patchStatus: 500,
    });
    const { pgUpsertLineageSource } = await import("./pgvector.js");
    expect(await pgUpsertLineageSource(entry)).toBe("cascade_failed");
    expect(seen).toEqual(["hash", "search", "patch"]);
  });

  it("cascade search 503: manifest NOT written", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen = stub({
      stored: [{ content_hash: "older" }],
      searchStatus: 503,
    });
    const { pgUpsertLineageSource } = await import("./pgvector.js");
    expect(await pgUpsertLineageSource(entry)).toBe("cascade_failed");
    expect(seen).toEqual(["hash", "search"]);
  });
});

describe("pgCascadeStale updated_at bound (4o)", () => {
  it("search and PATCH carry the same updated_at=lt.<start>, not after now", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [{ path: "d/1" }],
    });
    mockFetch.mockResolvedValueOnce({ ok: true });
    expect(await pgCascadeStale("src/m.md")).toBe(1);
    const bound = (url: string) =>
      new URL(url).searchParams.get("updated_at") ?? "";
    const searchBound = bound(mockFetch.mock.calls[0][0] as string);
    const patchBound = bound(mockFetch.mock.calls[1][0] as string);
    expect(searchBound).toMatch(/^lt\.\d{4}-\d{2}-\d{2}T/);
    expect(patchBound).toBe(searchBound);
    expect(Date.parse(searchBound.slice(3))).toBeLessThanOrEqual(Date.now());
  });
});

describe("pgBatchUpsert homogeneous bodies (4o)", () => {
  const base = {
    title: "T",
    content: "a body that clears the twenty char gate",
  };

  it("heterogeneous key sets → one POST per key set, each homogeneous", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true });
    const { pgBatchUpsert } = await import("./pgvector.js");
    const out = await pgBatchUpsert([
      { ...base, path: "p/plain" },
      { ...base, path: "p/linked", related_to: ["src/m.md"] },
      { ...base, path: "p/table", modality: "table" },
      { ...base, path: "p/plain-2" },
    ]);
    expect(out).toEqual({ success: 4, failed: 0, rejected: 0 });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    const bodies = mockFetch.mock.calls.map(
      (c) => JSON.parse(c[1].body) as Array<Record<string, unknown>>,
    );
    for (const body of bodies) {
      const sig = Object.keys(body[0]).sort().join(",");
      for (const row of body) {
        expect(Object.keys(row).sort().join(",")).toBe(sig);
      }
    }
    expect(bodies[0].map((r) => r.path)).toEqual(["p/plain", "p/plain-2"]);
    expect(bodies[1][0].related_to).toEqual(["src/m.md"]);
    expect(bodies[2][0].modality).toBe("table");
  });

  it("a homogeneous batch is one POST", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true });
    const { pgBatchUpsert } = await import("./pgvector.js");
    await pgBatchUpsert([
      { ...base, path: "p/a", related_to: ["m"] },
      { ...base, path: "p/b", related_to: ["m"] },
    ]);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("a row without a vector is sent without the column, in its own request; one with it keeps it", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true });
    const { pgBatchUpsert } = await import("./pgvector.js");
    const out = await pgBatchUpsert([
      { ...base, path: "p/with-1", embedding: [0.1, 0.2] },
      { ...base, path: "p/without", embedding: undefined },
      { ...base, path: "p/with-2", embedding: [0.3, 0.4] },
    ]);
    expect(out).toEqual({ success: 3, failed: 0, rejected: 0 });
    const sent = mockFetch.mock.calls.map((c) =>
      (JSON.parse(c[1].body) as Array<Record<string, unknown>>).map((r) => [
        r.path,
        "embedding" in r ? r.embedding : "no column",
      ]),
    );
    expect(sent).toEqual([
      [["p/with-1", "[0.1,0.2]"], ["p/with-2", "[0.3,0.4]"]],
      [["p/without", "no column"]],
    ]);
  });
});

describe("cascade throw path (4o)", () => {
  const entry = {
    path: "lineage/manifest.md",
    title: "M",
    content: "docSlug: x\nchunks: 3\nsha256: deadbeef",
  };

  for (const failing of ["search", "patch"] as const) {
    it(`${failing} fetch rejects → pgCascadeStale null, no manifest POST`, async () => {
      process.env.COMMIT_DB_KEY = "test-key";
      const seen: string[] = [];
      mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("select=content_hash")) {
          seen.push("hash");
          return { ok: true, json: async () => [{ content_hash: "older" }] };
        }
        if (method === "GET") {
          seen.push("search");
          if (failing === "search") throw new Error("timeout");
          return { ok: true, json: async () => [{ path: "d/1" }] };
        }
        if (method === "PATCH") {
          seen.push("patch");
          throw new Error("timeout");
        }
        seen.push("post");
        return { ok: true };
      });
      const { pgUpsertLineageSource } = await import("./pgvector.js");
      expect(await pgCascadeStale(entry.path)).toBeNull();
      seen.length = 0;
      expect(await pgUpsertLineageSource(entry)).toBe("cascade_failed");
      expect(seen).not.toContain("post");
      expect(seen).toEqual(
        failing === "search" ? ["hash", "search"] : ["hash", "search", "patch"],
      );
    });
  }
});

describe("pgBatchUpsert per-group batchSize (4o)", () => {
  it("25 + 5 + 1 rows over three key sets, batchSize 20 → [20, 5, 5, 1]", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockFetch.mockResolvedValue({ ok: true });
    const { pgBatchUpsert } = await import("./pgvector.js");
    const row = (path: string) => ({
      path,
      title: "T",
      content: "a body that clears the twenty char gate",
    });
    const entries = [
      ...Array.from({ length: 25 }, (_, i) => row(`a/${i}`)),
      ...Array.from({ length: 5 }, (_, i) => ({
        ...row(`b/${i}`),
        related_to: ["m"],
      })),
      { ...row("c/0"), modality: "table" as const },
    ];
    const out = await pgBatchUpsert(entries, 20);
    expect(out).toEqual({ success: 31, failed: 0, rejected: 0 });
    const lengths = mockFetch.mock.calls.map(
      (c) => (JSON.parse(c[1].body) as unknown[]).length,
    );
    expect(lengths).toEqual([20, 5, 5, 1]);
  });
});
