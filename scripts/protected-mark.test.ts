/**
 * The protected-mark check: `.github/workflows/protected-mark.yml` marks a
 * pull request to main whose diff touches a protected path, using main's copy
 * of `.github/protected-paths.json` (the list) and
 * `.github/scripts/protected-mark.mjs` (the matcher and the comment). Pinned
 * here: the list equals IMMUTABLE_FILES / IMMUTABLE_PREFIXES, the matcher
 * agrees with isImmutableCorePath, a file name cannot break out of the
 * comment's code span, and the workflow's shape (trigger, permissions, no
 * actions, event values only through env:). Reads repository files only.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IMMUTABLE_FILES,
  IMMUTABLE_PREFIXES,
  MC_PRIMARY_ROOT,
  isImmutableCorePath,
} from "../src/tools/builtin/immutable-core.js";
import {
  BOT_LOGIN,
  CouldNotCheck,
  LABEL,
  LISTING_CAP,
  MARKER,
  MAX_FILES,
  codeSpan,
  commentBody,
  findMarkComment,
  main,
  planMark,
  touchedPaths,
  type ChangedFile,
  type IssueComment,
  type ProtectedList,
} from "../.github/scripts/protected-mark.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string): string => readFileSync(join(REPO, rel), "utf8");

describe("protected-paths.json equals the code's list", () => {
  const text = read(".github/protected-paths.json");
  const list = JSON.parse(text) as ProtectedList;

  it("every JSON entry is in the code, and every code entry is in the JSON", () => {
    expect(list.files.filter((f) => !IMMUTABLE_FILES.includes(f))).toEqual([]);
    expect(IMMUTABLE_FILES.filter((f) => !list.files.includes(f))).toEqual([]);
    expect(list.prefixes.filter((p) => !IMMUTABLE_PREFIXES.includes(p))).toEqual([]);
    expect(IMMUTABLE_PREFIXES.filter((p) => !list.prefixes.includes(p))).toEqual([]);
  });

  it("is the generated text: same order as the code, two-space JSON, trailing newline", () => {
    expect(IMMUTABLE_FILES.length).toBeGreaterThan(50);
    expect(text).toBe(
      `${JSON.stringify({ files: IMMUTABLE_FILES, prefixes: IMMUTABLE_PREFIXES }, null, 2)}\n`,
    );
  });

  it("the matcher with this list agrees with isImmutableCorePath", () => {
    const samples = [
      ...list.files,
      ...list.files.map((f) => `${f}.bak`),
      ...list.files.map((f) => f.toUpperCase()),
      ...list.prefixes.map((p) => `${p}x.ts`),
      ...list.prefixes.map((p) => `${p.slice(0, -1)}x/y.ts`),
      ...list.prefixes.map((p) => p.slice(0, -1)),
      "src/intel/x.ts",
      "docs/ROADMAP.md",
      "README.md",
    ];
    for (const p of samples) {
      const marked = touchedPaths(list, [{ filename: p }]).length === 1;
      expect(marked, p).toBe(isImmutableCorePath(`${MC_PRIMARY_ROOT}${p}`).immutable);
    }
  });
});

describe("touchedPaths (the matcher)", () => {
  const LIST: ProtectedList = { files: ["src/index.ts", "package.json"], prefixes: ["src/api/", ".github/"] };
  const hit = (files: ChangedFile[]): string[] => touchedPaths(LIST, files);

  it("an exact file is marked; a longer or nested name is not", () => {
    expect(hit([{ filename: "src/index.ts", status: "modified" }])).toEqual(["src/index.ts"]);
    expect(hit([{ filename: "src/index.tsx" }, { filename: "src/index.ts.bak" }, { filename: "lib/src/index.ts" }])).toEqual([]);
  });

  it("a prefix matches at the folder boundary only", () => {
    expect(hit([{ filename: "src/api/x" }])).toEqual(["src/api/x"]);
    expect(hit([{ filename: "src/apix" }, { filename: "src/apix/y.ts" }, { filename: "src/api" }])).toEqual([]);
  });

  it("is case-sensitive, like the code", () => {
    expect(hit([{ filename: "SRC/api/x" }, { filename: "Src/index.ts" }, { filename: "PACKAGE.json" }, { filename: ".GitHub/w.yml" }])).toEqual([]);
  });

  it("a rename INTO a protected path is marked by its new name", () => {
    expect(hit([{ filename: "src/api/new.ts", previous_filename: "src/old.ts", status: "renamed" }])).toEqual(["src/api/new.ts"]);
  });

  it("a rename OUT OF a protected path is marked by its old name", () => {
    expect(hit([{ filename: "src/moved.ts", previous_filename: "src/index.ts", status: "renamed" }])).toEqual(["src/index.ts"]);
  });

  it("a delete and a mode-only change are marked", () => {
    expect(hit([{ filename: "package.json", status: "removed" }])).toEqual(["package.json"]);
    expect(hit([{ filename: ".github/x.sh", status: "changed" }])).toEqual([".github/x.sh"]);
  });

  it("an ordinary file is not marked; an empty change list or an empty protected list marks nothing", () => {
    expect(hit([{ filename: "src/intel/x.ts", status: "added" }])).toEqual([]);
    expect(hit([])).toEqual([]);
    expect(touchedPaths({ files: [], prefixes: [] }, [{ filename: "src/index.ts" }])).toEqual([]);
  });

  it("returns each path once, sorted", () => {
    expect(
      hit([
        { filename: "src/index.ts" },
        { filename: ".github/b.yml", previous_filename: "src/index.ts", status: "renamed" },
        { filename: ".github/a.yml" },
      ]),
    ).toEqual([".github/a.yml", ".github/b.yml", "src/index.ts"]);
  });
});

/** Reads one `- <code span>` line the way CommonMark does; null when the line is not exactly one span. */
function decodeSpanLine(line: string): string | null {
  const m = /^- (`+) ([\s\S]*) \1$/.exec(line);
  if (!m) return null;
  const fence = m[1].length;
  // The span closes at the first backtick run of the fence's length.
  if ((m[2].match(/`+/g) ?? []).some((run) => run.length === fence)) return null;
  return m[2];
}

describe("commentBody / codeSpan (a file name cannot break out)", () => {
  const ch = (code: number): string => String.fromCharCode(code);
  // [file name, what the comment must show]
  const nasty: Array<[string, string]> = (
    [
      ["a`b", "a`b"],
      ["``x``", "``x``"],
      ["`start", "`start"],
      ["end`", "end`"],
      ["line\nbreak", "linebreak"],
      ["cr\r\nlf", "crlf"],
      ["tab\tname", "tabname"],
      [`nul${ch(0)}x`, "nulx"],
      [`esc${ch(0x1b)}[31mred`, "esc[31mred"],
      [`del${ch(0x7f)}c1${ch(0x85)}x`, "delc1x"],
      [`bidi${ch(0x202e)}evil${ch(0x2066)}x`, "bidievilx"],
      [`sep${ch(0x2028)}x${ch(0x2029)}y`, "sepxy"],
      [`zw${ch(0x200b)}a${ch(0x200f)}b${ch(0x061c)}c${ch(0xfeff)}d`, "zwabcd"],
      ["**bold** [link](https://site.example) @ghost <b>x</b>", "**bold** [link](https://site.example) @ghost <b>x</b>"],
      [`${MARKER} inside`, `${MARKER} inside`],
      ["| pipe |", "| pipe |"],
    ] as Array<[string, string]>
  ).map(([name, shown]) => [`.github/${name}`, `.github/${shown}`]);
  const body = commentBody(nasty.map(([name]) => name));
  const lines = body.split("\n");
  const listed = lines.filter((l) => l.startsWith("- "));

  it("the hidden marker is the first line", () => {
    expect(lines[0]).toBe(MARKER);
    expect(commentBody([]).split("\n")[0]).toBe(MARKER);
  });

  it("one listing line per name: no name adds a line", () => {
    expect(listed).toHaveLength(nasty.length);
  });

  it("each line is exactly one code span holding the name without control characters", () => {
    listed.forEach((line, i) => {
      expect(decodeSpanLine(line), line).toBe(nasty[i][1]);
    });
  });

  it("codeSpan picks a fence longer than any backtick run in the name and pads it", () => {
    expect(codeSpan("plain")).toBe("` plain `");
    expect(codeSpan("a`b")).toBe("`` a`b ``");
    expect(codeSpan("x```y`")).toBe("```` x```y` ````");
  });

  it("caps the listing with 'and N more'", () => {
    const many = Array.from({ length: LISTING_CAP + 7 }, (_, i) => `src/api/f${String(i).padStart(3, "0")}.ts`);
    const b = commentBody(many).split("\n");
    expect(b.filter((l) => /^- `/.test(l))).toHaveLength(LISTING_CAP);
    expect(b).toContain("- and 7 more");
    expect(commentBody(many.slice(0, LISTING_CAP))).not.toMatch(/more/);
  });

  it("names the commit only when given a full hex sha; says when nothing is touched any more", () => {
    expect(commentBody(["src/index.ts"], "a".repeat(40))).toContain(`as of commit ${"a".repeat(40)}`);
    expect(commentBody(["src/index.ts"], "main; rm")).not.toContain("as of commit");
    expect(commentBody([])).toMatch(/no longer touches a protected path/);
  });
});

describe("findMarkComment / planMark", () => {
  const LIST: ProtectedList = { files: ["src/index.ts"], prefixes: ["src/api/"] };
  const bot = (id: number, body: string): IssueComment => ({ id, body, user: { login: BOT_LOGIN, type: "Bot" } });
  const pr = (changed: number, labels: string[] = []) => ({
    changed_files: changed,
    labels: labels.map((name) => ({ name })),
    head: { sha: "b".repeat(40) },
  });
  const touching: ChangedFile[] = [{ filename: "src/index.ts" }, { filename: "README.md" }];
  const plain: ChangedFile[] = [{ filename: "README.md" }];

  it("finds only the bot's comment that starts with the marker", () => {
    const forged: IssueComment = { id: 1, body: `${MARKER}\nforged`, user: { login: "someone", type: "User" } };
    const other = bot(2, "unrelated");
    expect(findMarkComment([forged, other])).toBeNull();
    expect(findMarkComment([forged, other, bot(3, `${MARKER}\nx`)])?.id).toBe(3);
  });

  it("does not take a marker comment from another app's bot", () => {
    const otherApp: IssueComment = { id: 4, body: `${MARKER}\nx`, user: { login: "other-app[bot]", type: "Bot" } };
    expect(findMarkComment([otherApp])).toBeNull();
  });

  it("touched, no label, no comment: add the label, create the comment", () => {
    const p = planMark({ list: LIST, pr: pr(2), files: touching, comments: [] });
    expect(p).toMatchObject({ touched: ["src/index.ts"], label: "add", comment: "create", commentId: null });
    expect(p.body.startsWith(MARKER)).toBe(true);
  });

  it("touched, labelled, same comment: nothing to change; a forged marker comment is not reused", () => {
    const body = commentBody(["src/index.ts"], "b".repeat(40));
    const p = planMark({ list: LIST, pr: pr(2, [LABEL]), files: touching, comments: [bot(9, body)] });
    expect(p).toMatchObject({ label: "keep", comment: "none", commentId: 9 });
    const forged: IssueComment = { id: 5, body, user: { login: "someone", type: "User" } };
    expect(planMark({ list: LIST, pr: pr(2, [LABEL]), files: touching, comments: [forged] })).toMatchObject({ comment: "create", commentId: null });
  });

  it("a later push no longer touches: remove the label, update the comment in place", () => {
    const p = planMark({ list: LIST, pr: pr(1, [LABEL]), files: plain, comments: [bot(9, `${MARKER}\nold`)] });
    expect(p).toMatchObject({ touched: [], label: "remove", comment: "update", commentId: 9 });
    expect(p.body).toMatch(/no longer touches/);
  });

  it("never touched: no label, no comment", () => {
    expect(planMark({ list: LIST, pr: pr(1), files: plain, comments: [] })).toMatchObject({ label: "keep", comment: "none" });
  });

  it("could not check: count mismatch, more than the listing cap, an empty or malformed list", () => {
    expect(() => planMark({ list: LIST, pr: pr(3), files: touching, comments: [] })).toThrow(CouldNotCheck);
    const big = Array.from({ length: MAX_FILES }, (_, i) => ({ filename: `f${i}` }));
    expect(() => planMark({ list: LIST, pr: pr(MAX_FILES + 1), files: big, comments: [] })).toThrow(CouldNotCheck);
    expect(() => planMark({ list: LIST, pr: pr(MAX_FILES), files: big, comments: [] })).not.toThrow();
    expect(() => planMark({ list: { files: [], prefixes: [] }, pr: pr(1), files: plain, comments: [] })).toThrow(CouldNotCheck);
    expect(() => planMark({ list: { files: ["a"], prefixes: ["src/api"] }, pr: pr(1), files: plain, comments: [] })).toThrow(CouldNotCheck);
  });

  it("the module imports node built-ins only", () => {
    const src = read(".github/scripts/protected-mark.mjs");
    const specs = [...src.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    expect(specs.filter((s) => !s.startsWith("node:"))).toEqual([]);
  });
});

describe("main (the workflow entry) on a temp folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "protected-mark-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name: string, value: unknown): void => writeFileSync(join(dir, name), JSON.stringify(value));

  it("flattens the paged listings, writes body.md and exactly the three step outputs", () => {
    const sha = "c".repeat(40);
    put("protected-paths.json", { files: ["src/index.ts"], prefixes: ["src/api/"] });
    put("pr.json", { changed_files: 3, labels: [], head: { sha } });
    put("files.json", [
      [{ filename: "src/index.ts" }, { filename: "README.md" }],
      [{ filename: "src/api/x.ts", previous_filename: "docs/a.md", status: "renamed" }],
    ]);
    put("comments.json", [
      [{ id: 1, body: "hi", user: { login: "someone", type: "User" } }],
      [{ id: 7, body: `${MARKER}\nold`, user: { login: BOT_LOGIN, type: "Bot" } }],
    ]);
    const out = join(dir, "out.txt");
    main(dir, out);
    expect(readFileSync(out, "utf8")).toBe("label=add\ncomment=update\ncomment_id=7\n");
    expect(readFileSync(join(dir, "body.md"), "utf8")).toBe(commentBody(["src/api/x.ts", "src/index.ts"], sha));
  });
});

/** Every `run:` script of a workflow, block scalars and one-liners. */
function runBlocks(text: string): string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    if (!/^[|>][-+]?$/.test(m[2])) {
      blocks.push(m[2]);
      continue;
    }
    const body: string[] = [];
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (l.trim() !== "" && l.length - l.trimStart().length <= indent) {
        i--;
        break;
      }
      body.push(l.trim());
    }
    blocks.push(body.join("\n").trim());
  }
  return blocks;
}

/** The keys directly under the first line matching `header`, as trimmed lines. */
function childKeys(text: string, header: RegExp): string[] {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => header.test(l));
  if (at < 0) return [];
  const indent = lines[at].length - lines[at].trimStart().length;
  const out: string[] = [];
  let child = -1;
  for (const l of lines.slice(at + 1)) {
    if (l.trim() === "" || l.trimStart().startsWith("#")) continue;
    const ind = l.length - l.trimStart().length;
    if (ind <= indent) break;
    if (child < 0) child = ind;
    if (ind === child) out.push(l.trim());
  }
  return out;
}

describe("protected-mark.yml (checked as text)", () => {
  const wf = read(".github/workflows/protected-mark.yml");
  const runs = runBlocks(wf);

  it("has run steps to check (the parse is not vacuous)", () => {
    expect(runs.length).toBe(4);
  });

  it("the only trigger is pull_request_target on main", () => {
    expect(childKeys(wf, /^on:\s*$/).map((k) => k.replace(/:.*$/, ""))).toEqual(["pull_request_target"]);
    expect(wf).not.toMatch(/^\s*(?:pull_request|push|workflow_run|workflow_dispatch|issue_comment|schedule)\s*:/m);
    expect(childKeys(wf, /^ {2}pull_request_target:\s*$/)).toEqual([
      "branches: [main]",
      "types: [opened, synchronize, reopened, ready_for_review, unlabeled, edited]",
    ]);
  });

  it("permissions: {} at the top and exactly three job permissions", () => {
    expect(wf).toMatch(/^permissions: \{\}$/m);
    expect([...wf.matchAll(/^\s*permissions\s*:/gm)]).toHaveLength(2);
    expect(childKeys(wf, /^ {4}permissions:\s*$/).sort()).toEqual(["contents: read", "issues: write", "pull-requests: write"]);
  });

  it("uses no action and fetches no repository tree", () => {
    expect(wf).not.toMatch(/\buses\b/);
    expect(wf).not.toMatch(/checkout/i);
  });

  it("no secret other than GITHUB_TOKEN", () => {
    const names = [...wf.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => n !== "GITHUB_TOKEN")).toEqual([]);
  });

  it("${{ appears only on the known env: and concurrency lines (none in a run script)", () => {
    const lines = wf
      .split("\n")
      .filter((l) => l.includes("${{"))
      .map((l) => l.trim());
    expect(lines).toEqual([
      "group: protected-mark-${{ github.event.pull_request.number }}",
      "GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      "REPO: ${{ github.repository }}",
      "PR: ${{ github.event.pull_request.number }}",
      "BASE_REF: ${{ github.event.pull_request.base.ref }}",
      "LABEL_ACTION: ${{ steps.plan.outputs.label }}",
      "COMMENT_ACTION: ${{ steps.plan.outputs.comment }}",
      "COMMENT_ID: ${{ steps.plan.outputs.comment_id }}",
    ]);
  });

  it("every run block starts with set -euo pipefail", () => {
    for (const r of runs) expect(r.split("\n")[0], r).toBe("set -euo pipefail");
  });

  it("the list and the matcher are fetched from the base ref, never the head", () => {
    expect(wf).toContain("BASE_REF: ${{ github.event.pull_request.base.ref }}");
    for (const path of [".github/protected-paths.json", ".github/scripts/protected-mark.mjs"]) {
      const line = wf.split("\n").find((l) => l.includes(`contents/${path}`));
      expect(line, path).toBeDefined();
      expect(line).toContain(`contents/${path}?ref=refs/heads/$BASE_REF"`);
    }
    expect(wf).not.toMatch(/head\.(?:ref|sha|repo)|refs\/pull|merge_commit_sha/);
    expect(wf).toContain('node "$RUNNER_TEMP/protected-mark/protected-mark.mjs"');
  });
});
