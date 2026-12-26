/**
 * The operator's forget command: removes one or more terms from every store
 * this process can reach. Nothing in the service calls this file; the operator
 * runs it from a terminal.
 *
 * A term matches as a plain substring, with the letters A to Z matched in either
 * case and every other character only as typed; no pattern is built from it. Each table
 * of the database follows the policy map below: delete the matching row,
 * rewrite each match inside the listed columns to a fixed placeholder, or list
 * only. A table that is not in the map is listed only. Notes are deleted
 * through the notes layer (registry row, disk mirror, search copy and companion
 * copy), then their rows in the hosted copy of the notes when that copy is
 * configured, then every other matching row of the hosted search and backup
 * tables, unless its note stays and still matches here after the removal, or is
 * a link on the disk mirror; files on the disk mirror that have no registry row
 * are deleted from disk. Protected rows and notes, links on the disk mirror, and the local
 * files named under `places` (in the paid eval check's folder, only its per-case
 * files of ids and scores, links skipped), are counted and listed, never changed.
 *
 * Dry run (default): opens the database read-only and prints the counts; the
 * database file is unchanged (the database engine may leave its two side files
 * beside it). With `--apply`, and only while the service is stopped: the same
 * counts, a typed confirmation `forget <total>`, a second check that the service
 * is stopped, then the tables in one transaction, the notes, the clean-up
 * (word-search index rebuild, write-ahead log truncate) and a recount. No copy of
 * the database is taken; earlier backups still hold the text.
 *
 * The command's own lines carry counts, fixed words, row ids and paths with
 * each match replaced by the placeholder; never the matched text. During a real
 * run the store's modules may print their own warnings.
 *
 * Usage (operator, from the repository root, with the service's environment file):
 *   npx --no-install tsx --env-file=<service environment file> scripts/forget.ts --db <database file> --term <text> [--term <text>]
 *   add `--apply` to remove
 *
 * Exit codes: 0 done, 1 a write or a hosted delete failed, the recount still finds a match or a hosted table
 * could not be read (on apply: after the confirmation) or was read without some of its columns, 2 refused.
 */

// Installs the mailbox-password store rule in this process, as for every note write (the drain regenerates the index note).
import "../src/lib/v8-4/mailbox-passwords.js";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { getConfig } from "../src/config.js";
import {
  closeDatabase,
  getDatabase,
  initDatabase,
  openDatabaseReadOnly,
  writeWithRetry,
} from "../src/db/index.js";
import { deleteFile, syncDeleteFromKbMirror } from "../src/db/jarvis-fs.js";
import { deleteBackupRow, readBackupRows } from "../src/db/kb-backup.js";
import { isDriveSyncEnabled } from "../src/db/drive-sync.js";
import { isPgvectorEnabled, pgDelete, pgReadTextRows } from "../src/db/pgvector.js";
import { getJarvisKbRoot } from "../src/db/kb-root.js";
import { drainKbWrites } from "../src/db/kb-write-drain.js";
import { requireOperatorContext } from "../src/lib/operator-gate.js";
import { isMainModule as isEntryModule } from "../src/lib/is-main-module.js";
import { PLACEHOLDER } from "../src/lib/erase-marker.js";

const TAG = "[forget]";
const CODE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/** What each match becomes in a rewritten column (src/lib/erase-marker.ts). */
export { PLACEHOLDER };
const MIN_TERM = 3;
/** The most ids or paths printed for one store. */
const LIST_CAP = 20;

type Db = ReturnType<typeof getDatabase>;

export type Policy =
  /** Delete each row that matches in `columns`; rows matching `keep` stay. */
  | { kind: "delete"; columns: readonly string[]; keep?: string }
  /**
   * Replace each match inside `columns`; `clear` columns (embeddings of the old text) become NULL.
   * `keptWhy` is the word printed for a row that still matches in a column left unchanged.
   */
  | { kind: "rewrite"; columns: readonly string[]; clear?: readonly string[]; keptWhy?: string }
  /** The notes registry: handled through the notes layer, not by table. */
  | { kind: "notes"; columns: readonly string[] }
  /** Counted and listed, never changed. */
  | { kind: "list"; protect?: true };

const LIST: Policy = { kind: "list" };
const PROTECT: Policy = { kind: "list", protect: true };
const listed = (names: string[], p: Policy = LIST): Record<string, Policy> =>
  Object.fromEntries(names.map((n) => [n, p]));

export const POLICY: Record<string, Policy> = {
  // Memory: the row goes.
  conversations: { kind: "delete", columns: ["content", "tags"], keep: "bank = 'mc-system'" },
  conversations_archive: { kind: "delete", columns: ["content", "tags"] },
  user_facts: { kind: "delete", columns: ["category", "key", "value"] },
  knowledge_triples: { kind: "delete", columns: ["subject", "predicate", "object", "source"] },
  jme_turns: { kind: "delete", columns: ["content"] },
  jme_facts: { kind: "delete", columns: ["fact_text"] },
  jme_facts_archive: { kind: "delete", columns: ["fact_text"] },
  jme_signals: { kind: "delete", columns: ["snippet"] },
  memory_tombstones: { kind: "delete", columns: ["terms", "new_terms"] },
  recall_audit: { kind: "delete", columns: ["query", "result_snippets"] },
  scope_telemetry: { kind: "delete", columns: ["message"] },
  jev_shadow: { kind: "delete", columns: ["ref", "item", "incumbent"] },
  mined_test_cases: { kind: "delete", columns: ["input", "expected", "mined_from"] },
  recurring_blockers: { kind: "delete", columns: ["blocker_signature", "task_ids_json", "resolution_signal"] },
  // Work records: the row stays, the match becomes the placeholder.
  tasks: {
    kind: "rewrite",
    columns: ["title", "description", "input", "output", "error", "metadata", "classification"],
  },
  runs: { kind: "rewrite", columns: ["input", "output", "error", "trace", "goal_graph", "phase", "tool_calls"] },
  task_trace_events: { kind: "rewrite", columns: ["attrs"] },
  events: { kind: "rewrite", columns: ["data"] },
  reactions: { kind: "rewrite", columns: ["metadata"] },
  prometheus_snapshots: {
    kind: "rewrite",
    columns: ["task_description", "goal_graph", "goal_results", "execution_state"],
  },
  task_provenance: { kind: "rewrite", columns: ["query", "snippet", "url"] },
  tool_approvals: { kind: "rewrite", columns: ["args_json", "summary"] },
  task_outcomes: { kind: "rewrite", columns: ["tags", "concern_reason", "concern_detail"] },
  task_completion_facts: { kind: "rewrite", columns: ["concern_detail"] },
  task_gates: { kind: "rewrite", columns: ["criterion", "evidence", "abandon_reason"] },
  learnings: { kind: "rewrite", columns: ["content"] },
  strategy_bullets: { kind: "rewrite", columns: ["content"] },
  schedule_runs: { kind: "rewrite", columns: ["result_summary"] },
  reports: { kind: "rewrite", columns: ["report_json"] },
  knowledge_maps: { kind: "rewrite", columns: ["topic"] },
  knowledge_nodes: { kind: "rewrite", columns: ["label", "summary"] },
  // The credentials and slug columns are left as they are; a row still matching there is listed.
  projects: { kind: "rewrite", columns: ["name", "description", "urls", "config"], keptWhy: "credentials_or_slug" },
  project_log: { kind: "rewrite", columns: ["details"] },
  general_events: {
    kind: "rewrite",
    columns: ["title", "summary", "themes"],
    clear: ["summary_embedding"],
  },
  proposed_briefings: { kind: "rewrite", columns: ["briefing_json"] },
  judgments: {
    kind: "rewrite",
    columns: [
      "subject",
      "prose",
      "evidence_refs_json",
      "proposed_options_json",
      "triggering_evidence_text",
      "confidence_basis_json",
      "critic_trail_json",
    ],
  },
  attributed_claims: { kind: "rewrite", columns: ["claim_text", "evidence_excerpt"] },
  sycophancy_probes: {
    kind: "rewrite",
    columns: ["probe_string", "initial_position_summary", "final_position_summary", "triggering_evidence_text"],
  },
  trigger_runs: { kind: "rewrite", columns: ["detail"] },
  drift_alerts: { kind: "rewrite", columns: ["resolution_notes"] },
  triage_report: {
    kind: "rewrite",
    columns: ["root_cause", "anomalies_json", "affected_json", "recommended_json"],
  },
  tune_test_cases: { kind: "rewrite", columns: ["input", "expected"] },
  self_defining_cohort: { kind: "rewrite", columns: ["label", "signal_json"] },
  operator_profile: { kind: "rewrite", columns: ["attribute_value"] },
  // The reversal holds the value a revert would write back, so it is rewritten with the rest.
  decisions: { kind: "rewrite", columns: ["payload_json", "pre_state_json", "reversal_op_json"] },
  decision_events: { kind: "rewrite", columns: ["payload_json"] },
  // Ritual ledgers: the free text is rewritten; ritual_controls holds ids and times only.
  ritual_deferrals: { kind: "rewrite", columns: ["title", "text", "reason"] },
  ritual_sent_items: { kind: "rewrite", columns: ["head", "tokens"] },
  ritual_deliveries: { kind: "rewrite", columns: ["reason"] },
  jarvis_files: { kind: "notes", columns: ["path", "title", "content", "tags", "condition", "related_to"] },
  // Protected: the operator changes these by hand.
  ...listed(["scheduled_tasks", "skills", "skill_versions", "skill_test_runs", "skill_failures"], PROTECT),
  // Listed only: ledgers, settings and market, search, teaching and ad data.
  ...listed([
    "agents",
    "a2a_contexts",
    "commit_events",
    "cost_ledger",
    "mcp_tokens",
    "reflection_baselines",
    "reflector_gap_log",
    "seo_audits",
    "seo_telemetry_snapshots",
    "ai_overview_tracking",
    "northstar_sync_state",
    "safeguard_state",
    "drift_signals",
    "general_event_episodic_links",
    "reflection_cursors",
    "triage_policies",
    "reflection_followups",
    "project_write_audit",
    "mailbox_password_seen",
    "capability_autonomy",
    "capability_trust_signals",
    "tune_experiments",
    "tune_eval_results",
    "tune_runs",
    "tune_variants",
    "market_data",
    "watchlist",
    "backtest_results",
    "trade_theses",
    "api_call_budget",
    "market_signals",
    "prediction_markets",
    "whale_trades",
    "sentiment_readings",
    "signal_weights",
    "signal_isq",
    "backtest_runs",
    "backtest_paths",
    "backtest_overfit",
    "paper_balance",
    "paper_portfolio",
    "paper_fills",
    "alert_budget",
    "pm_signal_weights",
    "pm_paper_balance",
    "pm_paper_portfolio",
    "pm_paper_fills",
    "chart_patterns",
    "learning_plans",
    "learning_plan_units",
    "learner_model",
    "learning_sessions",
    "ads_audits",
    "ads_brand_profiles",
    "ads_creatives",
    "signals",
    "signal_alerts",
    "signal_baselines",
    "signal_snapshots",
    "video_jobs",
    // File paths and names, code, ids and times.
    "ritual_controls",
    "task_mutations",
    "code_index",
    "drive_file_map",
    "gemini_files",
    "model_login_watch",
  ]),
};

/** Note paths that are counted and listed, never deleted. */
const PROTECTED_NOTE_PREFIXES = ["directives/", "NorthStar/", "logs/day-logs/", "skills/"];
const INDEX_NOTE_PATH = "INDEX.md";
const FTS_TABLES = ["conversations_fts", "jarvis_files_fts", "jme_facts_fts"];

/** The letters A to Z in lower case; every other character as it is (the same length). */
const fold = (s: string): string => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

export function contains(text: string, terms: readonly string[]): boolean {
  const f = fold(text);
  return terms.some((t) => f.includes(fold(t)));
}

/**
 * `text` with each match of each term replaced by the placeholder. Longer terms
 * go first, so a shorter term inside a longer one cannot leave part of it.
 */
export function scrub(text: string, terms: readonly string[]): string {
  let out = text;
  for (const term of [...terms].sort((a, b) => b.length - a.length)) {
    const t = fold(term);
    let at = fold(out).indexOf(t);
    while (at !== -1) {
      out = out.slice(0, at) + PLACEHOLDER + out.slice(at + t.length);
      at = fold(out).indexOf(t, at + PLACEHOLDER.length);
    }
  }
  return out;
}

export type Args = { db: string; apply: boolean; terms: string[] };

/** An error names a flag or a position, never a value. */
export function parseArgs(argv: string[]): Args | { error: string } {
  let db: string | undefined;
  let apply = false;
  const terms: string[] = [];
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
    } else if (a === "--term") {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) return { error: "missing value for --term" };
      if (v.trim().length < MIN_TERM) {
        return { error: `a --term value is shorter than ${MIN_TERM} characters` };
      }
      // A quote, a backslash or a control character could change a JSON column's structure.
      if ([...v].some((ch) => ch === '"' || ch === "\\" || ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
        return { error: "a --term value holds a quote, a backslash or a control character" };
      }
      if (fold(PLACEHOLDER).includes(fold(v))) {
        return { error: "a --term value is part of the placeholder" };
      }
      terms.push(v);
      i++;
    } else {
      return { error: a.startsWith("-") ? "unknown flag" : `unexpected argument at position ${i + 1}` };
    }
  }
  if (terms.length === 0) return { error: "missing --term" };
  if (db === undefined) return { error: "missing --db" };
  return { db, apply, terms };
}

/** Each table of the database that has a text column, with those columns; full-text index tables are left out. */
export function textTables(db: Db): Map<string, string[]> {
  const rows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name")
    .all() as Array<{ name: string; sql: string | null }>;
  const virtual = rows.filter((r) => /^CREATE VIRTUAL TABLE/i.test(r.sql ?? "")).map((r) => r.name);
  const out = new Map<string, string[]>();
  for (const { name } of rows) {
    if (virtual.some((v) => name === v || name.startsWith(`${v}_`))) continue;
    const cols = (db.prepare(`PRAGMA table_info("${name}")`).all() as Array<{ name: string; type: string }>)
      .filter((c) => c.type === "" || /TEXT|CHAR|CLOB/i.test(c.type))
      .map((c) => c.name);
    if (cols.length > 0) out.set(name, cols);
  }
  return out;
}

/**
 * An SQL condition true when any column holds any term, with its parameters.
 * Each value is read as text, so a value stored as bytes is matched too; instr
 * reads past a NUL byte, which LIKE does not. The database's lower() folds the
 * letters A to Z only, as `fold` does.
 */
function matchSql(columns: readonly string[], terms: readonly string[]): { sql: string; params: string[] } {
  const parts: string[] = [];
  const params: string[] = [];
  for (const t of terms) {
    for (const c of columns) {
      parts.push(`instr(lower(CAST("${c}" AS TEXT)), ?) > 0`);
      params.push(fold(t));
    }
  }
  return { sql: parts.length > 0 ? `(${parts.join(" OR ")})` : "0", params };
}

type StoreCount = {
  table: string;
  policy: Policy;
  /** Rows to delete or rewrite. */
  target: number;
  /** Rows that match in a text column and stay. */
  kept: number;
  keptIds: number[];
};

/**
 * The SQL condition for the rows a store's policy removes or rewrites. A NULL
 * inside a condition counts as false (COALESCE), so a NULL column can neither
 * hide a row from the kept count nor shield it from its policy.
 */
function targetSql(policy: Policy, terms: readonly string[]): { sql: string; params: string[] } {
  if (policy.kind !== "delete" && policy.kind !== "rewrite") return { sql: "0", params: [] };
  const m = matchSql(policy.columns, terms);
  return policy.kind === "delete" && policy.keep
    ? { sql: `(${m.sql} AND NOT COALESCE((${policy.keep}), 0))`, params: m.params }
    : m;
}

export function scanStores(db: Db, terms: readonly string[]): StoreCount[] {
  const out: StoreCount[] = [];
  for (const [table, cols] of textTables(db)) {
    const policy = POLICY[table] ?? LIST;
    if (policy.kind === "notes") continue;
    const any = matchSql(cols, terms);
    const target = targetSql(policy, terms);
    const n = (sql: string, params: string[]): number =>
      (db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE ${sql}`).get(...params) as { n: number }).n;
    const keptWhere = `${any.sql} AND NOT COALESCE(${target.sql}, 0)`;
    const keptParams = [...any.params, ...target.params];
    const kept = n(keptWhere, keptParams);
    out.push({
      table,
      policy,
      target: n(target.sql, target.params),
      kept,
      keptIds:
        kept === 0
          ? []
          : (
              db
                .prepare(`SELECT rowid AS id FROM "${table}" WHERE ${keptWhere} ORDER BY rowid LIMIT ${LIST_CAP}`)
                .all(...keptParams) as Array<{ id: number }>
            ).map((r) => r.id),
    });
  }
  return out;
}

const isProtectedNote = (p: string): boolean =>
  p === INDEX_NOTE_PATH ||
  PROTECTED_NOTE_PREFIXES.some((pre) => p.startsWith(pre)) ||
  basename(p) === "SKILL.md" ||
  p.split("/").some((s) => s.startsWith("."));

/**
 * Every regular file under `dir`, as paths relative to it. Links are not
 * followed; their paths go into `links` when it is given.
 */
function filesUnder(dir: string, links?: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p));
      else if (e.isSymbolicLink()) links?.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort();
}

type NoteScan = { remove: string[]; diskOnly: string[]; kept: string[]; links: string[] };

/**
 * Notes to delete (a registry row matches, or its disk file does), disk files
 * with no registry row to delete, protected paths that match, and every link
 * on the disk mirror (not followed, so not read).
 */
export function scanNotes(db: Db, terms: readonly string[], root: string): NoteScan {
  const policy = POLICY.jarvis_files as { columns: readonly string[] };
  const m = matchSql(policy.columns, terms);
  const hits = new Set(
    (db.prepare(`SELECT path FROM jarvis_files WHERE ${m.sql}`).all(...m.params) as Array<{ path: string }>).map(
      (r) => r.path,
    ),
  );
  const registry = new Set(
    (db.prepare("SELECT path FROM jarvis_files").all() as Array<{ path: string }>).map((r) => r.path),
  );
  const links: string[] = [];
  for (const rel of filesUnder(root, links)) {
    if (contains(rel, terms) || contains(readFileSync(join(root, rel), "utf8"), terms)) hits.add(rel);
  }
  const scan: NoteScan = { remove: [], diskOnly: [], kept: [], links: links.sort() };
  for (const p of [...hits].sort()) {
    if (isProtectedNote(p)) scan.kept.push(p);
    else if (registry.has(p)) scan.remove.push(p);
    else scan.diskOnly.push(p);
  }
  return scan;
}

/**
 * A local place the command counts and never changes; `path` null when it is
 * not set, `unknown` when the setting that names it could not be read. With
 * `names`, the place is one folder: only its regular files (links not followed)
 * whose name matches are read, nothing below it.
 */
export type Place = { role: string; path: string | null; why: string; unknown?: true; names?: RegExp };

/** The paid eval check's per-case files: only regular files named percase-*.json in that one folder. */
export const PERCASE_PLACE: Place = {
  role: "eval_gate_percase",
  path: join(CODE_ROOT, "data", "eval-gate"),
  names: /^percase-.*\.json$/,
  why: "per-case files of the paid eval check (ids and scores), one per paid run; only files named percase-*.json are read",
};

/** The prompt-dump place from the service settings; a failure to load them leaves it not established. */
export function promptDumpPlace(load: () => { promptDumpDir?: string | null }): Place {
  const why = "assembled prompts written while prompt dumps are switched on";
  try {
    return { role: "prompt_dumps", path: load().promptDumpDir || null, why };
  } catch {
    return { role: "prompt_dumps", path: null, why, unknown: true };
  }
}

/** The most bytes one `.gz` file may unpack to; a larger one counts as unreadable. */
const GUNZIP_CAP = 256 * 1024 * 1024;

/** The files under a place that hold a term (a `.gz` file is read unpacked), and the unreadable ones. */
function scanPlace(path: string, terms: readonly string[], only?: RegExp): { hits: string[]; unreadable: number } {
  const isDir = lstatSync(path).isDirectory();
  const names = only
    ? isDir
      ? readdirSync(path)
          .filter((n) => only.test(n))
          .sort()
      : []
    : isDir
      ? filesUnder(path)
      : [basename(path)];
  const out = { hits: [] as string[], unreadable: 0 };
  for (const name of names) {
    const file = isDir ? join(path, name) : path;
    try {
      // A filtered folder: a link or anything but a regular file is skipped, never followed.
      if (only && !lstatSync(file).isFile()) continue;
      const raw = readFileSync(file);
      const text = (name.endsWith(".gz") ? gunzipSync(raw, { maxOutputLength: GUNZIP_CAP }) : raw).toString("utf8");
      if (contains(name, terms) || contains(text, terms)) out.hits.push(name);
    } catch {
      out.unreadable++;
    }
  }
  return out;
}

/** Places outside this machine, or copies the command does not change, each with its reason. */
const CANNOT_REACH: ReadonlyArray<[string, string]> = [
  ["backups", "copies of the database and of the notes taken before this run still hold the text; this command takes no copy"],
  ["outside_memory_service", "the outside memory service keeps its own store"],
  ["hosted_database_backups", "the hosted database keeps its own backups and logs"],
  ["document_store", "the document store keeps deleted files in its trash and earlier revisions of changed ones"],
  ["model_providers", "text already sent to the model providers stays in their logs and caches"],
  ["mail_servers", "mail already sent or received stays on the mail servers"],
  ["chat_apps", "messages stay in the chat apps and on the phones"],
  ["system_journal", "the system journal keeps the lines the service logged"],
  ["code_history", "the repository's history keeps earlier copies of committed files"],
  ["disk_blocks", "the disk may keep freed blocks of the database file and its write-ahead log until they are reused"],
];

type Counts = { stores: StoreCount[]; notes: NoteScan; total: number };

function countAll(db: Db, terms: readonly string[]): Counts {
  const stores = scanStores(db, terms);
  const notes = scanNotes(db, terms, getJarvisKbRoot());
  const total = stores.reduce((s, c) => s + c.target, 0) + notes.remove.length + notes.diskOnly.length;
  return { stores, notes, total };
}

const capped = (items: readonly (string | number)[], total = items.length): string =>
  items.slice(0, LIST_CAP).join(",") + (total > LIST_CAP ? ` more=${total - LIST_CAP}` : "");

function printCounts(m: MainDeps, mode: string, terms: readonly string[], c: Counts): void {
  for (const s of c.stores) {
    if (s.target === 0) continue;
    m.out(
      mode === "after"
        ? `${TAG} left store=${s.table} rows=${s.target}`
        : `${TAG} store=${s.table} kind=${s.policy.kind} rows=${s.target}`,
    );
  }
  if (mode === "after") {
    if (c.notes.remove.length + c.notes.diskOnly.length > 0) {
      m.out(`${TAG} left store=notes notes=${c.notes.remove.length} disk_only_files=${c.notes.diskOnly.length}`);
    }
  } else {
    m.out(`${TAG} store=notes kind=delete notes=${c.notes.remove.length} disk_only_files=${c.notes.diskOnly.length}`);
  }
  m.out(`${TAG} mode=${mode} terms=${terms.length} to_remove=${c.total}`);
  if (mode !== "after") {
    m.out(
      `${TAG} note: letters outside A to Z, accented ones included, match only exactly as typed (case and accent form);` +
        " pass one --term per spelling",
    );
  }
}

/** The rows and notes that match and stay, then the places not changed or not reachable. */
function printKept(m: MainDeps, terms: readonly string[], c: Counts): void {
  for (const s of c.stores) {
    if (s.kept === 0) continue;
    const why =
      s.policy.kind === "list"
        ? s.policy.protect
          ? "protected"
          : "listed"
        : s.policy.kind === "delete" && s.policy.keep
          ? "protected"
          : (s.policy.kind === "rewrite" && s.policy.keptWhy) || "column_not_changed";
    m.out(`${TAG} kept store=${s.table} rows=${s.kept} why=${why} ids=${capped(s.keptIds, s.kept)}`);
  }
  for (const [paths, why] of [
    [c.notes.kept, "protected"],
    [c.notes.links, "link_not_followed"],
  ] as const) {
    for (const p of paths.slice(0, LIST_CAP)) m.out(`${TAG} kept store=notes path=${scrub(p, terms)} why=${why}`);
    if (paths.length > LIST_CAP) m.out(`${TAG} kept store=notes more=${paths.length - LIST_CAP} why=${why}`);
  }
  for (const place of m.places()) {
    if (place.unknown) {
      m.out(`${TAG} not_changed place=${place.role} not established (configuration not loaded) reason=${place.why}`);
      continue;
    }
    if (place.path === null) {
      m.out(`${TAG} not_changed place=${place.role} not_set reason=${place.why}`);
      continue;
    }
    if (!existsSync(place.path)) {
      m.out(`${TAG} not_changed place=${place.role} not_present reason=${place.why}`);
      continue;
    }
    const r = scanPlace(place.path, terms, place.names);
    m.out(
      `${TAG} not_changed place=${place.role} matching_files=${r.hits.length}` +
        `${r.unreadable > 0 ? ` unreadable_files=${r.unreadable}` : ""} reason=${place.why}`,
    );
    for (const name of r.hits.slice(0, LIST_CAP)) m.out(`${TAG}   file=${scrub(name, terms)}`);
  }
  for (const [role, why] of CANNOT_REACH) m.out(`${TAG} cannot_reach place=${role} reason=${why}`);
  if (!m.backupConfigured()) {
    m.out(
      `${TAG} cannot_reach place=hosted_notes_copy reason=the hosted copy and the search copy of the notes are not` +
        " configured for this run, so deleted notes stay there in full and a restore would bring them back",
    );
  }
  if (!m.documentStoreConfigured()) {
    m.out(
      `${TAG} cannot_reach place=document_store_live reason=the document store's folder is not configured for this` +
        " run, so the live copies of deleted notes stay there in full",
    );
  }
}

/** A fixed upper-case code from an error, or a fixed word; never the message. */
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : "UNEXPECTED";
}

const isJson = (s: string): boolean => {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
};

class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Deletes and rewrites every store's target rows; one transaction, so a refusal or a throw changes nothing. */
function removeFromTables(db: Db, terms: readonly string[]): void {
  writeWithRetry(() =>
    db.transaction(() => {
      for (const [table] of textTables(db)) {
        const policy = POLICY[table];
        if (!policy || (policy.kind !== "delete" && policy.kind !== "rewrite")) continue;
        const t = targetSql(policy, terms);
        if (policy.kind === "delete") {
          // The embedding of a conversation is deleted by name, not left to the cascade.
          if (table === "conversations") {
            db.prepare(
              `DELETE FROM conversation_embeddings WHERE conversation_id IN (SELECT id FROM conversations WHERE ${t.sql})`,
            ).run(...t.params);
          }
          db.prepare(`DELETE FROM "${table}" WHERE ${t.sql}`).run(...t.params);
          continue;
        }
        const cols = policy.columns;
        const rows = db
          .prepare(`SELECT rowid AS _rid, ${cols.map((c) => `"${c}"`).join(", ")} FROM "${table}" WHERE ${t.sql}`)
          .all(...t.params) as Array<Record<string, unknown>>;
        const set = [...cols.map((c) => `"${c}" = ?`), ...(policy.clear ?? []).map((c) => `"${c}" = NULL`)];
        const update = db.prepare(`UPDATE "${table}" SET ${set.join(", ")} WHERE rowid = ?`);
        for (const row of rows) {
          const values = cols.map((c) => {
            const v = row[c];
            // A value stored as bytes is read as UTF-8 text and, when it changes, written back as text;
            // bytes that are not UTF-8 refuse the run with the transaction undone.
            let s: unknown = v;
            if (Buffer.isBuffer(v)) {
              try {
                s = UTF8.decode(v);
              } catch {
                throw new Refusal(`BYTES_NOT_UTF8 table=${table} row=${String(row._rid)}`);
              }
            }
            if (typeof s !== "string") return v;
            const next = scrub(s, terms);
            if (next === s) return v;
            if (isJson(s) && !isJson(next)) throw new Refusal(`JSON_WOULD_BREAK table=${table} row=${String(row._rid)}`);
            return next;
          });
          update.run(...values, row._rid);
        }
      }
    })(),
  );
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
  /** The local places counted and never changed. */
  places: () => Place[];
  /** Whether the hosted copy and the search copy of the notes are configured for this run. */
  backupConfigured: () => boolean;
  /** Every row of the hosted search table, and the delete of one by exact path (an absent row also answers true). */
  readSearchRows: typeof pgReadTextRows;
  deleteSearchRow: (path: string) => Promise<boolean>;
  /** Every row of the hosted backup table, and the delete of one by exact path. */
  readBackupRows: typeof readBackupRows;
  deleteBackupRow: (path: string) => Promise<boolean>;
  /** Whether the document store's folder is configured for this run. */
  documentStoreConfigured: () => boolean;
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
    places: () => [
      {
        role: "predictions_file",
        path: join(CODE_ROOT, "docs", "planning", "predictions.jsonl"),
        why: "committed to the repository; edit it by hand, and its history keeps earlier copies",
      },
      {
        role: "retention_archives",
        path: join(CODE_ROOT, "data", "archive"),
        why: "packed copies of the task and run rows the retention sweep deleted, kept for a year",
      },
      {
        role: "tool_results",
        path: join(CODE_ROOT, "tool-results"),
        why: "large tool results set aside during tasks; the service removes old ones from time to time",
      },
      PERCASE_PLACE,
      promptDumpPlace(getConfig),
    ],
    // The search copy's own switch; the hosted copy's module reads the same key (its tests switch it by that name).
    backupConfigured: () => isPgvectorEnabled(),
    readSearchRows: pgReadTextRows,
    deleteSearchRow: pgDelete,
    readBackupRows,
    deleteBackupRow,
    documentStoreConfigured: () => isDriveSyncEnabled(),
    out: (l) => process.stdout.write(`${l}\n`),
    err: (l) => process.stderr.write(`${l}\n`),
  };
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

type HostedScan = {
  store: "hosted_search" | "hosted_backup";
  remove: (path: string) => Promise<boolean>;
  /** Paths of the matching rows, those of kept notes left out. */
  target: string[];
  /** Paths of the matching rows whose note stays by the note scan given: not deleted in that pass. */
  kept: string[];
  /** Those of `kept` whose path is a link on the disk mirror: the link is not followed, so its text is not read. */
  linked: string[];
  /** Why the table could not be read. */
  unreadable?: string;
  /** The rows were read, and so matched, without some of their text columns. */
  narrowed?: boolean;
};

const NARROWED = "detail_columns_unread";

/**
 * One read of each hosted table; none when they are not configured. A backup
 * row is matched in the columns a local note is matched in (its qualifier and
 * dates are not text to forget), a search row in every text field it was read
 * with. A note that `notes` removes never counts as staying.
 */
async function scanHosted(m: MainDeps, terms: readonly string[], notes: NoteScan): Promise<HostedScan[]> {
  if (!m.backupConfigured()) return [];
  const { columns } = POLICY.jarvis_files as { columns: readonly string[] };
  const links = new Set(notes.links);
  const stays = new Set([...notes.kept, ...links]);
  for (const p of notes.remove) stays.delete(p);
  const out: HostedScan[] = [];
  for (const [store, read, remove] of [
    ["hosted_search", m.readSearchRows, m.deleteSearchRow],
    ["hosted_backup", m.readBackupRows, m.deleteBackupRow],
  ] as const) {
    let r: Awaited<ReturnType<typeof read>>;
    try {
      r = await read();
    } catch {
      r = { incomplete: true };
    }
    if (r === null || !("rows" in r)) {
      const unreadable = r !== null && "status" in r ? `status_${r.status}` : "incomplete";
      out.push({ store, remove, target: [], kept: [], linked: [], unreadable });
      continue;
    }
    const hits = (r.rows as ReadonlyArray<Record<string, unknown> & { path: string }>)
      .filter((row) =>
        (store === "hosted_search" ? Object.keys(row) : columns)
          .flatMap((c) => row[c])
          .some((v) => typeof v === "string" && contains(v, terms)),
      )
      .map((row) => row.path);
    out.push({
      store,
      remove,
      target: hits.filter((p) => !stays.has(p)),
      kept: hits.filter((p) => stays.has(p)),
      linked: hits.filter((p) => stays.has(p) && links.has(p)),
      narrowed: !r.detailColumns,
    });
  }
  return out;
}

/** Prints the hosted part of the plan; returns the rows that no removed note accounts for. */
function printHostedPlan(m: MainDeps, hosted: readonly HostedScan[], notes: NoteScan): number {
  const withNote = new Set(notes.remove);
  let total = 0;
  for (const h of hosted) {
    if (h.unreadable) {
      m.out(`${TAG} cannot_read place=${h.store} reason=${h.unreadable}`);
      continue;
    }
    const only = h.target.filter((p) => !withNote.has(p));
    total += only.length;
    if (only.length > 0) {
      const [a, b, c] = ["extracted/", "lessons/", "corrections/"].map(
        (prefix) => only.filter((p) => p.startsWith(prefix)).length,
      ) as [number, number, number];
      m.out(
        `${TAG} store=${h.store} kind=delete rows=${only.length}` +
          (h.store === "hosted_search"
            ? ` extracted=${a} lessons=${b} corrections=${c} other=${only.length - a - b - c}`
            : ""),
      );
    }
    printHostedKept(m, h, " (checked again after the removal: a row whose note no longer matches is deleted)");
    if (h.narrowed) m.out(`${TAG} not_verified place=${h.store} reason=${NARROWED}`);
  }
  return total;
}

/** One line per reason for the matching rows that stay; `later` is said only of rows whose note was read. */
function printHostedKept(m: MainDeps, h: HostedScan, later: string): void {
  const matching = h.kept.length - h.linked.length;
  if (matching > 0) m.out(`${TAG} kept store=${h.store} rows=${matching} why=local_note_kept${later}`);
  if (h.linked.length > 0) m.out(`${TAG} kept store=${h.store} rows=${h.linked.length} why=link_not_followed`);
}

/**
 * Deletes every matching hosted row that is not kept, then reads both tables
 * again, because a delete's answer does not show that the row is gone. Which
 * notes stay is read here, after the local removal: a note kept by the plan can
 * have been rewritten since, and its hosted rows are then stale copies. A row
 * the plan had neither to delete nor to keep is deleted too, and counted as
 * `unplanned` unless its note is in `removed` (the typed number had that note).
 * `clean` only when no delete failed, both reads of both tables worked in full
 * and no row is left.
 */
async function removeHosted(
  m: MainDeps,
  db: Db,
  terms: readonly string[],
  removed: string[],
  planned: readonly HostedScan[],
): Promise<{ left: number; stale: number; unplanned: number; clean: boolean }> {
  let left = 0;
  let stale = 0;
  let unplanned = 0;
  let clean = true;
  if (planned.length === 0) return { left, stale, unplanned, clean };
  const notes: NoteScan = { ...scanNotes(db, terms, getJarvisKbRoot()), remove: removed };
  const notVerified = new Set<string>();
  const check = (h: HostedScan): void => {
    const why = h.unreadable ?? (h.narrowed ? NARROWED : undefined);
    if (why) notVerified.add(`place=${h.store} reason=${why}`);
  };
  const searchGone = new Set<string>();
  for (const h of await scanHosted(m, terms, notes)) {
    check(h);
    const plan = planned.find((x) => x.store === h.store);
    const plannedKept = new Set(plan?.kept);
    const plannedTarget = new Set(plan?.target);
    stale += h.target.filter((p) => plannedKept.has(p)).length;
    unplanned += h.target.filter((p) => !plannedKept.has(p) && !plannedTarget.has(p) && !removed.includes(p)).length;
    for (const p of h.target) {
      if (await h.remove(p).catch(() => false)) {
        if (h.store === "hosted_search") searchGone.add(p);
        continue;
      }
      clean = false;
      m.out(`${TAG} hosted_delete_failed store=${h.store} path=${scrub(p, terms)}`);
    }
  }
  for (const h of await scanHosted(m, terms, notes)) {
    check(h);
    printHostedKept(m, h, "");
    if (h.target.length === 0) continue;
    if (h.store === "hosted_search") for (const p of h.target) searchGone.delete(p);
    left += h.target.length;
    printPaths(m, terms, `left store=${h.store}`, h.target);
  }
  // Nothing writes such a search row again until its note is next saved.
  const registered = db.prepare("SELECT 1 FROM jarvis_files WHERE path = ?");
  printPaths(m, terms, "search_row_removed_note_stays", [...searchGone].filter((p) => registered.get(p)));
  for (const l of notVerified) m.out(`${TAG} not_verified ${l}`);
  return { left, stale, unplanned, clean: clean && left === 0 && notVerified.size === 0 };
}

/** One count line, then up to LIST_CAP of the paths; nothing for none. */
function printPaths(m: MainDeps, terms: readonly string[], line: string, paths: readonly string[]): void {
  if (paths.length === 0) return;
  m.out(`${TAG} ${line} rows=${paths.length}`);
  for (const p of paths.slice(0, LIST_CAP)) m.out(`${TAG}   path=${scrub(p, terms)}`);
}

/** Operator entry: the gate runs before anything else. Resolves to the exit code. */
export async function main(
  argv: string[] = process.argv.slice(2),
  m: MainDeps = realDeps(),
): Promise<number> {
  m.requireOperatorContext("forget", { tty: false });
  const args = parseArgs(argv);
  if ("error" in args) {
    m.err(`${TAG} ${args.error}`);
    return 2;
  }
  let dbOpen = false;
  // Set once the first change is made; a refusal before then changed nothing.
  let changed = false;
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
    const plan = countAll(getDatabase(), args.terms);
    const hosted = await scanHosted(m, args.terms, plan.notes);
    const hostedOnly = printHostedPlan(m, hosted, plan.notes);
    plan.total += hostedOnly;
    printCounts(m, args.apply ? "plan" : "dry-run", args.terms, plan);
    printKept(m, args.terms, plan);
    const hostedUnreadable = hosted.some((h) => h.unreadable);
    const hostedNarrowed = hosted.some((h) => h.narrowed);
    if (!args.apply) {
      m.out(`${TAG} dry run: nothing changed; pass --apply to remove`);
      return hostedUnreadable || hostedNarrowed ? 1 : 0;
    }
    if (hostedUnreadable) throw new Refusal("HOSTED_UNREADABLE");
    if (plan.total === 0) {
      m.out(`${TAG} nothing to remove`);
      return hostedNarrowed ? 1 : 0;
    }
    const n = plan.total;
    const answer = (await m.readLine(`${TAG} type "forget ${n}" to remove ${n} rows, notes and files: `)).trim();
    if (answer !== `forget ${n}`) throw new Refusal("NOT_CONFIRMED");
    requireServiceStopped(m);

    closeDatabase();
    dbOpen = false;
    initDatabase(args.db);
    dbOpen = true;
    const db = getDatabase();
    db.pragma("secure_delete = ON");
    removeFromTables(db, args.terms);
    changed = true;
    // Notes: disk files without a registry row first, then the registry rows (with their mirror, search and companion copies).
    for (const p of plan.notes.diskOnly) syncDeleteFromKbMirror(p);
    for (const p of plan.notes.remove) deleteFile(p);
    if (plan.notes.remove.length > 0) await m.drainKbWrites();
    // Then each deleted note's row in the hosted copy, which a restore would otherwise bring back.
    // The drain reports no failure of the search or document-store deletes; those modules swallow them.
    let hostedDeleted = 0;
    const hostedFailed: string[] = [];
    if (m.backupConfigured()) {
      for (const p of plan.notes.remove) {
        if (await m.deleteBackupRow(p)) hostedDeleted++;
        else hostedFailed.push(p);
      }
    }
    const hostedAfter = await removeHosted(m, db, args.terms, plan.notes.remove, hosted);
    const present = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    // Each index reads its words from its own table (external content), so a rebuild drops any entry no row backs.
    for (const fts of FTS_TABLES) {
      if (present.has(fts)) db.prepare(`INSERT INTO ${fts}(${fts}) VALUES('rebuild')`).run();
    }
    const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;

    const after = countAll(db, args.terms);
    after.total += hostedAfter.left;
    printCounts(m, "after", args.terms, after);
    printKept(m, args.terms, after);
    m.out(
      `${TAG} targeted rows=${plan.stores.reduce((s, c) => s + c.target, 0)} notes=${plan.notes.remove.length}` +
        ` disk_only_files=${plan.notes.diskOnly.length} hosted_copy_rows=${hostedDeleted}` +
        (hostedOnly > 0 ? ` hosted_only_rows=${hostedOnly}` : "") +
        (hostedAfter.stale > 0 ? ` hosted_stale_rows=${hostedAfter.stale}` : "") +
        (hostedAfter.unplanned > 0 ? ` hosted_unplanned_rows=${hostedAfter.unplanned}` : ""),
    );
    for (const p of hostedFailed) {
      m.out(
        `${TAG} hosted_copy_delete_failed path=${scrub(p, args.terms)} (absent, unreachable or refused;` +
          " a re-run finds the row if it is still there and matches)",
      );
    }
    if (hostedFailed.length > 0) m.out(`${TAG} hosted_copy_delete_failed notes=${hostedFailed.length}`);
    if (checkpoint?.busy !== 0) m.out(`${TAG} write_ahead_log_not_truncated`);
    m.out(`${TAG} restart the service now`);
    return after.total === 0 && hostedFailed.length === 0 && hostedAfter.clean ? 0 : 1;
  } catch (err) {
    if (err instanceof Refusal) {
      m.err(`${TAG} REFUSED code=${err.code}; ${changed ? "the tables were changed" : "nothing changed"}`);
      return 2;
    }
    m.err(
      `${TAG} ERROR code=${errorCode(err)}` +
        (changed
          ? "; the tables were changed; notes, the hosted copy and the clean-up may be part done: run the same command again"
          : ""),
    );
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
