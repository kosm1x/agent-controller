/**
 * Restore notes from the remote notes backup into a local database file.
 *
 * Dry run (default): opens the database read-only, reads the whole backup and
 * prints one line of counts; no note is written and the database file is
 * unchanged (the database engine may leave its two side files beside it).
 * With `--apply`, and only while the service is stopped: the same plan, a copy
 * of the database into the project's backups folder, a typed confirmation, a
 * second check that the service is stopped, then a write of every note the
 * backup would create or change (never one that is the same), and the counts
 * again. Nothing is ever deleted. The index note is not taken from the backup;
 * it is regenerated after the writes.
 *
 * The command's own lines carry only counts, fixed words and the copy's file
 * name; during a real run the store's modules may print their own warnings.
 *
 * Usage (operator, from the repository root, with the service's environment file):
 *   npx --no-install tsx --env-file=<service environment file> scripts/kb-restore.ts --db <database file>
 *   npx --no-install tsx --env-file=<service environment file> scripts/kb-restore.ts --db <database file> --apply
 *
 * Exit codes: 0 done, 1 a write failed or the after-check still finds a note to
 * write or a row it cannot read, 2 refused.
 */

// Installs the mailbox-password store rule in this process, so each written title and content is withheld as on every note write.
import "../src/lib/v8-4/mailbox-passwords.js";
import { spawnSync } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  openDatabaseReadOnly,
} from "../src/db/index.js";
import { getFile, listFilePaths } from "../src/db/jarvis-fs.js";
import {
  readBackupRows,
  restoreAction,
  writeBackupRow,
  type BackupRow,
  type RestoreAction,
} from "../src/db/kb-backup.js";
import { drainKbWrites } from "../src/db/kb-write-drain.js";
import { requireOperatorContext } from "../src/lib/operator-gate.js";
import { isMainModule as isEntryModule } from "../src/lib/is-main-module.js";

const TAG = "[kb-restore]";
const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const FLAG_NAME_RE = /^--[a-z][a-z-]*$/;
// The path of the generated index note, the same one the store's index module writes.
const INDEX_NOTE_PATH = "INDEX.md";

export type Args = { db: string; apply: boolean };

/** An error names a flag or a position, never a value. */
export function parseArgs(argv: string[]): Args | { error: string } {
  let db: string | undefined;
  let apply = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--apply") {
      if (apply) return { error: "repeated --apply" };
      apply = true;
    } else if (a === "--db") {
      const v = argv[i + 1];
      if (v === undefined || v === "" || v.startsWith("--")) {
        return { error: "missing value for --db" };
      }
      if (db !== undefined) return { error: "repeated --db" };
      db = v;
      i++;
    } else {
      const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
      return {
        error: FLAG_NAME_RE.test(name)
          ? `unexpected argument: ${name}`
          : `unexpected argument at position ${i + 1}`,
      };
    }
  }
  if (db === undefined) return { error: "missing --db" };
  return { db, apply };
}

export type Counts = {
  backup_rows: number;
  would_create: number;
  would_change: number;
  would_leave: number;
  local_not_in_backup: number;
  rows_without_details: number;
  unreadable: number;
};

export type Plan = {
  counts: Counts;
  writes: Array<{ row: BackupRow; action: Exclude<RestoreAction, "same"> }>;
};

/** Compares every backup row with the open database; reads only. */
export function planRestore(rows: BackupRow[]): Plan {
  const counts: Counts = {
    backup_rows: rows.length,
    would_create: 0,
    would_change: 0,
    would_leave: 0,
    local_not_in_backup: 0,
    rows_without_details: 0,
    unreadable: 0,
  };
  const writes: Plan["writes"] = [];
  const inBackup = new Set<string>();
  for (const row of rows) {
    inBackup.add(row.path);
    if (row.related_to == null) counts.rows_without_details++;
    if (row.path === INDEX_NOTE_PATH) {
      // The drain regenerates the index note after the writes.
      counts.would_leave++;
      continue;
    }
    let action: RestoreAction;
    try {
      if (row.path === "") throw new Error("empty path");
      action = restoreAction(row, getFile(row.path));
    } catch {
      // A row the write could not take is counted, and nothing about it is printed.
      counts.unreadable++;
      continue;
    }
    if (action === "create") counts.would_create++;
    else if (action === "change") counts.would_change++;
    else counts.would_leave++;
    if (action !== "same") writes.push({ row, action });
  }
  counts.local_not_in_backup = listFilePaths().filter(
    (p) => p !== INDEX_NOTE_PATH && !inBackup.has(p),
  ).length;
  return { counts, writes };
}

export function countLine(mode: string, detailColumns: boolean, c: Counts): string {
  return (
    `${TAG} mode=${mode} detail_columns=${detailColumns ? "yes" : "no"}` +
    ` backup_rows=${c.backup_rows} would_create=${c.would_create}` +
    ` would_change=${c.would_change} would_leave=${c.would_leave}` +
    ` local_not_in_backup=${c.local_not_in_backup}` +
    ` rows_without_details=${c.rows_without_details} unreadable=${c.unreadable}`
  );
}

/** A fixed upper-case code from an error, or a fixed word; never the message. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "UNEXPECTED";
}

/** The copy's file name for a run started at `now`. */
export function copyName(now: Date): string {
  return `pre-kb-restore-${now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.db`;
}

export type MainDeps = {
  requireOperatorContext: (tag: string, opts: { tty: boolean }) => void;
  /** Why the code this process runs may differ from the deployed build; null when it does not. */
  buildRefusal: () => Promise<string | null>;
  /** The service's state word. */
  serviceState: () => string;
  isTerminal: () => boolean;
  readLine: (prompt: string) => Promise<string>;
  drainKbWrites: () => Promise<void>;
  backupsDir: string;
  now: () => Date;
  out: (line: string) => void;
  err: (line: string) => void;
};

/** The dependencies an operator run uses. */
export function realDeps(): MainDeps {
  return {
    requireOperatorContext,
    buildRefusal: async () => {
      const prune = await import("./prune-mailbox-passwords-outside.js");
      return prune.buildRefusal(CODE_ROOT, CODE_ROOT);
    },
    serviceState: () => {
      const r = spawnSync("systemctl", ["is-active", "mission-control"], {
        encoding: "utf8",
        env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" },
        timeout: 10_000,
      });
      return typeof r.stdout === "string" ? r.stdout.trim() : "";
    },
    isTerminal: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    readLine: async (prompt) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await new Promise<string>((done) => rl.question(prompt, done));
      } finally {
        rl.close();
      }
    },
    drainKbWrites: () => drainKbWrites(),
    backupsDir: join(CODE_ROOT, "backups"),
    now: () => new Date(),
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
  };
}

class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** Passes only on exactly `inactive` or `failed`; refuses on any other state or a throw. */
function requireServiceStopped(m: MainDeps): void {
  let state: string;
  try {
    state = m.serviceState();
  } catch {
    state = "";
  }
  if (state !== "inactive" && state !== "failed") {
    throw new Refusal(
      ["active", "activating", "deactivating", "reloading", "refreshing"].includes(state)
        ? "SERVICE_RUNNING"
        : "SERVICE_STATE_UNKNOWN",
    );
  }
}

/** Operator entry: the gate runs before anything else. Resolves to the exit code. */
export async function main(
  argv: string[] = process.argv.slice(2),
  m: MainDeps = realDeps(),
): Promise<number> {
  m.requireOperatorContext("kb-restore", { tty: false });
  const args = parseArgs(argv);
  if ("error" in args) {
    m.err(`${TAG} ${args.error}`);
    return 2;
  }
  let dbOpen = false;
  // Set once the copy's file exists: its name, and whether the copy finished.
  let copy: { name: string; complete: boolean } | null = null;
  try {
    let why: string | null;
    try {
      why = await m.buildRefusal();
    } catch {
      why = "BUILD_CHECK_UNREADABLE";
    }
    if (why) throw new Refusal(why);
    if (args.apply) {
      if (!m.isTerminal()) throw new Refusal("NO_TERMINAL");
      requireServiceStopped(m);
    }
    try {
      openDatabaseReadOnly(args.db);
    } catch (err) {
      const code = errorCode(err);
      throw new Refusal(
        code === "SCHEMA_MISMATCH" || code === "DB_ALREADY_OPEN" ? code : "DB_UNREADABLE",
      );
    }
    dbOpen = true;
    let read: Awaited<ReturnType<typeof readBackupRows>>;
    try {
      read = await readBackupRows();
    } catch {
      throw new Refusal("LISTING_UNREACHABLE");
    }
    if (read === null) throw new Refusal("NO_BACKUP_KEY");
    if ("status" in read) throw new Refusal(`LISTING_HTTP_${read.status}`);
    if ("incomplete" in read) throw new Refusal("LISTING_INCOMPLETE");
    const plan = planRestore(read.rows);
    m.out(countLine(args.apply ? "plan" : "dry-run", read.detailColumns, plan.counts));
    if (!args.apply) {
      m.out(`${TAG} dry run: nothing written; pass --apply to write`);
      return 0;
    }
    const n = plan.writes.length;
    if (n === 0) {
      m.out(`${TAG} nothing to write`);
      return 0;
    }

    const name = copyName(m.now());
    const copyPath = join(m.backupsDir, name);
    try {
      // Creates the copy's file with mode 600; refuses when the name exists.
      closeSync(openSync(copyPath, "wx", 0o600));
    } catch (err) {
      throw new Refusal(`COPY_${errorCode(err)}`);
    }
    copy = { name, complete: false };
    try {
      await getDatabase().backup(copyPath);
    } catch (err) {
      throw new Refusal(`COPY_FAILED_${errorCode(err)}`);
    }
    copy.complete = true;
    m.out(`${TAG} copy=taken file=${name}`);
    m.out(
      `${TAG} each written note is also sent again to the search copy and the companion copy, one call each per note`,
    );
    const answer = (await m.readLine(`${TAG} type "restore ${n}" to write ${n} notes: `)).trim();
    if (answer !== `restore ${n}`) throw new Refusal("NOT_CONFIRMED");
    requireServiceStopped(m);

    closeDatabase();
    dbOpen = false;
    initDatabase(args.db);
    dbOpen = true;
    let created = 0;
    let changed = 0;
    let errors = 0;
    for (const { row, action } of plan.writes) {
      try {
        writeBackupRow(row);
        if (action === "create") created++;
        else changed++;
      } catch {
        // Counted only; nothing about the row is printed.
        errors++;
      }
    }
    if (created + changed > 0) await m.drainKbWrites();
    const after = planRestore(read.rows);
    m.out(countLine("after", read.detailColumns, after.counts));
    m.out(`${TAG} created=${created} changed=${changed} errors=${errors}`);
    return errors === 0 && after.writes.length === 0 && after.counts.unreadable === 0 ? 0 : 1;
  } catch (err) {
    if (err instanceof Refusal) {
      m.err(
        copy === null
          ? `${TAG} REFUSED code=${err.code}; nothing written`
          : copy.complete
            ? `${TAG} REFUSED code=${err.code}; no note written; the database copy stays: file=${copy.name}`
            : `${TAG} REFUSED code=${err.code}; no note written; an incomplete copy file stays: file=${copy.name}`,
      );
      return 2;
    }
    m.err(`${TAG} ERROR code=${errorCode(err)}${copy === null ? "" : copy.complete ? `; the database copy stays: file=${copy.name}` : `; an incomplete copy file stays: file=${copy.name}`}`);
    return 1;
  } finally {
    if (dbOpen) closeDatabase();
  }
}

/** True only when this file is the process entry point (never when a test imports it). */
export function isMainModule(): boolean {
  return isEntryModule(import.meta.url);
}

if (isMainModule()) process.exitCode = await main();
