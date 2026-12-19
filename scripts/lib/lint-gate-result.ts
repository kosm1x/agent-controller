/**
 * Decides the CI job "lint" (.github/workflows/ci.yml). The linter writes its
 * json result to a file and the job keeps its exit code; this reads both, plus
 * the config the linter printed for one source file, prints every finding as
 * `path:line:column rule message`, and fails the job when:
 * - a finding is at error level, or a file could not be parsed;
 * - a finding was exempted by a disable comment without a written reason
 *   (`-- <reason>` after the comment); exemptions with a reason only count;
 * - the linter's exit code is neither 0 nor 1 (it crashed);
 * - the result holds fewer than 1,400 files, fewer than 500 test files, or no
 *   file under scripts/ (a run that looked at almost nothing must not pass);
 * - one of the three gate rules is missing from the printed config or is not
 *   at error level.
 *
 * Usage, from the repository root (paths are printed relative to it):
 *   npx tsx scripts/lib/lint-gate-result.ts <result.json> <linter exit code> <print-config.json>
 */

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { isMainModule } from "../../src/lib/is-main-module.js";

const GATE_RULES = [
  "@typescript-eslint/no-floating-promises",
  "@typescript-eslint/no-misused-promises",
  "@typescript-eslint/await-thenable",
];
const MIN_FILES = 1400;
const MIN_TEST_FILES = 500;

interface LintMessage {
  ruleId?: string | null;
  severity?: number;
  message?: string;
  line?: number;
  column?: number;
  fatal?: boolean;
}

/** A finding a disable comment moved out of `messages`; `suppressions` holds `{ kind, justification }` items. */
interface SuppressedMessage extends LintMessage {
  suppressions?: unknown;
}

interface FileResult {
  filePath: string;
  messages: LintMessage[];
  suppressedMessages?: SuppressedMessage[];
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function asResults(value: unknown): FileResult[] | null {
  if (!Array.isArray(value)) return null;
  const ok = value.every((f: unknown) => {
    if (typeof f !== "object" || f === null) return false;
    const r = f as FileResult;
    const suppressedOk = !("suppressedMessages" in r) || Array.isArray(r.suppressedMessages);
    return typeof r.filePath === "string" && Array.isArray(r.messages) && suppressedOk;
  });
  return ok ? (value as FileResult[]) : null;
}

/** An exemption is accepted only when one of its suppressions carries a written reason. */
function hasReason(s: SuppressedMessage): boolean {
  const list: unknown[] = Array.isArray(s.suppressions) ? s.suppressions : [];
  return list.some((x) => {
    const why = typeof x === "object" && x !== null ? (x as { justification?: unknown }).justification : undefined;
    return typeof why === "string" && why.trim() !== "";
  });
}

function rulesOf(config: unknown): Record<string, unknown> | null {
  if (typeof config !== "object" || config === null || !("rules" in config)) return null;
  const rules = (config as { rules: unknown }).rules;
  return typeof rules === "object" && rules !== null ? (rules as Record<string, unknown>) : null;
}

/** A rule's level as printed: `2`, `"error"`, or the first item of `[level, options]`. */
function levelOf(setting: unknown): unknown {
  return Array.isArray(setting) ? setting[0] : setting;
}

export function checkLintGate(input: {
  resultText: string | null;
  exitCode: string;
  configText: string | null;
  root: string;
}): { findings: string[]; summary: string; failures: string[] } {
  const findings: string[] = [];
  const failures: string[] = [];

  if (!/^\d+$/.test(input.exitCode) || Number(input.exitCode) > 1)
    failures.push(`the linter exited with code ${input.exitCode || "(none)"}, not 0 or 1: it crashed before finishing the run`);

  const results = asResults(parseJson(input.resultText));
  if (results === null) failures.push("the linter's result file is missing or is not its json list of file results");

  let errors = 0;
  let fatal = 0;
  let exempted = 0;
  let unreasoned = 0;
  let tests = 0;
  let scripts = 0;
  for (const file of results ?? []) {
    const rel = relative(input.root, file.filePath);
    if (rel.endsWith(".test.ts")) tests++;
    if (rel.startsWith("scripts/")) scripts++;
    for (const m of file.messages) {
      if (m.fatal) fatal++;
      else if (m.severity === 2) errors++;
      const rule = m.ruleId ?? (m.fatal ? "parse-error" : "-");
      findings.push(`${rel}:${m.line ?? 0}:${m.column ?? 0} ${rule} ${String(m.message ?? "").replace(/\s+/g, " ")}`);
    }
    for (const s of file.suppressedMessages ?? []) {
      if (hasReason(s)) {
        exempted++;
        continue;
      }
      unreasoned++;
      findings.push(`${rel}:${s.line ?? 0}:${s.column ?? 0} ${s.ruleId ?? "-"} exempted without a reason`);
    }
  }
  const files = results?.length ?? 0;
  if (errors > 0) failures.push(`${errors} finding(s) at error level`);
  if (fatal > 0) failures.push(`${fatal} file(s) could not be parsed`);
  if (unreasoned > 0) failures.push(`${unreasoned} exemption(s) without a reason`);
  if (results !== null) {
    if (files < MIN_FILES)
      failures.push(`only ${files} files in the result, expected at least ${MIN_FILES}: a run that looked at almost nothing must not pass`);
    if (tests < MIN_TEST_FILES)
      failures.push(`only ${tests} test files (.test.ts) in the result, expected at least ${MIN_TEST_FILES}`);
    if (scripts === 0) failures.push("no file under scripts/ in the result");
  }

  const rules = rulesOf(parseJson(input.configText));
  if (rules === null) failures.push("the printed config is missing or has no rules: the gate's rules cannot be confirmed");
  else
    for (const rule of GATE_RULES) {
      const level = levelOf(rules[rule]);
      if (level === 2 || level === "error") continue;
      const found = level === undefined ? "missing from the printed config" : `at level ${JSON.stringify(level)}`;
      failures.push(`rule ${rule} is ${found}, not at error level`);
    }

  const summary =
    `lint gate: ${files} files (${tests} test files, ${scripts} under scripts/), ${errors} errors, ` +
    `${fatal} parse failures, ${exempted} exempted with a reason`;
  return { findings, summary, failures };
}

/**
 * The command-line entry. `args` are the three arguments (result path, the
 * linter's exit code, print-config path); `io.read` returns a file's text or
 * null when it cannot be read, `io.write` writes one output line, `io.root` is
 * the repository root. Writes every finding, the summary, then one line per
 * failure, and returns the exit code (1 on any failure).
 */
export function runLintGate(
  args: string[],
  io: { read: (path: string) => string | null; write: (line: string) => void; root: string },
): number {
  const [resultPath, exitCode = "", configPath] = args;
  const out = checkLintGate({
    resultText: resultPath ? io.read(resultPath) : null,
    exitCode,
    configText: configPath ? io.read(configPath) : null,
    root: io.root,
  });
  for (const line of out.findings) io.write(line);
  io.write(out.summary);
  for (const f of out.failures) io.write(`lint gate FAILED: ${f}`);
  return out.failures.length > 0 ? 1 : 0;
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runLintGate(process.argv.slice(2), {
    read: readOrNull,
    write: (line) => process.stdout.write(`${line}\n`),
    root: process.cwd(),
  });
}
