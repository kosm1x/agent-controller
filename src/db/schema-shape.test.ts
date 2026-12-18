/**
 * Schema shape pin for initDatabase's set-up: a fresh database ends at the head
 * version, and a reopen leaves every sqlite_master row unchanged. Synthetic
 * database files in this test's temp folder only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SCHEMA_MIGRATION_HEAD,
  closeDatabase,
  getDatabase,
  initDatabase,
} from "./index.js";

let dir = "";
let file = "";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  dir = mkdtempSync(join(tmpdir(), "mc-db-schema-shape-test-"));
  file = join(dir, "synthetic.db");
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** Every sqlite_master row (type, name, tbl_name, sql) by type and name, plus user_version. */
function listing(db: Database.Database): { rows: unknown[]; version: unknown } {
  return {
    rows: db
      .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
      .all(),
    version: db.pragma("user_version", { simple: true }),
  };
}

/**
 * Set-up helper -> a table (or table.column) that only that helper creates, so a
 * dropped helper call fails here by name. No row for applyPragmas (pragmas are not
 * schema), runSchemaMigrations (the version assertion covers the migration run) or
 * conversationsFts (schema.sql creates the same table, triggers and embedding
 * table, so no schema object shows that this helper ran).
 */
const HELPER_PROOF: Array<[helper: string, proof: string]> = [
  ["legacyCostLedger", "cost_ledger"],
  ["legacyRecallAudit", "recall_audit"],
  ["outcomeIndexes", "task_outcomes.concern_reason"],
  ["jarvisFiles", "jarvis_files"],
  ["seoAndSyncTables", "safeguard_state"],
  ["traceAndApprovalTables", "tool_approvals"],
  ["prometheusTables", "prometheus_snapshots"],
  ["triplesAndReportsTables", "reports"],
  ["driftTables", "drift_alerts"],
  ["skillColumnProbes", "skills.registry_sha"],
  ["skillVersionTables", "skill_failures"],
  ["generalEventTables", "general_events"],
  ["cohortTables", "operator_profile"],
  ["cursorAndBlockerTables", "recurring_blockers"],
  ["briefingTables", "trigger_runs"],
  ["judgmentTables", "judgments"],
  ["claimTables", "sycophancy_probes"],
];

describe("initDatabase schema shape", () => {
  it("a fresh database ends at SCHEMA_MIGRATION_HEAD with every set-up helper's schema present", () => {
    initDatabase(":memory:");
    const db = getDatabase();
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_MIGRATION_HEAD);
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map(
        (r) => r.name,
      ),
    );
    const present = (proof: string): boolean => {
      const [table, column] = proof.split(".");
      if (column === undefined) return tables.has(table);
      return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
    };
    const missing = HELPER_PROOF.filter(([, proof]) => !present(proof)).map(([helper, proof]) => `${helper} (${proof})`);
    expect(missing).toEqual([]);
  });

  it("a fresh file database, closed and opened again, keeps the same listing", () => {
    initDatabase(file);
    const first = listing(getDatabase());
    closeDatabase();
    initDatabase(file);
    const second = listing(getDatabase());
    expect(first.version).toBe(SCHEMA_MIGRATION_HEAD);
    expect(first.rows.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });
});
