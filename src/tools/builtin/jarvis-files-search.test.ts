import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initDatabase, closeDatabase, getDatabase } from "../../db/index.js";
import { upsertFile } from "../../db/jarvis-fs.js";
import { jarvisFileSearchTool, jarvisFileReadTool } from "./jarvis-files.js";

let kbDir: string;
beforeEach(() => {
  kbDir = mkdtempSync(join(tmpdir(), "mc-jfs-search-"));
  process.env.JARVIS_KB_MIRROR_DIR = kbDir;
  initDatabase(":memory:");
});
afterEach(() => {
  closeDatabase();
  rmSync(kbDir, { recursive: true, force: true });
  delete process.env.JARVIS_KB_MIRROR_DIR;
});

describe("jarvis_file_search — cited line + section in the envelope (paper plan A.2)", () => {
  it("prints L<line> · § <heading> · a ready lines= range (clamped to 1) after the path", async () => {
    upsertFile(
      "projects/x/README.md",
      "X",
      "# X\n\n## Deploy\n\nRun the deploy script after build.\n",
    );
    // "deploy" (no dot) takes the FTS5 path; "deploy.sh" tokenizes to
    // "deploysh" and would silently exercise the LIKE fallback instead.
    const out = await jarvisFileSearchTool.execute({ query: "deploy" });
    expect(out).toMatch(
      /\[projects\/x\/README\.md\] \(\d+ bytes\) — L3 · § Deploy · lines='1-43'/,
    );
  });

  it("omits the citation when only the title matched", async () => {
    upsertFile("projects/y/README.md", "zebra title", "body text only");
    const out = await jarvisFileSearchTool.execute({ query: "zebra" });
    expect(out).toContain("[projects/y/README.md]");
    expect(out).not.toContain("— L");
  });
});

describe("jarvis_file_search — any-word second try", () => {
  const MARK = /^Partial match: /m;
  const search = async (query: string, limit?: number) =>
    (await jarvisFileSearchTool.execute({ query, limit })) as string;
  const cited = (out: string) =>
    [...out.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]);

  beforeEach(() => {
    upsertFile("notes/both.md", "Log", "the wombat met a quokka\n");
    upsertFile("notes/one.md", "Log", "a wombat alone\n");
  });

  it("one absent word: the notes holding the others come back, marked above the rows", async () => {
    const out = await search("wombat quokka zzzabsent");
    expect(cited(out)).toEqual(["notes/both.md", "notes/one.md"]);
    expect(out.match(new RegExp(MARK, "gm"))).toHaveLength(1);
    expect(out.search(MARK)).toBeLessThan(out.indexOf("[notes/both.md]"));
    const line = out.split("\n").find((l) => MARK.test(l))!;
    expect(line).not.toContain("wombat");
    expect(cited(await search("wombat quokka zzzabsent", 1))).toEqual([
      "notes/both.md",
    ]);
  });

  it("an all-words result is neither widened nor marked", async () => {
    const out = await search("wombat quokka");
    expect(cited(out)).toEqual(["notes/both.md"]);
    expect(out).not.toMatch(MARK);
  });

  it("words that are all absent: the plain empty result, unmarked", async () => {
    const out = await search("zzzabsent zzzgone");
    expect(out).toMatch(/^No files found/);
    expect(out).not.toMatch(MARK);
  });

  it("a path fragment plus an absent word finds the note at that path", async () => {
    upsertFile("projects/numbat/log.md", "Log", "nothing of note\n");
    const out = await search("numbat zzzabsent");
    expect(cited(out)).toEqual(["projects/numbat/log.md"]);
    expect(out).toMatch(MARK);
  });

  it("one word, also written twice, never takes the second try", async () => {
    // Only the second try folds accents in a path, so it would find this one.
    upsertFile("projects/camión/log.md", "Log", "nothing of note\n");
    expect(await search("camion")).toMatch(/^No files found/);
    expect(await search("camion camion")).toMatch(/^No files found/);
    expect(cited(await search("camion zzzabsent"))).toEqual([
      "projects/camión/log.md",
    ]);
  });

  it("the whole-phrase fallback is asked before the second try", async () => {
    // The phrase is only in the path; "notes" and "wombat" alone match more.
    upsertFile("wombat/notes-old.md", "Log", "nothing here\n");
    const out = await search("wombat/notes");
    expect(cited(out)).toEqual(["wombat/notes-old.md"]);
    expect(out).not.toMatch(MARK);
    // Two words: no index word starts with "ombat", but the phrase is there.
    upsertFile("notes/pair.md", "Log", "one wombat quokka pair\n");
    const phrase = await search("ombat quokka");
    expect(cited(phrase)).toEqual(["notes/pair.md"]);
    expect(phrase).not.toMatch(MARK);
  });

  it("a lone file name or path never takes the second try; beside a word it does", async () => {
    upsertFile("plans/roadmap.md", "Plan", "nothing of note\n");
    for (const lone of ["wombat.zzz", "wombat/zzzabsent"]) {
      expect(await search(lone)).toMatch(/^No files found/);
    }
    const own = await search("roadmap.md");
    expect(cited(own)).toEqual(["plans/roadmap.md"]);
    expect(own).not.toMatch(MARK);
    const beside = await search("roadmap.md zzzabsent");
    expect(cited(beside)).toEqual(["plans/roadmap.md"]);
    expect(beside).toMatch(MARK);
  });

  describe("only the real words count", () => {
    beforeEach(() => {
      for (const n of [1, 2, 3, 4, 5]) {
        upsertFile(`notes/noise-${n}.md`, "Log", "que hay de la vida\n");
      }
    });

    it("function words bring no rows and outrank nothing; the mark sits under the header", async () => {
      upsertFile("notes/real.md", "Log", "filler text ".repeat(50) + "a numbat\n");
      const out = await search("que hay de la numbat zzzabsent");
      expect(cited(out)).toEqual(["notes/real.md"]);
      expect(out.split("\n")[1]).toMatch(MARK);
    });

    it("function words plus one absent real word: the plain empty result", async () => {
      expect(await search("que hay de la zzzabsent")).toMatch(/^No files found/);
      // An accent does not turn a function word into a real one.
      expect(await search("qué hay de la zzzabsent")).toMatch(/^No files found/);
    });

    it("a function word plus one real word finds the note holding the real word only", async () => {
      upsertFile("notes/real.md", "Log", "numbat alone\n");
      const out = await search("el numbat");
      expect(cited(out)).toEqual(["notes/real.md"]);
      expect(out.split("\n")[1]).toMatch(MARK);
    });

    it("only function words: the plain empty result", async () => {
      // The noise notes hold four of the five.
      expect(await search("que hay de la el")).toMatch(/^No files found/);
    });

    it("runs with up to 12 real words, function words not counted", async () => {
      const absent = (n: number) =>
        Array.from({ length: n }, (_, i) => `zzzabsent${i}`).join(" ");
      const twelve = await search(`que hay de la wombat ${absent(11)}`);
      expect(cited(twelve).sort()).toEqual(["notes/both.md", "notes/one.md"]);
      expect(twelve).toMatch(MARK);
      expect(await search(`wombat ${absent(12)}`)).toMatch(/^No files found/);
    });
  });

  it("a hit only inside a stored value adds no row to the second try", async () => {
    const value = "pw-" + "Q7z".repeat(6); // synthetic, as in the B-1 cases
    const { invalidateSecretRefs } = await import("../../lib/secret-refs.js");
    getDatabase()
      .prepare("INSERT INTO user_facts (category, key, value) VALUES (?, ?, ?)")
      .run("projects", "acme_ftp_password", value);
    invalidateSecretRefs();
    upsertFile("projects/x/creds.md", "Creds", `cred: ${value}\n`);
    const out = await search("wombat " + value.slice(3, 9));
    expect(cited(out).sort()).toEqual(["notes/both.md", "notes/one.md"]);
    const guess = await search("creds " + value.slice(3, 9));
    expect(guess).toMatch(/^No files found/);
  });
});

describe("jarvis_file_read — BLOB content row (task 9493: `content.split is not a function`)", () => {
  it("reads a Buffer-backed row, whole and by line range, without throwing", async () => {
    upsertFile("projects/z/proto.md", "Proto", "# Proto\n\nuno\ndos\ntres\n");
    getDatabase()
      .prepare("UPDATE jarvis_files SET content = ? WHERE path = ?")
      .run(Buffer.from("# Proto\n\nuno\ndos\ntres\n", "utf8"), "projects/z/proto.md");
    const whole = await jarvisFileReadTool.execute({ path: "projects/z/proto.md" });
    expect(whole).toContain("tres");
    expect(whole).not.toMatch(/error/i);
    const slice = await jarvisFileReadTool.execute({ path: "projects/z/proto.md", lines: "3-4" });
    expect(slice).toContain("uno");
    expect(slice).toContain("dos");
    expect(slice).not.toContain("tres");
  });
});

// Ruling 3c, audit round 7 (B-1): the KB readers scrub the WHOLE content
// before any cut (preview, outline, LIKE snippet), and a LIKE hit that lies
// only inside a stored value is not a hit (no substring oracle).
describe("audit R7 B-1 — KB readers scrub before the cut", () => {
  const PASS = "pw-" + "Q7z".repeat(6); // synthetic, runtime-assembled
  async function storeSecret() {
    const { invalidateSecretRefs } = await import("../../lib/secret-refs.js");
    getDatabase()
      .prepare("INSERT INTO user_facts (category, key, value) VALUES (?, ?, ?)")
      .run("projects", "acme_ftp_password", PASS);
    invalidateSecretRefs();
  }

  it("jarvis_file_read: a value at the preview edge leaks no prefix (preview, outline, slice)", async () => {
    await storeSecret();
    const body =
      "a".repeat(1500 - (PASS.length - 1)) + PASS + "\n" +
      "- [12:00:00] **J**: " + "k".repeat(60 - (PASS.length - 1)) + PASS + "\n" +
      "b".repeat(9000);
    upsertFile("projects/x/env.md", "Env", body);
    const read = JSON.parse((await jarvisFileReadTool.execute({ path: "projects/x/env.md" })) as string);
    expect(read.truncated).toBe(true);
    expect(JSON.stringify(read)).not.toContain(PASS.slice(0, 4));
    const slice = JSON.parse(
      (await jarvisFileReadTool.execute({ path: "projects/x/env.md", lines: "1-2" })) as string,
    );
    expect(slice.content).toContain("[oculto · ");
    expect(slice.content).not.toContain(PASS.slice(0, 4));
  });

  it("jarvis_file_search (LIKE fallback): a hit only inside a stored value is not reported", async () => {
    await storeSecret();
    upsertFile("projects/x/creds.md", "Creds", `FTP_PASSWORD=${PASS}\n`);
    const probe = (await jarvisFileSearchTool.execute({ query: "SSWORD=" + PASS.slice(0, 6) })) as string;
    expect(probe).toMatch(/^No files found/);
    // FTS5 prefix match over the value's own tokens is not a hit either.
    const fts = (await jarvisFileSearchTool.execute({ query: PASS.slice(3, 8) })) as string;
    expect(fts).toMatch(/^No files found/);
    // A hit in visible text still reports, with a scrubbed snippet.
    const ok = (await jarvisFileSearchTool.execute({ query: "FTP_PASSWORD=" })) as string;
    expect(ok).toContain("projects/x/creds.md");
    expect(ok).not.toContain(PASS.slice(0, 4));
  });
});
