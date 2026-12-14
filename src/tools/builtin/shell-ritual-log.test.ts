/**
 * The nightly log in the shell gate, in both spellings: docs/EVOLUTION-LOG.md
 * and the file in docs/evolution-log/ that a link at the first spelling
 * resolves to. The second spelling counts as the log only while that link
 * resolves to it (the link resolver is replaced per layout). An append is
 * allowed; an overwrite (`>`, `>|`, tee without -a, cp, mv) is refused with
 * the append-only reason. A sibling, a sub-folder, a `..` form or a case
 * variant stays refused. Only the text check runs; nothing is executed.
 */

import { afterEach, beforeEach, describe, it, expect } from "vitest";
import { validateShellCommand } from "./shell.js";
import { __setRealPathResolverForTests } from "./write-boundary.js";

const MAIN = "/root/claude/mission-control";
const LOG_LINK = `${MAIN}/docs/EVOLUTION-LOG.md`;
const LOG_FILE = `${MAIN}/docs/evolution-log/EVOLUTION-LOG.md`;
const APPEND_ONLY = "append-only via shell_exec";

const linkPresent = (p: string): string => (p === LOG_LINK ? LOG_FILE : p);
const regularFile = (p: string): string => p;
const linkElsewhere = (p: string): string => (p === LOG_LINK ? "/tmp/zz/docs/evolution-log/EVOLUTION-LOG.md" : p);
const missing = (p: string): string => {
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

afterEach(() => __setRealPathResolverForTests());

describe.each([
  ["the link at docs/EVOLUTION-LOG.md resolves to docs/evolution-log/EVOLUTION-LOG.md", linkPresent, true],
  ["docs/EVOLUTION-LOG.md is a regular file", regularFile, false],
  ["docs/EVOLUTION-LOG.md is missing", missing, false],
  ["the link at docs/EVOLUTION-LOG.md resolves to a same-named file outside the checkout", linkElsewhere, false],
] as const)("%s", (_layout, resolver, linked) => {
  beforeEach(() => __setRealPathResolverForTests(resolver));

  it.each([LOG_LINK, LOG_FILE])("a read is allowed: tail -n 40 %s", (log) => {
    expect(validateShellCommand(`tail -n 40 ${log}`)).toEqual({ allowed: true });
  });

  describe.each(linked ? [LOG_LINK, LOG_FILE] : [LOG_LINK])("the nightly log at %s", (log) => {
    it.each(appends(log))("allowed: %s", (cmd) => {
      expect(validateShellCommand(cmd), cmd).toEqual({ allowed: true });
    });

    it.each(overwrites(log))("refused as append-only: %s", (cmd) => {
      const v = validateShellCommand(cmd);
      expect(v.allowed, cmd).toBe(false);
      expect(v.reason, cmd).toContain(APPEND_ONLY);
    });
  });

  if (!linked) {
    it.each([...appends(LOG_FILE), ...overwrites(LOG_FILE)])(
      "docs/evolution-log/EVOLUTION-LOG.md is refused, not as append-only: %s",
      (cmd) => {
        const v = validateShellCommand(cmd);
        expect(v.allowed, cmd).toBe(false);
        expect(v.reason, cmd).not.toContain(APPEND_ONLY);
      },
    );
  }

  it("the overwrite refusal for docs/EVOLUTION-LOG.md reads as before", () => {
    expect(validateShellCommand(`echo entry > ${LOG_LINK}`)).toEqual({
      allowed: false,
      reason:
        "docs/EVOLUTION-LOG.md is append-only via shell_exec — use `cat >> docs/EVOLUTION-LOG.md` (the `>>` append redirect), not an overwrite (`>`, tee, mv, cp)",
    });
  });

  it.each(OTHERS)("an append to another path is refused, not as append-only: %s", (path) => {
    const v = validateShellCommand(`echo entry >> ${path}`);
    expect(v.allowed, path).toBe(false);
    expect(v.reason).not.toContain(APPEND_ONLY);
  });
});
