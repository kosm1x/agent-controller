import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";

vi.mock("../lib/secret-refs.js", () => ({
  scrubSecrets: vi.fn((t: string) => t),
}));
vi.mock("../api/mcp-server/redact.js", () => ({
  redactCredentials: vi.fn((t: string) => t),
}));
vi.mock("../db/jarvis-fs.js", () => ({ getJarvisKbRoot: vi.fn() }));

import { scrubSecrets } from "../lib/secret-refs.js";
import { redactCredentials } from "../api/mcp-server/redact.js";
import { getJarvisKbRoot } from "../db/jarvis-fs.js";
import { dumpPrompt } from "./prompt-dump.js";
import {
  PASSWORD_WITHHELD_PLACEHOLDER,
  passwordFingerprint,
} from "../lib/v8-4/password-gate.js";
import {
  _resetStoreWithhold,
  setStoreSeenCheck,
} from "../lib/v8-4/store-withhold.js";

const scrub = vi.mocked(scrubSecrets);
const redact = vi.mocked(redactCredentials);
const kbRoot = vi.mocked(getJarvisKbRoot);

describe("dumpPrompt", () => {
  let root: string;
  let dir: string;

  beforeEach(() => {
    root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "prompt-dump-"));
    dir = join(root, "dumps");
    scrub.mockImplementation((t: string) => t);
    redact.mockImplementation((t) => t ?? "");
    kbRoot.mockReturnValue(join(root, "kb"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const messages = [
    { role: "system", content: "stable persona", cacheable: true },
    { role: "system", content: "variable bit", cacheable: false },
    { role: "user", content: "hola" },
  ] as const;

  function onlyFile(): string {
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    return readFileSync(join(dir, files[0]), "utf8");
  }

  it("writes one file: header + one block per message with chars = content length", () => {
    dumpPrompt(dir, "task-1", messages);
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{8}T\d{9}-task-1\.md$/);
    const text = onlyFile();
    expect(text).toMatch(
      /^# task task-1 \d{4}-\d{2}-\d{2}T[\d:.]+Z messages=3 chars=30\n/,
    );
    expect(text).toContain("## [0] role=system cacheable=true chars=14\n");
    expect(text).toContain("## [1] role=system cacheable=false chars=12\n");
    expect(text).toContain("## [2] role=user cacheable=unset chars=4\nhola");
    expect(text.match(/^## \[/gm)).toHaveLength(3);
  });

  it("content goes through scrubSecrets — the original value never lands on disk", () => {
    scrub.mockImplementation((t: string) =>
      t.replace(/SYNTH-SECRET-0001/g, "[redacted]"),
    );
    dumpPrompt(dir, "task-2", [
      { role: "user", content: "token SYNTH-SECRET-0001 here" },
    ]);
    const text = onlyFile();
    expect(text).not.toContain("SYNTH-SECRET-0001");
    expect(text).toContain("token [redacted] here");
  });

  it("each block passes scrubSecrets, then redactCredentials", () => {
    scrub.mockImplementation((t: string) => `${t}|scrub`);
    redact.mockImplementation((t) => `${t}|redact`);
    dumpPrompt(dir, "task-2b", [{ role: "user", content: "hola" }]);
    expect(onlyFile()).toContain("\nhola|scrub|redact");
    expect(scrub.mock.invocationCallOrder[0]).toBeLessThan(
      redact.mock.invocationCallOrder[0],
    );
  });

  it("mailbox-password store rule: the dumped copy holds the placeholder", () => {
    const pw = "FakeTestPassWordXYZ2345";
    const fp = passwordFingerprint(pw);
    setStoreSeenCheck({ size: () => 1, has: (f) => f === fp });
    try {
      dumpPrompt(dir, "task-pw", [{ role: "user", content: `contraseña ${pw}` }]);
    } finally {
      _resetStoreWithhold();
    }
    const text = onlyFile();
    expect(text).not.toContain(pw);
    expect(text).toContain(`contraseña ${PASSWORD_WITHHELD_PLACEHOLDER}`);
  });

  it("scrub throws (index cold) → no file, one warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    scrub.mockImplementation(() => {
      throw new Error("secret index cold");
    });
    expect(() => dumpPrompt(dir, "task-3", messages)).not.toThrow();
    expect(() => readdirSync(dir)).toThrow(); // dir never created
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(
      "[prompt-dump] skipped: secret index cold",
    );
  });

  it("retention: 52 existing dumps + 1 new → 50 remain, the 3 oldest gone", () => {
    dumpPrompt(dir, "seed", []); // creates the dir
    for (const f of readdirSync(dir)) rmSync(join(dir, f));
    const old = Array.from(
      { length: 52 },
      (_, i) => `20200101T000000${String(i).padStart(3, "0")}-old.md`,
    );
    for (const f of old) writeFileSync(join(dir, f), "x");
    dumpPrompt(dir, "task-4", messages);
    const files = readdirSync(dir);
    expect(files).toHaveLength(50);
    for (const f of old.slice(0, 3)) expect(files).not.toContain(f);
    expect(files.some((f) => f.endsWith("-task-4.md"))).toBe(true);
  });

  it("retention in a shared dir: only dump-named files are pruned", () => {
    mkdirSync(dir);
    const other = Array.from({ length: 60 }, (_, i) => `2026-09-${i}.md`);
    for (const f of other) writeFileSync(join(dir, f), "x");
    for (let i = 0; i < 52; i++) {
      writeFileSync(
        join(dir, `20200101T000000${String(i).padStart(3, "0")}-old.md`),
        "x",
      );
    }
    dumpPrompt(dir, "task-6", messages);
    const files = readdirSync(dir);
    for (const f of other) expect(files).toContain(f);
    expect(files.filter((f) => /^\d{8}T\d{9}-/.test(f))).toHaveLength(50);
  });

  it("age limit: under 50 dumps, one older than 24 hours is removed, nothing else", () => {
    const HOUR = 60 * 60 * 1000;
    const expired = "20200101T000000000-expired.md";
    const recent = "20200101T000000001-recent.md";
    const other = "notes.md";
    mkdirSync(dir);
    for (const [f, hours] of [
      [expired, 25],
      [recent, 23],
      [other, 25],
    ] as const) {
      writeFileSync(join(dir, f), "x");
      const then = new Date(Date.now() - hours * HOUR);
      utimesSync(join(dir, f), then, then);
    }
    dumpPrompt(dir, "task-12", messages);
    const files = readdirSync(dir);
    expect(files).toHaveLength(3);
    expect(files).not.toContain(expired);
    expect(files).toContain(recent);
    expect(files).toContain(other);
    expect(files.some((f) => f.endsWith("-task-12.md"))).toBe(true);
  });

  it("age limit: the dump just written stays even when its file time looks old", () => {
    const ahead = Date.now() + 48 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ["Date"], now: ahead });
    try {
      dumpPrompt(dir, "task-13", messages);
    } finally {
      vi.useRealTimers();
    }
    expect(onlyFile()).toContain("# task task-13 ");
  });

  describe("an entry that cannot be read or removed does not stop retention", () => {
    // Sorts before every other dump, so retention meets it first.
    const stuck = "20200101T000000000-stuck.md";

    /** Dump-named files whose modification time is `hours` back. */
    function seedDumps(count: number, hours: number): string[] {
      const then = new Date(Date.now() - hours * 60 * 60 * 1000);
      return Array.from({ length: count }, (_, i) => {
        const f = `20200101T000001${String(i).padStart(3, "0")}-old.md`;
        writeFileSync(join(dir, f), "x");
        utimesSync(join(dir, f), then, then);
        return f;
      });
    }

    it("dangling link: the expired dumps are removed, the new one is saved", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mkdirSync(dir);
      symlinkSync(join(root, "missing"), join(dir, stuck));
      const old = seedDumps(3, 25);
      dumpPrompt(dir, "task-14", messages);
      const files = readdirSync(dir);
      for (const f of old) expect(files).not.toContain(f);
      expect(files.some((f) => f.endsWith("-task-14.md"))).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it("dangling link: the count rule still removes the surplus", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mkdirSync(dir);
      symlinkSync(join(root, "missing"), join(dir, stuck));
      const young = seedDumps(52, 1);
      dumpPrompt(dir, "task-15", messages);
      expect(readdirSync(dir)).not.toContain(stuck); // the oldest name is surplus itself
      const files = readdirSync(dir).filter((f) => f !== stuck);
      expect(files).toHaveLength(50);
      for (const f of young.slice(0, 3)) expect(files).not.toContain(f);
      expect(files.some((f) => f.endsWith("-task-15.md"))).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it("expired folder: the expired dumps are removed, nothing thrown", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      mkdirSync(join(dir, stuck), { recursive: true });
      const then = new Date(Date.now() - 25 * 60 * 60 * 1000);
      utimesSync(join(dir, stuck), then, then);
      const old = seedDumps(3, 25);
      expect(() => dumpPrompt(dir, "task-16", messages)).not.toThrow();
      const files = readdirSync(dir);
      for (const f of old) expect(files).not.toContain(f);
      expect(files.some((f) => f.endsWith("-task-16.md"))).toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it("relative path → writes nothing, one warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const rel = "prompt-dump-test-relative";
    try {
      dumpPrompt(`${rel}/dumps`, "task-7", messages);
      expect(existsSync(rel)).toBe(false);
    } finally {
      rmSync(rel, { recursive: true, force: true }); // a regression's leftovers
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/must be absolute/);
  });

  it("path under the KB root → writes and creates nothing, one warn", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mkdirSync(join(root, "kb"));
    const inside = join(root, "kb", "logs", "dumps");
    dumpPrompt(inside, "task-8", messages);
    dumpPrompt(join(root, "kb"), "task-8", messages);
    expect(readdirSync(join(root, "kb"))).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).toMatch(/inside the KB root/);
  });

  it("symlink into the KB root → refused via realpath", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kb = join(root, "kb"); // removed with `root` in afterEach
    mkdirSync(join(kb, "sub"), { recursive: true });
    const lnk = join(root, "lnk");
    symlinkSync(join(kb, "sub"), lnk);
    dumpPrompt(lnk, "task-10", messages);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/^\[prompt-dump\] skipped:/);
    dumpPrompt(join(lnk, "deeper"), "task-10", messages);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toMatch(/^\[prompt-dump\] skipped:/);
    expect(readdirSync(kb)).toEqual(["sub"]);
    expect(readdirSync(join(kb, "sub"))).toHaveLength(0);
  });

  it("a sibling directory sharing the KB root prefix is accepted", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    kbRoot.mockReturnValue(join(root, "jarvis-kb"));
    mkdirSync(join(root, "jarvis-kb"));
    const sibling = join(root, "jarvis-kb-dumps"); // removed with `root`
    dumpPrompt(sibling, "task-11", messages);
    expect(warn).not.toHaveBeenCalled();
    const files = readdirSync(sibling);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d{8}T\d{9}-task-11\.md$/);
  });

  it("an existing 0o755 dir is tightened to 0o700", () => {
    mkdirSync(dir, { mode: 0o755 });
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    dumpPrompt(dir, "task-9", messages);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("dir is created 0o700 and the file written 0o600", () => {
    dumpPrompt(dir, "task-5", messages);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const [f] = readdirSync(dir);
    expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
  });
});
