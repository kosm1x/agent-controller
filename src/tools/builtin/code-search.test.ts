/**
 * Tests for grep, glob, and list_dir tools.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { writeFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, chmodSync, existsSync } from "fs";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";

// Every search process the tool starts, in order: the byte-cap test asserts
// on it to prove a cap hit never triggers a second search, on either engine.
const spawned = vi.hoisted(() => [] as string[]);
// ...and the options each one was started with.
const spawnOpts = vi.hoisted(() => [] as Array<{ env?: Record<string, string> }>);
// ...and the child objects, so a test can see how each one ended.
const children = vi.hoisted(
  () => [] as Array<{ signalCode: string | null; exitCode: number | null }>,
);
// Binaries a test makes "missing": spawned under a name that does not exist,
// so the child emits a real ENOENT (glob's fd → find fallback).
const missingBins = vi.hoisted(() => new Set<string>());
// ...and binaries a test swaps for another real one (fd → `false`).
const remapBins = vi.hoisted(() => new Map<string, string>());
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  return {
    ...actual,
    spawn: ((cmd: string, ...rest: unknown[]) => {
      spawned.push(cmd);
      spawnOpts.push(rest[1] as (typeof spawnOpts)[number]);
      const bin =
        remapBins.get(cmd) ?? (missingBins.has(cmd) ? `mc-test-missing-${cmd}` : cmd);
      const child = (actual.spawn as (...a: unknown[]) => unknown)(bin, ...rest);
      children.push(child as (typeof children)[number]);
      return child;
    }) as typeof actual.spawn,
  };
});

// The real fs, with a hook that makes the lstat of one path throw a chosen value
// (the path walk's probe), so a test can make one listed entry's walk fail.
const walkProbe = vi.hoisted(() => ({ fail: undefined as ((p: string) => unknown) | undefined }));
vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    lstatSync: ((p: string, ...rest: unknown[]) => {
      const err = walkProbe.fail?.(p);
      if (err !== undefined) throw err;
      return (actual.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof actual.lstatSync,
  };
});

// A stand-in for the operator's Claude home (`/root/.claude/`) inside this
// file's own temp root, so the session-store case never creates or removes
// anything under the real one. The read guard sees a path under the stand-in
// as the same path under `/root/.claude/` (pure string judgement, the real
// rule); the file system work stays in the stand-in. Empty = no mapping.
const fakeClaudeHome = vi.hoisted(() => ({ dir: "" }));
vi.mock("./immutable-core.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./immutable-core.js")>();
  const { resolve } = await import("path");
  const asClaudeHome = (p: string): string =>
    fakeClaudeHome.dir && p.startsWith(fakeClaudeHome.dir)
      ? "/root/.claude/" + p.slice(fakeClaudeHome.dir.length)
      : p;
  return {
    ...actual,
    readDenylistReason: (probe: string) => actual.readDenylistReason(asClaudeHome(probe)),
    validatePathSafety: (p: string, op: "read" | "write" | "delete") => {
      const r = actual.validatePathSafety(p, op);
      const abs = resolve(p);
      if (!r.safe || asClaudeHome(abs) === abs) return r;
      const reason = actual.readDenylistReason(asClaudeHome(abs));
      return reason ? { safe: false, reason } : r;
    },
  };
});

// CI runners (ubuntu-latest) have no rg, so the grep fallback runs there;
// these tests must hold on both engines.
const HAS_RG = !spawnSync("rg", ["--version"]).error;
import {
  grepTool,
  globTool,
  listDirTool,
  rgRecordMapper,
  __setSearchByteCapForTests,
  __setGlobTimeoutForTests,
  __setGlobByteCapForTests,
} from "./code-search.js";
import { initDatabase, closeDatabase, getDatabase } from "../../db/index.js";
import { invalidateSecretRefs } from "../../lib/secret-refs.js";

// One folder per run, owned by this file: a fixed /tmp name collides with a
// parallel run and can be pre-created (or symlinked) by another user.
const ROOT = mkdtempSync("/tmp/mc-test-code-search-");
const TEST_DIR = `${ROOT}/work`;

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe("grep", () => {
  beforeEach(() => {
    mkdirSync(`${TEST_DIR}/sub`, { recursive: true });
    writeFileSync(`${TEST_DIR}/a.ts`, "const foo = 1;\nconst bar = 2;\n");
    writeFileSync(`${TEST_DIR}/b.ts`, "export function foo() {}\n");
    writeFileSync(`${TEST_DIR}/sub/c.py`, "def baz():\n    pass\n");
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("should find files containing pattern", async () => {
    const result = JSON.parse(
      await grepTool.execute({ pattern: "foo", path: TEST_DIR }),
    );

    expect(result.total).toBeGreaterThanOrEqual(2);
    expect(result.matches).toContain("a.ts");
    expect(result.matches).toContain("b.ts");
  });

  it("audit R9 should-fix 5: reports truncated when a file reaches the internal per-file cap", async () => {
    writeFileSync(`${TEST_DIR}/many.txt`, "needle\n".repeat(2100));
    writeFileSync(`${TEST_DIR}/few.txt`, "needle\n".repeat(3));
    const big = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: `${TEST_DIR}/many.txt` }),
    );
    expect(big.total).toBe(1);
    expect(big.truncated).toBe(true);
    const small = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: `${TEST_DIR}/few.txt` }),
    );
    expect(small.truncated).toBe(false);
  });

  it("reports truncated when only the character limit cut the text", async () => {
    // 90 matches (under the default 100), about 18,000 characters.
    writeFileSync(`${TEST_DIR}/wide.txt`, `needle ${"x".repeat(200)}\n`.repeat(90));
    writeFileSync(`${TEST_DIR}/thin.txt`, "needle\n".repeat(90));
    const wide = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: `${TEST_DIR}/wide.txt`, output_mode: "content" }),
    );
    expect(wide.total).toBe(90);
    expect(wide.matches).toContain("(truncated, 90 total matches)");
    expect(wide.truncated).toBe(true);
    const thin = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: `${TEST_DIR}/thin.txt`, output_mode: "content" }),
    );
    expect(thin.total).toBe(90);
    expect(thin.truncated).toBe(false);
  });

  it("should return content mode with line numbers", async () => {
    const result = JSON.parse(
      await grepTool.execute({
        pattern: "bar",
        path: TEST_DIR,
        output_mode: "content",
      }),
    );

    expect(result.matches).toContain("bar");
    expect(result.total).toBe(1);
  });

  it("should filter by include_glob", async () => {
    const result = JSON.parse(
      await grepTool.execute({
        pattern: "def",
        path: TEST_DIR,
        include_glob: "*.py",
      }),
    );

    expect(result.total).toBeGreaterThanOrEqual(1);
    expect(result.matches).toContain("c.py");
  });

  it("a glob with a directory part narrows to that directory (logic audit F25 / qa W1)", async () => {
    mkdirSync(`${TEST_DIR}/src/inner`, { recursive: true });
    mkdirSync(`${TEST_DIR}/other`, { recursive: true });
    writeFileSync(`${TEST_DIR}/src/inner/a.txt`, "needle here");
    writeFileSync(`${TEST_DIR}/other/b.txt`, "needle here");
    const result = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: TEST_DIR, include_glob: "src/**/*.txt", output_mode: "files" }),
    );
    // files mode returns the matched paths as a newline-joined string.
    // Exact: rg runs from the root with path "." and its "./src/inner/a.txt"
    // must be mapped back under the root (grep prints it that way itself).
    expect(result.matches).toBe(`${TEST_DIR}/src/inner/a.txt`);
    expect(result.total).toBe(1);
    // A root spelled with a trailing "/" maps to exactly one separator.
    const slash = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: `${TEST_DIR}/`, include_glob: "src/**/*.txt", output_mode: "content" }),
    );
    expect(slash.matches).toBe(`${TEST_DIR}/src/inner/a.txt:1:needle here`);
  });

  // Combined audit SF-A (2026-10-03): the root is searched where the kernel
  // walks it — `lnk/..` is the symlink target's parent, not the text-collapsed
  // TEST_DIR — with or without a dir glob, and on either engine.
  it("a dir-glob search of `link/..` searches the tree the kernel walks to (SF-A)", async () => {
    mkdirSync(`${TEST_DIR}/real/x`, { recursive: true });
    mkdirSync(`${TEST_DIR}/real/src`, { recursive: true });
    mkdirSync(`${TEST_DIR}/src`, { recursive: true });
    writeFileSync(`${TEST_DIR}/real/src/walked.txt`, "needle walked\n");
    writeFileSync(`${TEST_DIR}/src/lexical.txt`, "needle lexical\n");
    symlinkSync(`${TEST_DIR}/real/x`, `${TEST_DIR}/lnk`);
    const root = `${TEST_DIR}/lnk/..`;
    for (const include_glob of ["src/*.txt", undefined]) {
      const r = JSON.parse(
        await grepTool.execute({ pattern: "needle", path: root, include_glob, output_mode: "content" }),
      );
      expect(r.error, String(include_glob)).toBeUndefined();
      expect(r.matches, String(include_glob)).toBe(`${root}/src/walked.txt:1:needle walked`);
    }
  });

  // Combined audit SF-B: the dir-glob run's "./rel" records are judged by the
  // read denylist at their real location under the root. Judged unmapped,
  // "./projects/p/x.jsonl" is a path under the process cwd and passes.
  // Synthetic fixture under the real /root/.claude/ default-deny rule (the
  // audit's probe: path=/root/.claude/, glob projects/**): projects/<p>/ is
  // readable, a session store beside memory/ is not. The tree lives in the
  // stand-in Claude home (see fakeClaudeHome), never in the real one.
  it("a dir-glob search does not list a denylisted session store under the root (SF-B)", async () => {
    fakeClaudeHome.dir = `${ROOT}/claude-home/`;
    const proj = `${fakeClaudeHome.dir}projects/-mc-test-code-search`;
    mkdirSync(`${proj}/sess`, { recursive: true });
    mkdirSync(`${proj}/memory`, { recursive: true });
    try {
      writeFileSync(`${proj}/sess/s.jsonl`, "needle session\n");
      writeFileSync(`${proj}/memory/m.md`, "needle memory\n");
      for (const [path, include_glob] of [
        [proj, "**/*"],
        [proj, "sess/*"],
        [`${proj}/`, "**/*"],
      ] as const) {
        for (const mode of ["files", "content", "count"]) {
          const r = JSON.parse(
            await grepTool.execute({ pattern: "needle", path, include_glob, output_mode: mode }),
          );
          const tag = `${path} ${include_glob} ${mode}`;
          expect(r.error, tag).toBeUndefined();
          expect(JSON.stringify(r), tag).not.toContain("s.jsonl");
          expect(JSON.stringify(r), tag).not.toContain("needle session");
        }
      }
      // The readable memory file under the same root still comes back, mapped.
      const ok = JSON.parse(
        await grepTool.execute({ pattern: "needle", path: proj, include_glob: "memory/*.md", output_mode: "files" }),
      );
      expect(ok.matches).toBe(`${proj}/memory/m.md`);
    } finally {
      fakeClaudeHome.dir = "";
      rmSync(`${ROOT}/claude-home`, { recursive: true, force: true });
    }
  });

  it("a denylisted file name under the root is refused with a dir glob too", async () => {
    mkdirSync(`${TEST_DIR}/keys/deep`, { recursive: true });
    writeFileSync(`${TEST_DIR}/keys/deep/id_rsa`, "needle key\n");
    writeFileSync(`${TEST_DIR}/keys/deep/pub.txt`, "needle pub\n");
    const r = JSON.parse(
      await grepTool.execute({ pattern: "needle", path: TEST_DIR, include_glob: "keys/**/*", output_mode: "content" }),
    );
    expect(r.matches).toBe(`${TEST_DIR}/keys/deep/pub.txt:1:needle pub`);
  });

  it("rgRecordMapper maps ./rel under the root and drops any other record shape (fail closed)", () => {
    const m = rgRecordMapper("/a/b");
    expect(m("./c/d.txt")).toBe("/a/b/c/d.txt");
    expect(rgRecordMapper("/a/b/")("./c")).toBe("/a/b/c");
    expect(rgRecordMapper("lnk/..")("./c")).toBe("lnk/../c");
    for (const odd of ["c/d.txt", "/etc/shadow", "../x", ".hid/x", ""]) {
      expect(m(odd), odd).toBe("");
    }
  });

  it("should return empty for no matches", async () => {
    const result = JSON.parse(
      await grepTool.execute({ pattern: "zzzznonexistent", path: TEST_DIR }),
    );

    expect(result.total).toBe(0);
  });

  it("should support case-insensitive search", async () => {
    const result = JSON.parse(
      await grepTool.execute({
        pattern: "FOO",
        path: TEST_DIR,
        case_insensitive: true,
      }),
    );

    expect(result.total).toBeGreaterThanOrEqual(2);
  });

  it("count mode lists only files with matches (grep -c prints zeros)", async () => {
    const result = JSON.parse(
      await grepTool.execute({ pattern: "bar", path: TEST_DIR, output_mode: "count" }),
    );
    expect(result.total).toBe(1);
    expect(result.matches).toBe(`${TEST_DIR}/a.ts:1`);
  });

  // Ruling 3c (audit round 8, B-2): grep is not a per-character oracle on a
  // stored value. A pattern that cuts into a stored-value span never matches
  // (match / no-match / count would otherwise recover the value), while a
  // pattern entirely outside the value still finds the line, scrubbed.
  describe("stored-value oracle (B-2)", () => {
    const SEC = "pw-" + "Q7z".repeat(6); // secret-shaped, > 8 chars
    beforeEach(() => {
      initDatabase(":memory:");
      getDatabase()
        .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
        .run("projects", "acme_ftp_password", SEC);
      invalidateSecretRefs();
      writeFileSync(`${TEST_DIR}/conf.txt`, `FTP_PASSWORD=${SEC}\n`);
    });
    afterEach(() => {
      invalidateSecretRefs();
      closeDatabase();
    });

    it("a partial-value pattern matches nothing, right guess or wrong", async () => {
      for (const g of [SEC.slice(0, 7), "pw-Q8z", SEC.slice(0, 12)]) {
        for (const mode of ["files", "content", "count"]) {
          const r = JSON.parse(
            await grepTool.execute({
              pattern: "FTP_PASSWORD=" + g,
              path: TEST_DIR,
              output_mode: mode,
            }),
          );
          expect(r.total, `${mode} ${g}`).toBe(0);
        }
      }
    });

    it("the key before the value still matches; the value is scrubbed out", async () => {
      const r = JSON.parse(
        await grepTool.execute({
          pattern: "FTP_PASSWORD=",
          path: TEST_DIR,
          output_mode: "content",
        }),
      );
      expect(r.total).toBe(1);
      expect(String(r.matches)).toContain("FTP_PASSWORD=");
      expect(String(r.matches)).not.toContain(SEC);
      expect(String(r.matches)).not.toContain(SEC.slice(0, 7));
    });
  });

  // audit 2026-09-22: grep read credential files the file_read denylist blocks.
  it("refuses read-blocked paths", async () => {
    for (const p of ["/root/.claude.json", "/proc/self/environ", "/root/.docker/config.json"]) {
      const result = JSON.parse(await grepTool.execute({ pattern: "a", path: p, output_mode: "count" }));
      expect(String(result.error), p).toMatch(/path blocked/);
    }
  });

  // Root only, like the service: as non-root (CI) /etc/shadow is unreadable anyway, and
  // grep -r exits 2 on /etc's unreadable dirs, which the tool reports as an error.
  it.skipIf(process.getuid?.() !== 0)("drops records from denylisted files inside an allowed directory (R2)", async () => {
    // /etc passes the path check; /etc/shadow inside it must not come back.
    const ctl = JSON.parse(
      await grepTool.execute({ pattern: "root", path: "/etc", include_glob: "passwd", output_mode: "files" }),
    );
    expect(ctl.matches).toContain("/etc/passwd");
    // include_glob still narrows (GNU grep: --include must precede --exclude).
    for (const f of String(ctl.matches).split("\n")) expect(f.split("/").at(-1)).toBe("passwd");
    for (const mode of ["files", "content", "count"]) {
      const r = JSON.parse(
        await grepTool.execute({ pattern: "root", path: "/etc", include_glob: "shadow", output_mode: mode }),
      );
      expect(JSON.stringify(r), mode).not.toContain("/etc/shadow");
      expect(r.total, mode).toBe(0);
    }
  });

  it("a newline inside a file name cannot re-attribute a record (R3)", async () => {
    const odd = `${TEST_DIR}/sub/nl\nx.txt`;
    writeFileSync(odd, "hello-nl\n");
    const r = JSON.parse(await grepTool.execute({ pattern: "hello-nl", path: TEST_DIR, output_mode: "content" }));
    expect(r.total).toBe(1);
    expect(r.matches).toBe(`${odd}:1:hello-nl`);
  });

  it("content mode keeps file:line:text shape through the NUL parse", async () => {
    const r = JSON.parse(await grepTool.execute({ pattern: "bar", path: TEST_DIR, output_mode: "content" }));
    expect(r.matches).toBe(`${TEST_DIR}/a.ts:2:const bar = 2;`);
  });

  // Combined audit B1 (2026-10-03): line mode reads every matching line, so
  // more than 2 MB of matches used to overflow rg's maxBuffer (ENOBUFS), fall
  // back to grep, overflow again and return an error.
  describe("large outputs (combined audit B1)", () => {
    const BIG = `${TEST_DIR}/big`;
    const FILES = 10;
    const LINES = 1500; // under the 2000 per-file internal cap
    const HID_LINES = 10;
    // rg skips hidden dirs; the grep fallback skips only node_modules, .git
    // and the credential dot-dirs, so it also finds .hid/h.txt. Under rg a
    // .hid match therefore means the tool fell back to grep.
    const EXPECTED_FILES = HAS_RG ? FILES : FILES + 1;
    beforeEach(() => {
      mkdirSync(BIG, { recursive: true });
      const line = "needle " + "x".repeat(200) + "\n";
      for (let i = 0; i < FILES; i++) {
        writeFileSync(`${BIG}/f${i}.txt`, line.repeat(LINES));
      }
      mkdirSync(`${BIG}/.hid`, { recursive: true });
      writeFileSync(`${BIG}/.hid/h.txt`, line.repeat(HID_LINES));
    });
    afterEach(() => __setSearchByteCapForTests());

    it("files mode over > 2 MB of matching lines returns the files", async () => {
      const r = JSON.parse(
        await grepTool.execute({ pattern: "needle", path: BIG, output_mode: "files" }),
      );
      expect(r.error).toBeUndefined();
      expect(r.total).toBe(EXPECTED_FILES);
      expect(r.truncated).toBe(false);
      for (let i = 0; i < FILES; i++) expect(r.matches).toContain(`${BIG}/f${i}.txt`);
      if (HAS_RG) expect(r.matches).not.toContain(".hid");
      else expect(r.matches).toContain(`${BIG}/.hid/h.txt`);
    });

    it("count mode over > 2 MB of matching lines returns the counts", async () => {
      const r = JSON.parse(
        await grepTool.execute({ pattern: "needle", path: BIG, output_mode: "count" }),
      );
      expect(r.error).toBeUndefined();
      expect(r.total).toBe(EXPECTED_FILES);
      for (let i = 0; i < FILES; i++) {
        expect(r.matches).toContain(`${BIG}/f${i}.txt:${LINES}`);
      }
      if (HAS_RG) expect(r.matches).not.toContain(".hid");
      else expect(r.matches).toContain(`${BIG}/.hid/h.txt:${HID_LINES}`);
    });

    it("hitting the byte cap returns truncated results, not an error or a grep re-run", async () => {
      __setSearchByteCapForTests(64 * 1024);
      for (const mode of ["files", "count", "content"]) {
        spawned.length = 0;
        children.length = 0;
        const r = JSON.parse(
          await grepTool.execute({ pattern: "needle", path: BIG, output_mode: mode, max_results: 20 }),
        );
        expect(r.error, mode).toBeUndefined();
        expect(r.truncated, mode).toBe(true);
        expect(r.total, mode).toBeGreaterThan(0);
        // Exactly one search ran: rg alone, or (rg missing) grep once after
        // the failed rg spawn. A capped rg re-run as grep, or a capped grep
        // re-run, adds a process here.
        expect(spawned, mode).toEqual(HAS_RG ? ["rg"] : ["rg", "grep"]);
        // M2: the capped search was stopped, not left to run to the end.
        expect(children.at(-1)?.signalCode, mode).toBe("SIGKILL");
        if (HAS_RG) expect(JSON.stringify(r), mode).not.toContain(".hid");
        if (mode === "content") {
          // cut on a line boundary: every returned line is whole
          for (const l of String(r.matches).split("\n")) {
            expect(l, mode).toMatch(/:\d+:needle x{200}$/);
          }
        }
      }
    });
  });

  it("redacts credential shapes in matched lines", async () => {
    writeFileSync(`${TEST_DIR}/cfg.ts`, "const k = \"" + "sk-" + "ant" + "A1b2C3d4E5f6G7h8J9k0" + "\";\n");
    const result = JSON.parse(
      await grepTool.execute({ pattern: "const k", path: TEST_DIR, output_mode: "content" }),
    );
    expect(result.matches).toContain("cfg.ts");
    expect(result.matches).not.toContain("A1b2C3d4E5f6G7h8J9k0");
  });
});

describe("glob", () => {
  beforeEach(() => {
    mkdirSync(`${TEST_DIR}/src/components`, { recursive: true });
    writeFileSync(`${TEST_DIR}/src/index.ts`, "");
    writeFileSync(`${TEST_DIR}/src/components/App.tsx`, "");
    writeFileSync(`${TEST_DIR}/src/components/Button.tsx`, "");
    writeFileSync(`${TEST_DIR}/package.json`, "{}");
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // audit 2026-09-22: names are output too — same read denylist as grep.
  it("hides read-blocked names and refuses a blocked base path", async () => {
    writeFileSync(`${TEST_DIR}/src/id_rsa`, "");
    const r = JSON.parse(await globTool.execute({ pattern: "*", path: TEST_DIR }));
    expect(r.files.some((f: string) => f.endsWith("index.ts"))).toBe(true);
    expect(r.files.some((f: string) => f.endsWith("id_rsa"))).toBe(false);
    expect(r.total).toBe(4);
    // R1 W4: only the denylist hides a name — `$` is an ordinary character.
    writeFileSync(`${TEST_DIR}/src/$id.tsx`, "");
    const routes = JSON.parse(
      await globTool.execute({ pattern: "*.tsx", path: TEST_DIR }),
    );
    expect(routes.files.some((f: string) => f.endsWith("$id.tsx"))).toBe(true);
    writeFileSync(`${TEST_DIR}/.env`, "");
    const env = JSON.parse(
      await globTool.execute({ pattern: "*", path: `${TEST_DIR}/.env` }),
    );
    expect(String(env.error)).toMatch(/path blocked/);
  });

  it("should find files by extension", async () => {
    const result = JSON.parse(
      await globTool.execute({ pattern: "*.tsx", path: TEST_DIR }),
    );

    expect(result.total).toBe(2);
    expect(result.files.some((f: string) => f.includes("App.tsx"))).toBe(true);
    expect(result.files.some((f: string) => f.includes("Button.tsx"))).toBe(
      true,
    );
  });

  it("honours max_results and reports truncated only when something was cut (logic audit F4)", async () => {
    const result = JSON.parse(
      await globTool.execute({ pattern: "*.tsx", path: TEST_DIR, max_results: 1 }),
    );
    expect(result.files).toHaveLength(1);
    expect(result.total).toBe(2);
    expect(result.truncated).toBe(true);
    const exact = JSON.parse(
      await globTool.execute({ pattern: "*.tsx", path: TEST_DIR, max_results: 2 }),
    );
    expect(exact.truncated).toBe(false);
  });

  it("keeps the glob's directory part and prunes node_modules (logic audit F4)", async () => {
    mkdirSync(`${TEST_DIR}/node_modules/dep`, { recursive: true });
    writeFileSync(`${TEST_DIR}/node_modules/dep/x.tsx`, "");
    mkdirSync(`${TEST_DIR}/other`, { recursive: true });
    writeFileSync(`${TEST_DIR}/other/y.tsx`, "");
    const result = JSON.parse(
      await globTool.execute({ pattern: "src/**/*.tsx", path: TEST_DIR }),
    );
    expect(result.files.every((f: string) => f.includes("/src/"))).toBe(true);
    expect(result.files.some((f: string) => f.includes("node_modules"))).toBe(false);
    expect(result.total).toBe(2);
  });

  it("should find specific filenames", async () => {
    const result = JSON.parse(
      await globTool.execute({ pattern: "package.json", path: TEST_DIR }),
    );

    expect(result.total).toBeGreaterThanOrEqual(1);
  });

  it("should return empty for no matches", async () => {
    const result = JSON.parse(
      await globTool.execute({ pattern: "*.rb", path: TEST_DIR }),
    );

    expect(result.total).toBe(0);
  });

  // MCEventLoopBlock 2026-10-26: the listing runs through spawn (async), and a
  // missing fd (ENOENT) falls back to find with the same results.
  it("spawns fd and, when fd is missing, falls back to find", async () => {
    missingBins.add("fd");
    spawned.length = 0;
    try {
      const r = JSON.parse(
        await globTool.execute({ pattern: "*.tsx", path: TEST_DIR }),
      );
      expect(spawned).toEqual(["fd", "find"]);
      expect(r.total).toBe(2);
      expect(r.files.some((f: string) => f.endsWith("App.tsx"))).toBe(true);
      expect(r.files.some((f: string) => f.endsWith("Button.tsx"))).toBe(true);
      expect(r.truncated).toBe(false);
    } finally {
      missingBins.delete("fd");
    }
  });

  it("names a missing or non-directory base path instead of a spawn ENOENT", async () => {
    const missing = JSON.parse(
      await globTool.execute({ pattern: "*.ts", path: `${TEST_DIR}/no-such-dir` }),
    );
    expect(missing).toEqual({ error: `path not found: ${TEST_DIR}/no-such-dir` });
    const file = JSON.parse(
      await globTool.execute({ pattern: "*.ts", path: `${TEST_DIR}/package.json` }),
    );
    expect(file).toEqual({ error: `not a directory: ${TEST_DIR}/package.json` });
  });

  // qa W1: only ENOENT (fd not installed) falls back; an fd that ran and
  // failed is an answer, not a reason to re-run the walk with find.
  it("does not fall back to find when fd exists but exits non-zero", async () => {
    remapBins.set("fd", "false");
    spawned.length = 0;
    try {
      const r = JSON.parse(
        await globTool.execute({ pattern: "*.tsx", path: TEST_DIR }),
      );
      expect(spawned).toEqual(["fd"]);
      expect(r).toEqual({ error: "fd failed (exit 1)" });
    } finally {
      remapBins.delete("fd");
    }
  });

  // qa W2: a byte-cap hit is a cut listing even under max_results, and the
  // cut lands on a line boundary (no half path reaches the result).
  it("reports truncated on a byte-cap hit and keeps only complete lines", async () => {
    missingBins.add("fd");
    __setGlobByteCapForTests(40);
    try {
      const r = JSON.parse(
        await globTool.execute({ pattern: "*", path: TEST_DIR, max_results: 100 }),
      );
      expect(r.truncated).toBe(true);
      expect(r.files.length).toBeGreaterThanOrEqual(1);
      expect(r.files.length).toBeLessThan(4);
      for (const f of r.files) expect(existsSync(`${TEST_DIR}/${f}`), f).toBe(true);
    } finally {
      __setGlobByteCapForTests();
      missingBins.delete("fd");
    }
  });
});

// MCEventLoopBlock 2026-10-26: glob/list_dir ran execFileSync on the event
// loop (6.05 s block). A tree big enough that the walk outlasts one tick.
describe("glob / list_dir do not block the event loop", () => {
  let BIG_DIR: string;

  beforeAll(() => {
    BIG_DIR = mkdtempSync(join(tmpdir(), "mc-test-code-search-big-"));
    for (let d = 0; d < 40; d++) {
      mkdirSync(`${BIG_DIR}/d${d}`, { recursive: true });
      for (let f = 0; f < 75; f++) writeFileSync(`${BIG_DIR}/d${d}/f${f}.txt`, "");
    }
  });

  afterAll(() => {
    rmSync(BIG_DIR, { recursive: true, force: true });
  });

  afterEach(() => {
    __setGlobTimeoutForTests();
    missingBins.clear();
  });

  it("glob yields to setImmediate before it resolves", async () => {
    missingBins.add("fd"); // the find walk, as on the live host
    const order: string[] = [];
    const p = globTool
      .execute({ pattern: "*.txt", path: BIG_DIR, max_results: 1000 })
      .then((s) => {
        order.push("glob");
        return JSON.parse(s);
      });
    await new Promise((r) => setImmediate(r));
    order.push("immediate");
    const r = await p;
    expect(order).toEqual(["immediate", "glob"]);
    expect(r.total).toBe(3000);
    expect(r.files).toHaveLength(1000);
    expect(r.truncated).toBe(true);
  });

  it("list_dir (recursive and flat) yields to setImmediate before it resolves", async () => {
    for (const recursive of [true, false]) {
      const order: string[] = [];
      const p = listDirTool
        .execute({ path: BIG_DIR, recursive })
        .then((s) => {
          order.push("list");
          return JSON.parse(s);
        });
      await new Promise((r) => setImmediate(r));
      order.push("immediate");
      const r = await p;
      expect(order, `recursive=${recursive}`).toEqual(["immediate", "list"]);
      // Recursive: sorted, capped at 500; flat: the 40 directories.
      expect(r.entries, `recursive=${recursive}`).toHaveLength(recursive ? 500 : 40);
    }
  });

  // Deterministic: "fd" is a script that only sleeps, so the 50 ms timeout
  // always wins (a 1 ms timeout raced a real find walk and could lose).
  it("glob returns the timeout error JSON instead of throwing", async () => {
    const sleeper = `${ROOT}/fd-sleeps`;
    writeFileSync(sleeper, "#!/bin/sh\nexec sleep 60\n");
    chmodSync(sleeper, 0o755);
    remapBins.set("fd", sleeper);
    __setGlobTimeoutForTests(50);
    try {
      children.length = 0;
      const r = JSON.parse(
        await globTool.execute({ pattern: "*.txt", path: BIG_DIR }),
      );
      expect(r).toEqual({ error: "glob timed out after 50 ms" });
      // The timed-out child was stopped, not left sleeping.
      expect(children.at(-1)?.signalCode).toBe("SIGKILL");
    } finally {
      remapBins.delete("fd");
    }
  });
});

describe("list_dir", () => {
  beforeEach(() => {
    mkdirSync(`${TEST_DIR}/subdir`, { recursive: true });
    writeFileSync(`${TEST_DIR}/file1.ts`, "");
    writeFileSync(`${TEST_DIR}/file2.ts`, "");
    writeFileSync(`${TEST_DIR}/subdir/nested.ts`, "");
  });

  afterEach(() => {
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("should list directory contents", async () => {
    const result = JSON.parse(await listDirTool.execute({ path: TEST_DIR }));

    expect(result.entries).toContain("file1.ts");
    expect(result.entries).toContain("file2.ts");
    expect(result.entries.some((e: string) => e.includes("subdir"))).toBe(true);
  });

  it("should list recursively", async () => {
    const result = JSON.parse(
      await listDirTool.execute({ path: TEST_DIR, recursive: true }),
    );

    expect(result.entries.some((e: string) => e.includes("nested.ts"))).toBe(
      true,
    );
  });

  // MCEventLoopBlock 2026-10-26: same entries, now listed through spawn.
  it("lists the exact entries through an async child (flat and recursive)", async () => {
    spawned.length = 0;
    const flat = JSON.parse(await listDirTool.execute({ path: TEST_DIR }));
    expect(spawned).toEqual(["ls"]);
    expect([...flat.entries].sort()).toEqual(["file1.ts", "file2.ts", "subdir/"]);
    expect(flat.total).toBe(3);
    expect(flat.path).toBe(TEST_DIR);

    spawned.length = 0;
    const deep = JSON.parse(
      await listDirTool.execute({ path: TEST_DIR, recursive: true }),
    );
    expect(spawned).toEqual(["find"]);
    expect(deep.entries).toEqual([
      TEST_DIR,
      `${TEST_DIR}/file1.ts`,
      `${TEST_DIR}/file2.ts`,
      `${TEST_DIR}/subdir`,
      `${TEST_DIR}/subdir/nested.ts`,
    ]);
    expect(deep.total).toBe(5);
  });

  // The recursive listing holds the folder itself plus its files.
  it.each([
    ["flat, one line over the limit", false, 201, 200, true],
    ["flat, exactly the limit", false, 200, 200, false],
    ["flat, under the limit", false, 5, 5, false],
    ["recursive, one line over the limit", true, 500, 500, true],
    ["recursive, exactly the limit", true, 499, 500, false],
    ["recursive, under the limit", true, 5, 6, false],
  ])("says whether the listing was cut: %s", async (_label, recursive, files, shown, cut) => {
    const dir = `${TEST_DIR}/many`;
    mkdirSync(dir);
    for (let i = 0; i < files; i++) writeFileSync(`${dir}/z${i}.txt`, "");
    const r = JSON.parse(await listDirTool.execute({ path: dir, recursive }));
    expect(r.entries).toHaveLength(shown);
    expect(r.total).toBe(shown);
    expect(r.truncated).toBe(cut);
  });

  it("a cut listing stays flagged when a hidden name brings it under the limit", async () => {
    const dir = `${TEST_DIR}/many`;
    mkdirSync(dir);
    writeFileSync(`${dir}/id_rsa`, "");
    for (let i = 0; i < 200; i++) writeFileSync(`${dir}/z${i}.txt`, "");
    const r = JSON.parse(await listDirTool.execute({ path: dir }));
    expect(r.entries).toHaveLength(199);
    expect(r.total).toBe(199);
    expect(r.truncated).toBe(true);
  });

  it("returns the execFileSync-shaped error for a missing directory", async () => {
    const r = JSON.parse(
      await listDirTool.execute({ path: `${TEST_DIR}/no-such-dir` }),
    );
    expect(r.error).toMatch(/^Command failed: ls -1Ap .*no-such-dir\n/);
  });

  // audit 2026-09-22: names are output too — same read denylist as grep.
  it("hides read-blocked entries and refuses a blocked path", async () => {
    writeFileSync(`${TEST_DIR}/id_rsa`, "");
    writeFileSync(`${TEST_DIR}/subdir/.env`, "");
    const flat = JSON.parse(await listDirTool.execute({ path: TEST_DIR }));
    expect(flat.entries).toContain("file1.ts");
    expect(flat.entries).not.toContain("id_rsa");
    writeFileSync(`${TEST_DIR}/$id.tsx`, "");
    const again = JSON.parse(await listDirTool.execute({ path: TEST_DIR }));
    expect(again.entries).toContain("$id.tsx");
    const deep = JSON.parse(
      await listDirTool.execute({ path: TEST_DIR, recursive: true }),
    );
    expect(deep.entries.some((e: string) => e.includes("nested.ts"))).toBe(true);
    expect(deep.entries.some((e: string) => /id_rsa|\.env$/.test(e))).toBe(false);
    const env = JSON.parse(
      await listDirTool.execute({ path: `${TEST_DIR}/subdir/.env` }),
    );
    expect(String(env.error)).toMatch(/path blocked/);
  });

  // audit 2026-10-01 C1: `ls` lists the tree the kernel walked to, so the
  // entry filter must judge that tree, not the lexical spelling.
  it("hides entries reached through `link/..` (kernel path, not text)", async () => {
    symlinkSync("/proc/self/fd", `${TEST_DIR}/lnk`);
    const r = JSON.parse(
      await listDirTool.execute({ path: `${TEST_DIR}/lnk/..` }),
    );
    expect(r.entries).toContain("status");
    expect(r.entries).not.toContain("environ");
    // C1-R2: magic links are not listed through (another process's view).
    expect(r.entries).not.toContain("root/");
    expect(r.entries).not.toContain("cwd/");
    expect(r.entries).not.toContain("root");
    expect(r.entries).not.toContain("cwd");
  });

  it("refuses listing a /proc magic link or a symlink to one (C1-R2)", async () => {
    symlinkSync("/proc/self/root", `${TEST_DIR}/hostroot`);
    for (const path of ["/proc/self/root", "/proc/1/root/etc", `${TEST_DIR}/hostroot/etc`]) {
      const r = JSON.parse(await listDirTool.execute({ path }));
      expect(String(r.error), path).toMatch(/path blocked/);
    }
    // A listing of a tree holding such a link does not enumerate through it.
    const deep = JSON.parse(
      await listDirTool.execute({ path: TEST_DIR, recursive: true }),
    );
    expect(deep.entries.some((e: string) => e.includes("hostroot/"))).toBe(false);
  });

  it("refuses a blocked directory itself instead of listing it empty (I1)", async () => {
    for (const path of ["/root/.ssh", "/root/backups", "/proc/self/cwd/../../backups"]) {
      const r = JSON.parse(await listDirTool.execute({ path }));
      expect(String(r.error), path).toMatch(/path blocked/);
    }
  });

  it("should handle non-existent directory", async () => {
    const result = JSON.parse(
      await listDirTool.execute({ path: "/tmp/mc-test-nonexistent-dir" }),
    );

    // Either empty entries or error
    expect(result.entries?.length === 0 || result.error).toBeTruthy();
  });
});

// NorthStar retired (operator ruling 2026-11-03, audit R1-C1): the KB mirror's
// NorthStar/ tree is invisible to grep / glob / list_dir in any casing. A fake
// `jarvis-kb` tree under the temp dir — never the live KB.
describe("NorthStar retired — grep / glob / list_dir refuse jarvis-kb/NorthStar", () => {
  let BASE: string;
  let KB: string;

  beforeAll(() => {
    BASE = mkdtempSync(join(tmpdir(), "mc-test-retired-"));
    KB = `${BASE}/jarvis-kb`;
    mkdirSync(`${KB}/NorthStar/goals`, { recursive: true });
    mkdirSync(`${KB}/projects/alpha`, { recursive: true });
    writeFileSync(`${KB}/NorthStar/goals/g1.md`, "needle-ns\n");
    writeFileSync(`${KB}/projects/alpha/README.md`, "needle-ns\n");
  });

  afterAll(() => {
    rmSync(BASE, { recursive: true, force: true });
  });

  it("grep and glob refuse a NorthStar path in any casing, slash or `..` spelling", async () => {
    for (const p of [
      `${KB}/NorthStar`,
      `${KB}/NorthStar/`,
      `${KB}/northstar/goals`,
      `${KB}/NORTHSTAR/goals/g1.md`,
      `${KB}/projects/../NorthStar/goals/g1.md`,
    ]) {
      const g = JSON.parse(await grepTool.execute({ pattern: "needle-ns", path: p }));
      expect(String(g.error), `grep ${p}`).toMatch(/NORTHSTAR_RETIRED/);
      const f = JSON.parse(await globTool.execute({ pattern: "*", path: p }));
      expect(String(f.error), `glob ${p}`).toMatch(/NORTHSTAR_RETIRED/);
      const l = JSON.parse(await listDirTool.execute({ path: p }));
      expect(String(l.error), `list_dir ${p}`).toMatch(/NORTHSTAR_RETIRED/);
    }
  });

  it("a search of the KB root drops every NorthStar hit and keeps the rest", async () => {
    const g = JSON.parse(await grepTool.execute({ pattern: "needle-ns", path: KB }));
    const gText = JSON.stringify(g);
    expect(gText).toContain("projects/alpha/README.md");
    expect(gText).not.toMatch(/NorthStar/i);

    const f = JSON.parse(await globTool.execute({ pattern: "*.md", path: KB }));
    expect(f.files.join("\n")).toContain("README.md");
    expect(f.files.join("\n")).not.toMatch(/NorthStar/i);

    for (const recursive of [true, false]) {
      const l = JSON.parse(await listDirTool.execute({ path: KB, recursive }));
      expect(l.entries.join("\n"), `recursive=${recursive}`).toContain("projects");
      expect(l.entries.join("\n"), `recursive=${recursive}`).not.toMatch(/NorthStar/i);
    }
  });

  it("a symlink into the NorthStar tree is refused by its resolved path", async () => {
    const link = `${BASE}/ns-link`;
    symlinkSync(`${KB}/NorthStar`, link);
    const g = JSON.parse(await grepTool.execute({ pattern: "needle-ns", path: link }));
    expect(String(g.error)).toMatch(/NORTHSTAR_RETIRED/);
  });
});

describe("search programs start with the reduced environment", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    writeFileSync(`${TEST_DIR}/a.ts`, "const foo = 1;\n");
  });
  afterEach(() => {
    delete process.env.ZZ_MM43_PLANTED;
    missingBins.delete("fd");
    rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it("grep, glob and list_dir still find the file, and no program gets a planted variable", async () => {
    process.env.ZZ_MM43_PLANTED = "planted";
    missingBins.add("fd"); // the find walk, whether or not fd is installed
    spawned.length = 0;
    spawnOpts.length = 0;
    const g = JSON.parse(await grepTool.execute({ pattern: "foo", path: TEST_DIR }));
    const f = JSON.parse(await globTool.execute({ pattern: "*.ts", path: TEST_DIR }));
    const l = JSON.parse(await listDirTool.execute({ path: TEST_DIR }));
    expect(g.matches).toBe(`${TEST_DIR}/a.ts`);
    expect(f.files).toHaveLength(1);
    expect(f.files[0]).toMatch(/a\.ts$/);
    expect(l.entries).toEqual(["a.ts"]);

    expect(spawned).toEqual([...(HAS_RG ? ["rg"] : ["rg", "grep"]), "fd", "find", "ls"]);
    expect(spawnOpts).toHaveLength(spawned.length);
    expect(process.env.PATH).toBeTruthy();
    spawnOpts.forEach(({ env }, i) => {
      expect(env !== undefined, `${spawned[i]} has an env`).toBe(true);
      expect("ZZ_MM43_PLANTED" in env!, `${spawned[i]} gets the planted name`).toBe(false);
      expect(env!.PATH === process.env.PATH, `${spawned[i]} gets the search path`).toBe(true);
    });
  });
});

// A walk that throws (an error that says nothing about the path) ends the
// search in an error result: no entry is listed on an unjudged path.
describe("search results fail closed when the path walk throws", () => {
  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    writeFileSync(`${TEST_DIR}/a.ts`, "const foo = 1;\n");
    writeFileSync(`${TEST_DIR}/b.ts`, "const foo = 2;\n");
  });
  afterEach(() => {
    walkProbe.fail = undefined;
    rmSync(TEST_DIR, { recursive: true, force: true });
  });
  const failOnB = (p: string) =>
    p.endsWith("/b.ts") ? new RangeError("Maximum call stack size exceeded") : undefined;

  it("grep: a matched file whose walk throws ends in an error, nothing listed", async () => {
    expect(JSON.parse(await grepTool.execute({ pattern: "foo", path: TEST_DIR })).matches).toContain("b.ts");
    walkProbe.fail = failOnB;
    const r = JSON.parse(await grepTool.execute({ pattern: "foo", path: TEST_DIR }));
    expect(r.error).toMatch(/Maximum call stack size exceeded/);
    expect(r.matches).toBeUndefined();
  });

  it("list_dir: an entry whose walk throws ends in an error, nothing listed", async () => {
    expect(JSON.parse(await listDirTool.execute({ path: TEST_DIR })).entries).toContain("b.ts");
    walkProbe.fail = failOnB;
    const r = JSON.parse(await listDirTool.execute({ path: TEST_DIR }));
    expect(r.error).toMatch(/Maximum call stack size exceeded/);
    expect(r.entries).toBeUndefined();
  });
});
