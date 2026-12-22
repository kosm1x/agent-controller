/**
 * scripts/check-vps-backup.sh fails when the newest state archive in the
 * pulled copy is stale or missing, when the newest database dump is stale, and
 * when the disk is nearly full or its usage cannot be read. Each case runs a
 * copy of the real script inside a temp folder: its destination and log assignments are pointed into
 * that folder and the child's PATH is one folder holding stand-ins for the
 * schedule, process and disk lookups plus links to a fixed list of real tools.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "check-vps-backup.sh");

/** Real tools linked into the child's PATH; a command missing from it is not found. */
const REAL_TOOLS = ["awk", "basename", "cut", "date", "du", "grep", "head", "ls", "sed", "stat", "tail", "wc"];
/** A transformed copy is refused when a line outside its comments still names one of these. */
const PC_PREFIXES = ["/mnt/", "/home/", "/etc/", "/var/"];
/**
 * The schedule lookups that name system folders. They stay as they are: every
 * one goes through `sudo`, whose stand-in reads nothing, and the schedule line
 * it prints for the first lookup makes the script skip them.
 */
const SCHEDULE_LOOKUP =
  /^ {4}[A-Z_]+=\$\(sudo grep -rH "\$CRON_PATTERN" (\/etc\/cron\.d\/ \/etc\/crontab|\/var\/spool\/cron\/crontabs\/) 2>\/dev\/null \| head -1\)$/;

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
let bash: string;
let bundles: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-vps-backup-"));
  bin = join(root, "bin");
  bundles = join(root, "copy", "opt", "supabase", "backups");
  for (const d of [bin, join(root, "user"), bundles]) mkdirSync(d, { recursive: true });
  for (const name of REAL_TOOLS) symlinkSync(which(name), join(bin, name));
  bash = which("bash");
  standIn("sudo", `[ "$*" = "crontab -l" ] || exit 1\necho "0 6 * * * /made-up/backup-vps.sh"`);
  standIn("pgrep", `echo 4242`);
  setDiskUse(50);
  addFile(join(root, "user", "backup.log"), 1);
  addDump(5);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function standIn(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!${bash}\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}
/** Makes the disk lookup report a 100G disk with the given percentage used. */
function setDiskUse(percent: number): void {
  standIn("df", `echo "Filesystem Size Used Avail Use% Mounted"\necho "D: 100G ${percent}G ${100 - percent}G ${percent}% /made-up"`);
}

/** Writes a file whose last change is the given number of hours ago. */
function addFile(path: string, hoursOld: number): void {
  writeFileSync(path, "synthetic\n");
  const then = new Date(Date.now() - hoursOld * 3600 * 1000);
  utimesSync(path, then, then);
}
const addArchive = (name: string, hoursOld: number): void => addFile(join(bundles, name), hoursOld);
const addDump = (hoursOld: number): void => addFile(join(bundles, "commit_ai_20200101.sql.gz"), hoursOld);

/** Copies the script with its destination, log and size-note lines replaced. */
function transformed(): string {
  const logFile = join(root, "user", "backup.log");
  const anchors: Array<{ find: RegExp; put: string; hits: number }> = [
    { find: /^DEST="[^"]*"$/, put: `DEST="${join(root, "copy")}"`, hits: 0 },
    { find: /^LOG="[^"]*"$/, put: `LOG="${logFile}"`, hits: 0 },
    { find: /^\[ -n "\$\{SUDO_USER:-\}" \] && LOG="[^"]*"$/, put: `[ -n "\${SUDO_USER:-}" ] && LOG="${logFile}"`, hits: 0 },
    // Printed text that names the PC's drive.
    { find: /^ {4}echo " {6}\(total size: [^"]*"$/, put: `    echo "      (total size: skipped)"`, hits: 0 },
  ];
  let lookups = 0;
  const lines = readFileSync(SCRIPT, "utf8")
    .split("\n")
    .map((line) => {
      const anchor = anchors.find((a) => a.find.test(line));
      if (anchor) {
        anchor.hits++;
        return anchor.put;
      }
      if (SCHEDULE_LOOKUP.test(line)) {
        lookups++;
        return line;
      }
      if (!line.trim().startsWith("#")) {
        for (const p of PC_PREFIXES) {
          if (line.includes(p)) throw new Error(`a path of the PC (${p}) is left on a code line: ${line}`);
        }
      }
      return line;
    });
  for (const a of anchors) {
    if (a.hits !== 1) throw new Error(`anchor ${a.find} matched ${a.hits} times (want exactly 1)`);
  }
  if (lookups !== 2) throw new Error(`${lookups} schedule lookups name a system folder (want exactly 2)`);
  const copy = join(root, "check.sh");
  writeFileSync(copy, lines.join("\n"));
  return copy;
}

const ARCHIVE_CHECK = "4. Latest mission-control bundle on D:";
const DUMP_CHECK = "5. Latest Supabase pg_dump on D:";
const DISK_CHECK = "6. Disk space on D:";

/** Runs the copy; returns its status, its output without colours, and the lines under one check's title. */
function run(check: string): { status: number | null; out: string; found: string[] } {
  const r = spawnSync(bash, [transformed()], {
    cwd: root,
    env: { PATH: bin, HOME: join(root, "user"), LC_ALL: "C" },
    encoding: "utf8",
  });
  const raw = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`;
  const out = raw.replaceAll(/\u001b\[[0-9;]*m/g, "");
  expect(out).not.toMatch(/command not found/);
  const lines = out.split("\n");
  const title = lines.indexOf(check);
  expect(title, out).toBeGreaterThan(-1);
  return { status: r.status, out, found: lines.slice(title + 1, lines.indexOf("", title)) };
}

/** The run ends well; `marks` lists every line in the whole output that is not OK. */
function expectPass(line: RegExp, check = ARCHIVE_CHECK, marks: string[] = []): void {
  const { status, out, found } = run(check);
  expect({ status, found }).toEqual({ status: 0, found: [expect.stringMatching(line)] });
  expect(out.match(/^\[(WARN|FAIL)\]/gm) ?? []).toEqual(marks);
  expect(out.trimEnd().split("\n").slice(-2)).toEqual(["===", "All checks passed."]);
}

/** Every other check is fresh, so the given check's line is the only one that is not OK. */
function expectFail(line: RegExp, check = ARCHIVE_CHECK): void {
  const { status, out, found } = run(check);
  expect({ status, found }).toEqual({ status: 1, found: [expect.stringMatching(line)] });
  expect(out.match(/^\[(WARN|FAIL)\]/gm)).toEqual(["[FAIL]"]);
  expect(out).not.toContain("All checks passed");
  expect(out.trimEnd().split("\n").slice(-2)).toEqual(["===", "One or more checks FAILED. Investigate above."]);
}

describe("scripts/check-vps-backup.sh — newest state archive", () => {
  it("passes when everything is fresh", () => {
    addArchive("mission-control-20200101.tar.gz", 5);
    expectPass(/^\[ OK \] latest bundle 5h old: mission-control-20200101\.tar\.gz \(\S+\)$/);
  });

  it("fails when the archive is 49 hours old and everything else is fresh", () => {
    addArchive("mission-control-20200101.tar.gz", 49);
    expectFail(/^\[FAIL\] .*\bstale\b.*\b49h old.*: mission-control-20200101\.tar\.gz \(\S+\)$/i);
  });

  it("passes when the archive is 47 hours old", () => {
    addArchive("mission-control-20200101.tar.gz", 47);
    expectPass(/^\[ OK \] latest bundle 47h old: mission-control-20200101\.tar\.gz \(\S+\)$/);
  });

  it("passes when the archive is 48 hours and three minutes old", () => {
    addArchive("mission-control-20200101.tar.gz", 48.05);
    expectPass(/^\[ OK \] latest bundle 48h old: mission-control-20200101\.tar\.gz \(\S+\)$/);
  });

  it("judges the newest archive when an older one is five days old", () => {
    addArchive("mission-control-20200101.tar.gz", 5 * 24);
    addArchive("mission-control-20200106.tar.gz", 5);
    expectPass(/^\[ OK \] latest bundle 5h old: mission-control-20200106\.tar\.gz \(\S+\)$/);
  });

  it("fails when the folder holds no archive", () => {
    expectFail(/^\[FAIL\] no mission-control-\*\.tar\.gz bundles in /);
  });

  it("fails when the folder is missing", () => {
    rmSync(bundles, { recursive: true });
    expectFail(/^\[FAIL\] bundle directory missing: /);
  });
});

describe("scripts/check-vps-backup.sh — database dump and disk space", () => {
  beforeEach(() => addArchive("mission-control-20200101.tar.gz", 5));

  it("fails when the dump is 49 hours old and everything else is fresh", () => {
    addDump(49);
    expectFail(/^\[FAIL\] latest pg_dump is STALE, 49h old: commit_ai_20200101\.sql\.gz \(\S+\)$/, DUMP_CHECK);
  });

  it("passes when the dump is 47 hours old", () => {
    addDump(47);
    expectPass(/^\[ OK \] latest pg_dump 47h old: commit_ai_20200101\.sql\.gz \(\S+\)$/, DUMP_CHECK);
  });

  it("fails when the folder holds no dump", () => {
    rmSync(join(bundles, "commit_ai_20200101.sql.gz"));
    expectFail(/^\[FAIL\] no commit_ai_\*\.sql\.gz pg_dumps in /, DUMP_CHECK);
  });

  it("fails when the disk lookup prints nothing", () => {
    standIn("df", "exit 0");
    expectFail(/^\[FAIL\] D: usage could not be read$/, DISK_CHECK);
  });

  it("fails when the disk lookup gives no number for the usage", () => {
    standIn("df", `echo "Filesystem Size Used Avail Use% Mounted"\necho "D: 0 0 0 - /made-up"`);
    expectFail(/^\[FAIL\] D: usage could not be read$/, DISK_CHECK);
  });

  it("fails when the disk lookup gives the usage without a percent sign", () => {
    standIn("df", `echo "Filesystem Size Used Avail Use% Mounted"\necho "D: 100G 85G 15G 85 /made-up"`);
    expectFail(/^\[FAIL\] D: usage could not be read$/, DISK_CHECK);
  });

  it("passes when 7 percent of the disk is used", () => {
    setDiskUse(7);
    expectPass(/^\[ OK \] D: at 7% used \(93G free of 100G\)$/, DISK_CHECK);
  });

  it("fails when 100 percent of the disk is used", () => {
    setDiskUse(100);
    expectFail(/^\[FAIL\] D: at 100% used \(0G free of 100G\)$/, DISK_CHECK);
  });

  it("warns and passes when 81 percent of the disk is used", () => {
    setDiskUse(81);
    expectPass(/^\[WARN\] D: at 81% used \(19G free of 100G\)$/, DISK_CHECK, ["[WARN]"]);
  });

  it("passes when 80 percent of the disk is used", () => {
    setDiskUse(80);
    expectPass(/^\[ OK \] D: at 80% used \(20G free of 100G\)$/, DISK_CHECK);
  });

  it("fails when 91 percent of the disk is used", () => {
    setDiskUse(91);
    expectFail(/^\[FAIL\] D: at 91% used \(9G free of 100G\)$/, DISK_CHECK);
  });

  it("warns and passes when 85 percent of the disk is used", () => {
    setDiskUse(85);
    expectPass(/^\[WARN\] D: at 85% used \(15G free of 100G\)$/, DISK_CHECK, ["[WARN]"]);
  });

  it("warns and passes when 90 percent of the disk is used", () => {
    setDiskUse(90);
    expectPass(/^\[WARN\] D: at 90% used \(10G free of 100G\)$/, DISK_CHECK, ["[WARN]"]);
  });
});
