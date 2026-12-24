/**
 * Lock test: the archive of pruned facts (jme_facts_archive) is written by the
 * nightly prune and read by no code under src/. Its name occurs in the schema
 * file, which creates it, and in jme.ts inside INSERT statements.
 * The lock does not see a table name built at run time, files outside src/, or
 * files that are not .ts. That recall returns no archived fact is covered by
 * the queryMemory case in jme.test.ts.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NAME = "jme_facts_archive";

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

describe("recall code does not read the archive table", () => {
  it("the scan covers the source tree", () => {
    expect(files.length).toBeGreaterThan(300);
  });

  it("only the schema file and jme.ts name the archive table", () => {
    const naming = files.filter((f) => f.text.includes(NAME)).map((f) => f.path);
    expect(naming.sort()).toEqual([join("db", "index.ts"), join("memory", "jme.ts")]);
  });

  it("jme.ts names the archive table only as the target of an INSERT", () => {
    const text = files.find((f) => f.path === join("memory", "jme.ts"))!.text;
    const uses = text.split(NAME).length - 1;
    const inserts = text.match(new RegExp(`INSERT\\s+INTO\\s+${NAME}\\b`, "g")) ?? [];
    expect(uses).toBeGreaterThan(0);
    expect(inserts).toHaveLength(uses);
  });

  it("no statement under src/ selects from or joins the archive table", () => {
    const read = new RegExp(`\\b(?:FROM|JOIN)\\s+["\`]?${NAME}\\b`, "i");
    expect(files.filter((f) => read.test(f.text)).map((f) => f.path)).toEqual([]);
  });
});
