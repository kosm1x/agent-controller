/**
 * scripts/build-docs.sh — which docs/*.md files reach the generated docs.
 * Each test copies the script into a throwaway folder (the script finds its
 * root from its own location) and runs the copy there, so only that folder's
 * docs/ and public/docs/ are read and written.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "build-docs.sh");

let root = "";
const write = (rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
const link = (rel: string, target: string): void => symlinkSync(target, join(root, rel));
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");

function build(pathPrefix = ""): { status: number | null; stdout: string; stderr: string } {
  mkdirSync(join(root, "scripts"), { recursive: true });
  copyFileSync(SCRIPT, join(root, "scripts/build-docs.sh"));
  const r = spawnSync("bash", [join(root, "scripts/build-docs.sh")], {
    cwd: root,
    env: { PATH: `${pathPrefix}${process.env.PATH ?? "/usr/bin:/bin"}`, HOME: root, LC_ALL: "C" },
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "build-docs-"));
  write("docs/a.md", "# Alpha\n");
  write("docs/evolution-log/EVOLUTION-LOG.md", "# Evolution log\nentry-inside\n");
  link("docs/EVOLUTION-LOG.md", "evolution-log/EVOLUTION-LOG.md");
  write("outside/secret.md", "# Outside\nentry-outside\n");
  link("docs/outside.md", "../outside/secret.md");
  write("docs-other/x.md", "# Sibling\nentry-sibling\n");
  link("docs/sibling.md", "../docs-other/x.md");
  link("docs/dangling.md", "evolution-log/missing.md");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("build-docs.sh — the docs it lists", () => {
  it("keeps a regular file and a link inside docs/; skips a link outside docs/ and a dangling link", () => {
    const r = build();
    expect(r.status, r.stderr).toBe(0);

    const full = read("public/docs/llms-full.txt");
    const files = full.split("\n").filter((l) => l.startsWith("# FILE: "));
    expect(files).toEqual(["# FILE: docs/EVOLUTION-LOG.md", "# FILE: docs/a.md"]);
    expect(full).toContain("entry-inside");
    expect(full).not.toContain("entry-outside");
    expect(full).not.toContain("entry-sibling");

    const index = read("public/docs/llms.txt");
    expect(index).toContain("- [EVOLUTION-LOG.md](/docs/raw/EVOLUTION-LOG.md): Evolution log");
    expect(index).toContain("- [a.md](/docs/raw/a.md): Alpha");
    for (const name of ["outside.md", "sibling.md", "dangling.md"]) expect(index).not.toContain(name);

    const html = read("public/docs/index.html");
    expect(html.split("\n").filter((l) => l.startsWith("  {name:"))).toEqual([
      "  {name:'EVOLUTION-LOG.md', title:'Evolution log'},",
      "  {name:'a.md', title:'Alpha'},",
    ]);
    expect(r.stdout).toContain("(2 docs)");
  });

  it("prints one line to stderr for each link it skips as outside docs/", () => {
    const r = build();
    const lines = r.stderr.split("\n").filter((l) => l !== "");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[build-docs\] skipped .*\/docs\/outside\.md: its real path .*\/outside\/secret\.md is outside /);
    expect(lines[1]).toMatch(/^\[build-docs\] skipped .*\/docs\/sibling\.md: its real path .*\/docs-other\/x\.md is outside /);
  });

  it("stops with a non-zero exit and writes no bundle when listing docs/ fails", () => {
    // A stand-in `find` in the temp folder, first on PATH, that fails.
    write("bin/find", "#!/bin/sh\necho 'find: stand-in failure' >&2\nexit 3\n");
    chmodSync(join(root, "bin/find"), 0o755);
    const r = build(`${join(root, "bin")}:`);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("[build-docs] listing ");
    for (const file of ["llms-full.txt", "llms.txt", "index.html"]) {
      expect(existsSync(join(root, "public/docs", file)), file).toBe(false);
    }
  });
});
