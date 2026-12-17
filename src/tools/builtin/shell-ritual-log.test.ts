/**
 * The nightly log in the shell gate, in both spellings: docs/EVOLUTION-LOG.md
 * and the file in docs/evolution-log/ that a link at the first spelling
 * resolves to. The second spelling counts as the log only while that link
 * resolves to it. Both link lookups see the same layout per case: the ritual-doc
 * resolver (write-boundary's test hook) and the write-target walk (write-guard's
 * lstat/readlink, answered by the `fs` stand-in below for the checkout and the
 * folders above it), so no case reads the real checkout. An append is
 * allowed; an overwrite (`>`, `>|`, tee without -a, cp, mv) is refused with
 * the append-only reason. A sibling, a sub-folder, a `..` form or a case
 * variant stays refused. Only the text check runs; nothing is executed.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { Stats } from "fs";
import { validateShellCommand } from "./shell.js";
import { __setRealPathResolverForTests } from "./write-boundary.js";

const fsStandIn = vi.hoisted(() => {
  const main = "/root/claude/mission-control";
  return {
    main,
    /** The current layout: a path → the path it resolves to (throws when missing). */
    layout: null as ((p: string) => string) | null,
    /** Paths the stand-in answered. */
    asked: [] as string[],
    /** Paths handed on to the real file system. */
    askedReal: [] as string[],
    /** The checkout, every path in it, and each folder above it. */
    answers: (p: string): boolean =>
      p === main || p.startsWith(`${main}/`) || `${main}/`.startsWith(p.endsWith("/") ? p : `${p}/`),
  };
});

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const s = fsStandIn;
  /** The layout's answer for a path the stand-in covers; null = ask the real file system. */
  const standIn = (p: unknown): string | null => {
    const path = String(p);
    if (s.layout === null || !s.answers(path)) {
      s.askedReal.push(path);
      return null;
    }
    s.asked.push(path);
    return s.layout(path);
  };
  const lstatSync = (p: string, ...rest: unknown[]): unknown => {
    const resolved = standIn(p);
    if (resolved === null) return (actual.lstatSync as (...a: unknown[]) => unknown)(p, ...rest);
    return { isSymbolicLink: () => resolved !== String(p) } as Partial<Stats>;
  };
  const readlinkSync = (p: string, ...rest: unknown[]): unknown => {
    const resolved = standIn(p);
    return resolved === null ? (actual.readlinkSync as (...a: unknown[]) => unknown)(p, ...rest) : resolved;
  };
  const realpathSync = Object.assign(
    (p: string, ...rest: unknown[]): unknown => {
      s.askedReal.push(String(p));
      return (actual.realpathSync as (...a: unknown[]) => unknown)(p, ...rest);
    },
    { native: actual.realpathSync.native },
  );
  return { ...actual, lstatSync, readlinkSync, realpathSync };
});

const MAIN = fsStandIn.main;
const LOG_LINK = `${MAIN}/docs/EVOLUTION-LOG.md`;
const LOG_FILE = `${MAIN}/docs/evolution-log/EVOLUTION-LOG.md`;
const APPEND_ONLY = "append-only via shell_exec";
const REFUSAL_AT_LINK =
  "docs/EVOLUTION-LOG.md is append-only via shell_exec — use `cat >> docs/EVOLUTION-LOG.md` (the `>>` append redirect), not an overwrite (`>`, tee, mv, cp)";
const REFUSAL_AT_FILE =
  "docs/evolution-log/EVOLUTION-LOG.md is append-only via shell_exec — use `cat >> docs/evolution-log/EVOLUTION-LOG.md` (the `>>` append redirect), not an overwrite (`>`, tee, mv, cp)";
const REFUSAL_OUTSIDE = "write to '/srv/zz/docs/evolution-log/EVOLUTION-LOG.md' outside allowed paths";

const linkPresent = (p: string): string => (p === LOG_LINK ? LOG_FILE : p);
const regularFile = (p: string): string => p;
const linkElsewhere = (p: string): string => (p === LOG_LINK ? "/srv/zz/docs/evolution-log/EVOLUTION-LOG.md" : p);
const missing = (p: string): string => {
  if (p !== LOG_LINK) return p;
  throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${p}'`), { code: "ENOENT" });
};

const appends = (log: string): string[] => [
  `cat >> ${log} <<'EOF'\n## entry\nEOF`,
  `echo entry >> ${log}`,
  `printf 'entry\\n' >>${log}`,
  `echo entry | tee -a ${log}`,
];

const overwrites = (log: string): string[] => [
  `cat > ${log} <<'EOF'\n## entry\nEOF`,
  `echo entry > ${log}`,
  `echo entry >| ${log}`,
  `echo entry | tee ${log}`,
  `cp /dev/null ${log}`,
  `mv /tmp/x ${log}`,
  `echo entry >> ${log}; echo entry > ${log}`,
];

const OTHERS = [
  `${MAIN}/docs/evolution-log/other.md`,
  `${MAIN}/docs/other.md`,
  `${MAIN}/docs/evolution-log/sub/EVOLUTION-LOG.md`,
  `${MAIN}/docs/evolution-log/../../EVOLUTION-LOG.md`,
  `${MAIN}/docs/evolution-log/evolution-log.md`,
  `${MAIN}/docs/Evolution-Log.md`,
];

afterEach(() => {
  __setRealPathResolverForTests();
  fsStandIn.layout = null;
});

describe.each([
  ["the link at docs/EVOLUTION-LOG.md resolves to docs/evolution-log/EVOLUTION-LOG.md", linkPresent, [LOG_LINK, LOG_FILE], REFUSAL_AT_FILE],
  ["docs/EVOLUTION-LOG.md is a regular file", regularFile, [LOG_LINK], REFUSAL_AT_LINK],
  ["docs/EVOLUTION-LOG.md is missing", missing, [LOG_LINK], REFUSAL_AT_LINK],
  ["the link at docs/EVOLUTION-LOG.md resolves to a same-named file outside the checkout", linkElsewhere, [], REFUSAL_OUTSIDE],
] as const)("%s", (_layout, resolver, logs, overwriteRefusal) => {
  const notLogs = [LOG_LINK, LOG_FILE].filter((p) => !(logs as readonly string[]).includes(p));
  beforeEach(() => {
    __setRealPathResolverForTests(resolver);
    fsStandIn.layout = resolver;
    fsStandIn.asked.length = 0;
    fsStandIn.askedReal.length = 0;
  });

  it.each([LOG_LINK, LOG_FILE])("a read is allowed: tail -n 40 %s", (log) => {
    expect(validateShellCommand(`tail -n 40 ${log}`)).toEqual({ allowed: true });
  });

  if (logs.length > 0) {
    describe.each([...logs])("the nightly log at %s", (log) => {
      it.each(appends(log))("allowed: %s", (cmd) => {
        expect(validateShellCommand(cmd), cmd).toEqual({ allowed: true });
      });

      it.each(overwrites(log))("refused as append-only: %s", (cmd) => {
        const v = validateShellCommand(cmd);
        expect(v.allowed, cmd).toBe(false);
        expect(v.reason, cmd).toContain(APPEND_ONLY);
      });
    });
  }

  if (notLogs.length > 0) {
    it.each(notLogs.flatMap((p) => [...appends(p), ...overwrites(p)]))(
      "a spelling that is not the nightly log is refused, not as append-only: %s",
      (cmd) => {
        const v = validateShellCommand(cmd);
        expect(v.allowed, cmd).toBe(false);
        expect(v.reason, cmd).not.toContain(APPEND_ONLY);
      },
    );
  }

  it("the overwrite refusal for docs/EVOLUTION-LOG.md names the path the write resolves to", () => {
    expect(validateShellCommand(`echo entry > ${LOG_LINK}`)).toEqual({
      allowed: false,
      reason: overwriteRefusal,
    });
  });

  it.each(OTHERS)("an append to another path is refused, not as append-only: %s", (path) => {
    const v = validateShellCommand(`echo entry >> ${path}`);
    expect(v.allowed, path).toBe(false);
    expect(v.reason).not.toContain(APPEND_ONLY);
  });

  it("every path in the checkout is answered by the layout, none by the real file system", () => {
    for (const log of [LOG_LINK, LOG_FILE]) {
      for (const cmd of [`tail -n 40 ${log}`, ...appends(log), ...overwrites(log)]) validateShellCommand(cmd);
    }
    for (const path of OTHERS) validateShellCommand(`echo entry >> ${path}`);
    expect(fsStandIn.asked).toContain(LOG_LINK);
    expect(fsStandIn.askedReal.filter((p) => p === MAIN || p.startsWith(`${MAIN}/`))).toEqual([]);
  });
});
