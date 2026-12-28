/**
 * The nightly push also removes a backup row thirty days after its local note
 * is gone. The database is a fresh in-memory one per case; every request is
 * answered by a synthetic table held in this file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { logInfo, logWarn } = vi.hoisted(() => ({
  logInfo: vi.fn(),
  logWarn: vi.fn(),
}));
vi.mock("../lib/logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/logger.js")>()),
  createLogger: () => ({
    info: logInfo,
    warn: logWarn,
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

import { closeDatabase, getDatabase, initDatabase } from "./index.js";
import { syncKbToRemote } from "./kb-backup.js";

const STATE_KEY = "kb_backup_orphans_first_seen";
const DAY_MS = 24 * 60 * 60 * 1000;
const NIGHT = new Date("2030-01-01T05:00:00.000Z");
const night = (days: number): Date => new Date(NIGHT.getTime() + days * DAY_MS);
const GONE = "made-up/gone, one.md";

const OLD_KEY = process.env.COMMIT_DB_KEY;

/** Paths the synthetic backup table holds. */
let table: Set<string>;
/** Paths a DELETE went out for, in order. */
let deletes: string[];
/** The cursor (or null) of every paths read, in order. */
let pageReads: Array<string | null>;
/** Replaces the answer to a paths read when set. */
let answerPage: ((rows: Array<{ path: string }>, total: number) => Response) | null;
/** Paths whose DELETE is refused. */
let refused: Set<string>;
/** Runs while a DELETE is being answered, when set. */
let duringDelete: (() => void) | null;

function pageAnswer(rows: Array<{ path: string }>, range: string | null, status = 200): Response {
  return new Response(JSON.stringify(rows), {
    status,
    headers: range === null ? {} : { "content-range": range },
  });
}

async function syntheticTable(input: unknown, init?: RequestInit): Promise<Response> {
  const query = new URL(String(input)).searchParams;
  if (init?.method === "POST") {
    for (const r of JSON.parse(init.body as string) as Array<{ path: string }>) table.add(r.path);
    return new Response(null, { status: 201 });
  }
  if (init?.method === "DELETE") {
    const path = (query.get("path") ?? "").replace(/^eq\./, "");
    deletes.push(path);
    duringDelete?.();
    if (refused.has(path)) return new Response("{}", { status: 503 });
    return new Response(JSON.stringify(table.delete(path) ? [{ path }] : []), { status: 200 });
  }
  if (query.get("select") === "condition,related_to") return new Response(null, { status: 200 });
  if (query.get("select") !== "path") throw new Error("a read asked for more than the path");
  const cursor = query.get("path")?.replace(/^gt\./, "") ?? null;
  pageReads.push(cursor);
  const after = [...table].sort().filter((p) => cursor === null || p > cursor);
  const rows = after.slice(0, Number(query.get("limit"))).map((path) => ({ path }));
  return answerPage
    ? answerPage(rows, after.length)
    : pageAnswer(rows, `0-${rows.length}/${after.length}`);
}

function addNotes(...paths: string[]): void {
  const insert = getDatabase().prepare("INSERT INTO jarvis_files (id, path, title) VALUES (?, ?, ?)");
  for (const p of paths) insert.run(p, p, "made-up title");
}

function removeNotes(...paths: string[]): void {
  const del = getDatabase().prepare("DELETE FROM jarvis_files WHERE path = ?");
  for (const p of paths) del.run(p);
}

function rawState(): string | null {
  const row = getDatabase()
    .prepare("SELECT value FROM safeguard_state WHERE key = ?")
    .get(STATE_KEY) as { value: string } | undefined;
  return row?.value ?? null;
}

const state = (): unknown => JSON.parse(rawState() ?? "null");

function setState(value: string): void {
  getDatabase()
    .prepare("INSERT OR REPLACE INTO safeguard_state (key, value) VALUES (?, ?)")
    .run(STATE_KEY, value);
}

const seenAt = (paths: string[], at: Date): string =>
  JSON.stringify(Object.fromEntries(paths.map((p) => [p, at.toISOString()])));

const many = (prefix: string, n: number): string[] =>
  Array.from({ length: n }, (_, i) => `${prefix}/${String(i).padStart(4, "0")}.md`);

beforeEach(() => {
  initDatabase(":memory:");
  process.env.COMMIT_DB_KEY = "test-key";
  table = new Set();
  deletes = [];
  pageReads = [];
  answerPage = null;
  refused = new Set();
  duringDelete = null;
  logInfo.mockReset();
  logWarn.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockImplementation(syntheticTable as typeof fetch);
});

afterEach(() => {
  if (OLD_KEY === undefined) delete process.env.COMMIT_DB_KEY;
  else process.env.COMMIT_DB_KEY = OLD_KEY;
  vi.restoreAllMocks();
  closeDatabase();
});

describe("a backup row leaves thirty days after its note", () => {
  it("is recorded the first night, kept on day twenty-nine, removed on day thirty", async () => {
    addNotes("made-up/a.md", "made-up/b.md");
    table.add(GONE);

    await syncKbToRemote(night(0));
    expect(state()).toEqual({ [GONE]: night(0).toISOString() });
    expect(deletes).toEqual([]);

    await syncKbToRemote(night(29));
    expect(state()).toEqual({ [GONE]: night(0).toISOString() });
    expect(deletes).toEqual([]);

    await syncKbToRemote(night(30));
    expect(deletes).toEqual([GONE]);
    expect(state()).toEqual({});
    expect([...table].sort()).toEqual(["made-up/a.md", "made-up/b.md"]);
  });

  it("logs one line a night, counts only", async () => {
    addNotes("made-up/a.md", "made-up/b.md", "made-up/c.md");
    table.add(GONE).add("made-up/new-orphan.md");
    setState(seenAt([GONE], night(-30)));

    await syncKbToRemote(NIGHT);

    expect(logWarn).not.toHaveBeenCalled();
    expect(logInfo.mock.calls).toEqual([
      [{ orphans: 2, removed: 1, notRemoved: 0, waiting: 1 },"orphan rows checked"],
    ]);
  });

  it("a note that exists locally is never removed, whatever the state says", async () => {
    addNotes("made-up/a.md", "made-up/b.md");
    setState(seenAt(["made-up/a.md", "made-up/b.md"], night(-90)));

    await syncKbToRemote(NIGHT);

    expect(deletes).toEqual([]);
    expect(state()).toEqual({});
  });

  it("a note that came back leaves the state and waits thirty new days when deleted again", async () => {
    addNotes("made-up/a.md", "made-up/b.md");
    table.add(GONE);
    await syncKbToRemote(night(0));

    addNotes(GONE);
    await syncKbToRemote(night(10));
    expect(state()).toEqual({});

    removeNotes(GONE);
    await syncKbToRemote(night(20));
    await syncKbToRemote(night(49));
    expect(state()).toEqual({ [GONE]: night(20).toISOString() });
    expect(deletes).toEqual([]);

    await syncKbToRemote(night(50));
    expect(deletes).toEqual([GONE]);
  });

  it("a removal that fails keeps the entry for the next night", async () => {
    addNotes("made-up/a.md", "made-up/b.md");
    table.add(GONE);
    setState(seenAt([GONE], night(-30)));
    refused.add(GONE);

    await syncKbToRemote(NIGHT);

    expect(deletes).toEqual([GONE]);
    expect(state()).toEqual({ [GONE]: night(-30).toISOString() });
  });

  it("a failed removal beside a successful one keeps its first-seen time and is counted", async () => {
    const [first, second] = ["made-up/old-1.md", "made-up/old-2.md"] as const;
    addNotes("made-up/a.md", "made-up/b.md");
    table.add(first).add(second);
    setState(seenAt([first, second], night(-31)));
    refused.add(first);

    await syncKbToRemote(NIGHT);

    expect(deletes).toEqual([first, second]);
    expect(state()).toEqual({ [first]: night(-31).toISOString() });
    expect(logInfo.mock.calls).toEqual([
      [{ orphans: 2, removed: 1, notRemoved: 1, waiting: 1 }, "orphan rows checked"],
    ]);
  });

  it("a note that comes back while the removals run keeps its row and leaves the state", async () => {
    const orphans = ["made-up/old-1.md", "made-up/old-2.md", "made-up/old-3.md"];
    addNotes("made-up/a.md", "made-up/b.md", "made-up/c.md");
    for (const p of orphans) table.add(p);
    setState(seenAt(orphans, night(-30)));
    duringDelete = () => {
      duringDelete = null;
      addNotes("made-up/old-2.md");
    };

    await syncKbToRemote(NIGHT);

    expect(deletes).toEqual(["made-up/old-1.md", "made-up/old-3.md"]);
    expect(table.has("made-up/old-2.md")).toBe(true);
    expect(state()).toEqual({});
  });

  it("a note that comes back on a night without any removal still leaves the state", async () => {
    const [first, second] = ["made-up/old-1.md", "made-up/old-2.md"] as const;
    addNotes("made-up/a.md", "made-up/b.md");
    table.add(first).add(second);
    setState(seenAt([first, second], night(-31)));
    refused.add(first);
    duringDelete = () => addNotes(second);

    await syncKbToRemote(NIGHT);

    expect(deletes).toEqual([first]);
    expect(table.has(second)).toBe(true);
    expect(state()).toEqual({ [first]: night(-31).toISOString() });
    expect(logInfo.mock.calls).toEqual([
      [{ orphans: 2, removed: 0, notRemoved: 1, waiting: 1 }, "orphan rows checked"],
    ]);
  });

  it("fifty-one due orphans: fifty removals, one entry left", async () => {
    const orphans = many("made-up/old", 51);
    addNotes(...many("made-up/note", 60));
    for (const p of orphans) table.add(p);
    setState(seenAt(orphans, night(-30)));

    await syncKbToRemote(NIGHT);

    expect(deletes.length).toBe(50);
    expect(Object.keys(state() as object).length).toBe(1);
  });

  it("reads every page of paths: an orphan on the second page is seen", async () => {
    addNotes(...many("made-up/note", 505));
    table.add("made-up/zz-last.md");

    await syncKbToRemote(NIGHT);

    expect(pageReads).toEqual([null, "made-up/note/0499.md"]);
    expect(state()).toEqual({ "made-up/zz-last.md": NIGHT.toISOString() });
  });
});

describe("any doubt keeps the rows and the state", () => {
  /** One orphan that is due, and enough notes that only the case's own condition can hold it back. */
  function dueOrphan(): string {
    addNotes("made-up/a.md", "made-up/b.md", "made-up/c.md");
    table.add(GONE);
    const before = seenAt([GONE], night(-30));
    setState(before);
    return before;
  }

  function expectNothingDone(before: string): void {
    expect(deletes).toEqual([]);
    expect(rawState()).toBe(before);
    expect(logInfo).not.toHaveBeenCalled();
  }

  it("no key: one warning, no request", async () => {
    const before = dueOrphan();
    delete process.env.COMMIT_DB_KEY;

    await syncKbToRemote(NIGHT);

    expectNothingDone(before);
    expect(fetch).not.toHaveBeenCalled();
    expect(vi.mocked(console.warn).mock.calls.length + logWarn.mock.calls.length).toBe(1);
  });

  it.each<[string, (rows: Array<{ path: string }>, total: number) => Response]>([
    ["a non-ok page", (rows, total) => pageAnswer(rows, `0-3/${total}`, 500)],
    ["a page without a total", (rows) => pageAnswer(rows, null)],
    ["a total above the rows read", (rows, total) => pageAnswer(rows, `0-3/${total + 1}`)],
    ["a total below the rows read", (rows, total) => pageAnswer(rows, `0-3/${total - 1}`)],
  ])("%s: one warning, nothing done", async (_label, answer) => {
    const before = dueOrphan();
    answerPage = answer;

    await syncKbToRemote(NIGHT);

    expectNothingDone(before);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["with rows in the backup", [GONE]],
    ["with an empty backup", []],
  ])("an empty local list %s: one warning, nothing done", async (_label, rows) => {
    for (const p of rows) table.add(p);
    const before = seenAt([GONE], night(-30));
    setState(before);

    await syncKbToRemote(NIGHT);

    expectNothingDone(before);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it("orphans at exactly half of the backup are handled, one more stops the run", async () => {
    addNotes("made-up/a.md", "made-up/b.md");
    const orphans = ["made-up/old-1.md", "made-up/old-2.md"];
    for (const p of orphans) table.add(p);
    setState(seenAt(orphans, night(-30)));
    await syncKbToRemote(NIGHT);
    expect(deletes).toEqual(orphans);

    deletes = [];
    logInfo.mockReset();
    const three = [...orphans, "made-up/old-3.md"];
    for (const p of three) table.add(p);
    const before = seenAt(three, night(-30));
    setState(before);
    await syncKbToRemote(NIGHT);
    expectNothingDone(before);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it("a failed state write means no removals", async () => {
    const before = dueOrphan();
    getDatabase().exec(
      `CREATE TRIGGER refuse_state BEFORE INSERT ON safeguard_state
       BEGIN SELECT RAISE(ABORT, 'synthetic'); END`,
    );

    await syncKbToRemote(NIGHT);

    expectNothingDone(before);
    expect(logWarn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["not JSON", "{broken"],
    ["a list", JSON.stringify([GONE])],
    ["null", "null"],
    ["a value that is no time", JSON.stringify({ [GONE]: "long ago" })],
    ["a number for a time", JSON.stringify({ [GONE]: 5 })],
  ])("a state that is %s counts as empty: the orphan starts thirty new days", async (_label, value) => {
    dueOrphan();
    setState(value);

    await syncKbToRemote(NIGHT);

    expect(deletes).toEqual([]);
    expect(state()).toEqual({ [GONE]: NIGHT.toISOString() });
  });
});

describe("the push result stays as it was", () => {
  it("is the same when the paths read throws, and the warning quotes no path", async () => {
    addNotes("made-up/a.md", "made-up/b.md");
    const good = await syncKbToRemote(NIGHT);
    answerPage = () => {
      throw new Error(`synthetic drop at ${GONE}`);
    };

    const result = await syncKbToRemote(NIGHT);

    expect({ ...result, duration_ms: 0 }).toEqual({ ...good, duration_ms: 0 });
    expect({ ...result, duration_ms: 0 }).toEqual({ pushed: 2, errors: 0, duration_ms: 0 });
    const syncLines = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .filter((l) => l.startsWith("[kb-backup] Sync complete: 2 pushed, 0 errors ("));
    expect(syncLines.length).toBe(2);
    expect(logWarn.mock.calls).toEqual([[{ error: "Error" }, "orphan rows check ended early"]]);
  });
});
