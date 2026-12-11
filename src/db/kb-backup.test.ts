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
// The store rule restoreAction compares through: a pass-through by default,
// replaced in the one case that proves the compare goes through it.
const { mockWithhold } = vi.hoisted(() => ({
  mockWithhold: vi.fn((t: string) => t),
}));
vi.mock("../lib/v8-4/store-withhold.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/v8-4/store-withhold.js")>()),
  withholdForStore: mockWithhold,
}));

import {
  deleteBackupRow,
  detailsFor,
  readBackupRows,
  restoreAction,
  restoreKbFromRemote,
  stripNulBytes,
  syncKbToRemote,
  type BackupRow,
} from "./kb-backup.js";
import type { JarvisFile } from "./jarvis-fs.js";

// The one-row read that tells whether the backup table has the two detail columns.
const PROBE_QUERY = "select=condition,related_to&limit=1";
const NO_DETAILS_LINE =
  "[kb-backup] backup table lacks the condition and related_to columns; rows go out without them";
// The stems the self-repair journal filter keeps, re-stated here.
const SELF_REPAIR_STEMS = /error|fail|halluc|blocked/i;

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

  // The batch pushes only; the run's first call is the detail-column read.
  function postCalls(): unknown[][] {
    return fetchSpy.mock.calls.filter(
      (call) => (call[1] as RequestInit | undefined)?.method === "POST",
    );
  }

  function pushedRows(): Array<Record<string, unknown>> {
    return postCalls().flatMap(
      (call) =>
        JSON.parse((call[1] as RequestInit).body as string) as Array<
          Record<string, unknown>
        >,
    );
  }

  function pushedPaths(): string[] {
    return postCalls().flatMap((call) => {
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
    const body = pushedRows();
    expect(body[0]!.content).toBe("hélloworld"); // utf8-decoded + NUL stripped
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
    const body = pushedRows();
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
    // One detail-column read, then the three batches.
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(postCalls().length).toBe(3);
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
    // The first call is the detail-column read; the first batch is the second.
    fetchSpy
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(new Response("refused", { status: 500 }));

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

  const EIGHT_KEYS =
    "content,path,priority,qualifier,synced_at,tags,title,updated_at";
  const TEN_KEYS =
    "condition,content,path,priority,qualifier,related_to,synced_at,tags,title,updated_at";

  function detailRow(
    path: string,
    condition: unknown,
    related_to: unknown,
  ): Record<string, unknown> {
    return { ...fileRow(path), condition, related_to };
  }

  it("the pushed row holds the condition and related list of a note with them", async () => {
    mockListFilePaths.mockReturnValue(["notes/a.md"]);
    mockGetFile.mockReturnValue(
      detailRow("notes/a.md", "alpha", '["notes/x.md"]'),
    );

    const result = await syncKbToRemote();
    const row = pushedRows()[0] ?? {};

    expect({
      pushed: result.pushed,
      conditionSent: row.condition === "alpha",
      relatedSent: row.related_to === '["notes/x.md"]',
      tenKeys: Object.keys(row).sort().join(",") === TEN_KEYS,
    }).toEqual({
      pushed: 1,
      conditionSent: true,
      relatedSent: true,
      tenKeys: true,
    });
  });

  it("a note without the two details pushes a null condition and an empty list, keys present", async () => {
    mockListFilePaths.mockReturnValue(["notes/n.md", "notes/absent.md"]);
    mockGetFile.mockImplementation((path: string) =>
      path === "notes/n.md" ? detailRow(path, null, null) : fileRow(path),
    );

    await syncKbToRemote();
    const rows = pushedRows();

    expect({
      rows: rows.length,
      nullCondition: rows.every((r) => "condition" in r && r.condition === null),
      emptyList: rows.every((r) => r.related_to === "[]"),
    }).toEqual({ rows: 2, nullCondition: true, emptyList: true });
  });

  it("a condition stored as a Buffer with a NUL goes out as text without it; a number as its text", async () => {
    const NUL = String.fromCharCode(0);
    mockListFilePaths.mockReturnValue(["notes/b.md", "notes/n.md"]);
    mockGetFile.mockImplementation((path: string) =>
      path === "notes/b.md"
        ? detailRow(path, Buffer.from(`be${NUL}ta`, "utf8"), "[]")
        : detailRow(path, 7, "[]"),
    );

    await syncKbToRemote();
    const rows = pushedRows();

    expect({
      bufferAsText: rows[0]?.condition === "beta",
      numberAsText: rows[1]?.condition === "7",
    }).toEqual({ bufferAsText: true, numberAsText: true });
  });

  it("when the table has the detail columns the read is one GET with limit=1 and no body, and rows carry ten keys", async () => {
    mockListFilePaths.mockReturnValue(["notes/a.md"]);
    mockGetFile.mockReturnValue(detailRow("notes/a.md", "alpha", "[]"));

    await syncKbToRemote();
    const first = fetchSpy.mock.calls[0]!;
    const init = (first[1] ?? {}) as RequestInit;
    const probes = fetchSpy.mock.calls.filter((c) =>
      String(c[0]).includes(PROBE_QUERY),
    );

    expect({
      probes: probes.length,
      firstIsProbe: String(first[0]).includes(PROBE_QUERY),
      isGet: init.method === undefined || init.method === "GET",
      noBody: init.body === undefined,
      tenKeys: Object.keys(pushedRows()[0] ?? {}).sort().join(",") === TEN_KEYS,
    }).toEqual({
      probes: 1,
      firstIsProbe: true,
      isGet: true,
      noBody: true,
      tenKeys: true,
    });
  });

  it.each([
    ["a non-ok answer", "status"],
    ["a throw", "throw"],
  ])(
    "when the detail-column read gets %s the rows carry today's eight keys and one fixed line is logged",
    async (_label, kind) => {
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      mockListFilePaths.mockReturnValue(["notes/a.md", "notes/b.md"]);
      mockGetFile.mockImplementation((path: string) =>
        detailRow(path, "alpha", '["notes/x.md"]'),
      );
      fetchSpy.mockImplementation(async (url: unknown) => {
        if (String(url).includes(PROBE_QUERY)) {
          if (kind === "throw") throw new Error("synthetic network drop");
          return new Response("no such column", { status: 400 });
        }
        return new Response(null, { status: 200 });
      });

      const result = await syncKbToRemote();
      const lines = logSpy.mock.calls.map((c) => String(c[0]));
      const noticeLines = lines.filter((l) => l === NO_DETAILS_LINE);
      const rows = pushedRows();

      expect({
        pushed: result.pushed,
        eightKeys: rows.every(
          (r) => Object.keys(r).sort().join(",") === EIGHT_KEYS,
        ),
        noticeLines: noticeLines.length,
        oneArgument: logSpy.mock.calls.every(
          (c) => String(c[0]) !== NO_DETAILS_LINE || c.length === 1,
        ),
        notKeptBySelfRepair: !SELF_REPAIR_STEMS.test(NO_DETAILS_LINE),
      }).toEqual({
        pushed: 2,
        eightKeys: true,
        noticeLines: 1,
        oneArgument: true,
        notKeptBySelfRepair: true,
      });
    },
  );

  const UNKNOWN_COLUMN_BODY =
    '{"code":"PGRST204","message":"synthetic column notice"}';

  // Answers the detail-column read with `probeStatus`, and the batch pushes in
  // order with `answers`, then 200.
  function serveBatches(probeStatus: number, answers: Array<[number, string]>): void {
    let next = 0;
    fetchSpy.mockImplementation(async (url: unknown) => {
      if (String(url).includes(PROBE_QUERY)) {
        return new Response(null, { status: probeStatus });
      }
      const a = answers[next++];
      return a ? new Response(a[1], { status: a[0] }) : new Response(null, { status: 200 });
    });
  }

  function postBodies(): Array<Array<Record<string, unknown>>> {
    return postCalls().map(
      (call) =>
        JSON.parse((call[1] as RequestInit).body as string) as Array<
          Record<string, unknown>
        >,
    );
  }

  const keysAre = (rows: Array<Record<string, unknown>>, keys: string): boolean =>
    rows.length > 0 && rows.every((r) => Object.keys(r).sort().join(",") === keys);

  function setUpNotes(n: number): void {
    const paths = Array.from({ length: n }, (_, i) => `p/${i}.md`);
    mockListFilePaths.mockReturnValue(paths);
    mockGetFile.mockImplementation((path: string) =>
      detailRow(path, "alpha", '["notes/x.md"]'),
    );
  }

  it("a batch with the details refused with the unknown-column code is sent once more without them, and the details stay off", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setUpNotes(45);
    serveBatches(200, [[400, UNKNOWN_COLUMN_BODY]]);

    const result = await syncKbToRemote();
    const posts = postBodies();
    const pathsOf = (rows: Array<Record<string, unknown>> = []) =>
      rows.map((r) => r.path).join(",");

    expect({
      posts: posts.length,
      firstTen: keysAre(posts[0] ?? [], TEN_KEYS),
      resendSameRows: pathsOf(posts[1]) === pathsOf(posts[0]),
      resendEight: keysAre(posts[1] ?? [], EIGHT_KEYS),
      laterEight: keysAre(posts[2] ?? [], EIGHT_KEYS) && keysAre(posts[3] ?? [], EIGHT_KEYS),
      noticeLines: logSpy.mock.calls.filter((c) => c[0] === NO_DETAILS_LINE).length,
      warnLines: warnSpy.mock.calls.length,
      pushed: result.pushed,
      errors: result.errors,
    }).toEqual({
      posts: 4,
      firstTen: true,
      resendSameRows: true,
      resendEight: true,
      laterEight: true,
      noticeLines: 1,
      warnLines: 0,
      pushed: 45,
      errors: 0,
    });
  });

  it("a refusal with another code is not sent again and later batches keep the details", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setUpNotes(45);
    serveBatches(200, [[400, '{"code":"PGRST999","message":"synthetic other"}']]);

    const result = await syncKbToRemote();
    const posts = postBodies();

    expect({
      posts: posts.length,
      allTen: posts.every((p) => keysAre(p, TEN_KEYS)),
      noticeLines: logSpy.mock.calls.filter((c) => c[0] === NO_DETAILS_LINE).length,
      warnLines: warnSpy.mock.calls.length,
      pushed: result.pushed,
      errors: result.errors,
    }).toEqual({
      posts: 3,
      allTen: true,
      noticeLines: 0,
      warnLines: 1,
      pushed: 25,
      errors: 20,
    });
  });

  it("when the resend is refused too, that batch counts as errors once and is not sent a third time", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setUpNotes(25);
    serveBatches(200, [
      [400, UNKNOWN_COLUMN_BODY],
      [400, UNKNOWN_COLUMN_BODY],
    ]);

    const result = await syncKbToRemote();
    const posts = postBodies();
    const firstBatchSends = posts.filter((p) => p.some((r) => r.path === "p/0.md")).length;

    expect({
      posts: posts.length,
      firstBatchSends,
      noticeLines: logSpy.mock.calls.filter((c) => c[0] === NO_DETAILS_LINE).length,
      warnLines: warnSpy.mock.calls.length,
      pushed: result.pushed,
      errors: result.errors,
    }).toEqual({
      posts: 3,
      firstBatchSends: 2,
      noticeLines: 1,
      warnLines: 1,
      pushed: 5,
      errors: 20,
    });
  });

  it("with the details already off, a refusal with the unknown-column code is not sent again", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setUpNotes(25);
    serveBatches(400, [[400, UNKNOWN_COLUMN_BODY]]);

    const result = await syncKbToRemote();
    const posts = postBodies();

    expect({
      posts: posts.length,
      allEight: posts.every((p) => keysAre(p, EIGHT_KEYS)),
      noticeLines: logSpy.mock.calls.filter((c) => c[0] === NO_DETAILS_LINE).length,
      warnLines: warnSpy.mock.calls.length,
      pushed: result.pushed,
      errors: result.errors,
    }).toEqual({
      posts: 2,
      allEight: true,
      noticeLines: 1,
      warnLines: 1,
      pushed: 5,
      errors: 20,
    });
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

// Answers the detail-column read with `probeStatus`, and each page read with
// the next synthetic page (`range: null` sends no total).
function serveBackup(
  pages: Array<{ rows: unknown; range?: string | null }>,
  probeStatus = 400,
): MockInstance {
  let next = 0;
  return vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes(PROBE_QUERY)) {
      return new Response(null, { status: probeStatus });
    }
    const page = pages[next++];
    if (!page) throw new Error("no more synthetic pages");
    const n = Array.isArray(page.rows) ? page.rows.length : 0;
    const headers: Record<string, string> = {};
    if (page.range !== null) {
      headers["content-range"] = page.range ?? `0-${Math.max(n - 1, 0)}/${n}`;
    }
    return new Response(JSON.stringify(page.rows), { status: 200, headers });
  });
}

function pageUrls(spy: MockInstance): string[] {
  return spy.mock.calls
    .map((c) => String(c[0]))
    .filter((u) => !u.includes(PROBE_QUERY));
}

describe("restoreKbFromRemote — every fetched row goes through upsertFile", () => {
  const OLD_KEY = process.env.COMMIT_DB_KEY;

  beforeEach(() => {
    mockGetFile.mockReset();
    mockGetFile.mockReturnValue(null);
  });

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
    serveBackup([{ rows: [row("ok.md"), row("bad.md")] }]);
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
    serveBackup([
      {
        rows: [
          { ...row("dated.md"), updated_at: "2020-03-04T05:06:07+00:00" },
          row("undated.md"),
        ],
      },
    ]);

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

  const base = (path: string): BackupRow => ({
    path,
    title: `t-${path}`,
    content: "body",
    tags: "[]",
    qualifier: "default",
    priority: 5,
  });

  function localNote(
    path: string,
    condition: string | null,
    related_to: string,
  ): JarvisFile {
    return {
      id: path,
      path,
      title: `t-${path}`,
      content: "body",
      tags: "[]",
      qualifier: "default",
      condition,
      priority: 5,
      related_to,
      created_at: "2026-01-01 00:00:00",
      updated_at: "2026-01-01 00:00:00",
      user_edit_time: null,
    };
  }

  function callFor(path: string): unknown[] | undefined {
    return mockUpsertFile.mock.calls.find((c) => c[0] === path);
  }

  it("selects the two details when the table has them and hands a row's two to the upsert", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    const spy = serveBackup(
      [
        {
          rows: [
            { ...base("notes/a.md"), condition: "alpha", related_to: '["notes/x.md"]' },
          ],
        },
      ],
      200,
    );

    const result = await restoreKbFromRemote();
    const c = callFor("notes/a.md") ?? [];
    const url = pageUrls(spy)[0] ?? "";

    expect({
      result,
      tenColumns: url.includes(
        "select=path,title,content,tags,qualifier,priority,updated_at,synced_at,condition,related_to&",
      ),
      condition: c[6] === "alpha",
      related: JSON.stringify(c[7]) === '["notes/x.md"]',
      localNotRead: mockGetFile.mock.calls.length === 0,
    }).toEqual({
      result: { restored: 1, errors: 0 },
      tenColumns: true,
      condition: true,
      related: true,
      localNotRead: true,
    });
  });

  it("without the detail columns it selects the eight base columns and every row keeps the local note's two", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockGetFile.mockImplementation((path: string) =>
      localNote(path, "beta", '["notes/y.md"]'),
    );
    const spy = serveBackup([{ rows: [base("notes/a.md"), base("notes/b.md")] }], 400);

    const result = await restoreKbFromRemote();
    const url = pageUrls(spy)[0] ?? "";
    const kept = ["notes/a.md", "notes/b.md"].every((p) => {
      const c = callFor(p) ?? [];
      return c[6] === "beta" && JSON.stringify(c[7]) === '["notes/y.md"]';
    });

    expect({
      result,
      eightColumns: url.includes(
        "select=path,title,content,tags,qualifier,priority,updated_at,synced_at&",
      ),
      kept,
    }).toEqual({ result: { restored: 2, errors: 0 }, eightColumns: true, kept: true });
  });

  it("an old row (related list null or absent) keeps the local note's two; with no local note it writes none", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockGetFile.mockImplementation((path: string) =>
      path === "notes/new.md" ? null : localNote(path, "beta", '["notes/y.md"]'),
    );
    serveBackup(
      [
        {
          rows: [
            { ...base("notes/a.md"), condition: null, related_to: null },
            base("notes/b.md"),
            { ...base("notes/new.md"), condition: null, related_to: null },
          ],
        },
      ],
      200,
    );

    const result = await restoreKbFromRemote();
    const keeps = (p: string): boolean => {
      const c = callFor(p) ?? [];
      return c[6] === "beta" && JSON.stringify(c[7]) === '["notes/y.md"]';
    };
    const fresh = callFor("notes/new.md") ?? [];

    expect({
      result,
      nullListKeeps: keeps("notes/a.md"),
      absentListKeeps: keeps("notes/b.md"),
      noLocalWritesNone: fresh[6] === null && JSON.stringify(fresh[7]) === "[]",
    }).toEqual({
      result: { restored: 3, errors: 0 },
      nullListKeeps: true,
      absentListKeeps: true,
      noLocalWritesNone: true,
    });
  });

  it("an empty list on purpose writes a null condition and an empty list, and reads no local note", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    mockGetFile.mockImplementation((path: string) =>
      localNote(path, "beta", '["notes/y.md"]'),
    );
    serveBackup(
      [{ rows: [{ ...base("notes/a.md"), condition: null, related_to: "[]" }] }],
      200,
    );

    await restoreKbFromRemote();
    const c = callFor("notes/a.md") ?? [];

    expect({
      nullCondition: c[6] === null,
      emptyList: JSON.stringify(c[7]) === "[]",
      localNotRead: mockGetFile.mock.calls.length === 0,
    }).toEqual({ nullCondition: true, emptyList: true, localNotRead: true });
  });

  it("a related list that is not readable as a list is an error for that row, not an erase", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    vi.spyOn(console, "log").mockImplementation(() => {});
    serveBackup(
      [
        {
          rows: [
            { ...base("notes/bad.md"), condition: null, related_to: "not-json{" },
            { ...base("notes/obj.md"), condition: null, related_to: '{"a":1}' },
            { ...base("notes/ok.md"), condition: null, related_to: "[]" },
          ],
        },
      ],
      200,
    );

    const result = await restoreKbFromRemote();

    expect({
      result,
      badNotWritten: callFor("notes/bad.md") === undefined,
      objNotWritten: callFor("notes/obj.md") === undefined,
      okWritten: callFor("notes/ok.md") !== undefined,
    }).toEqual({
      result: { restored: 1, errors: 2 },
      badNotWritten: true,
      objNotWritten: true,
      okWritten: true,
    });
  });

  it("reads two full pages and a short one in order; the next cursor is the last path, encoded", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const rowsOf = (from: number, n: number): BackupRow[] =>
      Array.from({ length: n }, (_, i) =>
        base(`notes/p ${String(from + i).padStart(4, "0")}&.md`),
      );
    const p1 = rowsOf(0, 500);
    const p2 = rowsOf(500, 500);
    const p3 = rowsOf(1000, 3);
    const spy = serveBackup(
      [
        { rows: p1, range: "0-499/1003" },
        { rows: p2, range: "0-499/503" },
        { rows: p3, range: "0-2/3" },
      ],
      400,
    );

    const read = await readBackupRows();
    const urls = pageUrls(spy);
    const paths = read && "rows" in read ? read.rows.map((r) => r.path) : [];
    const expected = [...p1, ...p2, ...p3].map((r) => r.path);

    expect({
      pages: urls.length,
      joinedInOrder: JSON.stringify(paths) === JSON.stringify(expected),
      firstHasNoCursor: !(urls[0] ?? "path=gt.").includes("path=gt."),
      secondCursor: (urls[1] ?? "").includes(
        `&path=gt.${encodeURIComponent(p1[499]!.path)}&`,
      ),
      thirdCursor: (urls[2] ?? "").includes(
        `&path=gt.${encodeURIComponent(p2[499]!.path)}&`,
      ),
      pageSize: urls.every((u) => u.endsWith("&limit=500")),
      orderedByPath: urls.every((u) => u.includes("&order=path")),
    }).toEqual({
      pages: 3,
      joinedInOrder: true,
      firstHasNoCursor: true,
      secondCursor: true,
      thirdCursor: true,
      pageSize: true,
      orderedByPath: true,
    });
  });

  it("asks for an exact count on every page", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const spy = serveBackup(
      [
        { rows: [base("notes/a.md")], range: "0-0/2" },
        { rows: [base("notes/b.md")], range: "0-0/1" },
        { rows: [], range: "*/0" },
      ],
      400,
    );

    const read = await readBackupRows({ page: 1, maxPages: 5 });
    const pageInits = spy.mock.calls
      .filter((c) => !String(c[0]).includes(PROBE_QUERY))
      .map((c) => (c[1] ?? {}) as RequestInit);

    expect({
      complete: read !== null && "rows" in read,
      pages: pageInits.length,
      exactCount: pageInits.every(
        (i) => (i.headers as Record<string, string>).Prefer === "count=exact",
      ),
    }).toEqual({ complete: true, pages: 3, exactCount: true });
  });

  it("a full page whose total is below its rows is incomplete even when the next page closes the count", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    serveBackup(
      [
        { rows: [base("notes/a.md"), base("notes/b.md")], range: "0-1/1" },
        { rows: [], range: "*/0" },
      ],
      400,
    );

    const read = await readBackupRows({ page: 2, maxPages: 5 });

    expect({ incomplete: read !== null && "incomplete" in read }).toEqual({
      incomplete: true,
    });
  });

  it("an empty backup, and one full page followed by an empty page, are complete reads", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    // The first read takes the first page, the second read the other two.
    serveBackup(
      [
        { rows: [], range: "*/0" },
        { rows: [base("notes/a.md"), base("notes/b.md")], range: "0-1/2" },
        { rows: [], range: "*/0" },
      ],
      400,
    );
    const empty = await readBackupRows({ page: 2, maxPages: 5 });
    const onePage = await readBackupRows({ page: 2, maxPages: 5 });

    expect({
      empty,
      onePage:
        onePage !== null && "rows" in onePage
          ? onePage.rows.map((r) => r.path)
          : onePage,
    }).toEqual({
      empty: { rows: [], detailColumns: false },
      onePage: ["notes/a.md", "notes/b.md"],
    });
  });

  it.each([
    ["a total that does not add up", [{ rows: [base("notes/a.md")], range: "0-0/2" }]],
    ["a missing total", [{ rows: [base("notes/a.md")], range: null }]],
    ["a body that is not a list", [{ rows: { path: "notes/a.md" }, range: "0-0/1" }]],
    ["a total below the rows of the page", [{ rows: [base("notes/a.md"), base("notes/b.md")], range: "0-1/1" }]],
    ["a row without a text path", [{ rows: [{ ...base("notes/a.md"), path: 7 }], range: "0-0/1" }]],
  ])("%s gives an incomplete read and the restore writes nothing", async (_label, pages) => {
    process.env.COMMIT_DB_KEY = "test-key";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    serveBackup(pages as Array<{ rows: unknown; range?: string | null }>, 400);
    const read = await readBackupRows();
    serveBackup(pages as Array<{ rows: unknown; range?: string | null }>, 400);

    const result = await restoreKbFromRemote();
    const lines = errSpy.mock.calls.map((c) => c.map(String).join(" "));

    expect({
      incomplete: read !== null && "incomplete" in read,
      result,
      upserts: mockUpsertFile.mock.calls.length,
      oneFixedLine:
        lines.length === 1 &&
        lines[0] === "[kb-backup] Restore stopped: backup listing incomplete",
      notKeptBySelfRepair: !SELF_REPAIR_STEMS.test(
        "[kb-backup] Restore stopped: backup listing incomplete",
      ),
    }).toEqual({
      incomplete: true,
      result: { restored: 0, errors: 1 },
      upserts: 0,
      oneFixedLine: true,
      notKeptBySelfRepair: true,
    });
  });

  it("reaching the page cap gives an incomplete read", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    // A third page would close the count, so one page past the cap reads as complete.
    const spy = serveBackup(
      [
        { rows: [base("notes/a.md"), base("notes/b.md")], range: "0-1/5" },
        { rows: [base("notes/c.md"), base("notes/d.md")], range: "0-1/3" },
        { rows: [base("notes/e.md")], range: "0-0/1" },
      ],
      400,
    );

    const read = await readBackupRows({ page: 2, maxPages: 2 });

    expect({
      incomplete: read !== null && "incomplete" in read,
      pages: pageUrls(spy).length,
    }).toEqual({ incomplete: true, pages: 2 });
  });

  it("a non-ok page answer gives its status, today's line and writes nothing; no key reads nothing", async () => {
    process.env.COMMIT_DB_KEY = "test-key";
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
      String(url).includes(PROBE_QUERY)
        ? new Response(null, { status: 400 })
        : new Response("refused", { status: 503 }),
    );

    const read = await readBackupRows();
    const result = await restoreKbFromRemote();
    const lines = errSpy.mock.calls.map((c) => c.map(String).join(" "));
    delete process.env.COMMIT_DB_KEY;
    const fetchesBefore = (globalThis.fetch as unknown as MockInstance).mock.calls.length;
    const noKey = await readBackupRows();
    const fetchesAfter = (globalThis.fetch as unknown as MockInstance).mock.calls.length;

    expect({
      status: read !== null && "status" in read ? read.status : -1,
      result,
      upserts: mockUpsertFile.mock.calls.length,
      todaysLine: lines.length === 1 && lines[0] === "[kb-backup] Restore failed: 503",
      noKeyIsNull: noKey === null,
      noKeyNoFetch: fetchesAfter === fetchesBefore,
    }).toEqual({
      status: 503,
      result: { restored: 0, errors: 1 },
      upserts: 0,
      todaysLine: true,
      noKeyIsNull: true,
      noKeyNoFetch: true,
    });
  });
});

describe("restoreAction and detailsFor", () => {
  const row = (over: Partial<BackupRow> = {}): BackupRow => ({
    path: "notes/a.md",
    title: "t-a",
    content: "body",
    tags: '["k"]',
    qualifier: "default",
    priority: 5,
    updated_at: "2020-01-01T00:00:00+00:00",
    ...over,
  });
  const local = (over: Partial<JarvisFile> = {}): JarvisFile => ({
    id: "notes/a.md",
    path: "notes/a.md",
    title: "t-a",
    content: "body",
    tags: '["k"]',
    qualifier: "default",
    condition: "beta",
    priority: 5,
    related_to: '["notes/y.md"]',
    created_at: "2026-01-01 00:00:00",
    updated_at: "2026-01-01 00:00:00",
    user_edit_time: null,
    ...over,
  });

  beforeEach(() => {
    mockGetFile.mockReset();
    mockGetFile.mockReturnValue(null);
  });

  it("decides create, change and same", () => {
    expect({
      create: restoreAction(row(), null),
      dateOnly: restoreAction(row({ condition: "beta", related_to: '["notes/y.md"]' }), local()),
      title: restoreAction(row({ title: "t-other" }), local()),
      content: restoreAction(row({ content: "other" }), local()),
      tags: restoreAction(row({ tags: '["k","j"]' }), local()),
      qualifier: restoreAction(row({ qualifier: "workspace" }), local()),
      priority: restoreAction(row({ priority: 9 }), local()),
      condition: restoreAction(row({ condition: "gamma", related_to: '["notes/y.md"]' }), local()),
      related: restoreAction(row({ condition: "beta", related_to: "[]" }), local()),
    }).toEqual({
      create: "create",
      dateOnly: "same",
      title: "change",
      content: "change",
      tags: "change",
      qualifier: "change",
      priority: "change",
      condition: "change",
      related: "change",
    });
  });

  it("a row without details does not compare the two details", () => {
    expect({
      nullList: restoreAction(row({ condition: "gamma", related_to: null }), local()),
      absentList: restoreAction(row(), local({ condition: "delta", related_to: '["notes/z.md"]' })),
    }).toEqual({ nullList: "same", absentList: "same" });
  });

  it("compares title and content after the store rule, as the write would store them", () => {
    mockWithhold.mockImplementation((t: string) =>
      t.replaceAll("bluefinch", "[held]"),
    );
    try {
      expect({
        heldSame: restoreAction(
          row({ title: "title bluefinch", content: "note on bluefinch here" }),
          local({ title: "title [held]", content: "note on [held] here" }),
        ),
        ruleSeen: mockWithhold.mock.calls.some(
          (c) => c[0] === "note on bluefinch here",
        ),
        titleRuleSeen: mockWithhold.mock.calls.some((c) => c[0] === "title bluefinch"),
      }).toEqual({ heldSame: "same", ruleSeen: true, titleRuleSeen: true });
    } finally {
      mockWithhold.mockImplementation((t: string) => t);
    }
  });

  it("compares the condition after the store rule too; a null condition is not handed to it", () => {
    mockWithhold.mockClear();
    mockWithhold.mockImplementation((t: string) => (typeof t === "string" ? t.replaceAll("bluefinch", "[held]") : t));
    try {
      expect({
        heldSame: restoreAction(
          row({ condition: "coding bluefinch", related_to: '["notes/y.md"]' }),
          local({ condition: "coding [held]" }),
        ),
        rawDiffers: restoreAction(
          row({ condition: "coding bluefinch", related_to: '["notes/y.md"]' }),
          local({ condition: "coding bluefinch" }),
        ),
        nullSame: restoreAction(
          row({ condition: null, related_to: '["notes/y.md"]' }),
          local({ condition: null }),
        ),
        nullNotAsked: mockWithhold.mock.calls.every((c) => c[0] !== null),
      }).toEqual({ heldSame: "same", rawDiffers: "change", nullSame: "same", nullNotAsked: true });
    } finally {
      mockWithhold.mockImplementation((t: string) => t);
    }
  });

  it("unreadable tags or related list throw, also for a note that does not exist yet", () => {
    const throws = (f: () => unknown): boolean => {
      try {
        f();
        return false;
      } catch {
        return true;
      }
    };
    expect({
      badTags: throws(() => restoreAction(row({ tags: "not-json{" }), null)),
      badList: throws(() => restoreAction(row({ related_to: "not-json{" }), null)),
      notAList: throws(() => detailsFor(row({ related_to: '"notes/a.md"' }))),
    }).toEqual({ badTags: true, badList: true, notAList: true });
  });
});
