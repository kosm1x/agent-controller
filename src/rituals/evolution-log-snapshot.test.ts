import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { basename, join } from "path";

// The weekly copy runs no child process at all: every child_process entry is
// a fake that records the call and throws; afterEach fails the test on any call.
const { childCalls, childFakes } = vi.hoisted(() => {
  const calls: string[] = [];
  const fakes = () => {
    const fake = (name: string) => () => {
      calls.push(name);
      throw new Error(`child_process.${name} called`);
    };
    return {
      exec: fake("exec"),
      execSync: fake("execSync"),
      execFile: fake("execFile"),
      execFileSync: fake("execFileSync"),
      spawn: fake("spawn"),
      spawnSync: fake("spawnSync"),
      fork: fake("fork"),
    };
  };
  return { childCalls: calls, childFakes: fakes };
});
vi.mock("child_process", () => childFakes());
vi.mock("node:child_process", () => childFakes());

import {
  EVOLUTION_LOG_SNAPSHOT_DIR,
  resolveEvolutionLogRel,
  snapshotEvolutionLog,
} from "./evolution-log-snapshot.js";

const LINK_REL = "docs/EVOLUTION-LOG.md";
const REAL_REL = "docs/evolution-log/EVOLUTION-LOG.md";
/** 2026-12-14 03:00 UTC is still 2026-12-13 in Mexico City (UTC-6). */
const NOW = new Date("2026-12-14T03:00:00Z");
const NAME = "EVOLUTION-LOG-2026-12-13.md";
/** Bytes that a text round trip would change: a BOM, CRLF, a NUL and non-ASCII. */
const LOG_BYTES = Buffer.from([0xef, 0xbb, 0xbf, 0x23, 0x0d, 0x0a, 0x00, 0xc3, 0xb1, 0x0a]);

/** Throwaway checkout + destination folders under the run's temp dir, removed after each test. */
let root = "";
let dir = "";
let dest = "";
const fileLayout = (content: Buffer | string = LOG_BYTES): void =>
  writeFileSync(join(dir, LINK_REL), content);
/** docs/EVOLUTION-LOG.md is a link to `target` (relative to docs/). */
const linkLayout = (target = "evolution-log/EVOLUTION-LOG.md"): void =>
  symlinkSync(target, join(dir, LINK_REL));
const names = (): string[] => readdirSync(dest).sort();
const mode = (p: string): number => statSync(p).mode & 0o777;
const dated = (date: string): string => `EVOLUTION-LOG-${date}.md`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "evo-log-snapshot-"));
  dir = join(root, "checkout");
  dest = join(root, "snapshots");
  mkdirSync(join(dir, "docs/evolution-log"), { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  // Cleared before the check, so one stray call fails one test, not every later one.
  const calls = [...childCalls];
  childCalls.length = 0;
  expect(calls).toEqual([]);
});

describe("snapshotEvolutionLog — the copy", () => {
  it("regular-file layout: a byte-identical dated copy, 0600 in a new 0700 folder", async () => {
    fileLayout();
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    expect(res).toEqual({ file: NAME, bytes: LOG_BYTES.length, pruned: 0 });
    expect(names()).toEqual([NAME]);
    expect(readFileSync(join(dest, NAME)).equals(LOG_BYTES)).toBe(true);
    expect(mode(join(dest, NAME))).toBe(0o600);
    expect(mode(dest)).toBe(0o700);
  });

  it("link layout: the copy holds the real file's content, not a link", async () => {
    writeFileSync(join(dir, REAL_REL), LOG_BYTES);
    linkLayout();
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    expect(res.file).toBe(NAME);
    expect(statSync(join(dest, NAME)).isFile()).toBe(true);
    expect(readFileSync(join(dest, NAME)).equals(LOG_BYTES)).toBe(true);
  });

  it("names the copy by the Mexico City date", async () => {
    fileLayout();
    const res = await snapshotEvolutionLog({
      mcDir: dir,
      destDir: dest,
      now: new Date("2026-12-14T06:00:00Z"), // midnight in Mexico City
    });
    expect(res.file).toBe(dated("2026-12-14"));
  });

  it("the same date twice leaves one file with the second content", async () => {
    fileLayout("# first\n");
    await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    writeFileSync(join(dir, LINK_REL), "# second, longer\n");
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    expect(res).toEqual({ file: NAME, bytes: 17, pruned: 0 });
    expect(names()).toEqual([NAME]);
    expect(readFileSync(join(dest, NAME), "utf8")).toBe("# second, longer\n");
    expect(mode(join(dest, NAME))).toBe(0o600);
  });

  it("a missing log throws and writes nothing", async () => {
    mkdirSync(dest);
    writeFileSync(join(dir, REAL_REL), "# log\n"); // the file alone, no link
    await expect(snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW })).rejects.toThrow(
      /ENOENT/,
    );
    expect(names()).toEqual([]);
  });

  it("a dangling link throws and writes nothing", async () => {
    mkdirSync(dest);
    linkLayout(); // the target was never created
    await expect(snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW })).rejects.toThrow(
      /ENOENT/,
    );
    expect(names()).toEqual([]);
  });

  it("a failed rename throws and leaves no temporary file", async () => {
    fileLayout();
    mkdirSync(join(dest, NAME), { recursive: true }); // the final name is a non-empty folder
    writeFileSync(join(dest, NAME, "inside"), "x");
    await expect(
      snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW }),
    ).rejects.toThrow();
    expect(names()).toEqual([NAME]);
    expect(readdirSync(join(dest, NAME))).toEqual(["inside"]);
  });
});

describe("snapshotEvolutionLog — retention", () => {
  /** Near misses on both ends of the name pattern, and an unrelated file. */
  const FOREIGN = ["EVOLUTION-LOG-2019-01-01.md.bak", "notes.txt", "x-EVOLUTION-LOG-2019-01-01.md"];
  /** `n` dated copies, one a week from 2026-01-04, all older than NOW's date. */
  const seed = (n: number): string[] => {
    mkdirSync(dest, { recursive: true });
    const made: string[] = [];
    for (let i = 0; i < n; i++) {
      const d = new Date(Date.UTC(2026, 0, 4 + 7 * i)).toISOString().slice(0, 10);
      writeFileSync(join(dest, dated(d)), `# ${d}\n`);
      made.push(dated(d));
    }
    for (const f of FOREIGN) writeFileSync(join(dest, f), "keep me\n");
    return made;
  };

  it("13 dated copies: the oldest goes, foreign files stay", async () => {
    const old = seed(12);
    fileLayout();
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    expect(res.pruned).toBe(1);
    expect(names()).toEqual([...FOREIGN, ...old.slice(1), NAME].sort());
    expect(readFileSync(join(dest, FOREIGN[0]), "utf8")).toBe("keep me\n");
  });

  it("a folder and a link with dated names are not copies: left alone, no throw", async () => {
    const old = seed(12);
    const folder = dated("2018-01-07");
    const link = dated("2018-01-14");
    mkdirSync(join(dest, folder));
    symlinkSync("notes.txt", join(dest, link));
    fileLayout();
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    expect(res.pruned).toBe(1);
    expect(names()).toEqual([...FOREIGN, folder, link, ...old.slice(1), NAME].sort());
    expect(statSync(join(dest, folder)).isDirectory()).toBe(true);
    expect(readFileSync(join(dest, link), "utf8")).toBe("keep me\n");
  });

  it("12 dated copies: nothing is deleted", async () => {
    const old = seed(11);
    fileLayout();
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW });
    expect(res.pruned).toBe(0);
    expect(names()).toEqual([...FOREIGN, ...old, NAME].sort());
  });

  it("keep is honoured", async () => {
    const old = seed(5);
    fileLayout();
    const res = await snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW, keep: 3 });
    expect(res.pruned).toBe(3);
    expect(names()).toEqual([...FOREIGN, ...old.slice(3), NAME].sort());
  });

  it.each([0, -1, 1.5])("keep %s is refused before anything is written", async (keep) => {
    fileLayout();
    await expect(
      snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW, keep }),
    ).rejects.toThrow(RangeError);
    expect(() => readdirSync(dest)).toThrow(/ENOENT/);
  });

  it("the default folder is data/evolution-log-snapshots", () => {
    expect(EVOLUTION_LOG_SNAPSHOT_DIR).toBe("data/evolution-log-snapshots");
  });
});

describe("resolveEvolutionLogRel — the real file behind docs/EVOLUTION-LOG.md", () => {
  it("(a) link layout: the real file in docs/evolution-log/", () => {
    writeFileSync(join(dir, REAL_REL), "# log\n");
    linkLayout();
    expect(resolveEvolutionLogRel(dir)).toBe(REAL_REL);
  });

  it("(b) regular-file layout: docs/EVOLUTION-LOG.md", () => {
    fileLayout();
    expect(resolveEvolutionLogRel(dir)).toBe(LINK_REL);
  });

  it("(c) a dangling link throws", () => {
    linkLayout(); // the target was never created
    expect(() => resolveEvolutionLogRel(dir)).toThrow(/ENOENT/);
  });

  it("(c) a missing path throws", () => {
    writeFileSync(join(dir, REAL_REL), "# log\n"); // the file alone, no link
    expect(() => resolveEvolutionLogRel(dir)).toThrow(/ENOENT/);
  });

  it.each([
    ["another file in docs/evolution-log/", "evolution-log/other.md", "docs/evolution-log/other.md"],
    ["another file in docs/", "other.md", "docs/other.md"],
    ["a file of the same name under src/", "../src/EVOLUTION-LOG.md", "src/EVOLUTION-LOG.md"],
  ])("(d) a link to %s throws; the copy writes nothing", async (_label, target, rel) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), "# other\n");
    linkLayout(target);
    expect(() => resolveEvolutionLogRel(dir)).toThrow(/is not one of/);
    await expect(snapshotEvolutionLog({ mcDir: dir, destDir: dest, now: NOW })).rejects.toThrow(
      /is not one of/,
    );
    expect(() => readdirSync(dest)).toThrow(/ENOENT/);
  });

  it("(d) a link to a file outside the checkout throws", () => {
    const outside = join(root, "outside.md"); // beside the checkout folder
    writeFileSync(outside, "# other\n");
    linkLayout(`../../${basename(outside)}`);
    expect(() => resolveEvolutionLogRel(dir)).toThrow(/is not one of/);
  });
});
