/**
 * Lock test: the archives of pruned rows (jme_facts_archive, written by the
 * nightly fact prune, and conversations_archive, written by the consolidation
 * age prune) are read by no recall code. Each name occurs in the schema file,
 * which creates the table, in its one writer (jme.ts, consolidation.ts), and in
 * memory/held.ts; each writer names its table only inside INSERT statements.
 * memory/held.ts names each table in one SELECT, to count the rows about a
 * topic for the see tool: it gives back numbers only, no row.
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
/** The one reader: it counts archived rows and returns none. */
const COUNTER = join("memory", "held.ts");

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

  it.each(ARCHIVES)("%s is named only by the schema file, its writer %s and memory/held.ts", (name, writer) => {
    const naming = files.filter((f) => f.text.includes(name)).map((f) => f.path);
    expect(naming.sort()).toEqual([join("db", "index.ts"), COUNTER, writer].sort());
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

  it.each(ARCHIVES)("only memory/held.ts has a statement that selects from or joins %s", (name) => {
    const read = new RegExp(`\\b(?:FROM|JOIN)\\s+["\`]?${name}\\b`, "i");
    expect(files.filter((f) => read.test(f.text)).map((f) => f.path)).toEqual([COUNTER]);
  });

  it("memory/held.ts names each archive table once, as the FROM of a SELECT", () => {
    const text = files.find((f) => f.path === COUNTER)!.text;
    for (const [name] of ARCHIVES) {
      expect(text.split(name).length - 1, name).toBe(1);
      expect(text).toMatch(new RegExp(`\`SELECT\\s[^\`]*\\sFROM\\s+${name}\\b`));
    }
  });
});
