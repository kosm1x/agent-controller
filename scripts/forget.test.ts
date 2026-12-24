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
          " a re-run does not retry it, delete it in the hosted copy by hand)",
        "[forget] hosted_copy_delete_failed notes=1",
      ],
      removed: true,
      last: "[forget] restart the service now",
      noTermText: true,
    });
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
