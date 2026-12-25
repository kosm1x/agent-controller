import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

// Spy on the Drive hand-off only; everything else in drive-sync stays real
// (syncToDrive is a no-op here anyway: DRIVE_KB_FOLDER_ID is unset). The
// enabled flag drives jarvis-fs's own gate on the updated_at read.
const driveSync = vi.hoisted(() => ({
  syncToDrive: vi.fn(),
  syncDeleteToDrive: vi.fn(),
  syncMoveToDrive: vi.fn(),
  enabled: true,
}));
vi.mock("./drive-sync.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./drive-sync.js")>()),
  syncToDrive: driveSync.syncToDrive,
  syncDeleteToDrive: driveSync.syncDeleteToDrive,
  syncMoveToDrive: driveSync.syncMoveToDrive,
  isDriveSyncEnabled: () => driveSync.enabled,
}));
// The vector copy: a pass-through spy so a test can read what it was handed.
const pgvector = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock("./pgvector-sync.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pgvector-sync.js")>();
  return {
    ...actual,
    syncToPgvector: (...args: Parameters<typeof actual.syncToPgvector>) => {
      pgvector.calls.push(args);
      return actual.syncToPgvector(...args);
    },
  };
});
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase, closeDatabase, getDatabase } from "./index.js";
import {
  upsertFile,
  searchFiles,
  locateMatch,
  tokenizeQuery,
  getFile,
  getFilesByQualifier,
  appendToFile,
  updateMetadata,
  moveFile,
  deleteFile,
  syncDeleteFromKbMirror,
  listFiles,
  listFilePaths,
  getJarvisKbRoot,
  mirrorToDisk,
} from "./jarvis-fs.js";
import { settlePgvectorSyncs } from "./pgvector-sync.js";
import { existsSync, writeFileSync } from "node:fs";
import { invalidateSecretRefs, scrubSecrets } from "../lib/secret-refs.js";
import {
  PASSWORD_WITHHELD_PLACEHOLDER,
  passwordFingerprint,
} from "../lib/v8-4/password-gate.js";
import {
  _resetStoreWithhold,
  setStoreSeenCheck,
} from "../lib/v8-4/store-withhold.js";
import { readFileSync } from "node:fs";

let testKbDir: string;

beforeEach(() => {
  testKbDir = mkdtempSync(join(tmpdir(), "mc-jarvis-fs-test-"));
  process.env.JARVIS_KB_MIRROR_DIR = testKbDir;
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
  rmSync(testKbDir, { recursive: true, force: true });
  delete process.env.JARVIS_KB_MIRROR_DIR;
});

describe("getJarvisKbRoot — vitest never resolves to the live KB (2026-09-18)", () => {
  it("falls back to a throwaway dir when JARVIS_KB_MIRROR_DIR is unset under vitest", () => {
    delete process.env.JARVIS_KB_MIRROR_DIR;
    const root = getJarvisKbRoot();
    expect(root).not.toBe("/root/claude/jarvis-kb");
    expect(root.startsWith(tmpdir())).toBe(true);
    // vitest.global-setup.ts hands every worker the same run-scoped dir.
    if (process.env.JARVIS_KB_VITEST_FALLBACK) {
      expect(root).toBe(process.env.JARVIS_KB_VITEST_FALLBACK);
    }
    mirrorToDisk("logs/day-logs/1999-01-01.md", "# fake\n");
    expect(existsSync(join(root, "logs/day-logs/1999-01-01.md"))).toBe(true);
    expect(existsSync("/root/claude/jarvis-kb/logs/day-logs/1999-01-01.md")).toBe(
      false,
    );
    rmSync(join(root, "logs/day-logs/1999-01-01.md"), { force: true });
  });
});

describe("searchFiles — FTS5 tokenized search", () => {
  it("finds 'uncharted OOH' in title with em-dash separator (algebra-day incident 2026-05-07)", () => {
    // Real failure: searching "uncharted OOH" with the LIKE-substring impl
    // missed "México Uncharted — OOH Intelligence" because of the em-dash.
    upsertFile(
      "projects/data-intelligence/ooh/README.md",
      "México Uncharted — OOH Intelligence",
      "# México Uncharted — OOH Intelligence\n\nRepo: https://github.com/EurekaMD-net/mexico-uncharted-ooh\n\nOut-of-home advertising data layer.",
      ["ooh", "uncharted"],
    );
    const results = searchFiles("uncharted OOH", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].path).toBe("projects/data-intelligence/ooh/README.md");
  });

  it("matches multiple tokens in any order (AND semantics)", () => {
    upsertFile(
      "knowledge/farmacia-scoring.md",
      "Farmacia Scoring Playbook",
      "Detailed playbook for scoring pharmacy locations using DENUE and demographic data.",
    );
    upsertFile(
      "knowledge/retail-scoring.md",
      "Retail Scoring Playbook",
      "Retail playbook unrelated to pharmacy.",
    );
    const a = searchFiles("playbook DENUE", 10);
    const b = searchFiles("DENUE playbook", 10);
    expect(a[0].path).toBe("knowledge/farmacia-scoring.md");
    expect(b[0].path).toBe("knowledge/farmacia-scoring.md");
  });

  it("is diacritic-insensitive (México matches mexico)", () => {
    upsertFile(
      "knowledge/mexico-uncharted.md",
      "México Uncharted",
      "México Uncharted — OOH program details",
    );
    const results = searchFiles("mexico uncharted", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].path).toBe("knowledge/mexico-uncharted.md");
  });

  it("supports prefix matching (uncharted matches Uncharted_v2)", () => {
    upsertFile(
      "projects/uncharted-v2.md",
      "Uncharted_v2",
      "Next-generation uncharted_v2 data plane.",
    );
    const results = searchFiles("uncharted", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].path).toBe("projects/uncharted-v2.md");
  });

  it("returns empty when no token matches", () => {
    upsertFile(
      "knowledge/foo.md",
      "Foo",
      "Bar baz qux content with no match for the search term.",
    );
    const results = searchFiles("zzznoexist", 10);
    expect(results).toEqual([]);
  });

  it("returns a snippet that highlights the match terms with «»", () => {
    upsertFile(
      "knowledge/snippet-test.md",
      "Snippet Test",
      "First paragraph mentions the keyword photometry briefly.\n\nSecond paragraph repeats photometry once more.",
    );
    const results = searchFiles("photometry", 10);
    expect(results.length).toBe(1);
    expect(results[0].snippet).toMatch(/«photometry»/i);
  });

  it("falls back to LIKE for short/punctuation-only queries", () => {
    upsertFile(
      "projects/x.md",
      "Title with X",
      "Short token x in content body.",
    );
    // "x" is below the 2-char minimum token length, so FTS5 path is skipped
    // and LIKE substring runs instead. Should still return at least the file.
    const results = searchFiles("x", 10);
    expect(results.length).toBeGreaterThan(0);
  });

  it("handles operator-style queries safely (parens, AND, OR are not interpreted)", () => {
    upsertFile(
      "knowledge/operators.md",
      "AND OR NOT",
      "Files containing AND, OR, NOT and parens (like this) work fine.",
    );
    // These tokens used to crash the unprotected FTS5 MATCH; we wrap each
    // token in double-quotes so they are literal.
    const results = searchFiles("(AND OR NOT)", 10);
    expect(results.length).toBeGreaterThan(0);
  });

  // 2026-05-12 orphan-resurrection incident — DB delete must clear FS mirror
  it("deleteFile() removes the FS mirror file (symmetric delete)", () => {
    upsertFile("knowledge/del-target.md", "Title", "body text");
    const fullPath = join(testKbDir, "knowledge/del-target.md");
    expect(existsSync(fullPath)).toBe(true);
    expect(deleteFile("knowledge/del-target.md")).toBe(true);
    expect(existsSync(fullPath)).toBe(false);
  });

  // qa-auditor C1 (2026-05-12): empty / "." / "/" must not wipe the mirror root
  it("syncDeleteFromKbMirror refuses to delete the mirror root itself", () => {
    // Seed a file so we can prove the root still exists after.
    upsertFile("knowledge/witness.md", "Witness", "still here");
    expect(existsSync(testKbDir)).toBe(true);
    for (const evil of ["", ".", "/", "//", "./"]) {
      syncDeleteFromKbMirror(evil);
    }
    expect(existsSync(testKbDir)).toBe(true);
    expect(existsSync(join(testKbDir, "knowledge/witness.md"))).toBe(true);
  });

  // Path-traversal guard: refuses to delete outside the mirror root
  it("syncDeleteFromKbMirror refuses path traversal attempts", () => {
    const outsideDir = mkdtempSync(join(tmpdir(), "mc-fs-outside-"));
    const outsideFile = join(outsideDir, "victim.md");
    writeFileSync(outsideFile, "should survive", "utf-8");
    try {
      // Build a path that, if naively joined, would resolve outside testKbDir.
      syncDeleteFromKbMirror(`../${outsideDir.split("/").pop()}/victim.md`);
      expect(existsSync(outsideFile)).toBe(true);
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  // Audit Rec 9 — FTS trigger contract regression
  it("AFTER UPDATE trigger: stale content stops matching after upsert", () => {
    upsertFile("knowledge/trigger-test.md", "Initial", "alpha bravo charlie");
    expect(searchFiles("bravo", 10).length).toBe(1);
    // Overwrite content — old tokens should disappear from the FTS index.
    upsertFile("knowledge/trigger-test.md", "Updated", "delta echo foxtrot");
    expect(searchFiles("bravo", 10)).toEqual([]);
    expect(searchFiles("foxtrot", 10).length).toBe(1);
  });
});

// 2026-06-09→11 kb-backup abort incident: an unguarded JSON.parse(tags) in
// listFiles threw on a single corrupt row (same binary/NUL-paste class that
// produced a BLOB-content row) and aborted EVERY caller, including the nightly
// backup. listFiles must degrade a corrupt-tags row to [] rather than throw.
describe("listFiles — corrupt tags resilience", () => {
  it("degrades a row with non-JSON tags to [] instead of aborting the whole listing", () => {
    upsertFile("knowledge/good.md", "Good", "body", ["a", "b"]);
    upsertFile("knowledge/bad.md", "Bad", "body", ["c"]);
    // Simulate the corruption directly: a row whose tags column is not valid
    // JSON (upsertFile always writes valid JSON, so we mutate post-write).
    getDatabase()
      .prepare("UPDATE jarvis_files SET tags = ? WHERE path = ?")
      .run("not-json{", "knowledge/bad.md");

    let files: ReturnType<typeof listFiles>;
    expect(() => {
      files = listFiles({});
    }).not.toThrow();

    const bad = files!.find((f) => f.path === "knowledge/bad.md");
    const good = files!.find((f) => f.path === "knowledge/good.md");
    expect(bad?.tags).toEqual([]); // corrupt → empty, not fatal
    expect(good?.tags).toEqual(["a", "b"]); // healthy row unaffected
  });

  it("a corrupt-tags row no longer blocks a tag-filtered query from returning healthy matches", () => {
    upsertFile("knowledge/match.md", "Match", "body", ["target"]);
    upsertFile("knowledge/corrupt.md", "Corrupt", "body", ["target"]);
    getDatabase()
      .prepare("UPDATE jarvis_files SET tags = ? WHERE path = ?")
      .run("\x01binary", "knowledge/corrupt.md");

    const filtered = listFiles({ tags: ["target"] });
    // logic audit F19: the prefix filter escapes `_`/`%` but had no ESCAPE
    // clause, so SQLite read the backslash literally and matched nothing.
    upsertFile("feedback_session/a.md", "A", "content a");
    upsertFile("feedbackXsession/b.md", "B", "content b");
    const byPrefix = listFiles({ prefix: "feedback_session/" });
    expect(byPrefix.map((f) => f.path)).toEqual(["feedback_session/a.md"]);
    // qa C1: a literal backslash in the query must stay literal under ESCAPE.
    upsertFile("notes/regex.md", "R", "the pattern \\d+ matches digits");
    expect(searchFiles("\\d+").map((r) => r.path)).toContain("notes/regex.md");
    expect(filtered.map((f) => f.path)).toContain("knowledge/match.md");
  });
});

// 2026-10-26: kb-backup's listFiles({}) ran length(content) over every row; on a
// cold page cache that one synchronous read blocked the event loop 8-12 s.
// listFilePaths must stay a covering scan of the path index (no content pages).
describe("listFilePaths — index-only path listing", () => {
  it("returns every path ascending via a covering index scan", () => {
    upsertFile("zeta/z.md", "Z", "body z", [], "reference", 1);
    upsertFile("alpha/a.md", "A", "body a", [], "reference", 90);
    upsertFile("mid/m.md", "M", "body m");

    // Capture the SQL listFilePaths actually runs, then plan THAT statement, so
    // adding length(content) (or any table column) to it fails here.
    const db = getDatabase();
    const prepareSpy = vi.spyOn(db, "prepare");
    const paths = listFilePaths();
    const sql = prepareSpy.mock.calls.at(-1)![0] as string;
    prepareSpy.mockRestore();

    // Assert the whole list is complete (every row of the table) and
    // sorted, and that ours (priorities inverted vs path order, so ORDER BY
    // priority fails here) come back in path order.
    const ours = ["alpha/a.md", "mid/m.md", "zeta/z.md"];
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM jarvis_files").get() as {
      n: number;
    };
    expect(paths).toHaveLength(n);
    expect(paths).toEqual([...paths].sort());
    expect(paths.filter((p) => ours.includes(p))).toEqual(ours);

    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{
      detail: string;
    }>;
    expect(plan.some((r) => r.detail.includes("COVERING INDEX"))).toBe(true);
  });
});

describe("searchFiles — citation (line + section) per hit (paper plan A.2, 2026-09-09)", () => {
  it("locateMatch returns the first matching line and its nearest heading, diacritic-folded", () => {
    const content = [
      "# Título",
      "intro sin match",
      "## Sección Farmacias",
      "texto",
      "Las farmacias de Oaxaca crecieron.",
      "## Otra",
      "farmacias otra vez",
    ].join("\n");
    expect(locateMatch(content, ["farmacias"])).toEqual({ line: 3, section: "Sección Farmacias" });
    expect(locateMatch(content, ["oaxaca"])).toEqual({ line: 5, section: "Sección Farmacias" });
    // Query without accent still hits the accented body (FTS5 unicode61 parity).
    expect(locateMatch(content, ["seccion"])).toEqual({ line: 3, section: "Sección Farmacias" });
    expect(locateMatch(content, ["nomatch"])).toEqual({ line: null, section: null });
    expect(locateMatch(content, [])).toEqual({ line: null, section: null });
  });

  it("FTS path: hit carries line + section; title-only hit carries line=null", () => {
    upsertFile(
      "knowledge/denue.md",
      "DENUE notes",
      "# DENUE notes\n\nfiller\n\n## Densidad\n\nEl JOIN con censo_iter usa area_geo.\n",
    );
    upsertFile("knowledge/other.md", "censo_iter overview", "Body without the term.");
    const hits = searchFiles("censo_iter", 10);
    const denue = hits.find((h) => h.path === "knowledge/denue.md");
    const other = hits.find((h) => h.path === "knowledge/other.md");
    expect(denue).toMatchObject({ line: 7, section: "Densidad" });
    expect(other).toMatchObject({ line: null, section: null });
  });

  it("multi-token query cites the first line holding ALL tokens, not the first partial hit (audit W3)", () => {
    const content = "# Doc\n\ndocker kill on deploy\n\n## Firewall\n\nDocker published ports bypass UFW.\n";
    expect(locateMatch(content, ["docker", "ufw", "bypass"])).toEqual({ line: 7, section: "Firewall" });
    // No line has every token → first partial hit is still better than nothing.
    expect(locateMatch(content, ["docker", "zzz"])).toEqual({ line: 3, section: "Doc" });
  });

  it("BLOB content rows (2 live rows, audit C1) are coerced — the FTS result set is NOT muted", () => {
    upsertFile("knowledge/blob.md", "Blob row", "# Blob\n\nprotocolo de publicacion aqui\n");
    upsertFile("knowledge/text.md", "Text row", "protocolo normal\n");
    // Simulate the affinity gap: TEXT column holding a BLOB value.
    getDatabase()
      .prepare("UPDATE jarvis_files SET content = ? WHERE path = ?")
      .run(Buffer.from("# Blob\n\nprotocolo de publicacion aqui\n", "utf8"), "knowledge/blob.md");
    const hits = searchFiles("protocolo", 10);
    expect(hits.map((h) => h.path).sort()).toEqual(["knowledge/blob.md", "knowledge/text.md"]);
    expect(hits.find((h) => h.path === "knowledge/blob.md")).toMatchObject({ line: 3, section: "Blob" });
  });

  it("getFile / getFilesByQualifier / appendToFile coerce a BLOB content row to string (task 9493)", () => {
    upsertFile("directives/blobby.md", "Blobby", "# Blobby\n\nline two\n", [], "always-read");
    getDatabase()
      .prepare("UPDATE jarvis_files SET content = ? WHERE path = ?")
      .run(Buffer.from("# Blobby\n\nline two\n", "utf8"), "directives/blobby.md");
    expect(getFile("directives/nope.md")).toBeNull();
    expect(typeof getFile("directives/blobby.md")!.content).toBe("string");
    expect(getFile("directives/blobby.md")!.content).toContain("line two");
    const inj = getFilesByQualifier("always-read").find((f) => f.path === "directives/blobby.md")!;
    expect(typeof inj.content).toBe("string");
    expect(appendToFile("directives/blobby.md", "line three")).toBe(true);
    expect(getFile("directives/blobby.md")!.content).toMatch(/line two\n\n\nline three$/);
    // Write-side guard: a Buffer handed to upsertFile is stored as TEXT.
    upsertFile("directives/buf.md", "Buf", Buffer.from("# Buf\n", "utf8") as unknown as string);
    expect(getDatabase().prepare("SELECT typeof(content) t FROM jarvis_files WHERE path='directives/buf.md'").get()).toEqual({ t: "text" });
  });

  it("LIKE fallback path (single-char query) cites the substring hit", () => {
    upsertFile("knowledge/sym.md", "Symbols", "line one\n## Ops\n a & b\n");
    const hits = searchFiles("&", 10);
    expect(hits[0]).toMatchObject({ path: "knowledge/sym.md", line: 3, section: "Ops" });
  });
});

describe("searchFiles — stored-value limit-before-filter oracle (audit R8 B-3)", () => {
  // A row whose only query hit is inside a stored credential value is dropped
  // AFTER the SQL LIMIT would have been applied. Ruling 3c R8: fetch without a
  // visible SQL LIMIT, filter, then slice — so the dropped row never consumes
  // a visible slot (pre-fix, limit=1 returned "no files found").
  const SEC = "swordfish Ab12Cd34Ef56Gh78"; // secret-shaped, > 8 chars
  beforeEach(() => {
    getDatabase()
      .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
      .run("projects", "acme_ftp_password", SEC);
    invalidateSecretRefs();
    // Value-holding row sorts first by path; its only "swordfish" is in SEC.
    upsertFile("a-secret.md", "Secret row", `cred: ${SEC}\n`);
    upsertFile("b-note.md", "Note", "swordfish recipe for dinner\n");
  });
  afterEach(() => invalidateSecretRefs());

  it("limit=1 still returns a real row; the dropped value row does not steal the slot", () => {
    const hits = searchFiles("swordfish", 1);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.path).toBe("b-note.md");
    expect(hits.some((h) => h.path === "a-secret.md")).toBe(false);
  });

  it("the value row never leaks the stored value in any field", () => {
    const hits = searchFiles("swordfish", 10);
    expect(hits.some((h) => h.path === "a-secret.md")).toBe(false);
    for (const h of hits) {
      expect(h.snippet).not.toContain("Ab12Cd34Ef56");
    }
  });
});

describe("searchFiles — value-holding rows (audit R9 should-fix 2/3)", () => {
  const SEC = "Zq9-" + "Wx7".repeat(4); // synthetic, secret-shaped
  beforeEach(() => {
    getDatabase()
      .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
      .run("projects", "acme_ftp_password", SEC);
    invalidateSecretRefs();
    upsertFile("z-secret.md", "Deploy", `deploy deploy deploy\ncred: ${SEC}\n`);
    upsertFile("a-clean.md", "Notes", "deploy notes\n");
  });
  afterEach(() => invalidateSecretRefs());

  it("a value-holding row is ranked by its scrubbed score, not appended after clean rows", () => {
    const hits = searchFiles("deploy", 10).map((h) => h.path);
    expect(hits).toEqual(["z-secret.md", "a-clean.md"]);
  });

  it("a value-holding row reports its scrubbed size (FTS and LIKE paths)", () => {
    const raw = `deploy deploy deploy\ncred: ${SEC}\n`;
    const fts = searchFiles("deploy", 10).find((h) => h.path === "z-secret.md")!;
    expect(fts.size).toBe(scrubSecrets(raw).length);
    expect(fts.size).not.toBe(raw.length);
    const like = searchFiles(":", 10).find((h) => h.path === "z-secret.md")!;
    expect(like.size).toBe(scrubSecrets(raw).length);
  });
});

describe("searchFiles — dot, slash and title weight (all-words search)", () => {
  it("a dot and a slash split a word beside another one; other cases stay", () => {
    expect(tokenizeQuery("deploy.sh quokka")).toEqual(["deploy", "sh", "quokka"]);
    expect(tokenizeQuery("quokka projects/alpha")).toEqual([
      "quokka",
      "projects",
      "alpha",
    ]);
    expect(tokenizeQuery("censo_iter day-log México")).toEqual([
      "censo_iter",
      "day",
      "log",
      "méxico",
    ]);
    // Parts under two characters are dropped, version digits included.
    expect(tokenizeQuery("node v8.4")).toEqual(["node", "v8"]);
    // A lone word stays glued, spaces around it or not.
    expect(tokenizeQuery(" deploy.sh ")).toEqual(["deploysh"]);
    expect(tokenizeQuery("projects/alpha")).toEqual(["projectsalpha"]);
    expect(tokenizeQuery("day-log")).toEqual(["day", "log"]);
  });

  it.each([
    ["file name", "roadmap.md"],
    ["path", "plans/wombat"],
    ["path with a file name", "plans/wombat/roadmap.md"],
  ])("a lone %s lists the note AT that path first", (_kind, query) => {
    upsertFile("plans/wombat/roadmap.md", "Plan", "nothing of note\n");
    // Holds every part of both names in its text, and both names as such.
    upsertFile(
      "a/log.md",
      "Log",
      "read plans/wombat/roadmap.md: the wombat plans, a roadmap, md\n",
    );
    // Holds the parts only, never the name.
    upsertFile("a/parts.md", "Parts", "roadmap for wombat plans in md\n");
    expect(searchFiles(query, 10).map((h) => h.path)).toEqual([
      "plans/wombat/roadmap.md",
      "a/log.md",
    ]);
  });

  it("a lone dotted version finds the literal version only", () => {
    upsertFile("notes/exact.md", "Exact", "shipped in v8.4 today\n");
    upsertFile("notes/other.md", "Other", "shipped in v8 today, 4 fixes\n");
    expect(searchFiles("v8.4", 10).map((h) => h.path)).toEqual([
      "notes/exact.md",
    ]);
  });

  it("a file name and a two-part path find their note next to another word", () => {
    upsertFile(
      "notes/a.md",
      "A",
      "intro\nthe quokka plan is in roadmap.md, under plans/wombat today\n",
    );
    for (const query of ["roadmap.md quokka", "plans/wombat quokka"]) {
      const hits = searchFiles(query, 10);
      expect(hits.map((h) => h.path)).toEqual(["notes/a.md"]);
      expect(hits[0]!.line).toBe(2);
    }
  });

  it("a word in a title outranks the same word deep in a body", () => {
    // The titled note is the LONGER one, so equal weights would put it last.
    upsertFile("notes/z-title.md", "Quokka", "filler text ".repeat(300));
    upsertFile(
      "notes/a-body.md",
      "Log",
      "filler text ".repeat(200) + "quokka " + "filler text ".repeat(50),
    );
    expect(searchFiles("quokka", 10).map((h) => h.path)).toEqual([
      "notes/z-title.md",
      "notes/a-body.md",
    ]);
  });
});

describe("searchFiles — any-word second try", () => {
  const softPaths = (query: string) =>
    searchFiles(query, 10, true).map((h) => h.path);

  it("finds notes holding some of the words, more words first; the default does not", () => {
    upsertFile("notes/a-one.md", "Wombat", "wombat wombat wombat\n");
    upsertFile(
      "notes/z-two.md",
      "Log",
      "filler text ".repeat(100) + "wombat and quokka\n",
    );
    expect(searchFiles("wombat quokka zzzabsent", 10)).toEqual([]);
    expect(softPaths("wombat quokka zzzabsent")).toEqual([
      "notes/z-two.md",
      "notes/a-one.md",
    ]);
    expect(softPaths("zzzabsent zzzgone")).toEqual([]);
  });

  it("with one word held each, the note holding it in its title comes first", () => {
    // The titled note is the LONGER one, so equal weights would put it last.
    upsertFile("notes/z-title.md", "Wombat", "filler text ".repeat(300));
    upsertFile(
      "notes/a-body.md",
      "Log",
      "filler text ".repeat(200) + "quokka " + "filler text ".repeat(50),
    );
    expect(softPaths("wombat quokka")).toEqual([
      "notes/z-title.md",
      "notes/a-body.md",
    ]);
  });

  it("a path match counts, folded for accents and case, after the text matches", () => {
    upsertFile("a/Wómbat/log.md", "Log", "nothing of note\n");
    upsertFile("z/text.md", "Other", "a wombat was here\n");
    upsertFile("qk/short.md", "Short", "nothing either\n");
    expect(softPaths("wombat zzzabsent")).toEqual([
      "z/text.md",
      "a/Wómbat/log.md",
    ]);
    const row = searchFiles("wombat zzzabsent", 10, true)[1]!;
    expect(row).toMatchObject({ snippet: "Log", line: null, section: null });
    // Under three characters a path fragment is noise.
    expect(softPaths("qk zzzabsent")).toEqual([]);
  });

  describe("value-holding rows", () => {
    const SEC = "swordfish Ab12Cd34Ef56Gh78"; // synthetic, as in the R8 cases
    const body = `cred: ${SEC}\nrotate weekly\n`;
    beforeEach(() => {
      getDatabase()
        .prepare("INSERT INTO user_facts (category,key,value) VALUES (?,?,?)")
        .run("projects", "acme_ftp_password", SEC);
      invalidateSecretRefs();
      upsertFile("a-secret.md", "Secret row", `cred: ${SEC}\n`);
      upsertFile("vault/private.md", "Row", body);
      upsertFile("b-note.md", "Note", "swordfish recipe for dinner\n");
      upsertFile("c-note.md", "Note", "kumquat recipe for dinner\n");
    });
    afterEach(() => invalidateSecretRefs());

    it("a hit only inside the value costs no slot and shows no row", () => {
      const one = searchFiles("swordfish zzzabsent", 1, true);
      expect(one.map((h) => h.path)).toEqual(["b-note.md"]);
      expect(softPaths("swordfish zzzabsent")).toEqual(["b-note.md"]);
      // The path matches, the other word sits only in the value.
      expect(softPaths("vault swordfish")).toEqual(["b-note.md"]);
    });

    it("a path-only row is judged and measured on its scrubbed text", () => {
      expect(softPaths("vault zzzabsent")).toEqual([]);
      const hits = searchFiles("private vault", 10, true);
      expect(hits.map((h) => h.path)).toEqual(["vault/private.md"]);
      expect(hits[0]!.size).toBe(scrubSecrets(body).length);
      expect(hits[0]!.size).not.toBe(body.length);
    });

    it("a row matched by path and text is shown scrubbed, ranked by its scrubbed score", () => {
      upsertFile("d-note.md", "Note", "rotate the tyres\n");
      upsertFile("vault/deploy.md", "Row", `rotate rotate ${SEC}\n`);
      const hits = searchFiles("vault rotate", 10, true);
      expect(hits.map((h) => h.path)).toEqual([
        "vault/deploy.md",
        "d-note.md",
        "vault/private.md",
      ]);
      expect(JSON.stringify(hits)).not.toContain("Ab12Cd34Ef56");
      expect(JSON.stringify(hits)).not.toContain("swordfish");
    });

    it("hits inside a value do not move the clean rows", () => {
      const withValues = softPaths("kumquat swordfish");
      expect(withValues).toEqual(["b-note.md", "c-note.md"]);
      deleteFile("a-secret.md");
      deleteFile("vault/private.md");
      expect(softPaths("kumquat swordfish")).toEqual(withValues);
    });
  });
});

describe("getFilesByQualifier — tags for the external KB policy", () => {
  it("returns each row's stored tags (JSON array string)", () => {
    upsertFile("knowledge/shared.md", "Shared", "body", ["crm", "external"], "always-read");
    upsertFile("knowledge/private.md", "Private", "body", [], "always-read");
    const rows = getFilesByQualifier("always-read");
    const tagsOf = (p: string) => rows.find((r) => r.path === p)?.tags;
    expect(JSON.parse(tagsOf("knowledge/shared.md")!)).toEqual(["crm", "external"]);
    expect(JSON.parse(tagsOf("knowledge/private.md")!)).toEqual([]);
  });
});

describe("upsertFile — Drive hand-off carries the row's updated_at", () => {
  it("passes updatedAt in SQLite datetime shape, equal to the stored row", () => {
    driveSync.syncToDrive.mockClear();
    upsertFile("knowledge/drive/stamp.md", "Stamp", "x", ["t"], "reference", 50, null, [], {
      skipUserEdit: true,
    });
    const row = getDatabase()
      .prepare("SELECT updated_at FROM jarvis_files WHERE path = ?")
      .get("knowledge/drive/stamp.md") as { updated_at: string };
    expect(driveSync.syncToDrive).toHaveBeenCalledTimes(1);
    const [path, title, content, meta] = driveSync.syncToDrive.mock.calls[0];
    expect([path, title, content]).toEqual(["knowledge/drive/stamp.md", "Stamp", "x"]);
    expect(meta.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(meta.updatedAt).toBe(row.updated_at);
    expect(meta.tags).toEqual(["t"]);
  });

  it("skips the updated_at read when Drive sync is disabled", () => {
    driveSync.syncToDrive.mockClear();
    driveSync.enabled = false;
    try {
      upsertFile("knowledge/drive/off.md", "Off", "x");
    } finally {
      driveSync.enabled = true;
    }
    expect(driveSync.syncToDrive).toHaveBeenCalledTimes(1);
    expect(driveSync.syncToDrive.mock.calls[0][3].updatedAt).toBeUndefined();
  });
  it("appendToFile hands Drive the appended content and the row's metadata (queue 4a c)", () => {
    upsertFile("knowledge/drive/app.md", "App", "first", ["t"], "workspace", 20);
    driveSync.syncToDrive.mockClear();
    expect(appendToFile("knowledge/drive/app.md", "second")).toBe(true);
    expect(driveSync.syncToDrive).toHaveBeenCalledTimes(1);
    const [path, title, content, meta] = driveSync.syncToDrive.mock.calls[0];
    expect([path, title, content]).toEqual(["knowledge/drive/app.md", "App", "first\n\nsecond"]);
    expect(meta).toMatchObject({ tags: ["t"], qualifier: "workspace", priority: 20 });
    expect(meta.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("updateMetadata hands Drive the unchanged content with the NEW metadata (queue 4a c)", () => {
    upsertFile("knowledge/drive/meta.md", "Meta", "body", ["old"], "reference", 50, null, ["knowledge/x.md"]);
    driveSync.syncToDrive.mockClear();
    expect(updateMetadata("knowledge/drive/meta.md", { tags: ["new"], priority: 5 })).toBe(true);
    expect(driveSync.syncToDrive).toHaveBeenCalledTimes(1);
    const [path, title, content, meta] = driveSync.syncToDrive.mock.calls[0];
    expect([path, title, content]).toEqual(["knowledge/drive/meta.md", "Meta", "body"]);
    expect(meta).toMatchObject({ tags: ["new"], qualifier: "reference", priority: 5, relatedTo: ["knowledge/x.md"] });
  });

  it("updateMetadata with Drive sync off reads no row back and hands Drive nothing (queue 4a R1 W2)", () => {
    upsertFile("knowledge/drive/off-meta.md", "OffMeta", "body", ["a"]);
    driveSync.syncToDrive.mockClear();
    const db = getDatabase();
    const prepare = vi.spyOn(db, "prepare");
    driveSync.enabled = false;
    try {
      expect(updateMetadata("knowledge/drive/off-meta.md", { tags: ["b"] })).toBe(true);
    } finally {
      driveSync.enabled = true;
    }
    const sql = prepare.mock.calls.map((c) => String(c[0]));
    prepare.mockRestore();
    expect(sql.filter((q) => q.startsWith("SELECT *"))).toEqual([]);
    expect(sql).toHaveLength(2); // the existing-row SELECT and the UPDATE
    expect(driveSync.syncToDrive).not.toHaveBeenCalled();
  });

  it("moveFile onto its own path keeps the row and makes no Drive call (queue 4a R1 W1)", () => {
    upsertFile("knowledge/drive/self.md", "Self", "keep me");
    driveSync.syncToDrive.mockClear();
    driveSync.syncDeleteToDrive.mockClear();
    driveSync.syncMoveToDrive.mockClear();
    expect(moveFile("knowledge/drive/self.md", "knowledge/drive/self.md")).toBe(true);
    expect(getFile("knowledge/drive/self.md")?.content).toBe("keep me");
    expect(driveSync.syncToDrive).not.toHaveBeenCalled();
    expect(driveSync.syncDeleteToDrive).not.toHaveBeenCalled();
    expect(driveSync.syncMoveToDrive).not.toHaveBeenCalled();
  });

  it("moveFile onto its own path of a nonexistent file returns false, no Drive call (queue 4a R2)", () => {
    driveSync.syncToDrive.mockClear();
    driveSync.syncDeleteToDrive.mockClear();
    driveSync.syncMoveToDrive.mockClear();
    expect(moveFile("knowledge/drive/nope.md", "knowledge/drive/nope.md")).toBe(false);
    expect(driveSync.syncToDrive).not.toHaveBeenCalled();
    expect(driveSync.syncDeleteToDrive).not.toHaveBeenCalled();
    expect(driveSync.syncMoveToDrive).not.toHaveBeenCalled();
  });
});

describe("moveFile — the disk copy follows the row", () => {
  const onDisk = (p: string) => existsSync(join(testKbDir, p));
  const diskText = (p: string) => readFileSync(join(testKbDir, p), "utf-8");
  const rowsUnder = (prefix: string) => listFilePaths().filter((p) => p.startsWith(prefix));

  it("removes the old disk file and writes the new one", () => {
    upsertFile("knowledge/mv/old.md", "Old", "moved body");
    expect(onDisk("knowledge/mv/old.md")).toBe(true);
    expect(moveFile("knowledge/mv/old.md", "knowledge/mv-to/new.md")).toBe(true);
    expect(onDisk("knowledge/mv/old.md")).toBe(false);
    expect(diskText("knowledge/mv-to/new.md")).toBe("moved body");
    expect(rowsUnder("knowledge/mv")).toEqual(["knowledge/mv-to/new.md"]);
  });

  it("onto an existing target: the old disk file is gone, the target's holds the moved content", () => {
    upsertFile("knowledge/mv/src.md", "Src", "source body");
    upsertFile("knowledge/mv/dst.md", "Dst", "target body");
    expect(moveFile("knowledge/mv/src.md", "knowledge/mv/dst.md")).toBe(true);
    expect(onDisk("knowledge/mv/src.md")).toBe(false);
    expect(diskText("knowledge/mv/dst.md")).toBe("source body");
    expect(rowsUnder("knowledge/mv/")).toEqual(["knowledge/mv/dst.md"]);
  });

  it("a source without a row returns false and leaves a stray disk file alone", () => {
    mirrorToDisk("knowledge/mv/stray.md", "stray body");
    expect(moveFile("knowledge/mv/stray.md", "knowledge/mv/landed.md")).toBe(false);
    expect(diskText("knowledge/mv/stray.md")).toBe("stray body");
    expect(onDisk("knowledge/mv/landed.md")).toBe(false);
  });

  it("onto its own path keeps the disk file", () => {
    upsertFile("knowledge/mv/self.md", "Self", "self body");
    expect(moveFile("knowledge/mv/self.md", "knowledge/mv/self.md")).toBe(true);
    expect(diskText("knowledge/mv/self.md")).toBe("self body");
  });

  it.each([
    "knowledge//a.md",
    "knowledge/./a.md",
    "knowledge/a.md/",
    "./knowledge/a.md",
  ])("onto another spelling of the same disk file (%s) keeps the disk file", (alias) => {
    upsertFile("knowledge/a.md", "A", "alias body");
    expect(moveFile("knowledge/a.md", alias)).toBe(true);
    expect(onDisk("knowledge/a.md")).toBe(true);
    expect(diskText("knowledge/a.md")).toBe("alias body");
  });

  it("a target outside the mirror writes nothing outside it and removes the old disk file", () => {
    // The mirror is a subfolder here, so the outside path stays in the test's own folder.
    process.env.JARVIS_KB_MIRROR_DIR = join(testKbDir, "mirror");
    upsertFile("knowledge/mv/out.md", "Out", "out body");
    expect(onDisk("mirror/knowledge/mv/out.md")).toBe(true);
    expect(moveFile("knowledge/mv/out.md", "../outside.md")).toBe(true);
    expect(getFile("../outside.md")?.content).toBe("out body");
    expect(onDisk("outside.md")).toBe(false);
    expect(onDisk("mirror/knowledge/mv/out.md")).toBe(false);
  });

  it("a rename that throws leaves the old disk file in place", () => {
    upsertFile("knowledge/mv/kept.md", "Kept", "kept body");
    // Another row holds the target path as its primary key, so the rename breaks that key.
    getDatabase()
      .prepare("INSERT INTO jarvis_files (id, path, title) VALUES (?, ?, ?)")
      .run("knowledge/mv/taken.md", "knowledge/mv/holder.md", "Holder");
    expect(() => moveFile("knowledge/mv/kept.md", "knowledge/mv/taken.md")).toThrow(
      "UNIQUE constraint failed: jarvis_files.id",
    );
    expect(onDisk("knowledge/mv/kept.md")).toBe(true);
    expect(diskText("knowledge/mv/kept.md")).toBe("kept body");
    expect(onDisk("knowledge/mv/taken.md")).toBe(false);
    expect(getFile("knowledge/mv/kept.md")?.content).toBe("kept body");
  });
});

describe("upsertFile — the updatedAt option stores a given date", () => {
  const SHAPE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
  const SYNTHETIC = [
    "2020-01-02 03:04:05",
    "2021-02-03 04:05:06",
    "2020-05-06 07:08:09",
    "2020-07-08 09:10:11",
  ];
  const stored = (p: string) =>
    getDatabase()
      .prepare("SELECT updated_at, user_edit_time FROM jarvis_files WHERE path = ?")
      .get(p) as { updated_at: string | null; user_edit_time: string | null };
  // The database's own clock, read just before a call: no JS clock in this block.
  const dbNow = () =>
    (getDatabase().prepare("SELECT datetime('now') AS n").get() as { n: string }).n;
  const lastDriveDate = () => {
    const calls = driveSync.syncToDrive.mock.calls;
    return (calls[calls.length - 1]?.[3] as { updatedAt?: string } | undefined)?.updatedAt;
  };
  const isWriteTime = (value: string | null, before: string) =>
    typeof value === "string" &&
    !SYNTHETIC.includes(value) &&
    SHAPE.test(value) &&
    value >= before;

  it("insert with an offset date stores the UTC text, an update stores the second date, Drive gets the row's date", () => {
    driveSync.syncToDrive.mockClear();
    const p = "knowledge/restore/dated.md";
    const before = dbNow();
    upsertFile(p, "T", "x", [], "reference", 50, null, [], {
      updatedAt: "2020-01-02T05:04:05+02:00",
    });
    const inserted = stored(p).updated_at;
    expect(inserted === "2020-01-02 03:04:05", "insert stores the UTC text").toBe(true);
    expect(lastDriveDate() === inserted, "Drive gets the inserted date").toBe(true);
    expect(
      isWriteTime(stored(p).user_edit_time, before),
      "user-edit time is the write time after the dated insert",
    ).toBe(true);

    upsertFile(p, "T", "y", [], "reference", 50, null, [], {
      updatedAt: "2021-02-03 04:05:06",
    });
    const updated = stored(p).updated_at;
    expect(updated === "2021-02-03 04:05:06", "update stores the second date").toBe(true);
    expect(lastDriveDate() === updated, "Drive gets the updated date").toBe(true);
    expect(
      isWriteTime(stored(p).user_edit_time, before),
      "user-edit time is the write time after the dated update",
    ).toBe(true);
  });

  it("the skipUserEdit branch stores the date and leaves the user-edit time as it was", () => {
    const p = "knowledge/restore/sync.md";
    upsertFile(p, "T", "x");
    getDatabase()
      .prepare("UPDATE jarvis_files SET user_edit_time = ? WHERE path = ?")
      .run("2020-07-08 09:10:11", p);
    upsertFile(p, "T", "y", [], "reference", 50, null, [], {
      skipUserEdit: true,
      updatedAt: "2020-05-06T07:08:09Z",
    });
    const row = stored(p);
    expect(row.updated_at === "2020-05-06 07:08:09", "skipUserEdit stores the date").toBe(true);
    expect(row.user_edit_time === "2020-07-08 09:10:11", "user-edit time unchanged by the call").toBe(
      true,
    );
  });

  it("a value that does not start with a date and a time gets the write time", () => {
    const cases: Array<[string, unknown]> = [
      ["undefined", undefined],
      ["null", null],
      ["empty", ""],
      ["now", "now"],
      ["free-text", "last tuesday"],
      ["digits-only", "2459000"],
      ["number", 2459000],
      ["date-only", "2020-01-02"],
    ];
    for (const [name, value] of cases) {
      const p = `knowledge/restore/r4-${name}.md`;
      const before = dbNow();
      upsertFile(p, "T", "x", [], "reference", 50, null, [], {
        updatedAt: value as string,
      });
      // soft: every row is judged, so a failure names each row that broke
      expect.soft(isWriteTime(stored(p).updated_at, before), `${name}: write-time date`).toBe(true);
    }
  });

  it("an update without the option replaces a stored date with the write time", () => {
    const p = "knowledge/restore/redate.md";
    upsertFile(p, "T", "x", [], "reference", 50, null, [], {
      updatedAt: "2020-01-02 03:04:05",
    });
    expect(stored(p).updated_at === "2020-01-02 03:04:05", "dated first").toBe(true);
    const before = dbNow();
    upsertFile(p, "T", "y");
    expect(isWriteTime(stored(p).updated_at, before), "the date is replaced by the write time").toBe(
      true,
    );
  });

  it("a plain three-argument call stores a write-time date", () => {
    const p = "knowledge/restore/plain.md";
    const before = dbNow();
    upsertFile(p, "T", "x");
    expect(isWriteTime(stored(p).updated_at, before), "write-time date").toBe(true);
  });
});

describe("the vector copy after an append and a delete", () => {
  it("appendToFile hands over the row's own tags and condition", () => {
    const path = "knowledge/notes/append-meta.md";
    upsertFile(path, "N", "inicio", ["ventas", "q4"], "conditional", 30, "coding");
    pgvector.calls.length = 0;
    expect(appendToFile(path, "más")).toBe(true);
    expect(pgvector.calls).toEqual([
      [path, "N", "inicio\n\nmás", ["ventas", "q4"], "conditional", 30, "coding"],
    ]);
  });

  it("appendToFile on a note without tags or condition hands over none", () => {
    const path = "knowledge/notes/append-bare.md";
    upsertFile(path, "N", "inicio");
    pgvector.calls.length = 0;
    expect(appendToFile(path, "más")).toBe(true);
    expect(pgvector.calls).toEqual([[path, "N", "inicio\n\nmás", [], "reference", 50, null]]);
  });

  it("appendToFile on a row whose stored tags are not valid still appends and hands over no tags", () => {
    const path = "knowledge/notes/append-bad-tags.md";
    upsertFile(path, "N", "inicio", ["ventas"]);
    getDatabase().prepare("UPDATE jarvis_files SET tags = ? WHERE path = ?").run("not json [", path);
    pgvector.calls.length = 0;
    expect(appendToFile(path, "más")).toBe(true);
    expect(getFile(path)!.content).toBe("inicio\n\nmás");
    expect(pgvector.calls).toEqual([[path, "N", "inicio\n\nmás", [], "reference", 50, null]]);
  });

  it("moveFile hands over the note's condition with the new path", () => {
    const to = "knowledge/notes/move-to.md";
    upsertFile("knowledge/notes/move-from.md", "N", "x", ["q4"], "conditional", 30, "coding");
    pgvector.calls.length = 0;
    expect(moveFile("knowledge/notes/move-from.md", to)).toBe(true);
    expect(pgvector.calls).toEqual([[to, "N", "x", ["q4"], "conditional", 30, "coding"]]);
  });

  it.each([
    ["rejected", () => Promise.reject(new Error("boom"))],
    ["refused", () => Promise.resolve({ ok: false, status: 500 })],
    ["done", () => Promise.resolve({ ok: true })],
  ])("deleteFile removes the local row when the second copy's delete is %s", async (_name, reply) => {
    const path = "knowledge/notes/delete-me.md";
    upsertFile(path, "N", "x");
    const fetchStub = vi.fn(reply);
    vi.stubGlobal("fetch", fetchStub);
    vi.stubEnv("COMMIT_DB_KEY", "test-key");
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(deleteFile(path)).toBe(true);
      await settlePgvectorSyncs();
      expect(fetchStub).toHaveBeenCalledOnce();
      expect(getFile(path)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});

describe("mailbox-password store rule on KB writes", () => {
  const PW = "FakeTestPassWordXYZ2345";
  const P = PASSWORD_WITHHELD_PLACEHOLDER;
  beforeEach(() => {
    const fp = passwordFingerprint(PW);
    setStoreSeenCheck({ size: () => 1, has: (f) => f === fp });
    driveSync.syncToDrive.mockClear();
    pgvector.calls.length = 0;
  });
  afterEach(() => _resetStoreWithhold());

  it("upsertFile: the row, the disk mirror, the vector copy and the Drive copy hold the placeholder", () => {
    const path = "workspace/reports/store-rule.md";
    upsertFile(path, `Buzón ${PW}`, `la contraseña es ${PW}`, ["report"], "workspace");
    const row = getFile(path)!;
    expect(row.content).toBe(`la contraseña es ${P}`);
    expect(row.title).toBe(`Buzón ${P}`);
    expect(readFileSync(join(testKbDir, path), "utf-8")).not.toContain(PW);
    const [, dTitle, dContent] = driveSync.syncToDrive.mock.calls[0]!;
    expect([dTitle, dContent]).toEqual([`Buzón ${P}`, `la contraseña es ${P}`]);
    expect(pgvector.calls[0]!.slice(0, 3)).toEqual([
      path,
      `Buzón ${P}`,
      `la contraseña es ${P}`,
    ]);
  });

  it("appendToFile: the whole text written holds the placeholder, in the row, the mirror and both remote copies", () => {
    const path = "workspace/notes/append-rule.md";
    upsertFile(path, "Notas", "inicio", [], "workspace");
    driveSync.syncToDrive.mockClear();
    pgvector.calls.length = 0;
    expect(appendToFile(path, `nueva: ${PW}`)).toBe(true);
    const want = `inicio\n\nnueva: ${P}`;
    expect(getFile(path)!.content).toBe(want);
    expect(readFileSync(join(testKbDir, path), "utf-8")).toBe(want);
    expect(driveSync.syncToDrive.mock.calls[0]![2]).toBe(want);
    expect(pgvector.calls[0]![2]).toBe(want);
  });

  it("appendToFile: a value already in the stored content is withheld in the new row too", () => {
    const path = "workspace/notes/append-old-value.md";
    upsertFile(path, "Notas", "inicio", [], "workspace");
    // A row written before the value was seen: put in place directly.
    getDatabase()
      .prepare("UPDATE jarvis_files SET content = ? WHERE path = ?")
      .run(`antes: ${PW}`, path);
    expect(appendToFile(path, "nueva línea")).toBe(true);
    expect(getFile(path)!.content).toBe(`antes: ${P}\n\nnueva línea`);
    expect(readFileSync(join(testKbDir, path), "utf-8")).not.toContain(PW);
  });

  it("appendToFile: a value already in the stored condition is withheld in the vector copy", () => {
    const path = "workspace/notes/append-old-condition.md";
    upsertFile(path, "Notas", "inicio", [], "conditional", 50, "coding");
    getDatabase()
      .prepare("UPDATE jarvis_files SET condition = ? WHERE path = ?")
      .run(`coding ${PW}`, path);
    pgvector.calls.length = 0;
    expect(appendToFile(path, "nueva línea")).toBe(true);
    expect(pgvector.calls[0]![6]).toBe(`coding ${P}`);
    expect(moveFile(path, "workspace/notes/moved-old-condition.md")).toBe(true);
    expect(pgvector.calls[1]![6]).toBe(`coding ${P}`);
  });

  it("upsertFile: a condition holding the value is withheld in the row, the vector copy and the Drive copy", () => {
    const path = "workspace/notes/condition-rule.md";
    upsertFile(path, "N", "x", [], "conditional", 50, `coding ${PW}`);
    const want = `coding ${P}`;
    expect({
      row: getFile(path)!.condition,
      vector: pgvector.calls[0]![6],
      drive: driveSync.syncToDrive.mock.calls[0]![3].condition,
    }).toEqual({ row: want, vector: want, drive: want });
  });

  it("upsertFile: a condition without the value is stored as given; null and empty stay; nothing is warned", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const plain = `coding ${"Q".repeat(20)} only`;
      upsertFile("workspace/notes/c-plain.md", "N", "x", [], "conditional", 50, plain);
      upsertFile("workspace/notes/c-null.md", "N", "x", [], "conditional", 50, null);
      upsertFile("workspace/notes/c-empty.md", "N", "x", [], "conditional", 50, "");
      expect({
        plain: getFile("workspace/notes/c-plain.md")!.condition,
        none: getFile("workspace/notes/c-null.md")!.condition,
        empty: getFile("workspace/notes/c-empty.md")!.condition,
        vector: pgvector.calls.map((c) => c[6]),
        warned: warn.mock.calls.length,
      }).toEqual({ plain, none: null, empty: "", vector: [plain, null, ""], warned: 0 });
    } finally {
      warn.mockRestore();
    }
  });

  it("upsertFile: a later sync write of an existing note withholds its condition too", () => {
    const path = "workspace/notes/condition-update.md";
    upsertFile(path, "N", "x", [], "conditional", 50, "coding");
    upsertFile(path, "N", "x", [], "conditional", 50, `coding ${PW}`, [], { skipUserEdit: true });
    expect(getFile(path)!.condition).toBe(`coding ${P}`);
  });
});
