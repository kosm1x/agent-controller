import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// Runs before every import: the disk mirror goes to a fresh temp folder, and the
// names that switch on the search copy and the companion copy are unset for this
// file. All three are put back in afterAll.
const fx = await vi.hoisted(async () => {
  const { mkdtempSync, mkdirSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const saved = {
    JARVIS_KB_MIRROR_DIR: process.env.JARVIS_KB_MIRROR_DIR,
    COMMIT_DB_KEY: process.env.COMMIT_DB_KEY,
    DRIVE_KB_FOLDER_ID: process.env.DRIVE_KB_FOLDER_ID,
  };
  const root = mkdtempSync(join(tmpdir(), "kb-restore-test-"));
  const mirror = join(root, "mirror");
  const dbDir = join(root, "db");
  mkdirSync(mirror);
  mkdirSync(dbDir);
  process.env.JARVIS_KB_MIRROR_DIR = mirror;
  delete process.env.COMMIT_DB_KEY;
  delete process.env.DRIVE_KB_FOLDER_ID;
  return {
    saved,
    root,
    mirror,
    dbDir,
    writes: { n: 0 },
    inits: { n: 0 },
    fail: { path: null as string | null, copy: false },
  };
});

const { mockRead } = vi.hoisted(() => ({ mockRead: vi.fn() }));

// The backup reader is a stand-in for the whole file; the shared write is the
// real one, counted. A row at `fx.fail.path` is written and then throws, so the
// write error is the only thing that is not clean.
vi.mock("../src/db/kb-backup.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/kb-backup.js")>();
  return {
    ...actual,
    readBackupRows: mockRead,
    writeBackupRow: (row: Parameters<typeof actual.writeBackupRow>[0]) => {
      fx.writes.n++;
      actual.writeBackupRow(row);
      if (row.path === fx.fail.path) throw new Error("synthetic write failure");
    },
  };
});

// The writable open is the real one, counted. While `fx.fail.copy` is set, the
// database's copy call throws (after the command has created the copy's file).
vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();
  return {
    ...actual,
    initDatabase: (...a: Parameters<typeof actual.initDatabase>) => {
      fx.inits.n++;
      return actual.initDatabase(...a);
    },
    getDatabase: (...a: Parameters<typeof actual.getDatabase>) => {
      const db = actual.getDatabase(...a);
      if (!fx.fail.copy) return db;
      return new Proxy(db, {
        get(target, key) {
          if (key === "backup") {
            return async () => {
              throw Object.assign(new Error("synthetic copy failure"), { code: "SQLITE_IOERR" });
            };
          }
          const v: unknown = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    },
  };
});

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  openDatabaseReadOnly,
} from "../src/db/index.js";
import { getFile } from "../src/db/jarvis-fs.js";
import { cancelPendingRegeneration } from "../src/db/jarvis-index.js";
import { drainKbWrites } from "../src/db/kb-write-drain.js";
import type { BackupRow } from "../src/db/kb-backup.js";
import { copyName, main, type MainDeps } from "./kb-restore.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(fx.dbDir, "template.db");
const NOW = new Date("2031-02-03T04:05:06.789Z");
// The write date of the newest backup run in the fixtures, and a date `min` minutes before it.
const RUN_AT = "2031-01-01T00:00:00.000Z";
const at = (min: number): string => new Date(Date.parse(RUN_AT) - min * 60_000).toISOString();
// The span of one backup run, and a date `ms` milliseconds before the newest run's date.
const WINDOW_MS = 6 * 60 * 60_000;
const ago = (ms: number): string => new Date(Date.parse(RUN_AT) - ms).toISOString();
// A database file that does not exist, for the argument cases.
const NO_DB = join(fx.dbDir, "no-such.db");

// Synthetic fixture text; none of it may reach a printed line.
const FIXTURE_TEXT = [
  "fx/new.md",
  "fx/change.md",
  "fx/same.md",
  "fx/old.md",
  "fx/corrupt.md",
  "fx/local-only.md",
  "fx/y.md",
  "fx/z.md",
  "fx/older.md",
  "fx/missing",
  "fx/b",
  "title-",
  "content-",
  "cond-",
];

function insertLocal(
  path: string,
  content: string,
  condition: string | null,
  related: string,
): void {
  getDatabase()
    .prepare(
      `INSERT INTO jarvis_files (id, path, title, content, tags, qualifier, condition, priority, related_to)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(path, path, `title-${path}`, content, '["k"]', "reference", condition, 5, related);
}

function backupRow(
  path: string,
  content: string,
  details?: { condition: string | null; related_to: string },
): BackupRow {
  return {
    path,
    title: `title-${path}`,
    content,
    tags: '["k"]',
    qualifier: "reference",
    priority: 5,
    updated_at: "2030-01-01T00:00:00+00:00",
    synced_at: RUN_AT,
    ...(details ?? {}),
  };
}

// One new note, one changed, one the same, one old row (no details) whose
// content differs, one row whose tags cannot be read.
const BACKUP: BackupRow[] = [
  backupRow("fx/new.md", "content-new", { condition: "cond-new", related_to: '["fx/z.md"]' }),
  backupRow("fx/change.md", "content-change-2", { condition: "cond-beta", related_to: '["fx/y.md"]' }),
  backupRow("fx/same.md", "content-same", { condition: "cond-beta", related_to: '["fx/y.md"]' }),
  backupRow("fx/old.md", "content-old-2"),
  { ...backupRow("fx/corrupt.md", "content-corrupt", { condition: null, related_to: "[]" }), tags: "not-json{" },
];

let caseNo = 0;
function freshCase(): { db: string; backups: string } {
  caseNo++;
  const db = join(fx.dbDir, `case-${caseNo}.db`);
  copyFileSync(TEMPLATE, db);
  const backups = join(fx.root, `backups-${caseNo}`);
  mkdirSync(backups);
  return { db, backups };
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Each entry's name and content checksum; a folder as `dir`.
function listing(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true })
    .map(String)
    .sort()
    .map((name) => {
      const p = join(dir, name);
      return `${name}:${statSync(p).isDirectory() ? "dir" : sha(p)}`;
    })
    .join("|");
}

// The schema version and the number of notes of a database file, opened read-only.
function snapshot(path: string): { version: unknown; notes: unknown; readonly: boolean } {
  openDatabaseReadOnly(path);
  try {
    const db = getDatabase();
    return {
      version: db.pragma("user_version", { simple: true }),
      notes: (db.prepare("SELECT COUNT(*) AS n FROM jarvis_files").get() as { n: number }).n,
      readonly: db.readonly,
    };
  } finally {
    closeDatabase();
  }
}

const COPY_STAYS = (code: string): string =>
  `[kb-restore] REFUSED code=${code}; no note written; the database copy stays: file=${copyName(NOW)}`;

// The one line on which a run reports how the backup rows were split.
const runLine = (
  newest: number,
  before: number,
  earlier: number,
  named: number,
  notCompared: number,
): string =>
  `[kb-restore] newest_run_rows=${newest} run_before_rows=${before} earlier_rows=${earlier} named=${named} not_compared=${notCompared}`;

type Run = { code: number; out: string[]; err: string[] };

async function run(argv: string[], over: Partial<MainDeps> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const deps: MainDeps = {
    requireOperatorContext: () => {},
    buildRefusal: async () => null,
    serviceState: () => "inactive",
    isTerminal: () => true,
    readLine: async () => "",
    drainKbWrites: () => drainKbWrites(),
    backupsDir: join(fx.root, "no-such-folder"),
    now: () => NOW,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  };
  const code = await main(argv, deps);
  return { code, out, err };
}

function noFixtureText(r: Run): boolean {
  return [...r.out, ...r.err].every((l) => FIXTURE_TEXT.every((t) => !l.includes(t)));
}

function withDetails(read: BackupRow[] = BACKUP) {
  return { rows: read, detailColumns: true };
}

describe("scripts/kb-restore.ts", () => {
  beforeAll(() => {
    const inside = (p: string): boolean => {
      const real = realpathSync(p);
      return real === REPO || real.startsWith(REPO + sep) || real.split(sep).includes("jarvis-kb");
    };
    if (inside(fx.dbDir) || inside(fx.mirror)) {
      throw new Error("the test database or mirror folder is not a fresh temp folder");
    }
    if (process.env.COMMIT_DB_KEY !== undefined || process.env.DRIVE_KB_FOLDER_ID !== undefined) {
      throw new Error("the search copy or companion copy name is set");
    }
    initDatabase(TEMPLATE);
    insertLocal("fx/change.md", "content-change-1", "cond-beta", '["fx/y.md"]');
    insertLocal("fx/same.md", "content-same", "cond-beta", '["fx/y.md"]');
    insertLocal("fx/old.md", "content-old-1", "cond-beta", '["fx/y.md"]');
    insertLocal("fx/local-only.md", "content-local", null, "[]");
    closeDatabase();
  });

  beforeEach(() => {
    fx.writes.n = 0;
    fx.inits.n = 0;
    fx.fail.path = null;
    fx.fail.copy = false;
    rmSync(fx.mirror, { recursive: true, force: true });
    mkdirSync(fx.mirror);
    mockRead.mockReset();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network in this file"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await new Promise((r) => setImmediate(r));
    cancelPendingRegeneration();
    closeDatabase();
    for (const [k, v] of Object.entries(fx.saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(fx.root, { recursive: true, force: true });
  });

  it("the dry run prints the counts only and writes nothing", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails());
    const before = { db: sha(c.db), mirror: listing(fx.mirror), backups: listing(c.backups) };

    const r = await run(["--db", c.db], { backupsDir: c.backups });

    expect({
      code: r.code,
      runLine: r.out[0] === runLine(5, 0, 0, 0, 0),
      countLine:
        r.out[1] ===
        "[kb-restore] mode=dry-run detail_columns=yes backup_rows=5 would_create=1 would_change=2 would_leave=1 local_not_in_backup=1 rows_without_details=1 unreadable=1",
      dryLine: r.out[2] === "[kb-restore] dry run: nothing written; pass --apply to write",
      lines: r.out.length + r.err.length,
      reads: mockRead.mock.calls.length,
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      dbSame: sha(c.db) === before.db,
      mirrorSame: listing(fx.mirror) === before.mirror,
      noCopy: listing(c.backups) === before.backups,
      noFixtureText: noFixtureText(r),
    }).toEqual({
      code: 0,
      runLine: true,
      countLine: true,
      dryLine: true,
      lines: 3,
      reads: 1,
      writes: 0,
      writableOpens: 0,
      dbSame: true,
      mirrorSame: true,
      noCopy: true,
      noFixtureText: true,
    });
  });

  it("the count line says detail_columns=no when the table lacks them", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue({ rows: [backupRow("fx/same.md", "content-same")], detailColumns: false });

    const r = await run(["--db", c.db]);

    expect({
      code: r.code,
      runLine: r.out[0] === runLine(1, 0, 0, 0, 0),
      countLine:
        r.out[1] ===
        "[kb-restore] mode=dry-run detail_columns=no backup_rows=1 would_create=0 would_change=0 would_leave=1 local_not_in_backup=3 rows_without_details=1 unreadable=0",
    }).toEqual({ code: 0, runLine: true, countLine: true });
  });

  it("a real run whose backup holds an unreadable row writes the create and change rows, keeps an old row's details, regenerates the index note and exits 1", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails());
    let prompt = "";
    openDatabaseReadOnly(c.db);
    const indexBefore = getFile("INDEX.md");
    closeDatabase();
    const source = snapshot(c.db);

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async (p) => {
        prompt = p;
        return "restore 3";
      },
    });
    const name = copyName(NOW);
    const copy = join(c.backups, name);
    openDatabaseReadOnly(c.db);
    const created = getFile("fx/new.md");
    const changed = getFile("fx/change.md");
    const same = getFile("fx/same.md");
    const old = getFile("fx/old.md");
    const localOnly = getFile("fx/local-only.md");
    const corrupt = getFile("fx/corrupt.md");
    const indexAfter = getFile("INDEX.md");
    closeDatabase();
    const copied = existsSync(copy) ? snapshot(copy) : null;

    expect({
      code: r.code,
      runLine: r.out[0] === runLine(5, 0, 0, 0, 0),
      planLine:
        r.out[1] ===
        "[kb-restore] mode=plan detail_columns=yes backup_rows=5 would_create=1 would_change=2 would_leave=1 local_not_in_backup=1 rows_without_details=1 unreadable=1",
      copyLine: r.out[2] === `[kb-restore] copy=taken file=${name}`,
      noticeLine:
        r.out[3] ===
        "[kb-restore] each written note is also sent again to the search copy and the companion copy, one call each per note",
      prompt: prompt === '[kb-restore] type "restore 3" to write 3 notes: ',
      afterLine:
        r.out[4] ===
        "[kb-restore] mode=after detail_columns=yes backup_rows=5 would_create=0 would_change=0 would_leave=4 local_not_in_backup=1 rows_without_details=1 unreadable=1",
      totals: r.out[5] === "[kb-restore] created=1 changed=2 errors=0",
      lines: r.out.length,
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      noIndexBefore: indexBefore === null,
      indexRegenerated: indexAfter !== null,
      copyReadOnlySameAsSource:
        copied !== null &&
        copied.readonly &&
        copied.version === source.version &&
        copied.notes === source.notes,
      copyMode600: existsSync(copy) && (statSync(copy).mode & 0o777) === 0o600,
      createdWithDetails: created?.condition === "cond-new" && created?.related_to === '["fx/z.md"]',
      changedContent: changed?.content === "content-change-2",
      sameUntouched: same !== null && same.user_edit_time === null,
      oldKeepsDetails:
        old?.content === "content-old-2" && old?.condition === "cond-beta" && old?.related_to === '["fx/y.md"]',
      localOnlyKept: localOnly !== null,
      corruptNotWritten: corrupt === null,
      noFixtureText: noFixtureText(r),
      noErrLines: r.err.length,
    }).toEqual({
      code: 1,
      runLine: true,
      planLine: true,
      copyLine: true,
      noticeLine: true,
      prompt: true,
      afterLine: true,
      totals: true,
      lines: 6,
      writes: 3,
      writableOpens: 1,
      noIndexBefore: true,
      indexRegenerated: true,
      copyReadOnlySameAsSource: true,
      copyMode600: true,
      createdWithDetails: true,
      changedContent: true,
      sameUntouched: true,
      oldKeepsDetails: true,
      localOnlyKept: true,
      corruptNotWritten: true,
      noFixtureText: true,
      noErrLines: 0,
    });
  });

  it("a real run in which one write throws exits 1 with errors=1 and prints no fixture text", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails(BACKUP.slice(0, 4)));
    fx.fail.path = "fx/change.md";

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 3",
    });

    expect({
      code: r.code,
      totals: r.out[r.out.length - 1] === "[kb-restore] created=1 changed=1 errors=1",
      writes: fx.writes.n,
      noErrLines: r.err.length,
      noFixtureText: noFixtureText(r),
    }).toEqual({ code: 1, totals: true, writes: 3, noErrLines: 0, noFixtureText: true });
  });

  it("an unexpected error after the copy exits 1 with one error line that names the copy", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails(BACKUP.slice(0, 4)));

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 3",
      // The real drain settles the writes first, so nothing is left pending once
      // the database is closed; then the stand-in rejects.
      drainKbWrites: async () => {
        await drainKbWrites();
        throw { code: "X" };
      },
    });

    expect({
      code: r.code,
      line:
        r.err.length === 1 &&
        r.err[0] === `[kb-restore] ERROR code=X; the database copy stays: file=${copyName(NOW)}`,
      writes: fx.writes.n,
      noFixtureText: noFixtureText(r),
    }).toEqual({ code: 1, line: true, writes: 3, noFixtureText: true });
  });

  it("an index note in the backup is left and never written from it; a clean real run exits 0", async () => {
    const c = freshCase();
    const rows = [
      ...BACKUP.slice(0, 4),
      backupRow("INDEX.md", "content-index-from-backup", { condition: null, related_to: "[]" }),
    ];
    mockRead.mockResolvedValue(withDetails(rows));

    const dry = await run(["--db", c.db]);
    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 3",
    });
    openDatabaseReadOnly(c.db);
    const index = getFile("INDEX.md");
    closeDatabase();

    expect({
      dryLine:
        dry.out[1] ===
        "[kb-restore] mode=dry-run detail_columns=yes backup_rows=5 would_create=1 would_change=2 would_leave=2 local_not_in_backup=1 rows_without_details=1 unreadable=0",
      code: r.code,
      afterLine:
        r.out[4] ===
        "[kb-restore] mode=after detail_columns=yes backup_rows=5 would_create=0 would_change=0 would_leave=5 local_not_in_backup=1 rows_without_details=1 unreadable=0",
      totals: r.out[5] === "[kb-restore] created=1 changed=2 errors=0",
      writes: fx.writes.n,
      indexNotFromBackup: index !== null && index.content !== "content-index-from-backup",
      noFixtureText: noFixtureText(r) && noFixtureText(dry),
    }).toEqual({
      dryLine: true,
      code: 0,
      afterLine: true,
      totals: true,
      writes: 3,
      indexNotFromBackup: true,
      noFixtureText: true,
    });
  });

  // The four rows of one newest run, a row one day older, and `n` rows of a run one
  // day older than the newest; neither older kind is a local note.
  const NEWEST = BACKUP.slice(0, 4);
  const OLDER: BackupRow = {
    ...backupRow("fx/older.md", "content-older", { condition: null, related_to: "[]" }),
    synced_at: at(24 * 60),
  };
  const runBefore = (n: number): BackupRow[] =>
    Array.from({ length: n }, (_, i) => ({
      ...backupRow(`fx/b${i}.md`, "content-b", { condition: null, related_to: "[]" }),
      synced_at: at(24 * 60),
    }));
  // The dry-run count line when the four newest rows are compared.
  const NEWEST_DRY =
    "[kb-restore] mode=dry-run detail_columns=yes backup_rows=5 would_create=1 would_change=2 would_leave=1 local_not_in_backup=1 rows_without_details=1 unreadable=0";
  const GUARD_LINE =
    "[kb-restore] the run before the newest holds more rows than the limit; rerun with --run-before take or --run-before leave";

  it("by default only the newest run's rows are compared and written; an older row is counted on the run line", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails([...NEWEST, OLDER]));

    const dry = await run(["--db", c.db]);
    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 3",
    });
    openDatabaseReadOnly(c.db);
    const older = getFile("fx/older.md");
    closeDatabase();

    expect({
      runLine: dry.out[0] === runLine(4, 1, 0, 0, 1),
      countLine: dry.out[1] === NEWEST_DRY,
      code: r.code,
      afterLine:
        r.out[4] ===
        "[kb-restore] mode=after detail_columns=yes backup_rows=5 would_create=0 would_change=0 would_leave=4 local_not_in_backup=1 rows_without_details=1 unreadable=0",
      writes: fx.writes.n,
      olderNotWritten: older === null,
      noFixtureText: noFixtureText(r) && noFixtureText(dry),
    }).toEqual({
      runLine: true,
      countLine: true,
      code: 0,
      afterLine: true,
      writes: 3,
      olderNotWritten: true,
      noFixtureText: true,
    });
  });

  it("a path named with --path is compared and written as well as the newest run", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails([...NEWEST, OLDER]));

    const dry = await run(["--db", c.db, "--path", "fx/older.md"]);
    const r = await run(["--db", c.db, "--path", "fx/older.md", "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 4",
    });
    openDatabaseReadOnly(c.db);
    const older = getFile("fx/older.md");
    closeDatabase();

    expect({
      runLine: dry.out[0] === runLine(4, 1, 0, 1, 0),
      countLine:
        dry.out[1] ===
        "[kb-restore] mode=dry-run detail_columns=yes backup_rows=5 would_create=2 would_change=2 would_leave=1 local_not_in_backup=1 rows_without_details=1 unreadable=0",
      code: r.code,
      writes: fx.writes.n,
      olderWritten: older?.content === "content-older",
      noFixtureText: noFixtureText(r) && noFixtureText(dry),
    }).toEqual({
      runLine: true,
      countLine: true,
      code: 0,
      writes: 4,
      olderWritten: true,
      noFixtureText: true,
    });
  });

  it("named paths not in the backup refuse before the copy, print their count and never a path", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails([...NEWEST, OLDER]));
    const before = { db: sha(c.db), mirror: listing(fx.mirror), backups: listing(c.backups) };

    const r = await run(
      [
        "--db", c.db,
        "--path", "fx/missing.md",
        "--path", "fx/older.md",
        "--path", "fx/missing-2.md",
        "--apply",
      ],
      { backupsDir: c.backups, readLine: async () => "restore 4" },
    );

    expect({
      code: r.code,
      outLine: r.out.length === 1 && r.out[0] === "[kb-restore] named=3 named_not_in_backup=2",
      errLine:
        r.err.length === 1 &&
        r.err[0] === "[kb-restore] REFUSED code=NAMED_PATH_NOT_IN_BACKUP; nothing written",
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      dbSame: sha(c.db) === before.db,
      mirrorSame: listing(fx.mirror) === before.mirror,
      noCopy: listing(c.backups) === before.backups,
      noFixtureText: noFixtureText(r),
    }).toEqual({
      code: 2,
      outLine: true,
      errLine: true,
      writes: 0,
      writableOpens: 0,
      dbSame: true,
      mirrorSame: true,
      noCopy: true,
      noFixtureText: true,
    });
  });

  it.each<[number, number, string[], string[]]>([
    [40, 0, [runLine(4, 40, 0, 0, 40)], []],
    [
      41,
      2,
      [runLine(4, 41, 0, 0, 41), GUARD_LINE],
      ["[kb-restore] REFUSED code=NEWEST_RUN_UNCLEAR; nothing written"],
    ],
  ])("a run before the newest of %i rows, without --run-before, exits %i", async (n, code, out, err) => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails([...NEWEST, ...runBefore(n)]));

    const r = await run(["--db", c.db]);

    expect({
      code: r.code,
      out: r.out.slice(0, out.length),
      lines: r.out.length,
      err: r.err,
      writes: fx.writes.n,
      noFixtureText: noFixtureText(r),
    }).toEqual({ code, out, lines: code === 0 ? 3 : 2, err, writes: 0, noFixtureText: true });
  });

  it("--run-before leave skips the limit: the run before is not compared and none of it is written", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails([...NEWEST, ...runBefore(41)]));

    const r = await run(["--db", c.db, "--run-before", "leave", "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 3",
    });
    openDatabaseReadOnly(c.db);
    const written = runBefore(41).filter((row) => getFile(row.path) !== null).length;
    closeDatabase();

    expect({
      code: r.code,
      runLine: r.out[0] === runLine(4, 41, 0, 0, 41),
      writes: fx.writes.n,
      runBeforeWritten: written,
      errLines: r.err.length,
      noFixtureText: noFixtureText(r),
    }).toEqual({
      code: 0,
      runLine: true,
      writes: 3,
      runBeforeWritten: 0,
      errLines: 0,
      noFixtureText: true,
    });
  });

  it("--run-before take compares the run before as well: all its rows are written and none is left out", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails([...NEWEST, ...runBefore(41)]));

    const r = await run(["--db", c.db, "--run-before", "take", "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 44",
    });
    openDatabaseReadOnly(c.db);
    const written = runBefore(41).filter((row) => getFile(row.path) !== null).length;
    closeDatabase();

    expect({
      code: r.code,
      runLine: r.out[0] === runLine(4, 41, 0, 0, 0),
      writes: fx.writes.n,
      runBeforeWritten: written,
      errLines: r.err.length,
      noFixtureText: noFixtureText(r),
    }).toEqual({
      code: 0,
      runLine: true,
      writes: 44,
      runBeforeWritten: 41,
      errLines: 0,
      noFixtureText: true,
    });
  });

  const DAY_MS = 24 * 60 * 60_000;
  it.each<[string, BackupRow[], string]>([
    [
      "a row six hours before the newest date is in the newest run, one a millisecond earlier is in the run before",
      [
        NEWEST[0]!,
        { ...NEWEST[1]!, synced_at: ago(WINDOW_MS) },
        NEWEST[2]!,
        NEWEST[3]!,
        { ...OLDER, synced_at: ago(WINDOW_MS + 1) },
      ],
      runLine(4, 1, 0, 0, 1),
    ],
    [
      "a row six hours before the newest date among the rest is in the run before, one a millisecond earlier is earlier",
      [
        ...NEWEST,
        ...runBefore(3).map((row, i) => ({
          ...row,
          synced_at: ago(DAY_MS + [0, WINDOW_MS, WINDOW_MS + 1][i]!),
        })),
      ],
      runLine(4, 2, 1, 0, 3),
    ],
  ])("the run window: %s", async (_label, rows, line) => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails(rows));

    const r = await run(["--db", c.db]);

    expect({ code: r.code, runLine: r.out[0], errLines: r.err.length }).toEqual({
      code: 0,
      runLine: line,
      errLines: 0,
    });
  });

  it("a pause inside one run does not split it", async () => {
    const c = freshCase();
    const rows = [
      { ...NEWEST[0]!, synced_at: at(0) },
      { ...NEWEST[1]!, synced_at: at(11) },
      { ...NEWEST[2]!, synced_at: at(25) },
      OLDER,
    ];
    mockRead.mockResolvedValue(withDetails(rows));

    const r = await run(["--db", c.db]);

    expect({ code: r.code, out: r.out.slice(0, 2) }).toEqual({
      code: 0,
      out: [
        runLine(3, 1, 0, 0, 1),
        "[kb-restore] mode=dry-run detail_columns=yes backup_rows=4 would_create=1 would_change=1 would_leave=1 local_not_in_backup=2 rows_without_details=0 unreadable=0",
      ],
    });
  });

  it("rows older than the run before are counted as earlier and never compared, even with --run-before take", async () => {
    const c = freshCase();
    const earlier = runBefore(41).map((row) => ({ ...row, synced_at: at(48 * 60) }));
    mockRead.mockResolvedValue(withDetails([...NEWEST, OLDER, ...earlier]));

    const dry = await run(["--db", c.db]);
    const r = await run(["--db", c.db, "--run-before", "take", "--apply"], {
      backupsDir: c.backups,
      readLine: async () => "restore 4",
    });
    openDatabaseReadOnly(c.db);
    const older = getFile("fx/older.md");
    const earlierWritten = earlier.filter((row) => getFile(row.path) !== null).length;
    closeDatabase();

    expect({
      dryCode: dry.code,
      dryRunLine: dry.out[0],
      dryErr: dry.err,
      code: r.code,
      runLine: r.out[0],
      writes: fx.writes.n,
      olderWritten: older?.content === "content-older",
      earlierWritten,
      errLines: r.err.length,
      noFixtureText: noFixtureText(r) && noFixtureText(dry),
    }).toEqual({
      dryCode: 0,
      dryRunLine: runLine(4, 1, 41, 0, 42),
      dryErr: [],
      code: 0,
      runLine: runLine(4, 1, 41, 0, 41),
      writes: 4,
      olderWritten: true,
      earlierWritten: 0,
      errLines: 0,
      noFixtureText: true,
    });
  });

  it("a local note whose only backup row is not compared still counts as in the backup", async () => {
    const c = freshCase();
    const localOld: BackupRow = {
      ...backupRow("fx/local-only.md", "content-local-2", { condition: null, related_to: "[]" }),
      synced_at: at(24 * 60),
    };
    mockRead.mockResolvedValue(withDetails([...NEWEST, localOld]));

    const r = await run(["--db", c.db]);

    expect({ code: r.code, out: r.out.slice(0, 2) }).toEqual({
      code: 0,
      out: [
        runLine(4, 1, 0, 0, 1),
        "[kb-restore] mode=dry-run detail_columns=yes backup_rows=5 would_create=1 would_change=2 would_leave=1 local_not_in_backup=0 rows_without_details=1 unreadable=0",
      ],
    });
  });

  it.each<[string, BackupRow[], string[], string[], number]>([
    [
      "no row has a date",
      NEWEST.map((row) => ({ ...row, synced_at: null })),
      [],
      ["[kb-restore] REFUSED code=NO_RUN_DATES; nothing written"],
      2,
    ],
    ["one row has no date", [...NEWEST, { ...OLDER, synced_at: null }], [runLine(4, 0, 1, 0, 1), NEWEST_DRY], [], 0],
    [
      "one row has an unreadable date",
      [...NEWEST, { ...OLDER, synced_at: "not-a-date" }],
      [runLine(4, 0, 1, 0, 1), NEWEST_DRY],
      [],
      0,
    ],
  ])("write dates: when %s", async (_label, rows, out, err, code) => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails(rows));

    const r = await run(["--db", c.db]);

    expect({
      code: r.code,
      out: r.out.slice(0, 2),
      err: r.err,
      writes: fx.writes.n,
    }).toEqual({ code, out, err, writes: 0 });
  });

  it("an empty backup prints zero counts and exits 0", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue({ rows: [], detailColumns: true });

    const r = await run(["--db", c.db]);

    expect({
      code: r.code,
      out: r.out.slice(0, 2),
      errLines: r.err.length,
    }).toEqual({
      code: 0,
      out: [
        runLine(0, 0, 0, 0, 0),
        "[kb-restore] mode=dry-run detail_columns=yes backup_rows=0 would_create=0 would_change=0 would_leave=0 local_not_in_backup=4 rows_without_details=0 unreadable=0",
      ],
      errLines: 0,
    });
  });

  it("the gate runs before the arguments are read", async () => {
    let thrown: unknown = null;
    try {
      await run(["--bogus", "--db"], {
        requireOperatorContext: () => {
          throw new Error("synthetic gate refusal");
        },
      });
    } catch (e) {
      thrown = e;
    }

    expect({
      gateThrow: thrown instanceof Error && thrown.message === "synthetic gate refusal",
      reads: mockRead.mock.calls.length,
    }).toEqual({ gateThrow: true, reads: 0 });
  });

  it("the gate runs first: when it refuses, nothing is read or written", async () => {
    const c = freshCase();
    const before = sha(c.db);
    let refused = false;
    try {
      await run(["--db", c.db, "--apply"], {
        requireOperatorContext: () => {
          throw new Error("synthetic gate refusal");
        },
      });
    } catch {
      refused = true;
    }

    expect({
      refused,
      reads: mockRead.mock.calls.length,
      writes: fx.writes.n,
      dbSame: sha(c.db) === before,
    }).toEqual({ refused: true, reads: 0, writes: 0, dbSame: true });
  });

  it.each<[string, string[], Partial<MainDeps>, string, (r: BackupRow[]) => unknown]>([
    ["the build check refuses", [], { buildRefusal: async () => "BUILD_MISMATCH" }, "[kb-restore] REFUSED code=BUILD_MISMATCH; nothing written", withDetails],
    ["the build check refuses a real run", ["--apply"], { buildRefusal: async () => "BUILD_MISMATCH" }, "[kb-restore] REFUSED code=BUILD_MISMATCH; nothing written", withDetails],
    ["the build check throws", [],{ buildRefusal: async () => { throw new Error("synthetic"); } }, "[kb-restore] REFUSED code=BUILD_CHECK_UNREADABLE; nothing written", withDetails],
    ["no terminal", ["--apply"], { isTerminal: () => false }, "[kb-restore] REFUSED code=NO_TERMINAL; nothing written", withDetails],
    ["the service is active", ["--apply"], { serviceState: () => "active" }, "[kb-restore] REFUSED code=SERVICE_RUNNING; nothing written", withDetails],
    ["the service is activating", ["--apply"], { serviceState: () => "activating" }, "[kb-restore] REFUSED code=SERVICE_RUNNING; nothing written", withDetails],
    ["the service state is unknown", ["--apply"], { serviceState: () => "unknown" }, "[kb-restore] REFUSED code=SERVICE_STATE_UNKNOWN; nothing written", withDetails],
    ["the service state is empty", ["--apply"],{ serviceState: () => "" }, "[kb-restore] REFUSED code=SERVICE_STATE_UNKNOWN; nothing written", withDetails],
    ["the service check throws", ["--apply"], { serviceState: () => { throw new Error("synthetic"); } }, "[kb-restore] REFUSED code=SERVICE_STATE_UNKNOWN; nothing written", withDetails],
    ["the listing is incomplete", [], {}, "[kb-restore] REFUSED code=LISTING_INCOMPLETE; nothing written", () => ({ incomplete: true })],
    ["the listing answers non-ok", [], {}, "[kb-restore] REFUSED code=LISTING_HTTP_503; nothing written", () => ({ status: 503 })],
    ["there is no backup key", [], {}, "[kb-restore] REFUSED code=NO_BACKUP_KEY; nothing written", () => null],
  ])("refuses when %s and writes nothing", async (_label, extra, over, line, answer) => {
    const c = freshCase();
    mockRead.mockResolvedValue(answer(BACKUP));
    const before = { db: sha(c.db), mirror: listing(fx.mirror), backups: listing(c.backups) };

    const r = await run(["--db", c.db, ...extra], {
      backupsDir: c.backups,
      readLine: async () => "restore 3",
      ...over,
    });

    expect({
      code: r.code,
      line: r.err.length === 1 && r.err[0] === line,
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      dbSame: sha(c.db) === before.db,
      mirrorSame: listing(fx.mirror) === before.mirror,
      noCopy: listing(c.backups) === before.backups,
      noFixtureText: noFixtureText(r),
    }).toEqual({
      code: 2,
      line: true,
      writes: 0,
      writableOpens: 0,
      dbSame: true,
      mirrorSame: true,
      noCopy: true,
      noFixtureText: true,
    });
  });

  it.each([
    ["a missing --db", ["--apply"], "[kb-restore] missing --db"],
    ["an empty --db value", ["--db", ""], "[kb-restore] missing value for --db"],
    ["an unknown flag", ["--db", "x.db", "--force"], "[kb-restore] unexpected argument: --force"],
    ["a flag with a value glued on", ["--db=fx/secret.db"], "[kb-restore] unexpected argument: --db"],
    ["a --path without a value", ["--db", NO_DB, "--path"], "[kb-restore] missing value for --path"],
    ["an empty --path value", ["--db", NO_DB, "--path", ""], "[kb-restore] missing value for --path"],
    ["a --run-before without a value", ["--db", NO_DB, "--run-before"], "[kb-restore] missing or unknown value for --run-before"],
    ["an unknown --run-before word", ["--db", NO_DB, "--run-before", "keep"], "[kb-restore] missing or unknown value for --run-before"],
    ["a --run-before given twice", ["--db", NO_DB, "--run-before", "take", "--run-before", "take"], "[kb-restore] unexpected argument: --run-before"],
  ])("refuses %s before reading anything", async (_label, argv, line) => {
    const r = await run(argv as string[]);

    expect({
      code: r.code,
      line: r.err.length === 1 && r.err[0] === line,
      reads: mockRead.mock.calls.length,
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      noFixtureText: noFixtureText(r),
    }).toEqual({ code: 2, line: true, reads: 0, writes: 0, writableOpens: 0, noFixtureText: true });
  });

  // The fixture plans 3 writes: one below, the right number with more digits,
  // no number, the right number with trailing text.
  it.each(["restore 2", "restore 33", "restore", "restore 3 now"])(
    "refuses the confirmation %j after the copy, names the copy, and writes no note",
    async (answer) => {
      const c = freshCase();
      mockRead.mockResolvedValue(withDetails());
      const before = { db: sha(c.db), mirror: listing(fx.mirror) };

      const r = await run(["--db", c.db, "--apply"], {
        backupsDir: c.backups,
        readLine: async () => answer,
      });

      expect({
        code: r.code,
        line: r.err.length === 1 && r.err[0] === COPY_STAYS("NOT_CONFIRMED"),
        writes: fx.writes.n,
        writableOpens: fx.inits.n,
        dbSame: sha(c.db) === before.db,
        mirrorSame: listing(fx.mirror) === before.mirror,
        copyTaken: existsSync(join(c.backups, copyName(NOW))),
        noFixtureText: noFixtureText(r),
      }).toEqual({
        code: 2,
        line: true,
        writes: 0,
        writableOpens: 0,
        dbSame: true,
        mirrorSame: true,
        copyTaken: true,
        noFixtureText: true,
      });
    },
  );

  it("accepts the service state failed: the run gets as far as the confirmation", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails());
    let asked = false;

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      serviceState: () => "failed",
      readLine: async () => {
        asked = true;
        return "no";
      },
    });

    expect({
      asked,
      code: r.code,
      line: r.err.length === 1 && r.err[0] === COPY_STAYS("NOT_CONFIRMED"),
      writes: fx.writes.n,
    }).toEqual({ asked: true, code: 2, line: true, writes: 0 });
  });

  it("checks the service again after the confirmation: started meanwhile, it refuses and names the copy", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails());
    const before = { db: sha(c.db), mirror: listing(fx.mirror) };
    const states = ["inactive", "active"];
    let checks = 0;

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      serviceState: () => states[checks++] ?? "",
      readLine: async () => "restore 3",
    });

    expect({
      checks,
      code: r.code,
      line: r.err.length === 1 && r.err[0] === COPY_STAYS("SERVICE_RUNNING"),
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      dbSame: sha(c.db) === before.db,
      mirrorSame: listing(fx.mirror) === before.mirror,
    }).toEqual({
      checks: 2,
      code: 2,
      line: true,
      writes: 0,
      writableOpens: 0,
      dbSame: true,
      mirrorSame: true,
    });
  });

  it("a copy step that fails after creating the file refuses, says the incomplete file stays, and writes no note", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails());
    const before = sha(c.db);
    let asked = false;
    fx.fail.copy = true;

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async () => {
        asked = true;
        return "restore 3";
      },
    });
    fx.fail.copy = false;

    expect({
      code: r.code,
      line:
        r.err.length === 1 &&
        r.err[0] ===
          `[kb-restore] REFUSED code=COPY_FAILED_SQLITE_IOERR; no note written; an incomplete copy file stays: file=${copyName(NOW)}`,
      asked,
      writes: fx.writes.n,
      writableOpens: fx.inits.n,
      dbSame: sha(c.db) === before,
      fileStays: existsSync(join(c.backups, copyName(NOW))),
    }).toEqual({
      code: 2,
      line: true,
      asked: false,
      writes: 0,
      writableOpens: 0,
      dbSame: true,
      fileStays: true,
    });
  });

  it("refuses when the copy's name already exists, and leaves that file alone", async () => {
    const c = freshCase();
    mockRead.mockResolvedValue(withDetails());
    const existing = join(c.backups, copyName(NOW));
    writeFileSync(existing, "synthetic earlier copy");
    const before = { db: sha(c.db), existing: sha(existing) };
    let asked = false;

    const r = await run(["--db", c.db, "--apply"], {
      backupsDir: c.backups,
      readLine: async () => {
        asked = true;
        return "restore 3";
      },
    });

    expect({
      code: r.code,
      line: r.err.length === 1 && r.err[0] === "[kb-restore] REFUSED code=COPY_EEXIST; nothing written",
      asked,
      writes: fx.writes.n,
      dbSame: sha(c.db) === before.db,
      existingSame: sha(existing) === before.existing,
    }).toEqual({
      code: 2,
      line: true,
      asked: false,
      writes: 0,
      dbSame: true,
      existingSame: true,
    });
  });

  it("the copy's name is fixed-format and carries no fixture text", () => {
    expect({ name: copyName(NOW) }).toEqual({ name: "pre-kb-restore-20310203T040506Z.db" });
  });

  it("the script's text holds the gate, the store-rule import and the dynamic build-check import", () => {
    const src = readFileSync(join(REPO, "scripts", "kb-restore.ts"), "utf8");
    const prune = readFileSync(join(REPO, "scripts", "prune-mailbox-passwords-outside.ts"), "utf8");

    expect({
      gate: src.includes('requireOperatorContext("kb-restore", { tty: false })'),
      noTerminalGate: !/tty:\s*true|requireOperatorTerminal/.test(src),
      storeRuleImport: src.includes('import "../src/lib/v8-4/mailbox-passwords.js";'),
      dynamicBuildCheck: src.includes('await import("./prune-mailbox-passwords-outside.js")'),
      noStaticPruneImport: !/from\s+["']\.\/prune-mailbox-passwords-outside\.js["']/.test(src),
      pruneExportsBuildCheck: prune.includes("export function buildRefusal(repo: string, codeRoot: string)"),
    }).toEqual({
      gate: true,
      noTerminalGate: true,
      storeRuleImport: true,
      dynamicBuildCheck: true,
      noStaticPruneImport: true,
      pruneExportsBuildCheck: true,
    });
  });
});
