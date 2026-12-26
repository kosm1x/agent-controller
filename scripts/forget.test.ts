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
  const root = mkdtempSync(join(tmpdir(), "forget-test-"));
  const mirror = join(root, "mirror");
  const dbDir = join(root, "db");
  mkdirSync(mirror);
  mkdirSync(dbDir);
  process.env.JARVIS_KB_MIRROR_DIR = mirror;
  delete process.env.COMMIT_DB_KEY;
  delete process.env.DRIVE_KB_FOLDER_ID;
  return { saved, root, mirror, dbDir };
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  openDatabaseReadOnly,
} from "../src/db/index.js";
import { cancelPendingRegeneration } from "../src/db/jarvis-index.js";
import { deleteBackupRow } from "../src/db/kb-backup.js";
import { drainKbWrites } from "../src/db/kb-write-drain.js";
import { main, PERCASE_PLACE, PLACEHOLDER, POLICY, promptDumpPlace, scrub, textTables, type MainDeps } from "./forget.js";

type Db = ReturnType<typeof getDatabase>;

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = join(fx.dbDir, "template.db");
// The operator's terms. Seeded text spells the first in lower case, so a match is case-folded.
const TERMS = ["Zorblax Quint", "qx-veldt"];
const SEEN = "zorblax quint";
// No printed line may hold either term, in any case.
const noTermText = (r: Run): boolean =>
  [...r.out, ...r.err].every((l) => !l.toLowerCase().includes(SEEN) && !l.toLowerCase().includes("qx-veldt"));
const termArgs = TERMS.flatMap((t) => ["--term", t]);

// Values for the columns whose CHECK admits only fixed words.
const FIXED: Record<string, Record<string, unknown>> = {
  knowledge_nodes: { type: "concept" },
  reports: { critic_verdict: "pass" },
  general_events: { level: "general" },
  proposed_briefings: { surface: "morning" },
  trigger_runs: { trigger_kind: "n_turn", outcome: "fired" },
  judgments: { posture: "noted" },
  attributed_claims: { evidence_kind: "task" },
  sycophancy_probes: { concession_kind: "held_position" },
  jme_turns: { role: "user" },
  jme_facts: { category: "event" },
  jme_facts_archive: { reason: "expired" },
  jme_signals: { kind: "length" },
  jev_shadow: { consumer: "kb" },
  memory_tombstones: { reason: "expired" },
  drift_alerts: { deviation_kind: "above", severity: "P2" },
  task_gates: { source: "harness" },
  triage_report: { severity: "low" },
  capability_autonomy: { blast_radius: "self" },
  decisions: { status: "pending" },
  decision_events: { event_kind: "proposed" },
  self_defining_cohort: { member_kind: "project" },
};

/**
 * Runs every CREATE TABLE statement, then every ADD COLUMN statement, written in
 * the service's source files (tests left out) against `db`, so the tables a
 * module creates on first use are in the database the map is checked against.
 * The schedules module is not read here; its table, scheduled_tasks, is in the
 * map by name. Returns the names of the tables whose statement did not run.
 */
function runSourceTables(db: Db): string[] {
  const src = join(REPO, "src");
  const texts = readdirSync(src, { recursive: true })
    .map(String)
    .filter((f) => /\.(ts|sql)$/.test(f) && !f.endsWith(".test.ts") && f !== join("rituals", "dynamic.ts"))
    .map((f) => readFileSync(join(src, f), "utf8"));
  const notRun: string[] = [];
  for (const text of texts) {
    for (const m of text.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?\s*\(/gi)) {
      // The statement ends at the parenthesis that closes the column list.
      let depth = 0;
      let end = -1;
      for (let i = m.index + m[0].length - 1; i < text.length && end === -1; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")" && --depth === 0) end = i;
      }
      const sql = end === -1 ? "" : text.slice(m.index, end + 1);
      try {
        if (sql === "" || sql.includes("${")) throw new Error("not a plain statement");
        db.exec(sql);
      } catch {
        notRun.push(m[1]!);
      }
    }
  }
  for (const text of texts) {
    for (const m of text.matchAll(/ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+([^"'`;]+)/gi)) {
      try {
        db.exec(`ALTER TABLE ${m[1]} ADD COLUMN ${m[2]}`);
      } catch {
        // Already there, or not a plain statement.
      }
    }
  }
  return notRun;
}
let sourceNotRun: string[] = [];

let seq = 0;
type Col = { name: string; type: string; notnull: number; dflt_value: unknown; pk: number };

/**
 * Inserts one row: `text` columns as given, NOT NULL columns without a default
 * filled with a fixed word or a numbered filler, and a parent row seeded first
 * for each NOT NULL reference. Returns the rowid.
 */
function seed(db: Db, table: string, text: Record<string, unknown> = {}): number {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Col[];
  const fks = db.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{
    table: string;
    from: string;
    to: string | null;
  }>;
  const row: Record<string, unknown> = { ...(FIXED[table] ?? {}), ...text };
  for (const fk of fks) {
    const col = cols.find((c) => c.name === fk.from)!;
    if (fk.from in row || fk.table === table || !col.notnull) continue;
    const parent = seed(db, fk.table);
    row[fk.from] = fk.to
      ? (db.prepare(`SELECT "${fk.to}" AS v FROM "${fk.table}" WHERE rowid = ?`).get(parent) as { v: unknown }).v
      : parent;
  }
  for (const c of cols) {
    // A text primary key may hold NULL unless filled; an integer one takes the rowid.
    if (c.name in row || c.dflt_value !== null || (c.pk ? /INT/i.test(c.type) : !c.notnull)) continue;
    row[c.name] = /INT|REAL|NUM/i.test(c.type) ? 0 : `fx-${++seq}`;
  }
  const names = Object.keys(row);
  return Number(
    db
      .prepare(
        `INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
      )
      .run(...names.map((n) => row[n])).lastInsertRowid,
  );
}

const said = (n: number): string => `seen ${SEEN} in row ${n}`;

function insertNote(db: Db, path: string, content: string): void {
  db.prepare(
    `INSERT INTO jarvis_files (id, path, title, content, tags, qualifier, condition, priority, related_to)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(path, path, `title-${path}`, content, '["k"]', "reference", null, 5, "[]");
}

// The rows seeded into the template, by table; the protected and kept rows by name.
const seeded = new Map<string, number>();
const ids = {
  protectedConversation: 0,
  removedConversation: 0,
  jsonTask: 0,
  skill: 0,
  // The term only in a column the policy leaves alone, with the policy's columns NULL.
  assigneeTask: 0,
  // The term in a text column, stored as bytes.
  bytesTask: 0,
  // The term after a NUL character, where LIKE stops reading.
  nulTask: 0,
};
// A word-search entry no conversation backs, as a stale index would hold.
const STALE_FTS_ROWID = 999_999;

// Notes in the registry (each also written to the mirror per case) and files only on disk.
const NOTES: Record<string, string> = {
  "fx/plain.md": `a note on ${SEEN}`,
  "fx/clean.md": "a note on something else",
  "directives/fx-rule.md": `a rule naming ${SEEN}`,
  "NorthStar/Zorblax Quint.md": "a goal",
  "fx/disk-differs.md": "the registry copy is clean",
};
const DISK: Record<string, string> = {
  "fx/disk-differs.md": `the disk copy says ${SEEN}`,
  "fx/loose.md": `a loose file about qx-veldt`,
  "skills/fx/SKILL.md": `a skill about ${SEEN}`,
  // A file inside a hidden folder is never a note to delete.
  ".git/COMMIT_EDITMSG": `a message naming ${SEEN}`,
};

function writeMirror(): void {
  rmSync(fx.mirror, { recursive: true, force: true });
  mkdirSync(fx.mirror);
  for (const [p, c] of Object.entries({ ...NOTES, ...DISK })) {
    mkdirSync(dirname(join(fx.mirror, p)), { recursive: true });
    writeFileSync(join(fx.mirror, p), c);
  }
  symlinkSync("clean.md", join(fx.mirror, "fx", "link.md"));
}

let caseNo = 0;
type Case = { db: string; places: string };
function freshCase(): Case {
  caseNo++;
  const db = join(fx.dbDir, `case-${caseNo}.db`);
  copyFileSync(TEMPLATE, db);
  const places = join(fx.root, `places-${caseNo}`);
  mkdirSync(join(places, "archive"), { recursive: true });
  mkdirSync(join(places, "tool-results"));
  writeFileSync(join(places, "predictions.jsonl"), `{"p":"${SEEN}"}\n`);
  writeFileSync(join(places, "archive", "a.jsonl.gz"), gzipSync(`{"t":"${SEEN}"}\n`));
  writeFileSync(join(places, "archive", "b.jsonl.gz"), gzipSync(`{"t":"other"}\n`));
  writeFileSync(join(places, "tool-results", "r1.txt"), `result naming qx-veldt`);
  writeMirror();
  return { db, places };
}

function sha(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Each entry's name and content checksum.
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

type Run = { code: number; out: string[]; err: string[]; prompts: string[] };

async function run(argv: string[], c: Case | null, over: Partial<MainDeps> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const deps: MainDeps = {
    requireOperatorContext: () => {},
    buildRefusal: async () => null,
    serviceState: () => "inactive",
    isTerminal: () => true,
    readLine: async (p) => {
      prompts.push(p);
      return "";
    },
    drainKbWrites: () => drainKbWrites(),
    backupConfigured: () => false,
    readSearchRows: async () => ({ rows: [], detailColumns: true }),
    deleteSearchRow: async () => true,
    readBackupRows: async () => ({ rows: [], detailColumns: true }),
    deleteBackupRow,
    documentStoreConfigured: () => false,
    places: () => [
      { role: "predictions_file", path: c && join(c.places, "predictions.jsonl"), why: "w1" },
      { role: "retention_archives", path: c && join(c.places, "archive"), why: "w2" },
      { role: "tool_results", path: c && join(c.places, "tool-results"), why: "w3" },
      { role: "prompt_dumps", path: null, why: "w4" },
    ],
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  };
  const code = await main(argv, deps);
  return { code, out, err, prompts };
}

/** The number to type, read from the confirmation prompt. */
const promptTotal = (r: Run): string => r.prompts[0]!.split('"forget ')[1]!.split('"')[0]!;

function readOnly<T>(path: string, fn: (db: Db) => T): T {
  openDatabaseReadOnly(path);
  try {
    return fn(getDatabase());
  } finally {
    closeDatabase();
  }
}

describe("scripts/forget.ts", () => {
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
    const db = getDatabase();
    sourceNotRun = runSourceTables(db);
    // The embeddings table without its reference to conversations, so only the command's own delete removes a row.
    db.exec(
      "DROP TABLE conversation_embeddings; CREATE TABLE conversation_embeddings (conversation_id INTEGER PRIMARY KEY, embedding BLOB NOT NULL)",
    );
    // One matching row in every delete and rewrite store, the term in each listed column.
    for (const [table, p] of Object.entries(POLICY)) {
      if (p.kind !== "delete" && p.kind !== "rewrite") continue;
      const text: Record<string, unknown> = {};
      for (const c of p.columns) text[c] = said(++seq);
      if (table === "general_events") text.summary_embedding = Buffer.from([1, 2, 3]);
      seeded.set(table, seed(db, table, text));
    }
    ids.removedConversation = seeded.get("conversations")!;
    db.prepare("INSERT INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)").run(
      ids.removedConversation,
      Buffer.from([1]),
    );
    ids.protectedConversation = seed(db, "conversations", { bank: "mc-system", content: said(++seq) });
    db.prepare("INSERT INTO conversation_embeddings (conversation_id, embedding) VALUES (?, ?)").run(
      ids.protectedConversation,
      Buffer.from([2]),
    );
    ids.jsonTask = seed(db, "tasks", { metadata: JSON.stringify({ note: said(++seq), n: 1 }) });
    ids.assigneeTask = seed(db, "tasks", { assigned_to: said(++seq) });
    ids.bytesTask = seed(db, "tasks", { output: Buffer.from(said(++seq)) });
    ids.nulTask = seed(db, "tasks", { output: `a\0 ${said(++seq)}` });
    db.prepare("INSERT INTO conversations_fts (rowid, content) VALUES (?, ?)").run(STALE_FTS_ROWID, said(++seq));
    ids.skill = seed(db, "skills", { description: said(++seq) });
    for (const [p, c] of Object.entries(NOTES)) insertNote(db, p, c);
    closeDatabase();
  });

  beforeEach(() => {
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

  it("the policy map names every table that carries text, and each listed column exists", () => {
    const c = freshCase();
    const { tables, all } = readOnly(c.db, (db) => ({
      tables: textTables(db),
      all: new Map(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
          (t) => [
            t.name,
            (db.prepare(`PRAGMA table_info("${t.name}")`).all() as Col[]).map((x) => x.name),
          ],
        ),
      ),
    }));
    // A table whose source statement did not run cannot be checked by its columns, so it must be in the map by name.
    const missing = [...tables.keys(), ...sourceNotRun.filter((t) => !all.has(t))].filter((t) => !(t in POLICY));
    const badColumns: string[] = [];
    for (const [t, p] of Object.entries(POLICY)) {
      if (p.kind === "list" || !tables.has(t)) continue;
      for (const col of p.columns) if (!tables.get(t)!.includes(col)) badColumns.push(`${t}.${col}`);
      for (const col of p.kind === "rewrite" ? (p.clear ?? []) : []) {
        if (!all.get(t)!.includes(col)) badColumns.push(`${t}.${col}`);
      }
    }
    expect({ missing, badColumns, someTables: tables.size > 100 }).toEqual({
      missing: [],
      badColumns: [],
      someTables: true,
    });
  });

  it("refuses a missing, short or unsafe term, naming no value", async () => {
    const c = freshCase();
    const cases = [
      ["--db", c.db],
      ["--db", c.db, "--term", "ab "],
      ["--db", c.db, "--term", 'say"wh'],
      ["--db", c.db, "--term", "back\\slash"],
      ["--db", c.db, "--term", PLACEHOLDER],
      ["--term", "zorblax"],
      ["--db", c.db, "--term", "zorblax", "--zorblax-flag"],
    ];
    const runs = await Promise.all(cases.map((a) => run(a, c)));
    expect(
      runs.map((r, i) => ({
        code: r.code,
        lines: r.out.length + r.err.length,
        noValue: r.err.every((l) => cases[i]!.length < 4 || !l.includes(cases[i]!.at(-1)!)),
      })),
    ).toEqual(cases.map(() => ({ code: 2, lines: 1, noValue: true })));
    expect(runs.map((r) => r.err[0])).toEqual([
      "[forget] missing --term",
      "[forget] a --term value is shorter than 3 characters",
      "[forget] a --term value holds a quote, a backslash or a control character",
      "[forget] a --term value holds a quote, a backslash or a control character",
      "[forget] a --term value is part of the placeholder",
      "[forget] missing --db",
      "[forget] unknown flag",
    ]);
  });

  it("the dry run prints counts only and changes nothing", async () => {
    const c = freshCase();
    const before = { db: sha(c.db), mirror: listing(fx.mirror), places: listing(c.places) };

    // Read while the database is open, from a dependency the run calls after its counts.
    let readonlyDuringRun: boolean | null = null;
    const r = await run(["--db", c.db, ...termArgs], c, {
      backupConfigured: () => {
        readonlyDuringRun = getDatabase().readonly;
        return false;
      },
    });

    const stores = Object.entries(POLICY).filter(([, p]) => p.kind === "delete" || p.kind === "rewrite");
    expect({
      code: r.code,
      readonlyDuringRun,
      everyStore: stores.every(([t, p]) => r.out.includes(`[forget] store=${t} kind=${p.kind} rows=${t === "tasks" ? 4 : 1}`)),
      notes: r.out.includes("[forget] store=notes kind=delete notes=2 disk_only_files=1"),
      keptConversation: r.out.includes(
        `[forget] kept store=conversations rows=1 why=protected ids=${ids.protectedConversation}`,
      ),
      keptSkill: r.out.includes(`[forget] kept store=skills rows=1 why=protected ids=${ids.skill}`),
      keptAssignee: r.out.includes(`[forget] kept store=tasks rows=1 why=column_not_changed ids=${ids.assigneeTask}`),
      keptPaths: [".git/COMMIT_EDITMSG", "directives/fx-rule.md", "NorthStar/[…].md", "skills/fx/SKILL.md"].every((p) =>
        r.out.includes(`[forget] kept store=notes path=${p} why=protected`),
      ),
      keptLink: r.out.includes("[forget] kept store=notes path=fx/link.md why=link_not_followed"),
      hostedCopy: r.out.includes(
        "[forget] cannot_reach place=hosted_notes_copy reason=the hosted copy and the search copy of the notes are not" +
          " configured for this run, so deleted notes stay there in full and a restore would bring them back",
      ),
      documentStore: r.out.includes(
        "[forget] cannot_reach place=document_store_live reason=the document store's folder is not configured for this" +
          " run, so the live copies of deleted notes stay there in full",
      ),
      caseNote:
        r.out[r.out.findIndex((l) => l.startsWith("[forget] mode=dry-run ")) + 1] ===
        "[forget] note: letters outside A to Z, accented ones included, match only exactly as typed (case and accent form);" +
          " pass one --term per spelling",
      diskBlocks: r.out.includes(
        "[forget] cannot_reach place=disk_blocks reason=the disk may keep freed blocks of the database file and its" +
          " write-ahead log until they are reused",
      ),
      places: [
        "[forget] not_changed place=predictions_file matching_files=1 reason=w1",
        "[forget] not_changed place=retention_archives matching_files=1 reason=w2",
        "[forget]   file=a.jsonl.gz",
        "[forget] not_changed place=tool_results matching_files=1 reason=w3",
        "[forget] not_changed place=prompt_dumps not_set reason=w4",
      ].every((l) => r.out.includes(l)),
      backups: r.out.some((l) => l.startsWith("[forget] cannot_reach place=backups ")),
      last: r.out.at(-1),
      prompts: r.prompts.length,
      dbSame: sha(c.db) === before.db,
      mirrorSame: listing(fx.mirror) === before.mirror,
      placesSame: listing(c.places) === before.places,
      noTermText: noTermText(r),
    }).toEqual({
      code: 0,
      readonlyDuringRun: true,
      everyStore: true,
      notes: true,
      keptConversation: true,
      keptSkill: true,
      keptAssignee: true,
      keptPaths: true,
      keptLink: true,
      hostedCopy: true,
      documentStore: true,
      caseNote: true,
      diskBlocks: true,
      places: true,
      backups: true,
      last: "[forget] dry run: nothing changed; pass --apply to remove",
      prompts: 0,
      dbSame: true,
      mirrorSame: true,
      placesSame: true,
      noTermText: true,
    });
  });

  it("apply refuses without a terminal, with the service running, and on a wrong phrase", async () => {
    const c = freshCase();
    const before = { db: sha(c.db), mirror: listing(fx.mirror) };
    let calls = 0;
    const runs = [
      await run(["--db", c.db, ...termArgs, "--apply"], c, { isTerminal: () => false }),
      await run(["--db", c.db, ...termArgs, "--apply"], c, { serviceState: () => "active" }),
      await run(["--db", c.db, ...termArgs, "--apply"], c, {
        serviceState: () => (calls++ === 0 ? "inactive" : "activating"),
        readLine: async (p) => `forget ${p.split('"forget ')[1]!.split('"')[0]}`,
      }),
      await run(["--db", c.db, ...termArgs, "--apply"], c, { readLine: async () => "forget 1" }),
      // A state that cannot be read counts as not stopped.
      await run(["--db", c.db, ...termArgs, "--apply"], c, { serviceState: () => "" }),
    ];
    expect({
      errs: runs.map((r) => r.err),
      codes: runs.map((r) => r.code),
      dbSame: sha(c.db) === before.db,
      mirrorSame: listing(fx.mirror) === before.mirror,
      noTermText: runs.every(noTermText),
    }).toEqual({
      errs: [
        ["[forget] REFUSED code=NO_TERMINAL; nothing changed"],
        ["[forget] REFUSED code=SERVICE_RUNNING; nothing changed"],
        ["[forget] REFUSED code=SERVICE_RUNNING; nothing changed"],
        ["[forget] REFUSED code=NOT_CONFIRMED; nothing changed"],
        ["[forget] REFUSED code=SERVICE_STATE_UNKNOWN; nothing changed"],
      ],
      codes: [2, 2, 2, 2, 2],
      dbSame: true,
      mirrorSame: true,
      noTermText: true,
    });
  });

  it("apply removes every match it can reach, keeps the protected rows and recounts 0", async () => {
    const c = freshCase();
    const placesBefore = listing(c.places);
    const dry = await run(["--db", c.db, ...termArgs, "--apply"], c);
    const total = promptTotal(dry);

    const r = await run(["--db", c.db, ...termArgs, "--apply"], c, {
      readLine: async () => `forget ${total}`,
    });

    const after = readOnly(c.db, (db) => {
      const left: string[] = [];
      const placeholderMissing: string[] = [];
      for (const [t, p] of Object.entries(POLICY)) {
        if (p.kind !== "delete" && p.kind !== "rewrite") continue;
        const where = p.columns.map((col) => `instr(lower(CAST("${col}" AS TEXT)), '${SEEN}') > 0`).join(" OR ");
        const n = (db.prepare(`SELECT COUNT(*) AS n FROM "${t}" WHERE (${where})${p.kind === "delete" && p.keep ? ` AND NOT COALESCE((${p.keep}), 0)` : ""}`).get() as { n: number }).n;
        if (n > 0) left.push(t);
        const row = db.prepare(`SELECT * FROM "${t}" WHERE rowid = ?`).get(seeded.get(t)) as Record<string, unknown> | undefined;
        if (p.kind === "delete" ? row !== undefined : !p.columns.every((col) => String(row?.[col]).includes(PLACEHOLDER))) {
          placeholderMissing.push(t);
        }
      }
      const ftsIds = (fts: string, phrase: string): number[] =>
        (db.prepare(`SELECT rowid AS id FROM ${fts} WHERE ${fts} MATCH ? ORDER BY rowid`).all(`"${phrase}"`) as Array<{ id: number }>).map((x) => x.id);
      const meta = (db.prepare("SELECT metadata FROM tasks WHERE rowid = ?").get(ids.jsonTask) as { metadata: string }).metadata;
      const bytes = db.prepare("SELECT typeof(output) AS t, output AS v FROM tasks WHERE rowid = ?").get(ids.bytesTask) as { t: string; v: unknown };
      const nul = db.prepare("SELECT typeof(output) AS t, output AS v FROM tasks WHERE rowid = ?").get(ids.nulTask) as { t: string; v: unknown };
      return {
        bytesTask: { type: bytes.t, scrubbed: String(bytes.v).includes(PLACEHOLDER) && !String(bytes.v).includes(SEEN) },
        nulTask: {
          type: nul.t,
          scrubbed: String(nul.v).startsWith("a\0 ") && String(nul.v).includes(PLACEHOLDER) && !String(nul.v).includes(SEEN),
        },
        left,
        placeholderMissing,
        conversationsFts: ftsIds("conversations_fts", SEEN),
        jmeFts: ftsIds("jme_facts_fts", SEEN),
        notesFts: (db.prepare(`SELECT path FROM jarvis_files WHERE path != 'INDEX.md' AND rowid IN (SELECT rowid FROM jarvis_files_fts WHERE jarvis_files_fts MATCH ?) ORDER BY path`).all(`"${SEEN}"`) as Array<{ path: string }>).map((x) => x.path),
        embeddings: (db.prepare("SELECT conversation_id AS id FROM conversation_embeddings ORDER BY 1").all() as Array<{ id: number }>).map((x) => x.id),
        protectedText: (db.prepare("SELECT content FROM conversations WHERE id = ?").get(ids.protectedConversation) as { content: string } | undefined)?.content.includes(SEEN) ?? false,
        skillKept: (db.prepare("SELECT description FROM skills WHERE rowid = ?").get(ids.skill) as { description: string }).description.includes(SEEN),
        eventEmbedding: (db.prepare("SELECT summary_embedding AS e FROM general_events WHERE rowid = ?").get(seeded.get("general_events")) as { e: unknown }).e,
        metaJson: JSON.parse(meta) as { note: string; n: number },
        notes: (db.prepare("SELECT path FROM jarvis_files WHERE path != 'INDEX.md' ORDER BY path").all() as Array<{ path: string }>).map((x) => x.path),
      };
    });

    expect({
      code: r.code,
      last: r.out.at(-1),
      after: r.out.includes("[forget] mode=after terms=2 to_remove=0"),
      // The row the policy leaves is still reported by the recount.
      assigneeAfter: r.out
        .slice(r.out.indexOf("[forget] mode=after terms=2 to_remove=0"))
        .includes(`[forget] kept store=tasks rows=1 why=column_not_changed ids=${ids.assigneeTask}`),
      removedLine: r.out.some(
        (l) => l.startsWith("[forget] targeted rows=") && l.endsWith(" notes=2 disk_only_files=1 hosted_copy_rows=0"),
      ),
      ...after,
      metaNote: after.metaJson.note.includes(PLACEHOLDER) && !after.metaJson.note.includes(SEEN),
      metaJson: after.metaJson.n,
      mirror: ["fx/plain.md", "fx/disk-differs.md", "fx/loose.md", "fx/clean.md", "directives/fx-rule.md", "skills/fx/SKILL.md", "NorthStar/Zorblax Quint.md", "fx/link.md", ".git/COMMIT_EDITMSG"].map((p) => existsSync(join(fx.mirror, p))),
      hiddenKeptAfter: r.out
        .slice(r.out.indexOf("[forget] mode=after terms=2 to_remove=0"))
        .includes("[forget] kept store=notes path=.git/COMMIT_EDITMSG why=protected"),
      placesSame: listing(c.places) === placesBefore,
      noTermText: noTermText(r),
    }).toEqual({
      code: 0,
      last: "[forget] restart the service now",
      after: true,
      assigneeAfter: true,
      removedLine: true,
      bytesTask: { type: "text", scrubbed: true },
      nulTask: { type: "text", scrubbed: true },
      left: [],
      placeholderMissing: [],
      // The stale entry is gone too: the rebuild reads only rows that exist.
      conversationsFts: [ids.protectedConversation],
      jmeFts: [],
      notesFts: ["NorthStar/Zorblax Quint.md", "directives/fx-rule.md"],
      embeddings: [ids.protectedConversation],
      protectedText: true,
      skillKept: true,
      eventEmbedding: null,
      metaJson: 1,
      metaNote: true,
      notes: ["NorthStar/Zorblax Quint.md", "directives/fx-rule.md", "fx/clean.md"],
      mirror: [false, false, false, true, true, true, true, true, true],
      hiddenKeptAfter: true,
      placesSame: true,
      noTermText: true,
    });
  });

  it("a matching archived fact is listed by the dry run and deleted by the apply run", async () => {
    const c = freshCase();
    const archived = (): number[] =>
      readOnly(c.db, (db) =>
        (db.prepare("SELECT id FROM jme_facts_archive ORDER BY id").all() as Array<{ id: number }>).map((x) => x.id),
      );
    const id = seeded.get("jme_facts_archive");

    const dry = await run(["--db", c.db, ...termArgs], c);
    expect(dry.out).toContain("[forget] store=jme_facts_archive kind=delete rows=1");
    expect(archived()).toEqual([id]);

    const asked = await run(["--db", c.db, ...termArgs, "--apply"], c);
    const r = await run(["--db", c.db, ...termArgs, "--apply"], c, {
      readLine: async () => `forget ${promptTotal(asked)}`,
    });
    expect(r.code).toBe(0);
    expect(archived()).toEqual([]);
    expect(noTermText(dry) && noTermText(r)).toBe(true);
  });

  it("an archived conversation row matching in tags or in content is listed by the dry run and deleted by the apply run; a clean one stays", async () => {
    const c = freshCase();
    const archived = (): number[] =>
      readOnly(c.db, (db) =>
        (db.prepare("SELECT id FROM conversations_archive ORDER BY id").all() as Array<{ id: number }>).map((x) => x.id),
      );
    const id = seeded.get("conversations_archive");
    // Next to the template's row: the term only in tags, the term only in content, and a clean row.
    initDatabase(c.db);
    const add = (tags: string, content: string): number =>
      Number(
        getDatabase()
          .prepare(
            "INSERT INTO conversations_archive (conversation_id, bank, tags, content, trust_tier, max_age_days) VALUES (1, 'b1', ?, ?, 3, 180)",
          )
          .run(tags, content).lastInsertRowid,
      );
    const inTags = add(JSON.stringify([said(++seq)]), "a clean text");
    const inContent = add("[]", said(++seq));
    const clean = add("[]", "another clean text");
    closeDatabase();

    const dry = await run(["--db", c.db, ...termArgs], c);
    expect(dry.out).toContain("[forget] store=conversations_archive kind=delete rows=3");
    expect(archived()).toEqual([id, inTags, inContent, clean]);

    const asked = await run(["--db", c.db, ...termArgs, "--apply"], c);
    const r = await run(["--db", c.db, ...termArgs, "--apply"], c, {
      readLine: async () => `forget ${promptTotal(asked)}`,
    });
    expect(r.code).toBe(0);
    expect(archived()).toEqual([clean]);
    expect(noTermText(dry) && noTermText(r)).toBe(true);
  });

  it("apply exits 1 when the recount still finds a match", async () => {
    const c = freshCase();
    const dry = await run(["--db", c.db, ...termArgs, "--apply"], c);

    // A write during the run puts the text back in one store; the recount must see it.
    const r = await run(["--db", c.db, ...termArgs, "--apply"], c, {
      readLine: async () => `forget ${promptTotal(dry)}`,
      drainKbWrites: async () => {
        await drainKbWrites();
        getDatabase().prepare("INSERT INTO learnings (task_id, content) VALUES (?, ?)").run("fx-late", said(++seq));
      },
    });

    expect({
      code: r.code,
      after: r.out.includes("[forget] mode=after terms=2 to_remove=1"),
      left: r.out.includes("[forget] left store=learnings rows=1"),
      last: r.out.at(-1),
      noTermText: noTermText(r),
    }).toEqual({ code: 1, after: true, left: true, last: "[forget] restart the service now", noTermText: true });
  });

  // Answers each delete of one hosted-copy row (path given) with that row, or with no row for `failPath`;
  // any other request is refused. Returns the paths asked for.
  function hostedCopy(failPath: string | null): string[] {
    const asked: string[] = [];
    const marker = "/jarvis_kb_backup?path=eq.";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const at = url.indexOf(marker);
      if (init?.method !== "DELETE" || at === -1) throw new Error("no network in this file");
      const path = decodeURIComponent(url.slice(at + marker.length).split("&")[0]!);
      asked.push(path);
      return new Response(JSON.stringify(path === failPath ? [] : [{ path }]), { status: 200 });
    });
    return asked;
  }

  async function applyWithHostedCopy(failPath: string | null): Promise<{ r: Run; asked: string[] }> {
    const c = freshCase();
    const dry = await run(["--db", c.db, ...termArgs, "--apply"], c);
    const asked = hostedCopy(failPath);
    process.env.COMMIT_DB_KEY = "fx-key";
    try {
      const r = await run(["--db", c.db, ...termArgs, "--apply"], c, {
        readLine: async () => `forget ${promptTotal(dry)}`,
        backupConfigured: () => true,
      });
      return { r, asked };
    } finally {
      delete process.env.COMMIT_DB_KEY;
    }
  }

  it("apply deletes each removed note's row in the hosted copy when it is configured", async () => {
    const { r, asked } = await applyWithHostedCopy(null);
    expect({
      code: r.code,
      asked,
      removed: r.out.some((l) => l.startsWith("[forget] targeted rows=") && l.endsWith(" hosted_copy_rows=2")),
      notConfiguredLine: r.out.some((l) => l.includes("place=hosted_notes_copy")),
      failedLine: r.out.some((l) => l.includes("hosted_copy_delete_failed")),
      last: r.out.at(-1),
      noTermText: noTermText(r),
    }).toEqual({
      code: 0,
      asked: ["fx/disk-differs.md", "fx/plain.md"],
      removed: true,
      notConfiguredLine: false,
      failedLine: false,
      last: "[forget] restart the service now",
      noTermText: true,
    });
  });

  it("apply exits 1 and counts the failure when a hosted-copy delete fails", async () => {
    const { r, asked } = await applyWithHostedCopy("fx/plain.md");
    expect({
      code: r.code,
      asked,
      failed: r.out.filter((l) => l.startsWith("[forget] hosted_copy_delete_failed ")),
      removed: r.out.some((l) => l.startsWith("[forget] targeted rows=") && l.endsWith(" hosted_copy_rows=1")),
      last: r.out.at(-1),
      noTermText: noTermText(r),
    }).toEqual({
      code: 1,
      asked: ["fx/disk-differs.md", "fx/plain.md"],
      failed: [
        "[forget] hosted_copy_delete_failed path=fx/plain.md (absent, unreachable or refused;" +
          " a re-run finds the row if it is still there and matches)",
        "[forget] hosted_copy_delete_failed notes=1",
      ],
      removed: true,
      last: "[forget] restart the service now",
      noTermText: true,
    });
  });

  // The two hosted tables in memory. A delete of a path in `stuck` answers true and leaves the row;
  // of one in `failing`, false. `reads[n]`, when set, answers the n-th read of its table (from 1). The
  // reads of the table named in `narrow` (all, or only those numbered in `narrowReads`) answer without their
  // detail columns.
  type Rows<R> = R extends { rows: infer T } ? T : never;
  type SearchRow = Rows<Awaited<ReturnType<MainDeps["readSearchRows"]>>>[number];
  type BackupRow = Rows<Awaited<ReturnType<MainDeps["readBackupRows"]>>>[number];
  type Unread = { status: number } | { incomplete: true };
  const searchRow = (path: string, over: Partial<SearchRow> = {}): SearchRow => ({
    path,
    title: "a title",
    content: "a clean text",
    tags: ["k"],
    condition: null,
    ...over,
  });
  const backupRow = (path: string, over: Partial<BackupRow> = {}): BackupRow => ({
    path,
    title: "a title",
    content: "a clean text",
    tags: '["k"]',
    qualifier: "reference",
    priority: 5,
    ...over,
  });
  function hostedTables(
    search: SearchRow[],
    backup: BackupRow[],
    opts: {
      stuck?: string[];
      failing?: string[];
      reads?: { search?: Record<number, Unread>; backup?: Record<number, Unread> };
      narrow?: "search" | "backup";
      narrowReads?: number[];
    } = {},
  ) {
    const rows = { search: [...search], backup: [...backup] };
    const deleted = { search: [] as string[], backup: [] as string[] };
    const reads = { search: 0, backup: 0 };
    const remove = (t: "search" | "backup") => async (path: string) => {
      deleted[t].push(path);
      if (opts.failing?.includes(path)) return false;
      const at = rows[t].findIndex((r) => r.path === path);
      if (at !== -1 && !opts.stuck?.includes(path)) rows[t].splice(at, 1);
      return true;
    };
    const wide = (t: "search" | "backup"): boolean =>
      opts.narrow !== t || opts.narrowReads?.includes(reads[t]) === false;
    const deps: Partial<MainDeps> = {
      backupConfigured: () => true,
      readSearchRows: async () => {
        reads.search++;
        const unread = opts.reads?.search?.[reads.search];
        if (unread) return unread;
        if (wide("search")) return { rows: [...rows.search], detailColumns: true };
        const none = { related_to: undefined, section_path: undefined, parent_doc_id: undefined };
        return { rows: rows.search.map((r) => ({ ...r, ...none })), detailColumns: false };
      },
      deleteSearchRow: remove("search"),
      readBackupRows: async () => {
        reads.backup++;
        const unread = opts.reads?.backup?.[reads.backup];
        if (unread) return unread;
        if (wide("backup")) return { rows: [...rows.backup], detailColumns: true };
        const none = { condition: undefined, related_to: undefined };
        return { rows: rows.backup.map((r) => ({ ...r, ...none })), detailColumns: false };
      },
      deleteBackupRow: remove("backup"),
    };
    const left = (t: "search" | "backup"): string[] => rows[t].map((r) => r.path);
    return { deps, deleted, left };
  }

  // A term no local store holds, so only hosted rows match it.
  const FAR = "Vundrel Okspar";
  const farArgs = ["--term", FAR];
  const noFarText = (r: Run): boolean => [...r.out, ...r.err].every((l) => !l.toLowerCase().includes(FAR.toLowerCase()));

  /** An apply run that types the number the prompt asks for; that number is returned as `typed` (null: never asked). */
  async function applyTyped(c: Case, args: string[], over: Partial<MainDeps>): Promise<{ r: Run; typed: number | null }> {
    let typed: number | null = null;
    const r = await run(["--db", c.db, ...args, "--apply"], c, {
      ...over,
      readLine: async (p) => {
        const phrase = p.split('"')[1]!;
        typed = Number(phrase.split(" ")[1]);
        return phrase;
      },
    });
    return { r, typed };
  }

  it("hosted-only search rows are split by class, counted in the typed number, deleted and verified", async () => {
    const c = freshCase();
    const local = Number(promptTotal(await run(["--db", c.db, ...termArgs, "--apply"], c)));
    const h = hostedTables(
      [
        searchRow("extracted/a.md", { content: said(1) }),
        searchRow("lessons/b.md", { content: said(2) }),
        searchRow("corrections/c.md", { content: said(3) }),
        searchRow("ingest/d.md", { content: said(4) }),
        searchRow("ingest/clean.md"),
        // A removed note's own row, as a failed queued delete leaves it: not in the count, deleted all the same.
        searchRow("fx/plain.md", { content: said(5) }),
      ],
      [],
    );
    const dry = await run(["--db", c.db, ...termArgs], c, h.deps);
    const deletedByDryRun = [...h.deleted.search];
    const { r, typed } = await applyTyped(c, termArgs, h.deps);
    const plan = "[forget] store=hosted_search kind=delete rows=4 extracted=1 lessons=1 corrections=1 other=1";
    expect({
      dry: { code: dry.code, plan: dry.out.includes(plan), total: dry.out.includes(`[forget] mode=dry-run terms=2 to_remove=${local + 4}`) },
      deletedByDryRun,
      code: r.code,
      plan: r.out.includes(plan),
      typed,
      deleted: h.deleted.search,
      left: h.left("search"),
      after: r.out.includes("[forget] mode=after terms=2 to_remove=0"),
      targeted: r.out.some((l) => l.startsWith("[forget] targeted rows=") && l.endsWith(" hosted_copy_rows=2 hosted_only_rows=4")),
      troubles: r.out.filter((l) => /hosted_delete_failed|not_verified|left store=/.test(l)),
      noTermText: noTermText(dry) && noTermText(r),
    }).toEqual({
      dry: { code: 0, plan: true, total: true },
      deletedByDryRun: [],
      code: 0,
      plan: true,
      typed: local + 4,
      deleted: ["extracted/a.md", "lessons/b.md", "corrections/c.md", "ingest/d.md", "fx/plain.md"],
      left: ["ingest/clean.md"],
      after: true,
      targeted: true,
      troubles: [],
      noTermText: true,
    });
  });

  it("a search row whose delete answers true but which is still there is reported as left, exit 1", async () => {
    const path = `lessons/${FAR}.md`;
    const h = hostedTables([searchRow(path)], [], { stuck: [path] });
    const { r } = await applyTyped(freshCase(), farArgs, h.deps);
    const at = r.out.indexOf("[forget] left store=hosted_search rows=1");
    expect({
      code: r.code,
      deleted: h.deleted.search,
      left: at !== -1,
      path: r.out[at + 1],
      after: r.out.includes("[forget] mode=after terms=1 to_remove=1"),
      noFarText: noFarText(r),
    }).toEqual({
      code: 1,
      deleted: [path],
      left: true,
      path: `[forget]   path=lessons/${PLACEHOLDER}.md`,
      after: true,
      noFarText: true,
    });
  });

  it("a hosted delete that answers false is reported, exit 1, also when the row is gone at the last read", async () => {
    const path = `lessons/${FAR}.md`;
    const h = hostedTables([searchRow(path)], [], { failing: [path] });
    const { r } = await applyTyped(freshCase(), farArgs, h.deps);
    const gone = hostedTables([searchRow(path)], []);
    const late = await applyTyped(freshCase(), farArgs, {
      ...gone.deps,
      deleteSearchRow: async (p) => {
        await gone.deps.deleteSearchRow!(p);
        return false;
      },
    });
    const line = `[forget] hosted_delete_failed store=hosted_search path=lessons/${PLACEHOLDER}.md`;
    const failed = (x: Run): string[] => x.out.filter((l) => l.includes("hosted_delete_failed"));
    expect({
      code: r.code,
      failed: failed(r),
      late: { code: late.r.code, failed: failed(late.r), left: gone.left("search") },
      noFarText: noFarText(r) && noFarText(late.r),
    }).toEqual({ code: 1, failed: [line], late: { code: 1, failed: [line], left: [] }, noFarText: true });
  });

  it("a hosted table that cannot be read for the plan ends the dry run with 1 and refuses the apply run, nothing changed", async () => {
    const c = freshCase();
    const before = { db: sha(c.db), mirror: listing(fx.mirror) };
    const throwing: Partial<MainDeps> = {
      ...hostedTables([], []).deps,
      readBackupRows: async () => {
        throw new Error("no answer");
      },
    };
    const both = (reads: { search?: Record<number, Unread>; backup?: Record<number, Unread> }) => () =>
      hostedTables([searchRow("lessons/b.md", { content: said(1) })], [], { reads }).deps;
    const cases: Array<[() => Partial<MainDeps>, string]> = [
      [both({ search: { 1: { status: 503 } } }), "[forget] cannot_read place=hosted_search reason=status_503"],
      [both({ search: { 1: { incomplete: true } } }), "[forget] cannot_read place=hosted_search reason=incomplete"],
      [both({ backup: { 1: { status: 401 } } }), "[forget] cannot_read place=hosted_backup reason=status_401"],
      [both({ backup: { 1: { incomplete: true } } }), "[forget] cannot_read place=hosted_backup reason=incomplete"],
      [() => throwing, "[forget] cannot_read place=hosted_backup reason=incomplete"],
    ];
    const seen = [];
    for (const [deps, line] of cases) {
      const dry = await run(["--db", c.db, ...termArgs], c, deps());
      const { r, typed } = await applyTyped(c, termArgs, deps());
      seen.push({
        dry: dry.code,
        lines: [dry, r].every((x) => x.out.filter((l) => l.includes("cannot_read"))[0] === line),
        apply: r.code,
        err: r.err,
        typed,
        noTermText: noTermText(dry) && noTermText(r),
      });
    }
    expect(seen).toEqual(
      cases.map(() => ({
        dry: 1,
        lines: true,
        apply: 2,
        err: ["[forget] REFUSED code=HOSTED_UNREADABLE; nothing changed"],
        typed: null,
        noTermText: true,
      })),
    );
    expect({ db: sha(c.db), mirror: listing(fx.mirror) }).toEqual(before);
  });

  it("a hosted table that cannot be read after the confirmation is reported as not verified, exit 1", async () => {
    const path = "lessons/b.md";
    const go = (reads: { search?: Record<number, Unread>; backup?: Record<number, Unread> }) =>
      applyTyped(freshCase(), farArgs, hostedTables([searchRow(path, { title: FAR })], [], { reads }).deps);
    // The first read is the plan's, the second the delete's, the third the last look.
    const runs = [
      await go({ search: { 3: { status: 500 } } }),
      await go({ backup: { 3: { incomplete: true } } }),
      await go({ backup: { 2: { status: 502 } } }),
    ];
    expect(
      runs.map(({ r }) => ({ code: r.code, lines: r.out.filter((l) => l.includes("not_verified")), noFarText: noFarText(r) })),
    ).toEqual([
      { code: 1, lines: ["[forget] not_verified place=hosted_search reason=status_500"], noFarText: true },
      { code: 1, lines: ["[forget] not_verified place=hosted_backup reason=incomplete"], noFarText: true },
      { code: 1, lines: ["[forget] not_verified place=hosted_backup reason=status_502"], noFarText: true },
    ]);
  });

  const KEPT_WHY =
    "why=local_note_kept (checked again after the removal: a row whose note no longer matches is deleted)";
  // After the last read, one row of each kind kept in each table.
  const KEPT_AFTER = ["hosted_search", "hosted_backup"].flatMap((store) => [
    `[forget] kept store=${store} rows=1 why=local_note_kept`,
    `[forget] kept store=${store} rows=1 why=link_not_followed`,
  ]);

  it("the hosted rows of a clean note whose mirror file is a link stay, named as a link's, beside those of a protected note", async () => {
    const link = "fx/clean.md";
    const rule = "directives/fx-rule.md";
    const c = freshCase();
    rmSync(join(fx.mirror, link));
    symlinkSync(join("..", rule), join(fx.mirror, link));
    const h = hostedTables(
      [link, rule].map((p) => searchRow(p, { content: said(1) })),
      [link, rule].map((p) => backupRow(p, { content: said(1) })),
    );
    const { r } = await applyTyped(c, termArgs, h.deps);
    const at = r.out.findIndex((l) => l.startsWith("[forget] mode=plan "));
    const kept = (lines: string[]): string[] => lines.filter((l) => l.startsWith("[forget] kept store=hosted_"));
    expect({
      code: r.code,
      plan: kept(r.out.slice(0, at)),
      after: kept(r.out.slice(at)),
      left: [h.left("search"), h.left("backup")],
      deleted: h.deleted.search,
      noTermText: noTermText(r),
    }).toEqual({
      code: 0,
      plan: ["hosted_search", "hosted_backup"].flatMap((store) => [
        `[forget] kept store=${store} rows=1 ${KEPT_WHY}`,
        `[forget] kept store=${store} rows=1 why=link_not_followed`,
      ]),
      after: KEPT_AFTER,
      left: [
        [link, rule],
        [link, rule],
      ],
      deleted: [],
      noTermText: true,
    });
  });

  it("a hosted table read without its detail columns only at the delete or only at the last read is not verified, exit 1", async () => {
    const path = "lessons/b.md";
    const seen = [];
    for (const narrow of ["search", "backup"] as const) {
      for (const n of [2, 3]) {
        const h = hostedTables([searchRow(path, { title: FAR })], [backupRow(path, { title: FAR })], {
          narrow,
          narrowReads: [n],
        });
        const { r } = await applyTyped(freshCase(), farArgs, h.deps);
        seen.push({
          code: r.code,
          lines: r.out.filter((l) => l.includes("not_verified")),
          left: [h.left("search"), h.left("backup")],
        });
      }
    }
    const line = (t: string) => `[forget] not_verified place=hosted_${t} reason=detail_columns_unread`;
    expect(seen).toEqual(
      ["search", "search", "backup", "backup"].map((t) => ({ code: 1, lines: [line(t)], left: [[], []] })),
    );
  });

  it("a search row still there after its delete answered true is left, not removed, also when its note stays", async () => {
    const path = "fx/clean.md";
    const h = hostedTables([searchRow(path, { content: said(1) })], [], { stuck: [path] });
    const { r } = await applyTyped(freshCase(), termArgs, h.deps);
    const at = r.out.indexOf("[forget] left store=hosted_search rows=1");
    expect({
      code: r.code,
      deleted: h.deleted.search,
      left: at !== -1 && r.out[at + 1],
      removed: r.out.filter((l) => l.includes("search_row_removed_note_stays")),
    }).toEqual({ code: 1, deleted: [path], left: `[forget]   path=${path}`, removed: [] });
  });

  it("rows found only by the wider read at the delete are deleted and counted as unplanned", async () => {
    const search = [
      searchRow("lessons/a.md", { title: FAR }),
      searchRow("lessons/b.md", { parent_doc_id: FAR }),
      searchRow("lessons/c.md", { section_path: [FAR] }),
    ];
    const backup = [
      backupRow("old/a.md", { title: FAR }),
      backupRow("old/b.md", { related_to: JSON.stringify([`x/${FAR}.md`]) }),
    ];
    const seen = [];
    for (const narrow of ["search", "backup"] as const) {
      const h = hostedTables(search, backup, { narrow, narrowReads: [1] });
      const { r, typed } = await applyTyped(freshCase(), farArgs, h.deps);
      seen.push({
        code: r.code,
        typed,
        targeted: r.out.filter((l) => l.startsWith("[forget] targeted rows=")).map((l) => l.split("hosted_copy_rows=0")[1]),
        left: [h.left("search"), h.left("backup")],
        noFarText: noFarText(r),
      });
    }
    // Five rows match in all; the plan's narrowed read misses two of the search rows, or one backup row.
    // Such rows alone do not change the exit code: the later reads were whole and nothing is left.
    expect(seen).toEqual([
      { code: 0, typed: 3, targeted: [" hosted_only_rows=3 hosted_unplanned_rows=2"], left: [[], []], noFarText: true },
      { code: 0, typed: 4, targeted: [" hosted_only_rows=4 hosted_unplanned_rows=1"], left: [[], []], noFarText: true },
    ]);
  });

  it("a removed note's own search row, found only by the wider read at the delete, is deleted and not counted as unplanned", async () => {
    const path = "fx/plain.md";
    const h = hostedTables([searchRow(path, { section_path: [SEEN] })], [], { narrow: "search", narrowReads: [1] });
    const { r } = await applyTyped(freshCase(), termArgs, h.deps);
    const targeted = r.out.filter((l) => l.startsWith("[forget] targeted rows="));
    expect({
      code: r.code,
      deleted: h.deleted.search,
      left: h.left("search"),
      targeted: targeted.map((l) => l.endsWith(" hosted_copy_rows=2")),
      noTermText: noTermText(r),
    }).toEqual({ code: 0, deleted: [path], left: [], targeted: [true], noTermText: true });
  });

  it("the kept lines after the removal come from the last read: none for a table whose last read fails", async () => {
    const rule = "directives/fx-rule.md";
    const seen = [];
    for (const failing of ["search", "backup"] as const) {
      const h = hostedTables([searchRow(rule, { content: said(1) })], [backupRow(rule, { content: said(1) })], {
        reads: { [failing]: { 3: { status: 500 } } },
      });
      const { r } = await applyTyped(freshCase(), termArgs, h.deps);
      seen.push({
        code: r.code,
        kept: r.out.filter((l) => l.startsWith("[forget] kept store=hosted_")),
        notVerified: r.out.filter((l) => l.includes("not_verified")),
      });
    }
    const plan = ["hosted_search", "hosted_backup"].map((store) => `[forget] kept store=${store} rows=1 ${KEPT_WHY}`);
    const after = (store: string) => `[forget] kept store=${store} rows=1 why=local_note_kept`;
    const line = (store: string) => `[forget] not_verified place=${store} reason=status_500`;
    expect(seen).toEqual([
      { code: 1, kept: [...plan, after("hosted_backup")], notVerified: [line("hosted_search")] },
      { code: 1, kept: [...plan, after("hosted_search")], notVerified: [line("hosted_backup")] },
    ]);
  });

  it("the hosted rows of a protected matching note that is also a link are named as a link's only", async () => {
    const rule = "directives/fx-rule.md";
    const c = freshCase();
    rmSync(join(fx.mirror, rule));
    symlinkSync(join("..", "fx", "clean.md"), join(fx.mirror, rule));
    const h = hostedTables([searchRow(rule, { content: said(1) })], [backupRow(rule, { content: said(1) })]);
    const { r } = await applyTyped(c, termArgs, h.deps);
    const lines = ["hosted_search", "hosted_backup"].map(
      (store) => `[forget] kept store=${store} rows=1 why=link_not_followed`,
    );
    expect({
      code: r.code,
      // Once in the plan, once after the removal.
      kept: r.out.filter((l) => l.startsWith("[forget] kept store=hosted_")),
      left: [h.left("search"), h.left("backup")],
    }).toEqual({ code: 0, kept: [...lines, ...lines], left: [[rule], [rule]] });
  });

  it("the hosted rows of a matching note that stays are reported and never passed to a delete", async () => {
    const kept = ["directives/fx-rule.md", "fx/link.md"];
    const h = hostedTables(
      kept.map((p) => searchRow(p, { content: said(1) })),
      kept.map((p) => backupRow(p, { content: said(1) })),
    );
    const { r } = await applyTyped(freshCase(), termArgs, h.deps);
    expect({
      code: r.code,
      lines: r.out.filter((l) => l.startsWith("[forget] kept store=hosted_")),
      counted: r.out.some((l) => l.startsWith("[forget] store=hosted_") || l.includes("hosted_only_rows")),
      // The two backup deletes are today's, one for each removed note.
      deleted: h.deleted,
      left: [h.left("search"), h.left("backup")],
      noTermText: noTermText(r),
    }).toEqual({
      code: 0,
      lines: [
        // The second path is a link on the disk mirror.
        `[forget] kept store=hosted_search rows=1 ${KEPT_WHY}`,
        "[forget] kept store=hosted_search rows=1 why=link_not_followed",
        `[forget] kept store=hosted_backup rows=1 ${KEPT_WHY}`,
        "[forget] kept store=hosted_backup rows=1 why=link_not_followed",
        ...KEPT_AFTER,
      ],
      counted: false,
      deleted: { search: [], backup: ["fx/disk-differs.md", "fx/plain.md"] },
      left: [kept, kept],
      noTermText: true,
    });
  });

  it("a stale hosted copy of a note whose local text does not match is deleted; the note stays", async () => {
    const c = freshCase();
    const path = "fx/clean.md";
    const h = hostedTables(
      // The second row has no note here, so it is not in the count of notes that lost their search row.
      [searchRow(path, { content: said(1) }), searchRow("ingest/x.md", { content: said(2) })],
      [backupRow(path, { content: said(1) })],
    );
    const { r } = await applyTyped(c, termArgs, h.deps);
    const note = readOnly(c.db, (db) => db.prepare("SELECT content FROM jarvis_files WHERE path = ?").get(path));
    const at = r.out.findIndex((l) => l.includes("search_row_removed_note_stays"));
    expect({
      code: r.code,
      left: [h.left("search"), h.left("backup")],
      note,
      noteStays: r.out.slice(at, at + 2),
      noTermText: noTermText(r),
    }).toEqual({
      code: 0,
      left: [[], []],
      note: { content: NOTES[path] },
      noteStays: ["[forget] search_row_removed_note_stays rows=1", `[forget]   path=${path}`],
      noTermText: true,
    });
  });

  it("the hosted rows of an index note that the removal rewrites are deleted as stale copies", async () => {
    const c = freshCase();
    const far = `fx/${FAR}.md`;
    initDatabase(c.db);
    getDatabase().prepare("DELETE FROM jarvis_files WHERE path = 'INDEX.md'").run();
    insertNote(getDatabase(), far, "a note");
    insertNote(getDatabase(), "INDEX.md", `- ${far}`);
    closeDatabase();
    const h = hostedTables(
      ["INDEX.md", far].map((p) => searchRow(p, { content: FAR })),
      ["INDEX.md", far].map((p) => backupRow(p, { content: FAR })),
    );
    const { r, typed } = await applyTyped(c, farArgs, h.deps);
    const index = readOnly(c.db, (db) =>
      db.prepare("SELECT content FROM jarvis_files WHERE path = 'INDEX.md'").get(),
    ) as { content: string };
    expect({
      code: r.code,
      typed,
      kept: r.out.filter((l) => l.startsWith("[forget] kept store=hosted_")),
      indexNamesIt: index.content.includes(FAR),
      left: [h.left("search"), h.left("backup")],
      targeted: r.out.some(
        (l) => l.startsWith("[forget] targeted rows=") && l.endsWith(" hosted_copy_rows=1 hosted_stale_rows=2"),
      ),
      noFarText: noFarText(r),
    }).toEqual({
      code: 0,
      typed: 1,
      kept: [`[forget] kept store=hosted_search rows=1 ${KEPT_WHY}`, `[forget] kept store=hosted_backup rows=1 ${KEPT_WHY}`],
      indexNamesIt: false,
      left: [[], []],
      targeted: true,
      noFarText: true,
    });
  });

  it("a removed note that is also a link on the disk mirror never counts as staying", async () => {
    const path = "fx/plain.md";
    const c = freshCase();
    rmSync(join(fx.mirror, path));
    symlinkSync("clean.md", join(fx.mirror, path));
    const h = hostedTables([searchRow(path, { content: said(1) })], [backupRow(path, { content: said(1) })]);
    const { r } = await applyTyped(c, termArgs, h.deps);
    expect({
      code: r.code,
      kept: r.out.filter((l) => l.startsWith("[forget] kept store=hosted_")),
      deleted: h.deleted.search,
      left: [h.left("search"), h.left("backup")],
      noTermText: noTermText(r),
    }).toEqual({ code: 0, kept: [], deleted: [path], left: [[], []], noTermText: true });
  });

  it("a removed note's matching backup row is held once in the typed number and in the recount", async () => {
    const path = "fx/plain.md";
    const c = freshCase();
    const local = Number(promptTotal(await run(["--db", c.db, ...termArgs, "--apply"], c)));
    const go = async (stuck: string[]) => {
      const h = hostedTables([], [backupRow(path, { content: said(1) })], { stuck });
      const { r, typed } = await applyTyped(freshCase(), termArgs, h.deps);
      return { code: r.code, typed, after: r.out.filter((l) => l.startsWith("[forget] mode=after")) };
    };
    expect([await go([]), await go([path])]).toEqual([
      { code: 0, typed: local, after: ["[forget] mode=after terms=2 to_remove=0"] },
      { code: 1, typed: local, after: ["[forget] mode=after terms=2 to_remove=1"] },
    ]);
  });

  it("a hosted delete that throws is reported and the run goes on, exit 1", async () => {
    const paths = [`lessons/${FAR}.md`, `lessons/z-${FAR}.md`];
    const h = hostedTables(paths.map((p) => searchRow(p)), []);
    const { r } = await applyTyped(freshCase(), farArgs, {
      ...h.deps,
      deleteSearchRow: async (p) => {
        if (p === paths[0]) throw new Error("no answer");
        return h.deps.deleteSearchRow!(p);
      },
    });
    expect({
      code: r.code,
      failed: r.out.filter((l) => l.includes("hosted_delete_failed")),
      left: h.left("search"),
      last: r.out.at(-1),
      err: r.err,
      noFarText: noFarText(r),
    }).toEqual({
      code: 1,
      failed: [`[forget] hosted_delete_failed store=hosted_search path=lessons/${PLACEHOLDER}.md`],
      left: [paths[0]],
      last: "[forget] restart the service now",
      err: [],
      noFarText: true,
    });
  });

  it("a hosted table read without its detail columns is not verified: exit 1 on both runs, the deletes done", async () => {
    const path = "lessons/b.md";
    const seen = [];
    for (const narrow of ["search", "backup"] as const) {
      const c = freshCase();
      const h = hostedTables([searchRow(path, { title: FAR })], [backupRow(path, { title: FAR })], { narrow });
      const dry = await run(["--db", c.db, ...farArgs], c, h.deps);
      const { r, typed } = await applyTyped(c, farArgs, h.deps);
      // Nothing matches any more, and the table is still read in part.
      const again = await applyTyped(c, farArgs, h.deps);
      const line = `[forget] not_verified place=hosted_${narrow} reason=detail_columns_unread`;
      seen.push({
        codes: [dry.code, r.code, again.r.code],
        typed: [typed, again.typed],
        lines: [dry, r, again.r].map((x) => x.out.filter((l) => l.includes("not_verified")).every((l) => l === line)),
        counts: [dry, r, again.r].map((x) => x.out.filter((l) => l === line).length),
        left: [h.left("search"), h.left("backup")],
        err: [...dry.err, ...r.err, ...again.r.err],
      });
    }
    const same = {
      codes: [1, 1, 1],
      typed: [2, null],
      lines: [true, true, true],
      // The apply run says it in the plan and again after the removal.
      counts: [1, 2, 1],
      left: [[], []],
      err: [],
    };
    expect(seen).toEqual([same, same]);
  });

  it("a hosted match only in the path, the title or any other text column read is found", async () => {
    const low = FAR.toLowerCase();
    const h = hostedTables(
      [
        searchRow(`ingest/${low}.md`),
        searchRow("ingest/title.md", { title: low }),
        searchRow("ingest/tag.md", { tags: ["k", low] }),
        searchRow("ingest/condition.md", { condition: low }),
        searchRow("ingest/related.md", { related_to: [`x/${low}.md`] }),
        searchRow("ingest/section.md", { section_path: ["a heading", low] }),
        searchRow("ingest/parent.md", { parent_doc_id: low }),
        searchRow("ingest/clean.md", { title: null, content: null, tags: null }),
      ],
      [
        backupRow(`old/${low}.md`),
        backupRow("old/title.md", { title: low }),
        backupRow("old/tag.md", { tags: JSON.stringify(["k", low]) }),
        backupRow("old/condition.md", { condition: low }),
        backupRow("old/related.md", { related_to: JSON.stringify([`x/${low}.md`]) }),
        backupRow("old/clean.md"),
      ],
    );
    const { r, typed } = await applyTyped(freshCase(), farArgs, h.deps);
    expect({
      code: r.code,
      typed,
      search: r.out.includes("[forget] store=hosted_search kind=delete rows=7 extracted=0 lessons=0 corrections=0 other=7"),
      backup: r.out.includes("[forget] store=hosted_backup kind=delete rows=5"),
      left: [h.left("search"), h.left("backup")],
      noFarText: noFarText(r),
    }).toEqual({
      code: 0,
      typed: 12,
      search: true,
      backup: true,
      left: [["ingest/clean.md"], ["old/clean.md"]],
      noFarText: true,
    });
  });

  it("with nothing local to remove, one hosted-only row is still asked about and deleted", async () => {
    const c = freshCase();
    const h = hostedTables([searchRow("extracted/a.md", { content: FAR })], []);
    const { r, typed } = await applyTyped(c, farArgs, h.deps);
    // The same term with the row gone: nothing to ask.
    const again = await applyTyped(c, farArgs, h.deps);
    expect({
      code: r.code,
      typed,
      left: h.left("search"),
      again: { code: again.r.code, typed: again.typed, last: again.r.out.at(-1) },
      noFarText: noFarText(r) && noFarText(again.r),
    }).toEqual({
      code: 0,
      typed: 1,
      left: [],
      again: { code: 0, typed: null, last: "[forget] nothing to remove" },
      noFarText: true,
    });
  });

  it("a backup row with no local note is deleted; when it survives, exit 1", async () => {
    const path = "old/gone.md";
    const go = async (stuck: string[]) => {
      const h = hostedTables([], [backupRow(path, { content: FAR })], { stuck });
      const { r, typed } = await applyTyped(freshCase(), farArgs, h.deps);
      return {
        code: r.code,
        typed,
        plan: r.out.includes("[forget] store=hosted_backup kind=delete rows=1"),
        deleted: h.deleted,
        leftLine: r.out.includes("[forget] left store=hosted_backup rows=1"),
        noFarText: noFarText(r),
      };
    };
    const same = { typed: 1, plan: true, deleted: { search: [], backup: [path] }, noFarText: true };
    expect([await go([]), await go([path])]).toEqual([
      { ...same, code: 0, leftLine: false },
      { ...same, code: 1, leftLine: true },
    ]);
  });

  /** A fresh case with one more row in `table`; returns the case and the row id. */
  function caseWithRow(table: string, values: Record<string, unknown>): { c: Case; id: number } {
    const c = freshCase();
    initDatabase(c.db);
    try {
      return { c, id: seed(getDatabase(), table, values) };
    } finally {
      closeDatabase();
    }
  }

  it("apply changes nothing when a rewrite would break a JSON value or meets bytes that are not UTF-8", async () => {
    // The term spans a JSON separator, so the placeholder would break the value.
    const json = caseWithRow("tasks", { metadata: '{"fx":true,"n":1}' });
    const jsonArgs = ["--db", json.c.db, "--term", "true,", "--apply"];
    const jsonDry = await run(jsonArgs, json.c);
    const jsonRun = await run(jsonArgs, json.c, { readLine: async () => `forget ${promptTotal(jsonDry)}` });
    const jsonAfter = readOnly(json.c.db, (db) => (db.prepare("SELECT metadata FROM tasks WHERE rowid = ?").get(json.id) as { metadata: string }).metadata);

    const bytes = caseWithRow("tasks", { output: Buffer.concat([Buffer.from(said(++seq)), Buffer.from([0xff])]) });
    const mirrorBefore = listing(fx.mirror);
    const bytesDry = await run(["--db", bytes.c.db, ...termArgs, "--apply"], bytes.c);
    const bytesRun = await run(["--db", bytes.c.db, ...termArgs, "--apply"], bytes.c, {
      readLine: async () => `forget ${promptTotal(bytesDry)}`,
    });
    const learningLeft = readOnly(bytes.c.db, (db) =>
      (db.prepare("SELECT content FROM learnings WHERE rowid = ?").get(seeded.get("learnings")) as { content: string }).content.includes(SEEN),
    );

    expect({
      json: { code: jsonRun.code, err: jsonRun.err, value: jsonAfter },
      bytes: { code: bytesRun.code, err: bytesRun.err, learningLeft, mirrorSame: listing(fx.mirror) === mirrorBefore },
    }).toEqual({
      json: {
        code: 2,
        err: [`[forget] REFUSED code=JSON_WOULD_BREAK table=tasks row=${json.id}; nothing changed`],
        value: '{"fx":true,"n":1}',
      },
      bytes: {
        code: 2,
        err: [`[forget] REFUSED code=BYTES_NOT_UTF8 table=tasks row=${bytes.id}; nothing changed`],
        learningLeft: true,
        mirrorSame: true,
      },
    });
  });

  it("apply reports a part-done run when a step after the table change fails", async () => {
    const c = freshCase();
    const dry = await run(["--db", c.db, ...termArgs, "--apply"], c);
    const r = await run(["--db", c.db, ...termArgs, "--apply"], c, {
      readLine: async () => `forget ${promptTotal(dry)}`,
      drainKbWrites: async () => {
        throw Object.assign(new Error("drain failed"), { code: "FX_DRAIN" });
      },
    });
    expect({ code: r.code, err: r.err, noTermText: noTermText(r) }).toEqual({
      code: 1,
      err: [
        "[forget] ERROR code=FX_DRAIN; the tables were changed; notes, the hosted copy and the clean-up may be part done:" +
          " run the same command again",
      ],
      noTermText: true,
    });
  });

  it("a project matching only in its credentials is listed as kept", async () => {
    const { c, id } = caseWithRow("projects", { credentials: said(++seq) });
    const r = await run(["--db", c.db, ...termArgs], c);
    expect(r.out.filter((l) => l.startsWith("[forget] kept store=projects "))).toEqual([
      `[forget] kept store=projects rows=1 why=credentials_or_slug ids=${id}`,
    ]);
  });

  it("scrub replaces the longer of two overlapping terms whole", () => {
    expect(scrub("x vexmora vexmoraplin y", ["vexmora", "vexmoraplin"])).toBe(`x ${PLACEHOLDER} ${PLACEHOLDER} y`);
  });

  it("the dry run ends normally when the settings cannot load, naming the prompt-dump place as not established", async () => {
    const c = freshCase();
    const r = await run(["--db", c.db, ...termArgs], c, {
      places: () => [
        promptDumpPlace(() => {
          throw new Error("settings did not load");
        }),
        promptDumpPlace(() => ({ promptDumpDir: "" })),
      ],
    });
    expect({ code: r.code, err: r.err, places: r.out.filter((l) => l.includes("place=prompt_dumps")), last: r.out.at(-1) }).toEqual({
      code: 0,
      err: [],
      places: [
        "[forget] not_changed place=prompt_dumps not established (configuration not loaded) reason=assembled prompts written while prompt dumps are switched on",
        "[forget] not_changed place=prompt_dumps not_set reason=assembled prompts written while prompt dumps are switched on",
      ],
      last: "[forget] dry run: nothing changed; pass --apply to remove",
    });
  });

  it("a mined case whose only match is its source task id is listed as kept and never removed, on the dry run or on apply", async () => {
    const c = freshCase();
    initDatabase(c.db);
    let pointed: number;
    let other: number;
    try {
      const row = { input: "plain input", expected: "plain", mined_from: "scope_miss" };
      pointed = seed(getDatabase(), "mined_test_cases", { ...row, case_id: "fx-pointed", source_task_id: "task-zz-qvx1" });
      other = seed(getDatabase(), "mined_test_cases", { ...row, case_id: "fx-other", source_task_id: "task-zz-qvx2" });
    } finally {
      closeDatabase();
    }
    const args = ["--db", c.db, "--term", "task-zz-qvx1"];
    const before = sha(c.db);
    const dry = await run(args, c);
    let asked = 0;
    const r = await run([...args, "--apply"], c, {
      readLine: async () => {
        asked++;
        return "forget 1";
      },
    });
    const dbSame = sha(c.db) === before;
    const left = readOnly(c.db, (db) =>
      (db.prepare("SELECT rowid AS id FROM mined_test_cases WHERE rowid IN (?, ?) ORDER BY rowid").all(pointed, other) as Array<{ id: number }>).map(
        (x) => x.id,
      ),
    );
    const kept = `[forget] kept store=mined_test_cases rows=1 why=column_not_changed ids=${pointed}`;
    // A row whose input holds a term is still deleted: the apply test above seeds one in every delete store.
    expect({
      dry: {
        code: dry.code,
        store: dry.out.filter((l) => l.startsWith("[forget] store=mined_test_cases ")),
        total: dry.out.includes("[forget] mode=dry-run terms=1 to_remove=0"),
        kept: dry.out.includes(kept),
      },
      apply: {
        code: r.code,
        prompts: asked,
        total: r.out.includes("[forget] mode=plan terms=1 to_remove=0"),
        kept: r.out.includes(kept),
        last: r.out.at(-1),
      },
      dbSame,
      left,
    }).toEqual({
      dry: { code: 0, store: [], total: true, kept: true },
      apply: { code: 0, prompts: 0, total: true, kept: true, last: "[forget] nothing to remove" },
      dbSame: true,
      left: [pointed, other],
    });
  });

  it("the per-case place reports only regular percase-*.json files in its one folder, never changing them", async () => {
    caseNo++;
    const dir = join(fx.root, `eval-gate-${caseNo}`);
    mkdirSync(join(dir, "percase-sub.json"), { recursive: true });
    const hit = join(dir, "percase-20261217T000000.json");
    writeFileSync(hit, `{"case":"fx-1","score":1,"x":"${SEEN}"}\n`);
    writeFileSync(join(dir, "percase-20261216T000000.json"), `{"case":"fx-2","score":0}\n`);
    // Named like the local key and the streak record: holding the term, never opened.
    writeFileSync(join(dir, "definition-key"), `${SEEN}\n`);
    writeFileSync(join(dir, "streaks.json"), `{"x":"${SEEN}"}\n`);
    // Below the folder, and a link named like a per-case file: neither is read.
    writeFileSync(join(dir, "percase-sub.json", "percase-1.json"), `{"x":"${SEEN}"}\n`);
    const target = join(fx.root, `link-target-${caseNo}.json`);
    writeFileSync(target, `{"x":"${SEEN}"}\n`);
    symlinkSync(target, join(dir, "percase-zz.json"));
    // The real definition with only its folder moved to the temp one.
    const place = (path: string) => () => [{ ...PERCASE_PLACE, path }];
    const reason = `reason=${PERCASE_PLACE.why}`;
    const c = freshCase();
    const hitBefore = sha(hit);
    const dirBefore = listing(dir);

    const r = await run(["--db", c.db, ...termArgs], c, { places: place(dir) });
    const missing = await run(["--db", c.db, ...termArgs], c, { places: place(join(fx.root, `no-such-${caseNo}`)) });

    expect({
      code: r.code,
      err: r.err,
      lines: r.out.filter((l) => l.includes("place=eval_gate_percase") || l.startsWith("[forget]   file=")),
      hitSame: sha(hit) === hitBefore,
      dirSame: listing(dir) === dirBefore,
      missing: { code: missing.code, err: missing.err, lines: missing.out.filter((l) => l.includes("eval_gate_percase")) },
    }).toEqual({
      code: 0,
      err: [],
      lines: [
        `[forget] not_changed place=eval_gate_percase matching_files=1 ${reason}`,
        "[forget]   file=percase-20261217T000000.json",
      ],
      hitSame: true,
      dirSame: true,
      missing: { code: 0, err: [], lines: [`[forget] not_changed place=eval_gate_percase not_present ${reason}`] },
    });
  });

  it("the script carries the operator gate and never asks for a terminal through the gate", () => {
    const src = readFileSync(join(REPO, "scripts", "forget.ts"), "utf8");
    expect({
      gate: src.includes('requireOperatorContext("forget", { tty: false })'),
      ttyTrue: src.includes("tty: true"),
      secureDelete: src.includes('db.pragma("secure_delete = ON");'),
    }).toEqual({ gate: true, ttyTrue: false, secureDelete: true });
  });
});
