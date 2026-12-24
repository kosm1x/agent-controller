/**
 * Lock test: the archives of pruned rows (jme_facts_archive, written by the
 * nightly fact prune, and conversations_archive, written by the consolidation
 * age prune) are read by no code under src/. Each name occurs in the schema
 * file, which creates the table, and in its one writer (jme.ts,
 * consolidation.ts); each writer names its table only inside INSERT statements.
 * The lock does not see a table name built at run time, files outside src/, or
 * files that are not .ts. That recall returns no archived row is covered by
 * the queryMemory case in jme.test.ts and the recall case in
 * conversations-archive.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "jme_facts_archive";
/** Each archive table and its one writer, relative to src/. */
const ARCHIVES: Array<[table: string, writer: string]> = [
  [NAME, join("memory", "jme.ts")],
  ["conversations_archive", join("memory", "consolidation.ts")],
];

/** Every .ts file under `dir` that is not a test file; node_modules, dist and symlinks are skipped. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(abs));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(abs);
  }
  return out;
}

const files = sourceFiles(SRC).map((f) => ({ path: relative(SRC, f), text: readFileSync(f, "utf8") }));

describe("recall code does not read the archive tables", () => {
  it("the scan covers the source tree", () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it.each(ARCHIVES)("%s is named only by the schema file and %s", (name, writer) => {
    const naming = files.filter((f) => f.text.includes(name)).map((f) => f.path);
    expect(naming.sort()).toEqual([join("db", "index.ts"), writer]);
  });

  it("jme.ts names the archive table only as the target of an INSERT", () => {
    const text = files.find((f) => f.path === join("memory", "jme.ts"))!.text;
    const uses = text.split(NAME).length - 1;
    const inserts = text.match(new RegExp(`INSERT\\s+INTO\\s+${NAME}\\b`, "g")) ?? [];
    expect(uses).toBeGreaterThan(0);
    expect(inserts).toHaveLength(uses);
  });

  it("consolidation.ts names the archive table only as the target of an INSERT", () => {
    const text = files.find((f) => f.path === join("memory", "consolidation.ts"))!.text;
    const uses = text.split("conversations_archive").length - 1;
    const inserts = text.match(/INSERT\s+INTO\s+conversations_archive\b/g) ?? [];
    expect(uses).toBeGreaterThan(0);
    expect(inserts).toHaveLength(uses);
  });

  it.each(ARCHIVES)("no statement under src/ selects from or joins %s", (name) => {
    const read = new RegExp(`\\b(?:FROM|JOIN)\\s+["\`]?${name}\\b`, "i");
    expect(files.filter((f) => read.test(f.text)).map((f) => f.path)).toEqual([]);
  });
});
