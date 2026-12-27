/**
 * scripts/backup-db.sh and scripts/backup-state-bundle.sh create their new
 * files and folders readable by their owner only (a file the bundle copies
 * keeps its source's mode). Each case runs a copy of the real script inside a
 * temp folder: its absolute path assignments are pointed into that folder and
 * the child's PATH is one folder holding a stub for the database tool, a
 * wrapper around the real archive tool, and links to a fixed list of real
 * tools. The stub and the wrapper record the umask in effect when they run.
 * No database is opened and the scripts write inside the temp folder.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** Real tools linked into the child's PATH; a command missing from it is not found. */
const REAL_TOOLS = ["bash", "cat", "cp", "cut", "date", "du", "find", "grep", "gzip", "hostname", "mkdir", "mktemp", "mv", "rm"];
/** A transformed copy is refused when a line outside its comments still names one of these. */
const HOST_PREFIXES = ["/root/", "/opt/", "/var/", "/etc/", "/home/"];

function which(name: string): string {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      if (statSync(p).isFile()) return p;
    } catch {
      // not in this folder
    }
  }
  throw new Error(`${name} is not on the test process's PATH`);
}

let root: string;
let bin: string;
let log: string;
let bash: string;
let realTar: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "backup-file-modes-"));
  bin = join(root, "bin");
  log = join(root, "umask.log");
  for (const d of [bin, join(root, "home"), join(root, "tmp"), join(root, "work")]) mkdirSync(d);
  for (const name of REAL_TOOLS) symlinkSync(which(name), join(bin, name));
  bash = which("bash");
  realTar = which("tar");
  const stubs: Record<string, string> = {
    // Synthetic bytes for a .backup target, "ok" for the integrity check.
    sqlite3: `#!${bash}
case "$2" in
  ".backup '"*"'")
    t=\${2#".backup '"}; t=\${t%"'"}
    printf '%s sqlite3\\n' "$(umask)" >> "${log}"
    printf 'synthetic\\n' > "$t" ;;
  *integrity_check*) echo ok ;;
  *) echo "unexpected sqlite3 call: $*" >&2; exit 3 ;;
esac
`,
    // Records the umask, then runs the real archive tool.
    tar: `#!${bash}
printf '%s tar\\n' "$(umask)" >> "${log}"
exec "${realTar}" "$@"
`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Copies the script with each named `NAME="..."` line pointed at the given value. */
function transformed(script: string, values: Record<string, string>): string {
  const seen = new Map(Object.keys(values).map((k) => [k, 0]));
  const lines = readFileSync(resolve(HERE, script), "utf8")
    .split("\n")
    .map((line) => {
      const m = /^([A-Z_]+)="[^"]*"$/.exec(line);
      if (m && seen.has(m[1])) {
        seen.set(m[1], (seen.get(m[1]) ?? 0) + 1);
        return `${m[1]}="${values[m[1]]}"`;
      }
      const code = line.trim();
      if (code && !code.startsWith("#")) {
        for (const p of HOST_PREFIXES) {
          if (code.includes(p)) throw new Error(`${script}: a host path (${p}) is left on a code line: ${code}`);
        }
      }
      return line;
    });
  for (const [name, n] of seen) {
    if (n !== 1) throw new Error(`${script}: anchor ${name}="..." matched ${n} times (want exactly 1)`);
  }
  const copy = join(root, "work", script);
  writeFileSync(copy, lines.join("\n"));
  return copy;
}

/** Runs the copy from a known umask of 022, so a missing or late umask line shows; `prelude` runs in the shell before it. */
function run(copy: string, prelude = ""): { status: number | null; out: string } {
  const r = spawnSync(bash, ["-c", `${prelude}\numask 022 && exec bash "$1"`, "child", copy], {
    cwd: join(root, "work"),
    env: { PATH: bin, HOME: join(root, "home"), TMPDIR: join(root, "tmp"), LC_ALL: "C" },
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}` };
}

const umasks = (): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const mode = (p: string): string => (statSync(p).mode & 0o777).toString(8);

/** Archive member name -> mode string, read with the real archive tool. */
function members(archive: string): Map<string, string> {
  const r = spawnSync(realTar, ["-tvzf", archive], { env: { PATH: bin, LC_ALL: "C" }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`listing ${archive} failed: ${r.stderr}`);
  return new Map(
    r.stdout
      .trim()
      .split("\n")
      .map((l) => {
        const f = l.trim().split(/\s+/);
        return [f[f.length - 1], f[0]] as [string, string];
      }),
  );
}

describe("scripts/backup-db.sh", () => {
  function prepare(): { dest: string; copy: string } {
    mkdirSync(join(root, "out"));
    const dest = join(root, "out", "backups");
    const copy = transformed("backup-db.sh", { BACKUP_DIR: dest, DB_PATH: join(root, "work", "source.db") });
    return { dest, copy };
  }

  function expectOwnerOnlyCopy(dest: string, r: { status: number | null; out: string }): void {
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/command not found/);
    expect(r.out).toMatch(/^\[.*\] backup: mc\.db → .*\/mc-[^/]*\.db \(/m);
    const names = readdirSync(dest);
    expect(names, "files in the destination folder").toHaveLength(1);
    expect(names[0]).toMatch(/^mc-.*\.db$/);
    expect(umasks(), "umask when the copy was written").toEqual(["0077 sqlite3"]);
    expect(mode(join(dest, names[0])), "the copy").toBe("600");
  }

  it("creates its missing folder 700 and the copy 600, under umask 077 when the copy is written", () => {
    const { dest, copy } = prepare();
    const r = run(copy);
    expectOwnerOnlyCopy(dest, r);
    expect(mode(dest), "the folder the script created").toBe("700");
  });

  it("keeps an existing folder's mode and still writes the new copy 600", () => {
    const { dest, copy } = prepare();
    mkdirSync(dest);
    chmodSync(dest, 0o755);
    expectOwnerOnlyCopy(dest, run(copy));
    expect(mode(dest), "the existing folder").toBe("755");
  });
});

/** One archive member's content, read with the real archive tool. */
function memberText(archive: string, name: string): string {
  const r = spawnSync(realTar, ["-xzOf", archive, name], { env: { PATH: bin, LC_ALL: "C" }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`reading ${name} from ${archive} failed: ${r.stderr}`);
  return r.stdout;
}

describe("scripts/backup-state-bundle.sh", () => {
  /**
   * A fixture checkout with the weekly evolution-log copies, the log in the
   * given layout (behind a link, a regular file, or absent), and the bundle
   * script's copy pointed at it.
   */
  function prepareBundle(log: "link" | "file" | "absent"): { dest: string; copy: string } {
    const mc = join(root, "work", "repo");
    mkdirSync(join(mc, "data", "archive"), { recursive: true });
    const copied = join(mc, "data", "archive", "tasks.jsonl.gz");
    writeFileSync(copied, "synthetic\n");
    chmodSync(copied, 0o640);
    writeFileSync(join(mc, "mcp-servers.json"), "{}\n");
    const snapshots = join(mc, "data", "evolution-log-snapshots");
    mkdirSync(snapshots);
    chmodSync(snapshots, 0o700);
    writeFileSync(join(snapshots, "EVOLUTION-LOG-2026-12-13.md"), "# log\n");
    chmodSync(join(snapshots, "EVOLUTION-LOG-2026-12-13.md"), 0o600);
    mkdirSync(join(mc, "docs", "evolution-log"), { recursive: true });
    if (log === "link") {
      writeFileSync(join(mc, "docs", "evolution-log", "EVOLUTION-LOG.md"), "# log behind the link\n");
      chmodSync(join(mc, "docs", "evolution-log", "EVOLUTION-LOG.md"), 0o640);
      symlinkSync("evolution-log/EVOLUTION-LOG.md", join(mc, "docs", "EVOLUTION-LOG.md"));
    } else if (log === "file") {
      writeFileSync(join(mc, "docs", "EVOLUTION-LOG.md"), "# log as a regular file\n");
      chmodSync(join(mc, "docs", "EVOLUTION-LOG.md"), 0o640);
    }
    const sibling = join(root, "work", "sibling.db");
    writeFileSync(sibling, "synthetic\n");
    const dest = join(root, "out");
    mkdirSync(dest);
    chmodSync(dest, 0o755);
    // Absent unless a case calls makeWorkFolder().
    const copy = transformed("backup-state-bundle.sh", { MC_DIR: mc, DEST_DIR: dest, VLCRM_DB: sibling, WORK_DIR: join(root, "session") });
    return { dest, copy };
  }

  /** A synthetic work folder, by default where the script's copy looks for it. */
  function makeWorkFolder(folder = "session"): void {
    const files: Array<[string, number]> = [
      [".hidden", 0o640],
      ["notes/deep/plan.md", 0o604],
      ["notes/runs/kept.log", 0o640],
      ["clones/repo/big.txt", 0o640],
      ["runs/one/out.log", 0o640],
      ["clones-old/a", 0o640],
      ["runs.md", 0o640],
    ];
    for (const [name, fileMode] of files) {
      const p = join(root, folder, name);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, `synthetic ${name}\n`);
      chmodSync(p, fileMode);
    }
    chmodSync(join(root, folder, "notes", "deep"), 0o750);
  }

  /** Runs the copy, checks it succeeded quietly, and returns its output and the archive's path. */
  function runBundle(dest: string, copy: string): { out: string; archive: string } {
    const r = run(copy);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/command not found/);
    expect(r.out).not.toMatch(/^!! /m);
    const names = readdirSync(dest);
    expect(names, "files in the destination folder").toHaveLength(1);
    expect(names[0]).toMatch(/^mission-control-\d{8}\.tar\.gz$/);
    return { out: r.out, archive: join(dest, names[0]) };
  }

  it("bundles the log behind its link as a regular file with the link target's content", () => {
    const { dest, copy } = prepareBundle("link");
    const { out, archive } = runBundle(dest, copy);
    expect(out).toMatch(/^ {2}\+ EVOLUTION-LOG\.md \S+$/m);
    expect(members(archive).get("./EVOLUTION-LOG.md")).toBe("-rw-r-----");
    expect(memberText(archive, "./EVOLUTION-LOG.md")).toBe("# log behind the link\n");
  });

  it("bundles the log as a regular file with its content", () => {
    const { dest, copy } = prepareBundle("file");
    const { out, archive } = runBundle(dest, copy);
    expect(out).toMatch(/^ {2}\+ EVOLUTION-LOG\.md \S+$/m);
    expect(out).not.toContain("EVOLUTION-LOG.md missing");
    expect(members(archive).get("./EVOLUTION-LOG.md")).toBe("-rw-r-----");
    expect(memberText(archive, "./EVOLUTION-LOG.md")).toBe("# log as a regular file\n");
  });

  it("with the log absent the bundle still succeeds, says so, and holds no log entry", () => {
    const { dest, copy } = prepareBundle("absent");
    const { out, archive } = runBundle(dest, copy);
    expect(out).toContain("  - EVOLUTION-LOG.md missing, not bundled");
    expect(out).not.toMatch(/^ {2}\+ EVOLUTION-LOG\.md /m);
    const m = members(archive);
    expect(m.has("./EVOLUTION-LOG.md")).toBe(false);
    expect(m.get("./evolution-log-snapshots/EVOLUTION-LOG-2026-12-13.md"), "a weekly copy").toBe("-rw-------");
  });

  /** Written out here, not read from the script, so a name the script loses fails a case. */
  const SMALL_FOLDERS = ["eval-gate", "private", "predeploy", "email-personas", "x-post-receipts", "grade-bench", "opus-bench", "sonnet-bench"];

  it("bundles each small state folder with its nested files, their content and their modes", () => {
    const { dest, copy } = prepareBundle("absent");
    for (const name of SMALL_FOLDERS) {
      const folder = join(root, "work", "repo", "data", name);
      mkdirSync(join(folder, "nested"), { recursive: true });
      writeFileSync(join(folder, "top.txt"), `top of ${name}\n`);
      chmodSync(join(folder, "top.txt"), 0o600);
      writeFileSync(join(folder, "nested", "inner.txt"), `inside ${name}\n`);
      chmodSync(join(folder, "nested", "inner.txt"), 0o640);
      chmodSync(folder, 0o700);
    }
    const { out, archive } = runBundle(dest, copy);
    const m = members(archive);
    for (const name of SMALL_FOLDERS) {
      expect(out).toMatch(new RegExp(`^ {2}\\+ ${name} \\S+$`, "m"));
      expect(m.get(`./${name}/`), `the folder ${name}`).toBe("drwx------");
      expect(m.get(`./${name}/top.txt`), `the file in ${name}`).toBe("-rw-------");
      expect(m.get(`./${name}/nested/inner.txt`), `the nested file in ${name}`).toBe("-rw-r-----");
      expect(memberText(archive, `./${name}/top.txt`)).toBe(`top of ${name}\n`);
      expect(memberText(archive, `./${name}/nested/inner.txt`)).toBe(`inside ${name}\n`);
    }
  });

  it("with the small state folders absent the bundle still succeeds, names each one, and holds none", () => {
    const { dest, copy } = prepareBundle("absent");
    const { out, archive } = runBundle(dest, copy);
    const names = [...members(archive).keys()];
    for (const name of SMALL_FOLDERS) {
      expect(out.split("\n")).toContain(`  - ${name} missing, not bundled`);
      expect(names.filter((n) => n.startsWith(`./${name}/`)), `members of ${name}`).toEqual([]);
    }
  });

  const OLD_WORK = "jarvis-v8-work-20200101.tar.gz";
  const OLD_OTHER = "other-20200101.tar.gz";
  const RECENT_WORK = "jarvis-v8-work-20200102.tar.gz";

  /** Puts files of the given age in the destination folder. */
  function addAgedFiles(dest: string, days: number, ...names: string[]): void {
    const then = new Date(Date.now() - days * 24 * 3600 * 1000);
    for (const name of names) {
      writeFileSync(join(dest, name), "synthetic\n");
      utimesSync(join(dest, name), then, then);
    }
  }
  /** Older than the retention period. */
  const addOldFiles = (dest: string, ...names: string[]): void => addAgedFiles(dest, 30, ...names);
  const workNames = (dest: string): string[] => readdirSync(dest).filter((n) => n.startsWith("jarvis-v8-work-"));

  /**
   * Runs the copy with a work folder in place: exit 0, the last line reached,
   * the primary archive whole. Returns the output, its alert lines, and the
   * path of the new work archive (undefined when there is none).
   */
  function runWithWork(dest: string, copy: string, prelude = ""): { out: string; alerts: string[]; work: string | undefined } {
    const r = run(copy, prelude);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/command not found/);
    expect(r.out.trimEnd().split("\n").at(-1)).toMatch(/^=== \S+ bundle done ===$/);
    const names = readdirSync(dest);
    const primary = names.filter((n) => /^mission-control-\d{8}\.tar\.gz$/.test(n));
    expect(primary, "the primary archive").toHaveLength(1);
    const m = members(join(dest, primary[0]));
    expect(m.get("./mc.db"), "the primary snapshot").toBe("-rw-------");
    expect([...m.keys()].filter((n) => n.includes("jarvis-v8-work")), "work entries in the primary archive").toEqual([]);
    const work = names.filter((n) => /^jarvis-v8-work-\d{8}\.tar\.gz$/.test(n) && n !== OLD_WORK && n !== RECENT_WORK);
    expect(work.length, "work archives").toBeLessThanOrEqual(1);
    return { out: r.out, alerts: r.out.match(/^!! .*$/gm) ?? [], work: work[0] && join(dest, work[0]) };
  }

  /** As runWithWork, for a run that must end with a work archive and no alert. */
  function workArchive(dest: string, copy: string): { out: string; work: string } {
    const { out, alerts, work } = runWithWork(dest, copy);
    expect(alerts, "alert lines").toEqual([]);
    if (!work) throw new Error(`no work archive was written: ${out}`);
    return { out, work };
  }

  /** Puts a script in place of one entry of the child's PATH folder. */
  function replaceTool(name: string, body: string): void {
    rmSync(join(bin, name)); // the folder entry itself; "wx" below refuses to write through a link
    writeFileSync(join(bin, name), `#!${bash}\n${body}`, { flag: "wx" });
    chmodSync(join(bin, name), 0o755);
  }

  /** Replaces the archive tool's wrapper: `body` runs when the work archive is created, any other call is real. */
  function onWorkArchive(body: string): void {
    replaceTool(
      "tar",
      `create=; work=
for a in "$@"; do
  case "$a" in -czf) create=1 ;; */jarvis-v8-work-*.tar.gz) work=$a ;; esac
done
if [ -n "$create" ] && [ -n "$work" ]; then
${body}
fi
exec "${realTar}" "$@"
`,
    );
  }

  /** Makes a real tool exit 1, doing nothing, when an argument matches the shell pattern. */
  function failTool(name: string, pattern: string): void {
    const real = which(name);
    replaceTool(name, `for a in "$@"; do case "$a" in ${pattern}) exit 1 ;; esac; done\nexec "${real}" "$@"\n`);
  }

  it("archives the work folder's nested and hidden files with their content and mode, in a 600 archive", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    const { out, work } = workArchive(dest, copy);
    expect(out).toMatch(/^ {2}\+ jarvis-v8-work \S+$/m);
    expect(mode(work), "the work archive").toBe("600");
    const m = members(work);
    expect(m.get("./notes/deep/plan.md"), "a file two levels deep").toBe("-rw----r--");
    expect(m.get("./notes/deep/"), "its folder").toBe("drwxr-x---");
    expect(m.get("./.hidden"), "a hidden top-level file").toBe("-rw-r-----");
    expect(memberText(work, "./notes/deep/plan.md")).toBe("synthetic notes/deep/plan.md\n");
    expect(memberText(work, "./.hidden")).toBe("synthetic .hidden\n");
  });

  it("leaves out only the work folder's top-level clones and runs", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    const names = [...members(workArchive(dest, copy).work).keys()];
    expect(names).toEqual(expect.arrayContaining(["./notes/runs/kept.log", "./clones-old/a", "./runs.md"]));
    expect(names.filter((n) => /^\.\/(clones|runs)(\/|$)/.test(n))).toEqual([]);
  });

  it("archives the work folder's links as links", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    symlinkSync("notes", join(root, "session", "top-link"));
    symlinkSync("plan.md", join(root, "session", "notes", "deep", "deep-link"));
    const { work } = workArchive(dest, copy);
    const unpacked = join(root, "unpacked");
    mkdirSync(unpacked);
    const r = spawnSync(realTar, ["-xzf", work, "-C", unpacked], { env: { PATH: bin, LC_ALL: "C" }, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    for (const [name, target] of [["top-link", "notes"], ["notes/deep/deep-link", "plan.md"]]) {
      const p = join(unpacked, name);
      expect(lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink(), `${name} is a link`).toBe(true);
      expect(readlinkSync(p), name).toBe(target);
    }
  });

  it("archives the content of a work folder that is itself a link", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder("session-real");
    symlinkSync("session-real", join(root, "session"));
    const names = [...members(workArchive(dest, copy).work).keys()];
    expect(names).toContain("./notes/deep/plan.md");
  });

  it("with the work folder absent the bundle still succeeds, says so, writes only the primary archive, and keeps an old work archive", () => {
    const { dest, copy } = prepareBundle("link");
    addOldFiles(dest, OLD_WORK);
    const { out, alerts } = runWithWork(dest, copy);
    expect(alerts, "alert lines").toEqual([]);
    expect(out).toContain("  - jarvis-v8-work missing, not bundled");
    expect(out).not.toMatch(/^ {2}\+ jarvis-v8-work /m);
    expect(readdirSync(dest).sort(), "files in the destination folder").toEqual([
      OLD_WORK,
      expect.stringMatching(/^mission-control-\d{8}\.tar\.gz$/),
    ]);
  });

  it("alerts once, removes only the unreadable work archive and finishes when the work archive fails", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    addOldFiles(dest, OLD_WORK);
    onWorkArchive(`echo 'not an archive' > "$work"; echo ran > "${root}/work-tar"; exit 2`);
    const { out, alerts } = runWithWork(dest, copy);
    expect(existsSync(join(root, "work-tar")), "the failing call ran").toBe(true);
    expect(alerts).toEqual([expect.stringContaining("NOT in tonight's copy")]);
    expect(out).not.toMatch(/^ {2}\+ jarvis-v8-work /m);
    expect(readdirSync(dest).filter((n) => n.startsWith("jarvis-v8-work-")), "work archives left").toEqual([OLD_WORK]);
  });

  it("alerts once and keeps a work archive that lists, and the old one, when the archive tool fails", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    addOldFiles(dest, OLD_WORK);
    onWorkArchive(`"${realTar}" "$@" || exit 99; exit 2`);
    const { out, alerts, work } = runWithWork(dest, copy);
    expect(alerts).toEqual([expect.stringContaining("INCOMPLETE (tar exit 2)")]);
    expect(out).not.toMatch(/^ {2}\+ jarvis-v8-work /m);
    expect(work && memberText(work, "./notes/deep/plan.md")).toBe("synthetic notes/deep/plan.md\n");
    expect(readdirSync(dest), "the old work archive").toContain(OLD_WORK);
  });

  it("keeps the work archive, only logs it and prunes when files changed while they were read", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    addOldFiles(dest, OLD_WORK);
    onWorkArchive(`"${realTar}" "$@" || exit 99; exit 1`);
    const { out, work } = workArchive(dest, copy);
    expect(out).toMatch(/^ {2}\+ jarvis-v8-work \S+ \(files changed during the copy\)$/m);
    expect(memberText(work, "./notes/deep/plan.md")).toBe("synthetic notes/deep/plan.md\n");
    expect(readdirSync(dest), "the old work archive").not.toContain(OLD_WORK);
  });

  it("deletes an old work archive after a good new one and leaves an old file of another name", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    addOldFiles(dest, OLD_WORK, OLD_OTHER);
    addAgedFiles(dest, 3, RECENT_WORK);
    workArchive(dest, copy);
    const names = readdirSync(dest);
    expect(names).toContain(OLD_OTHER);
    expect(names).not.toContain(OLD_WORK);
    expect(names, "a work archive three days old").toContain(RECENT_WORK);
  });

  // The stub decides what a vanished folder leaves: the real tool's result on a missing folder varies.
  it.each([
    ["is empty", "jarvis-v8-work folder is EMPTY", () => mkdirSync(join(root, "session"))],
    [
      "holds only top-level clones and runs",
      "jarvis-v8-work folder is EMPTY",
      () => {
        for (const d of ["clones", "runs"]) {
          mkdirSync(join(root, "session", d), { recursive: true });
          writeFileSync(join(root, "session", d, "a"), "synthetic\n");
        }
      },
    ],
    [
      "vanishes before it is read, leaving an empty archive",
      "jarvis-v8-work folder is EMPTY",
      () => {
        makeWorkFolder();
        onWorkArchive(`rm -rf "${join(root, "session")}"; "${realTar}" -czf "$work" -T /dev/null || exit 99; exit 2`);
      },
    ],
    [
      "vanishes before it is read, leaving no archive",
      "jarvis-v8-work archive FAILED",
      () => {
        makeWorkFolder();
        onWorkArchive(`rm -rf "${join(root, "session")}"; rm -f "$work"; exit 2`);
      },
    ],
  ])("alerts once and keeps only the old work archive when the work folder %s", (_name, alert, make) => {
    const { dest, copy } = prepareBundle("link");
    make();
    addOldFiles(dest, OLD_WORK);
    const { out, alerts } = runWithWork(dest, copy);
    expect(alerts).toEqual([expect.stringContaining(alert)]);
    expect(out).not.toMatch(/^ {2}\+ jarvis-v8-work /m);
    expect(workNames(dest), "work archives left").toEqual([OLD_WORK]);
  });

  it("sends one notice for an alert, with a time limit on the call", () => {
    const { dest, copy } = prepareBundle("link");
    mkdirSync(join(root, "session")); // an empty work folder: one alert
    writeFileSync(join(root, "work", "repo", ".env"), "TELEGRAM_BOT_TOKEN=made-up-token\nTELEGRAM_OWNER_CHAT_ID=made-up-chat\n");
    const sent = join(root, "sent");
    writeFileSync(join(bin, "curl"), `#!${bash}\n{ printf '[%s]' "$@"; echo; } >> "${sent}"\n`, { flag: "wx" });
    chmodSync(join(bin, "curl"), 0o755);
    const { alerts } = runWithWork(dest, copy);
    expect(alerts).toEqual([expect.stringContaining("jarvis-v8-work folder is EMPTY")]);
    const calls = readFileSync(sent, "utf8").trimEnd().split("\n");
    expect(calls, "calls of the transfer program").toHaveLength(1);
    expect(calls[0]).toContain("[chat_id=made-up-chat]");
    expect(calls[0]).toContain("[--max-time][10]");
  });

  it("counts a work folder holding one file as a good one", () => {
    const { dest, copy } = prepareBundle("link");
    mkdirSync(join(root, "session"));
    writeFileSync(join(root, "session", "only.md"), "synthetic only\n");
    const { work } = workArchive(dest, copy);
    expect([...members(work).keys()].sort()).toEqual(["./", "./only.md"]);
    expect(memberText(work, "./only.md")).toBe("synthetic only\n");
  });

  it.each([
    ["an empty", "jarvis-v8-work folder is EMPTY", () => mkdirSync(join(root, "session"))],
    [
      "an unreadable",
      "jarvis-v8-work archive FAILED",
      () => {
        makeWorkFolder();
        onWorkArchive(`echo 'not an archive' > "$work"; exit 2`);
      },
    ],
  ])("alerts once and finishes when %s work archive cannot be removed", (_name, alert, make) => {
    const { dest, copy } = prepareBundle("link");
    make();
    // An exported function, not failTool: the PATH entry for `rm` stays as it is for every other removal.
    const { alerts, work } = runWithWork(
      dest,
      copy,
      `rm() {
  for a in "$@"; do case "$a" in */jarvis-v8-work-*.tar.gz) return 1 ;; esac; done
  command rm "$@"
}
export -f rm`,
    );
    expect(alerts).toEqual([expect.stringContaining(alert)]);
    expect(work, "the archive whose removal failed").toBeDefined();
  });

  it("counts a work archive with a listing longer than a pipe holds as a good one", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    for (let i = 0; i < 2000; i++) writeFileSync(join(root, "session", "notes", `${"n".repeat(150)}-${i}`), "");
    expect(members(workArchive(dest, copy).work).size).toBeGreaterThan(2000);
  });

  it("keeps the work archive and prunes when its size cannot be reported", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    addOldFiles(dest, OLD_WORK);
    failTool("du", "*/jarvis-v8-work-*.tar.gz");
    const { out } = workArchive(dest, copy);
    expect(out, "the line without a size").toMatch(/^ {2}\+ jarvis-v8-work $/m);
    expect(workNames(dest)).not.toContain(OLD_WORK);
  });

  it("finishes when the prune of old work archives fails", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    addOldFiles(dest, OLD_WORK);
    failTool("find", '"jarvis-v8-work-*.tar.gz"');
    workArchive(dest, copy);
    expect(workNames(dest), "the prune did not run").toContain(OLD_WORK);
  });

  // The script's own `echo` is shadowed by an exported function that fails for
  // the work folder's lines, as a write to a full disk does, and records which
  // work archives exist when an alert line is written.
  it.each<[string, () => void, string[], string[]]>([
    ["good", () => makeWorkFolder(), ["new"], []],
    ["missing", () => {}, ["old"], []],
    ["empty", () => mkdirSync(join(root, "session")), ["old"], ["old"]],
    [
      "unreadable",
      () => {
        makeWorkFolder();
        onWorkArchive(`echo 'not an archive' > "$work"; exit 2`);
      },
      ["old"],
      ["old"],
    ],
    [
      "incomplete",
      () => {
        makeWorkFolder();
        onWorkArchive(`"${realTar}" "$@" || exit 99; exit 2`);
      },
      ["new", "old"],
      ["new", "old"],
    ],
  ])("finishes when the log line of a %s work archive cannot be written, removing before it alerts", (_name, make, left, atAlert) => {
    const { dest, copy } = prepareBundle("link");
    make();
    addOldFiles(dest, OLD_WORK);
    const failed = join(root, "failed-lines");
    const seen = join(root, "at-alert");
    const { out } = runWithWork(
      dest,
      copy,
      `echo() {
  case "\${1:-}" in
    "!! jarvis-v8-work"*) for f in "${dest}"/jarvis-v8-work-*; do builtin echo "\${f##*/}" >> "${seen}"; done ;;
    "  + jarvis-v8-work"* | "  - jarvis-v8-work"*) ;;
    *) builtin echo "$@"; return ;;
  esac
  builtin echo "$1" >> "${failed}"
  return 1
}
export -f echo
echo "  + jarvis-v8-work" && exit 97 # a stand-in that does not fail proves nothing
: > "${failed}"`,
    );
    const kind = (names: string[]): string[] => names.map((n) => (n === OLD_WORK ? "old" : "new")).sort();
    expect(readFileSync(failed, "utf8").split("\n").filter(Boolean), "log lines that failed").toHaveLength(1);
    expect(out).not.toMatch(/^(!!| {2}[+-]) jarvis-v8-work/m);
    expect(kind(workNames(dest)), "work archives left").toEqual(left);
    expect(kind(existsSync(seen) ? readFileSync(seen, "utf8").trimEnd().split("\n") : []), "work archives at the alert").toEqual(atAlert);
  });

  /** Today's primary archive in the cases below: the child's date is fixed, so midnight cannot split a case. */
  const PRIMARY = "mission-control-20300102.tar.gz";
  function fixDate(): void {
    replaceTool("date", `if [ "$*" = "-u +%Y%m%d" ]; then echo 20300102; exit 0; fi\nexec "${which("date")}" "$@"\n`);
  }

  /** As onWorkArchive, for the primary archive under its final or its temporary name. */
  function onPrimaryArchive(body: string): void {
    replaceTool(
      "tar",
      `create=; primary=
for a in "$@"; do
  case "$a" in -czf) create=1 ;; */mission-control-*.tar.gz*) primary=$a ;; esac
done
if [ -n "$create" ] && [ -n "$primary" ]; then
${body}
fi
exec "${realTar}" "$@"
`,
    );
  }
  /** Packing stops part way: a cut-off file is left and the archive tool exits 2. */
  const failPacking = (): void => onPrimaryArchive(`echo 'cut off' > "$primary"; exit 2`);

  /** Lets the script send notices to a stand-in with the given exit status; returns a reader of its calls. */
  function acceptNotices(status: number): () => string[] {
    writeFileSync(join(root, "work", "repo", ".env"), "TELEGRAM_BOT_TOKEN=made-up-token\nTELEGRAM_OWNER_CHAT_ID=made-up-chat\n");
    const sent = join(root, "sent");
    writeFileSync(join(bin, "curl"), `#!${bash}\n{ printf '[%s]' "$@"; echo; } >> "${sent}"\nexit ${status}\n`, { flag: "wx" });
    chmodSync(join(bin, "curl"), 0o755);
    return () => (existsSync(sent) ? readFileSync(sent, "utf8").trimEnd().split("\n") : []);
  }

  /** Runs the copy, checks it ended with the given status and left no staging folder, and returns its alert lines. */
  const failedRun = (copy: string, status: number, prelude = ""): string[] => failedAlerts(run(copy, prelude), status);
  /** The same checks on a run that has already been made. */
  function failedAlerts(r: { status: number | null; out: string }, status: number): string[] {
    expect(r.status, r.out).toBe(status);
    expect(r.out).not.toMatch(/command not found/);
    expect(r.out).not.toContain("bundle done");
    expect(readdirSync(join(root, "tmp")).filter((n) => n.startsWith("mc-bundle-")), "staging folders left").toEqual([]);
    return r.out.match(/^!! .*$/gm) ?? [];
  }

  // Every row ends the script before the archive has its final name.
  it.each<[string, number, () => void]>([
    ["staging folder", 1, () => replaceTool("mktemp", "exit 1\n")],
    ["store snapshot", 5, () => replaceTool("sqlite3", "exit 5\n")],
    ["state folders", 1, () => failTool("cp", "*/data/archive")],
    ["settings files", 1, () => failTool("cp", "*/mcp-servers.json")],
    ["evolution log", 1, () => failTool("cp", "*/docs/EVOLUTION-LOG.md")],
    ["manifest", 1, () => replaceTool("cat", "exit 1\n")],
    ["packing", 2, failPacking],
    ["rename", 1, () => failTool("mv", "*/mission-control-*")],
  ])("alerts once, keeps the status and leaves no archive when the run ends at: %s", (step, status, make) => {
    const { dest, copy } = prepareBundle("link");
    make();
    expect(failedRun(copy, status)).toEqual([`!! FAILED at ${step} (exit ${status}) — no archive tonight`]);
    expect(readdirSync(dest), "files in the destination folder").toEqual([]);
  });

  it("keeps today's earlier archive byte for byte when packing fails", () => {
    const { dest, copy } = prepareBundle("link");
    fixDate();
    writeFileSync(join(dest, PRIMARY), "an earlier good archive\n");
    failPacking();
    const r = run(copy);
    // First, so that no other check can hide it.
    expect(readFileSync(join(dest, PRIMARY), "utf8")).toBe("an earlier good archive\n");
    expect(readdirSync(dest), "files in the destination folder").toEqual([PRIMARY]);
    const alerts = failedAlerts(r, 2);
    expect(alerts).toEqual(["!! FAILED at packing (exit 2) — an earlier archive of today is kept"]);
    expect(alerts[0]).not.toContain("in place");
  });

  // The size line itself fails: a failing `du` inside it does not end the script.
  it("alerts once and says the archive is in place when its size line fails after the rename", () => {
    const { dest, copy } = prepareBundle("link");
    fixDate();
    const alerts = failedRun(
      copy,
      1,
      `echo() { case "\${1:-}" in "  = "*/mission-control-*.tar.gz*) return 1 ;; esac; builtin echo "$@"; }\nexport -f echo`,
    );
    expect(alerts).toEqual(["!! FAILED at rename (exit 1) — tonight's archive is in place"]);
    expect(readdirSync(dest), "files in the destination folder").toEqual([PRIMARY]);
    expect(members(join(dest, PRIMARY)).has("./mc.db")).toBe(true);
  });

  it("alerts once, removes the temporary file and keeps today's earlier archive when the new one does not list", () => {
    const { dest, copy } = prepareBundle("link");
    fixDate();
    writeFileSync(join(dest, PRIMARY), "an earlier good archive\n");
    onPrimaryArchive(`echo 'not an archive' > "$primary"; exit 0`);
    // Records each removal: the abort removes the file itself, before the exit handler starts with the staging folder.
    const removed = join(root, "removed");
    const alerts = failedRun(copy, 1, `rm() { builtin echo "\${@: -1}" >> "${removed}"; command rm "$@"; }\nexport -f rm`);
    expect(alerts).toEqual([
      `!! archive ${join(dest, PRIMARY)} failed tar -tzf listing — archive corrupt, removed and aborting`,
    ]);
    expect(readdirSync(dest), "files in the destination folder").toEqual([PRIMARY]);
    expect(readFileSync(join(dest, PRIMARY), "utf8")).toBe("an earlier good archive\n");
    const calls = readFileSync(removed, "utf8").trimEnd().split("\n");
    const part = join(dest, `${PRIMARY}.part`);
    expect(calls.slice(0, calls.findIndex((c) => c.includes("mc-bundle-"))), "removals before the exit handler").toEqual([part, part]);
  });

  it("alerts once, with the check's own text, when the snapshot is corrupt", () => {
    const { dest, copy } = prepareBundle("link");
    replaceTool("sqlite3", "echo malformed\n");
    expect(failedRun(copy, 1)).toEqual([expect.stringContaining("mc.db snapshot FAILED PRAGMA integrity_check")]);
    expect(readdirSync(dest), "files in the destination folder").toEqual([]);
  });

  it("replaces a temporary file left by an earlier run and ends with only the finished archive, mode 600", () => {
    const { dest, copy } = prepareBundle("link");
    fixDate();
    writeFileSync(join(dest, `${PRIMARY}.part`), "left behind\n");
    chmodSync(join(dest, `${PRIMARY}.part`), 0o644);
    const { out, archive } = runBundle(dest, copy);
    expect(archive).toBe(join(dest, PRIMARY));
    expect(mode(archive), "the archive").toBe("600");
    expect(memberText(archive, "./mc.db")).toBe("synthetic\n");
    expect(out).toContain(`  = ${archive} `);
  });

  it("says which state folders and settings files are absent, and still lists the present ones", () => {
    const { dest, copy } = prepareBundle("link");
    rmSync(join(root, "work", "repo", "mcp-servers.json"));
    const { out } = runBundle(dest, copy);
    for (const name of ["whatsapp-session", "jarvis", "graphify", "reflections", "mcp-servers.json", ".env"]) {
      expect(out.split("\n"), name).toContain(`  - ${name} missing, not bundled`);
    }
    for (const name of ["archive", "evolution-log-snapshots"]) {
      expect(out, name).toMatch(new RegExp(`^ {2}\\+ ${name} \\S+$`, "m"));
      expect(out, name).not.toContain(`- ${name} missing`);
    }
  });

  it("alerts once and still archives the work folder when the prune of old primary archives fails", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    failTool("find", '"mission-control-*.tar.gz"');
    const { alerts, work } = runWithWork(dest, copy);
    expect(alerts).toEqual(["!! prune of old archives FAILED — tonight's archive is in place"]);
    expect(work && memberText(work, "./notes/deep/plan.md")).toBe("synthetic notes/deep/plan.md\n");
  });

  it("removes only the primary archive's temporary files that are older than two hours", () => {
    const { dest, copy } = prepareBundle("link");
    const [cutOff, inProgress, other] = ["mission-control-20200101.tar.gz.part", "mission-control-20200102.tar.gz.part", "other-20200101.tar.gz.part"];
    const minutes = (n: number): number => n / (24 * 60);
    const subFolder = join(dest, "kept");
    mkdirSync(subFolder);
    addAgedFiles(dest, minutes(130), cutOff);
    addAgedFiles(dest, minutes(110), inProgress);
    addAgedFiles(subFolder, minutes(180), cutOff);
    addOldFiles(dest, other);
    const { alerts } = runWithWork(dest, copy);
    expect(alerts, "alert lines").toEqual([]);
    expect(readdirSync(dest).filter((n) => n.endsWith(".part")).sort()).toEqual([inProgress, other]);
    expect(readdirSync(subFolder), "files in the sub-folder").toEqual([cutOff]);
  });

  it("alerts once and still archives the work folder when removing leftover temporary files fails", () => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    failTool("find", '"mission-control-*.tar.gz.part"');
    const { alerts, work } = runWithWork(dest, copy);
    expect(alerts).toEqual(["!! removing leftover temporary files FAILED — tonight's archive is in place"]);
    expect(work && memberText(work, "./notes/deep/plan.md")).toBe("synthetic notes/deep/plan.md\n");
  });

  /** An exported `echo` that fails for alert lines, as a write to a full disk does, and counts them in a file. */
  const failAlertLines = (failed: string): string =>
    `echo() { case "\${1:-}" in "!! "*) builtin echo "$1" >> "${failed}"; return 1 ;; esac; builtin echo "$@"; }\nexport -f echo`;

  it.each([
    ["the prune of old primary archives", '"mission-control-*.tar.gz"', "!! prune of old archives FAILED"],
    ["removing leftover temporary files", '"mission-control-*.tar.gz.part"', "!! removing leftover temporary files FAILED"],
  ])("finishes and archives the work folder when %s fails and its alert line cannot be written", (_name, pattern, line) => {
    const { dest, copy } = prepareBundle("link");
    makeWorkFolder();
    failTool("find", pattern);
    const failed = join(root, "failed-lines");
    const { work } = runWithWork(dest, copy, failAlertLines(failed));
    expect(readFileSync(failed, "utf8").trimEnd().split("\n"), "alert lines that failed").toEqual([expect.stringContaining(line)]);
    expect(work && memberText(work, "./notes/deep/plan.md")).toBe("synthetic notes/deep/plan.md\n");
  });

  it("still sends one notice when the new archive does not list and the abort's alert line cannot be written", () => {
    const { dest, copy } = prepareBundle("link");
    onPrimaryArchive(`echo 'not an archive' > "$primary"; exit 0`);
    const calls = acceptNotices(0);
    const failed = join(root, "failed-lines");
    expect(failedRun(copy, 1, failAlertLines(failed)), "alert lines written").toEqual([]);
    expect(readFileSync(failed, "utf8"), "the abort's own line was tried first").toMatch(/^!! archive .* failed tar -tzf listing/);
    expect(calls(), "calls of the transfer program").toHaveLength(1);
    expect(calls()[0]).toContain("FAILED at check (exit 1) — no archive tonight]");
    expect(readdirSync(dest), "files in the destination folder").toEqual([]);
  });

  it("alerts once and moves nothing into a folder that has the archive's final name", () => {
    const { dest, copy } = prepareBundle("link");
    fixDate();
    mkdirSync(join(dest, PRIMARY));
    expect(failedRun(copy, 1)).toEqual(["!! FAILED at rename (exit 1) — no archive tonight"]);
    expect(readdirSync(join(dest, PRIMARY)), "entries of the folder").toEqual([]);
    expect(readdirSync(dest), "entries of the destination folder").toEqual([PRIMARY]);
  });

  it.each([
    ["is accepted", 0],
    ["cannot be sent", 22],
  ])("asks for one notice and keeps the original status when a run fails and the notice %s", (_name, curlStatus) => {
    const { copy } = prepareBundle("link");
    failPacking();
    const calls = acceptNotices(curlStatus);
    expect(failedRun(copy, 2)).toEqual(["!! FAILED at packing (exit 2) — no archive tonight"]);
    expect(calls(), "calls of the transfer program").toHaveLength(1);
    expect(calls()[0]).toContain("FAILED at packing (exit 2) — no archive tonight]");
  });

  // An exported `echo` that fails for some lines, as a write to a full disk does.
  it("still sends the notice, with the archive in place, when neither the log line nor the alert line can be written", () => {
    const { dest, copy } = prepareBundle("link");
    fixDate();
    const calls = acceptNotices(0);
    const alerts = failedRun(
      copy,
      1,
      `echo() { case "\${1:-}" in "!! "* | "  = archive verified"*) return 1 ;; esac; builtin echo "$@"; }\nexport -f echo`,
    );
    expect(alerts, "the alert line was not written").toEqual([]);
    expect(calls(), "calls of the transfer program").toHaveLength(1);
    expect(calls()[0]).toContain("FAILED at rename (exit 1) — tonight's archive is in place]");
    expect(members(join(dest, PRIMARY)).has("./mc.db")).toBe(true);
  });

  it("writes the archive 600 with its new members 600, keeps a copied file's mode, and removes its staging folder", () => {
    const { dest, copy } = prepareBundle("link");

    const r = run(copy);
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toMatch(/command not found/);
    expect(r.out).not.toMatch(/^!! /m);
    for (const line of ["starting mc state bundle", "+ mc.db integrity_check ok", "= archive verified (tar -tzf ok)", "bundle done"]) {
      expect(r.out).toContain(line);
    }
    // Two database copies into the staging folder, then the archive and its check.
    expect(umasks(), "umask at each create").toEqual(["0077 sqlite3", "0077 sqlite3", "0077 tar", "0077 tar"]);

    const names = readdirSync(dest);
    expect(names, "files in the destination folder").toHaveLength(1);
    expect(names[0]).toMatch(/^mission-control-\d{8}\.tar\.gz$/);
    const archive = join(dest, names[0]);
    expect(mode(archive), "the archive").toBe("600");
    expect(mode(dest), "the existing destination folder").toBe("755");

    const m = members(archive);
    // Not a umask check: mktemp makes the staging folder owner-only under any umask.
    expect(m.get("./"), "the staging folder").toBe("drwx------");
    const copiedNames = ["./mcp-servers.json", "./EVOLUTION-LOG.md"];
    const created = [...m].filter(
      ([n]) =>
        n !== "./" &&
        !n.startsWith("./archive") &&
        !n.startsWith("./evolution-log-snapshots") &&
        !copiedNames.includes(n),
    );
    expect(created.map(([n]) => n)).toEqual(expect.arrayContaining(["./mc.db", "./MANIFEST.txt"]));
    expect(created, "files the script created").toHaveLength(3);
    for (const [n, mo] of created) expect(mo, n).toBe("-rw-------");
    expect(m.get("./archive/tasks.jsonl.gz"), "a file copied with cp -a").toBe("-rw-r-----");
    expect(m.get("./evolution-log-snapshots/"), "the copies folder").toBe("drwx------");
    expect(m.get("./evolution-log-snapshots/EVOLUTION-LOG-2026-12-13.md"), "a weekly copy").toBe("-rw-------");
    // A regular file with its target's mode: the bundle holds the log's content, not the link.
    expect(m.get("./EVOLUTION-LOG.md"), "the log behind its link").toBe("-rw-r-----");

    expect(readdirSync(join(root, "tmp")).filter((n) => n.startsWith("mc-bundle-")), "staging folders left").toEqual([]);
  });
});
