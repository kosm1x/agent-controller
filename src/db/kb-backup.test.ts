import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from "vitest";

// syncKbToRemote reads jarvis_files via these — mock them so the backup logic
// is exercisable without a live DB. vi.hoisted per project testing convention.
const { mockListFilePaths, mockGetFile, mockUpsertFile } = vi.hoisted(() => ({
  mockListFilePaths: vi.fn(),
  mockGetFile: vi.fn(),
  mockUpsertFile: vi.fn(),
}));
vi.mock("./jarvis-fs.js", async (importOriginal) => {
  // The real parseTagsSafe, so the tags-normalisation case checks production
  // code. Importing jarvis-fs opens no database (getDatabase() is lazy).
  const actual = await importOriginal<typeof import("./jarvis-fs.js")>();
  return {
    listFilePaths: mockListFilePaths,
    getFile: mockGetFile,
    parseTagsSafe: actual.parseTagsSafe,
    upsertFile: mockUpsertFile,
  };
});

import {
  deleteBackupRow,
  restoreKbFromRemote,
  stripNulBytes,
  syncKbToRemote,
} from "./kb-backup.js";

// Regression coverage for the 2026-06-09→11 nightly kb-backup failure: a single
// jarvis_files row stored with SQLite storage-class BLOB hydrated as a Buffer
// (no .replace), and the old `(s ?? "").replace()` threw, aborting the entire
// backup. stripNulBytes must coerce ANY storage class better-sqlite3 can return
// (string / Buffer / number / null / undefined) before stripping NULs.
describe("stripNulBytes", () => {
  const NUL = String.fromCharCode(0);

  it("strips NUL bytes from a plain string", () => {
    expect(stripNulBytes(`a${NUL}b${NUL}c`)).toBe("abc");
  });

  it("returns empty string for null / undefined (the original guard)", () => {
    expect(stripNulBytes(null)).toBe("");
    expect(stripNulBytes(undefined)).toBe("");
  });

  it("utf8-decodes a Buffer instead of throwing — the prod regression", () => {
    // better-sqlite3 returns a BLOB column as a Buffer; .replace does not exist
    // on Buffer, which is exactly what aborted the nightly backup.
    const buf = Buffer.from(`héllo${NUL}world`, "utf8");
    expect(stripNulBytes(buf)).toBe("hélloworld");
  });

  it("coerces a numeric column value to its string form", () => {
    expect(stripNulBytes(123)).toBe("123");
  });

  it("preserves multibyte content losslessly when no NUL is present", () => {
    expect(stripNulBytes("café ☕ 日本語")).toBe("café ☕ 日本語");
  });

  it("strips a NUL embedded inside a Buffer's multibyte content", () => {
    const buf = Buffer.from(`日本${NUL}語`, "utf8");
    expect(stripNulBytes(buf)).toBe("日本語");
  });

  it("returns empty string for an empty Buffer", () => {
    expect(stripNulBytes(Buffer.alloc(0))).toBe("");
  });

  it("decodes invalid UTF-8 to U+FFFD rather than throwing (accepted lossy edge)", () => {
    // A genuinely-binary BLOB is mangled to replacement chars — acceptable for
    // a TEXT KB backup (PostgREST would reject raw bytes anyway). Pinned so the
    // lossy behavior is intentional, not accidental.
    expect(stripNulBytes(Buffer.from([0x80]))).toBe("�");
  });
});

describe("syncKbToRemote — per-row blast-radius containment", () => {
  const OLD_KEY = process.env.COMMIT_DB_KEY;
  let fetchSpy: MockInstance;

  function fileRow(path: string, tags = "[]") {
    return {
      path,
      title: `t-${path}`,
      content: "body",
      tags,
      qualifier: "default",
      priority: 5,
      updated_at: "2026-06-11T00:00:00Z",
    };
  }

  beforeEach(() => {
    process.env.COMMIT_DB_KEY = "test-key";
    mockListFilePaths.mockReset();
    mockGetFile.mockReset();
    fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
  });

  afterEach(() => {
    if (OLD_KEY === undefined) delete process.env.COMMIT_DB_KEY;
    else process.env.COMMIT_DB_KEY = OLD_KEY;
    vi.restoreAllMocks();
  });

  function pushedPaths(): string[] {
    return fetchSpy.mock.calls.flatMap((call) => {
      const body = JSON.parse(
        (call[1] as RequestInit).body as string,
      ) as Array<{
        path: string;
      }>;
      return body.map((r) => r.path);
    });
  }

  it("backs up a BLOB-content row (Buffer) instead of aborting — the actual regression", async () => {
    mockListFilePaths.mockReturnValue(["blob/x.md"]);
    mockGetFile.mockReturnValue({
      path: "blob/x.md",
      title: "x",
      // BLOB column hydrates as a Buffer (the row that broke the backup).
      content: Buffer.from(`héllo${String.fromCharCode(0)}world`, "utf8"),
      tags: "[]",
      qualifier: "default",
      priority: 5,
      updated_at: "2026-06-11T00:00:00Z",
    });

    const result = await syncKbToRemote();

    expect(result.errors).toBe(0);
    expect(result.pushed).toBe(1);
    const body = JSON.parse(
      (fetchSpy.mock.calls[0]![1] as RequestInit).body as string,
    ) as Array<{ content: string }>;
    expect(body[0].content).toBe("hélloworld"); // utf8-decoded + NUL stripped
  });

  it("skips a row whose getFile throws, counts it, and still pushes the healthy rows", async () => {
    mockListFilePaths.mockReturnValue(["good/1.md", "bad/2.md", "good/3.md"]);
    mockGetFile.mockImplementation((path: string) => {
      if (path === "bad/2.md") throw new Error("simulated corrupt row");
      return fileRow(path);
    });

    const result = await syncKbToRemote();

    expect(result.errors).toBe(1); // bad row counted, not fatal
    expect(result.pushed).toBe(2); // the two healthy rows survived
    expect(pushedPaths().sort()).toEqual(["good/1.md", "good/3.md"]);
  });

  it("skips files that vanished between listing and read (getFile null)", async () => {
    mockListFilePaths.mockReturnValue(["gone.md", "here.md"]);
    mockGetFile.mockImplementation((path: string) =>
      path === "gone.md" ? null : fileRow(path),
    );

    const result = await syncKbToRemote();

    expect(result.pushed).toBe(1);
    expect(result.errors).toBe(0); // a vanished row is skipped, not an error
    expect(pushedPaths()).toEqual(["here.md"]);
  });

  it("pushes the getFile row's fields with tags normalised to a JSON array string", async () => {
    mockListFilePaths.mockReturnValue(["ok.md", "corrupt.md"]);
    mockGetFile.mockImplementation((path: string) =>
      path === "ok.md" ? fileRow(path, '["a","b"]') : fileRow(path, "not-json{"),
    );

    const result = await syncKbToRemote();

    expect(result).toMatchObject({ pushed: 2, errors: 0 });
    const body = JSON.parse(
      (fetchSpy.mock.calls[0]![1] as RequestInit).body as string,
    ) as Array<Record<string, unknown>>;
    expect(body[0]).toMatchObject({
      path: "ok.md",
      title: "t-ok.md",
      content: "body",
      tags: '["a","b"]',
      qualifier: "default",
      priority: 5,
      updated_at: "2026-06-11T00:00:00Z",
    });
    expect(typeof body[0].synced_at).toBe("string");
    expect(body[1]).toMatchObject({ path: "corrupt.md", tags: "[]" });
  });

  it("lists paths once per sync (never the content-reading listFiles) and reads each path once", async () => {
    // 45 paths = 3 batches of 20/20/5.
    const paths = Array.from({ length: 45 }, (_, i) => `p/${i}.md`);
    mockListFilePaths.mockReturnValue(paths);
    mockGetFile.mockImplementation((path: string) => fileRow(path));

    const result = await syncKbToRemote();

    expect(mockListFilePaths).toHaveBeenCalledTimes(1);
    expect(mockGetFile).toHaveBeenCalledTimes(45);
    expect(mockGetFile.mock.calls.map((c) => c[0])).toEqual(paths);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ pushed: 45, errors: 0 });
  });

  it("no-ops cleanly when COMMIT_DB_KEY is unset (no fetch)", async () => {
    delete process.env.COMMIT_DB_KEY;
    const result = await syncKbToRemote();
    expect(result).toMatchObject({ pushed: 0, errors: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // The push sends every row with no compare, so it cannot know which rows
  // were unchanged: the result and the log line carry pushed, errors and the duration only.
  function syncLine(logSpy: MockInstance): string {
    const lines = logSpy.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith("[kb-backup] Sync complete:"));
    return lines.length === 1 ? lines[0]! : `sync lines: ${lines.length}`;
  }

  it("a run that pushes every row reports pushed, errors and the duration only", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    mockListFilePaths.mockReturnValue(["a.md", "b.md", "c.md"]);
    mockGetFile.mockImplementation((path: string) => fileRow(path));

    const result = await syncKbToRemote();
    const line = syncLine(logSpy);

    expect(result.pushed).toBe(3);
    expect(result.errors).toBe(0);
    expect("unchanged" in result, "result has no unchanged field").toBe(false);
    expect(
      line.startsWith("[kb-backup] Sync complete: 3 pushed, 0 errors ("),
      "log line holds pushed then errors",
    ).toBe(true);
    expect(line.includes("unchanged"), "log line has no unchanged count").toBe(false);
  });

  it("a run with a failed batch counts its rows as errors in the result and the log line", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // 25 paths = batches of 20 and 5; the first batch is refused.
    const paths = Array.from({ length: 25 }, (_, i) => `p/${i}.md`);
    mockListFilePaths.mockReturnValue(paths);
    mockGetFile.mockImplementation((path: string) => fileRow(path));
    fetchSpy.mockResolvedValueOnce(new Response("refused", { status: 500 }));

    const result = await syncKbToRemote();
    const line = syncLine(logSpy);

    expect(result.pushed).toBe(5);
    expect(result.errors).toBe(20);
    expect("unchanged" in result, "result has no unchanged field").toBe(false);
    expect(
      line.startsWith("[kb-backup] Sync complete: 5 pushed, 20 errors ("),
      "log line holds pushed then errors",
    ).toBe(true);
    expect(line.includes("unchanged"), "log line has no unchanged count").toBe(false);
  });

  it("the early return without a key carries pushed, errors and duration only", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    delete process.env.COMMIT_DB_KEY;

    const result = await syncKbToRemote();

    expect(
      Object.keys(result).sort().join(",") === "duration_ms,errors,pushed",
      "early-return fields are pushed, errors, duration_ms",
    ).toBe(true);
    expect(result.pushed + result.errors + result.duration_ms).toBe(0);
  });
});

describe("deleteBackupRow — one row by exact path, true only on a success status", () => {
  const OLD_KEY = process.env.COMMIT_DB_KEY;

  afterEach(() => {
    if (OLD_KEY === undefined) delete process.env.COMMIT_DB_KEY;
    else process.env.COMMIT_DB_KEY = OLD_KEY;
    vi.restoreAllMocks();
  });

  const P = "notas/a,b (c)*.md";
  const answer = (body: string, status = 200) => new Response(body, { status });

  it("sends one DELETE: eq. filter on the encoded path, the path column only, the deleted rows returned", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(answer(JSON.stringify([{ path: P }])));
    expect(await deleteBackupRow(P)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(
      `https://db.mycommit.net/rest/v1/jarvis_kb_backup?path=eq.${encodeURIComponent(P)}&select=path`,
    );
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).Prefer).toBe(
      "return=representation",
    );
    expect(init.body).toBeUndefined();
  });

  // Success means the server deleted exactly the one row asked for: zero rows, several
  // rows or another path are all a failure, and so is any answer that cannot be read.
  it("true only for exactly one deleted row with exactly this path", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const cases: Array<[string, Response | Error]> = [
      ["no row", answer("[]")],
      ["two rows", answer(JSON.stringify([{ path: P }, { path: P }]))],
      ["another path", answer(JSON.stringify([{ path: "notas/a,b (c).md" }]))],
      ["the path with a trailing space", answer(JSON.stringify([{ path: `${P} ` }]))],
      ["a row without a path", answer(JSON.stringify([{}]))],
      ["a null row", answer("[null]")],
      ["not an array", answer(JSON.stringify({ path: P }))],
      ["not JSON", answer("not json")],
      ["an empty success body", new Response(null, { status: 204 })],
      ["a client error", answer(JSON.stringify([{ path: P }]), 400)],
      ["a server error", answer("{}", 503)],
      ["a thrown fetch", new Error("synthetic")],
    ];
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const [name, a] of cases) {
      fetchSpy.mockImplementationOnce(async () => {
        if (a instanceof Error) throw a;
        return a;
      });
      expect(await deleteBackupRow(P), name).toBe(false);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(cases.length);
  });

  it("an empty or blank path and a missing key send nothing and are false", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(answer(JSON.stringify([{ path: "" }])));
    expect(await deleteBackupRow("")).toBe(false);
    expect(await deleteBackupRow(" ")).toBe(false);
    expect(await deleteBackupRow("\n")).toBe(false);
    delete process.env.COMMIT_DB_KEY;
    expect(await deleteBackupRow("notas/a.md")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("restoreKbFromRemote — every fetched row goes through upsertFile", () => {
  const OLD_KEY = process.env.COMMIT_DB_KEY;

  afterEach(() => {
    if (OLD_KEY === undefined) delete process.env.COMMIT_DB_KEY;
    else process.env.COMMIT_DB_KEY = OLD_KEY;
    mockUpsertFile.mockReset();
    vi.restoreAllMocks();
  });

  it("upserts each row with its parsed tags and counts a row whose upsert throws as an error", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    const row = (path: string) => ({
      path,
      title: `t-${path}`,
      content: "body",
      tags: '["a"]',
      qualifier: "default",
      priority: 5,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify([row("ok.md"), row("bad.md")]), {
        status: 200,
      }),
    );
    mockUpsertFile.mockImplementation((path: string) => {
      if (path === "bad.md") throw new Error("simulated write failure");
    });

    const result = await restoreKbFromRemote();

    expect(result).toEqual({ restored: 1, errors: 1 });
    const calls = mockUpsertFile.mock.calls;
    expect(calls.length).toBe(2);
    const upsertedAs = (i: number, path: string): boolean => {
      const c = calls[i]!;
      return (
        c.length === 9 &&
        c[0] === path &&
        c[1] === `t-${path}` &&
        c[2] === "body" &&
        JSON.stringify(c[3]) === '["a"]' &&
        c[4] === "default" &&
        c[5] === 5 &&
        c[6] === null &&
        Array.isArray(c[7]) &&
        c[7].length === 0 &&
        (c[8] as { updatedAt?: unknown } | undefined)?.updatedAt === undefined
      );
    };
    expect(upsertedAs(0, "ok.md"), "ok.md upserted with its fields").toBe(true);
    expect(upsertedAs(1, "bad.md"), "bad.md upserted with its fields").toBe(true);
  });

  it("hands each row's backup date to the upsert; a row without a date hands none", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    const row = (path: string) => ({
      path,
      title: `t-${path}`,
      content: "body",
      tags: "[]",
      qualifier: "default",
      priority: 5,
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify([
          { ...row("dated.md"), updated_at: "2020-03-04T05:06:07+00:00" },
          row("undated.md"),
        ]),
        { status: 200 },
      ),
    );

    const result = await restoreKbFromRemote();

    expect(result).toEqual({ restored: 2, errors: 0 });
    const calls = mockUpsertFile.mock.calls;
    expect(calls.length).toBe(2);
    const optsOf = (i: number) =>
      calls[i]![8] as { updatedAt?: unknown } | undefined;
    expect(
      calls[0]![0] === "dated.md" &&
        optsOf(0)?.updatedAt === "2020-03-04T05:06:07+00:00",
      "the dated row hands its backup date",
    ).toBe(true);
    expect(
      calls[1]![0] === "undated.md" &&
        optsOf(1) !== undefined &&
        optsOf(1)!.updatedAt === undefined,
      "the undated row hands no date",
    ).toBe(true);
  });
});
