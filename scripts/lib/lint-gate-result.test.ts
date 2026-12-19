import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkLintGate, runLintGate, scanDirectives, settingsHashFailures } from "./lint-gate-result.js";

const ROOT = "/repo";
const REPO = fileURLToPath(new URL("../../", import.meta.url));
/** The settings file on disk: the settings text of every case that does not give its own. */
const SETTINGS = readFileSync(join(REPO, "lint/eslint.config.mjs"), "utf8");
const SETTINGS_AT = `${ROOT}/lint/eslint.config.mjs`;
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const GATE_RULES = {
  "@typescript-eslint/no-floating-promises": [2],
  "@typescript-eslint/no-misused-promises": [2],
  "@typescript-eslint/await-thenable": [2],
};

type Message = { ruleId: string | null; severity: number; message: string; line: number; column: number; fatal?: boolean };
/** Wide on purpose: the gate must refuse odd shapes (a non-string reason, no `suppressions` key). */
type Suppressed = Message & { suppressions?: Array<{ kind: string; justification?: unknown }> };

const file = (rel: string, messages: Message[] = [], suppressedMessages: Suppressed[] = []) => ({
  filePath: `${ROOT}/${rel}`,
  messages,
  suppressedMessages,
  errorCount: 0,
  warningCount: 0,
});

/** A result list at the floors by default: 1,400 files, 500 of them test files, one under scripts/. */
function tree({ src = 899, tests = 500, scripts = 1 } = {}) {
  const out = [];
  for (let i = 0; i < src; i++) out.push(file(`src/m${i}.ts`));
  for (let i = 0; i < tests; i++) out.push(file(`src/m${i}.test.ts`));
  for (let i = 0; i < scripts; i++) out.push(file(`scripts/s${i}.ts`));
  return out;
}

/**
 * `texts` gives a result file's text by absolute path (null: it cannot be read; absent: empty text);
 * `settings` gives the settings file's text (null: it cannot be read; absent: the file on disk).
 */
function gate(
  over: {
    results?: unknown;
    resultText?: string | null;
    exitCode?: string;
    config?: unknown;
    configText?: string | null;
    texts?: Record<string, string | null>;
    settings?: string | null;
  } = {},
) {
  const texts = over.texts ?? {};
  return checkLintGate({
    resultText: over.resultText !== undefined ? over.resultText : JSON.stringify(over.results ?? tree()),
    exitCode: over.exitCode ?? "0",
    configText: over.configText !== undefined ? over.configText : JSON.stringify(over.config ?? { rules: GATE_RULES }),
    root: ROOT,
    read: (path) => (path === SETTINGS_AT ? (over.settings !== undefined ? over.settings : SETTINGS) : path in texts ? (texts[path] ?? null) : ""),
  });
}

const floatingAt = (line: number): Message => ({
  ruleId: "@typescript-eslint/no-floating-promises",
  severity: 2,
  message: "Promises must be awaited.",
  line,
  column: 5,
});

/** A finding moved to `suppressedMessages` by a disable comment; one suppression per justification given. */
const exempt = (line: number, ...justifications: string[]): Suppressed => ({
  ...floatingAt(line),
  suppressions: justifications.map((justification) => ({ kind: "directive", justification })),
});

/** Directive words built from pieces, so this file's own text holds none. */
const WORD = "eslint";
const DISABLE = `${WORD}-` + "disable";
const ENABLE = `${WORD}-` + "enable";
const NEXT = `${DISABLE}-next-line`;
const OPEN = "/" + "*";

const refusedAt = (rel: string, line: number, column: number) =>
  `${rel}:${line}:${column} - lint directive refused: only a line comment holding the next-line directive is accepted`;

describe("checkLintGate", () => {
  it("passes a clean run at the file floors and says what it counted", () => {
    const r = gate();
    expect(r.failures).toEqual([]);
    expect(r.findings).toEqual([]);
    expect(r.summary).toBe(
      "lint gate: 1400 files (500 test files, 1 under scripts/), 0 errors, 0 parse failures, 0 exempted with a reason",
    );
  });

  it("prints every finding as path:line:column rule message, repository-relative, one line each", () => {
    const results = tree();
    results[0] = file("src/m0.ts", [
      floatingAt(12),
      { ruleId: "some-rule", severity: 1, message: "first\nsecond", line: 3, column: 1 },
    ]);
    const r = gate({ results, exitCode: "1" });
    expect(r.findings).toEqual([
      "src/m0.ts:12:5 @typescript-eslint/no-floating-promises Promises must be awaited.",
      "src/m0.ts:3:1 some-rule first second",
    ]);
  });

  it("a warning is printed but does not fail the gate", () => {
    const results = tree();
    results[0] = file("src/m0.ts", [{ ruleId: "some-rule", severity: 1, message: "w", line: 1, column: 1 }]);
    expect(gate({ results }).failures).toEqual([]);
  });

  it("fails on a finding at error level", () => {
    const results = tree();
    results[5] = file("src/m5.ts", [floatingAt(4), floatingAt(9)]);
    const r = gate({ results, exitCode: "1" });
    expect(r.failures).toEqual(["2 finding(s) at error level"]);
    expect(r.summary).toContain("2 errors, 0 parse failures");
  });

  it("fails on a finding of another rule at error level", () => {
    const results = tree();
    results[5] = file("src/m5.ts", [{ ruleId: "some-rule", severity: 2, message: "e", line: 2, column: 1 }]);
    expect(gate({ results, exitCode: "1" }).failures).toEqual(["1 finding(s) at error level"]);
  });

  it("fails on a file that could not be parsed, counted apart from rule findings", () => {
    const results = tree();
    results[1] = file("src/m1.ts", [
      { ruleId: null, fatal: true, severity: 2, message: "Parsing error: ';' expected.", line: 3, column: 7 },
    ]);
    const r = gate({ results, exitCode: "1" });
    expect(r.failures).toEqual(["1 file(s) could not be parsed"]);
    expect(r.findings).toEqual(["src/m1.ts:3:7 parse-error Parsing error: ';' expected."]);
  });

  it("fails when the linter's exit code is neither 0 nor 1 (it crashed)", () => {
    for (const exitCode of ["2", "127", "", "x", "-1"]) {
      expect(gate({ exitCode }).failures, exitCode).toEqual([
        `the linter exited with code ${exitCode || "(none)"}, not 0 or 1: it crashed before finishing the run`,
      ]);
    }
    expect(gate({ exitCode: "1" }).failures).toEqual([]);
  });

  it("fails on fewer than 1,400 files in the result", () => {
    expect(gate({ results: tree({ src: 898 }) }).failures).toEqual([
      "only 1399 files in the result, expected at least 1400: a run that looked at almost nothing must not pass",
    ]);
  });

  it("fails on fewer than 500 test files in the result", () => {
    expect(gate({ results: tree({ src: 900, tests: 499 }) }).failures).toEqual([
      "only 499 test files (.test.ts) in the result, expected at least 500",
    ]);
  });

  it("fails when no file under scripts/ is in the result", () => {
    const results = [...tree({ src: 900, scripts: 0 }), file("src/scripts/x.ts")];
    expect(gate({ results }).failures).toEqual(["no file under scripts/ in the result"]);
  });

  it("fails on an empty result list", () => {
    expect(gate({ resultText: "[]" }).failures).toEqual([
      "only 0 files in the result, expected at least 1400: a run that looked at almost nothing must not pass",
      "only 0 test files (.test.ts) in the result, expected at least 500",
      "no file under scripts/ in the result",
    ]);
  });

  it("fails when a gate rule is missing from the printed config or not at error level", () => {
    const without = { ...GATE_RULES } as Record<string, unknown>;
    delete without["@typescript-eslint/await-thenable"];
    expect(gate({ config: { rules: without } }).failures).toEqual([
      "rule @typescript-eslint/await-thenable is missing from the printed config, not at error level",
    ]);
    expect(gate({ config: { rules: { ...GATE_RULES, "@typescript-eslint/no-misused-promises": [1] } } }).failures).toEqual([
      "rule @typescript-eslint/no-misused-promises is at level 1, not at error level",
    ]);
    expect(gate({ config: { rules: { ...GATE_RULES, "@typescript-eslint/no-floating-promises": "off" } } }).failures).toEqual([
      'rule @typescript-eslint/no-floating-promises is at level "off", not at error level',
    ]);
    expect(gate({ config: { rules: { ...GATE_RULES, "@typescript-eslint/await-thenable": "warn" } } }).failures).toEqual([
      'rule @typescript-eslint/await-thenable is at level "warn", not at error level',
    ]);
    expect(gate({ config: { rules: { ...GATE_RULES, "@typescript-eslint/await-thenable": ["warn"] } } }).failures).toEqual([
      'rule @typescript-eslint/await-thenable is at level "warn", not at error level',
    ]);
  });

  it("accepts each spelling of error level the linter may print", () => {
    const rules = {
      "@typescript-eslint/no-floating-promises": 2,
      "@typescript-eslint/no-misused-promises": ["error", { checksVoidReturn: true }],
      "@typescript-eslint/await-thenable": "error",
    };
    expect(gate({ config: { rules } }).failures).toEqual([]);
  });

  it("fails when the result file is missing or is not the linter's json list of file results", () => {
    const msg = "the linter's result file is missing or is not its json list of file results";
    for (const resultText of [null, "", "not json", "{}", JSON.stringify([{ filePath: "/repo/src/a.ts" }])]) {
      expect(gate({ resultText }).failures, String(resultText)).toEqual([msg]);
    }
  });

  it("fails when the printed config is missing or has no rules", () => {
    const msg = "the printed config is missing or has no rules: the gate's rules cannot be confirmed";
    for (const configText of [null, "", "not json", "{}", "[]", JSON.stringify({ rules: null })]) {
      expect(gate({ configText }).failures, String(configText)).toEqual([msg]);
    }
  });
});

describe("checkLintGate: exemptions by disable comment", () => {
  const withSuppressed = (...suppressed: Suppressed[]) => {
    const results = tree();
    results[0] = file("src/m0.ts", [], suppressed);
    return gate({ results });
  };
  const refusedLine = (line: number) => `src/m0.ts:${line}:5 @typescript-eslint/no-floating-promises exempted without a reason`;

  it("an exemption with a written reason passes, is counted, and prints no line", () => {
    const r = withSuppressed(exempt(4, "fire and forget: the caller logs its own failure"));
    expect(r.failures).toEqual([]);
    expect(r.findings).toEqual([]);
    expect(r.summary).toMatch(/, 1 exempted with a reason$/);
  });

  it("an exemption is accepted when any one of its suppressions carries a reason", () => {
    const r = withSuppressed(exempt(4, "", "kept on purpose: shutdown path"));
    expect(r.failures).toEqual([]);
    expect(r.summary).toMatch(/, 1 exempted with a reason$/);
  });

  it("refuses an exemption whose reason is empty", () => {
    const r = withSuppressed(exempt(7, ""));
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(7)]);
    expect(r.summary).toMatch(/, 0 exempted with a reason$/);
  });

  it("refuses an exemption whose reason is only whitespace", () => {
    const r = withSuppressed(exempt(7, "  \t "));
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(7)]);
    expect(r.summary).toMatch(/, 0 exempted with a reason$/);
  });

  it("refuses an exemption with an empty list of suppressions", () => {
    const r = withSuppressed(exempt(7));
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(7)]);
  });

  it("refuses an exemption whose only reason is the number 5", () => {
    const r = withSuppressed({ ...floatingAt(7), suppressions: [{ kind: "directive", justification: 5 }] });
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(7)]);
  });

  it("refuses an exemption whose only reason is null", () => {
    const r = withSuppressed({ ...floatingAt(7), suppressions: [{ kind: "directive", justification: null }] });
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(7)]);
  });

  it("refuses an exemption with no suppressions key", () => {
    const r = withSuppressed({ ...floatingAt(7) });
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(7)]);
  });

  it("refuses an exemption with no rule id, printing - in the rule position", () => {
    const r = withSuppressed({ ...exempt(7, ""), ruleId: null });
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual(["src/m0.ts:7:5 - exempted without a reason"]);
  });

  it("two refused exemptions in one file are counted 2 and each printed", () => {
    const r = withSuppressed(exempt(3, ""), exempt(8));
    expect(r.failures).toEqual(["2 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(3), refusedLine(8)]);
  });

  it("two reasoned exemptions are counted 2 and pass", () => {
    const r = withSuppressed(exempt(3, "handled by the caller's catch"), exempt(8, "shutdown path, nothing to await"));
    expect(r.failures).toEqual([]);
    expect(r.summary).toMatch(/, 2 exempted with a reason$/);
  });

  it("one file with one accepted and one refused exemption counts 1 and 1 and fails", () => {
    const r = withSuppressed(exempt(2, "awaited by the queue that owns it"), exempt(9, ""));
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(9)]);
    expect(r.summary).toMatch(/, 1 exempted with a reason$/);
  });

  const reasoned = (n: number) => Array.from({ length: n }, (_, i) => exempt(i + 1, "kept on purpose: the caller owns it"));

  it("seven exemptions with a reason, the ceiling, pass", () => {
    const r = withSuppressed(...reasoned(7));
    expect(r.failures).toEqual([]);
    expect(r.summary).toMatch(/, 7 exempted with a reason$/);
  });

  it("eight exemptions with a reason fail, the line giving the count and the ceiling", () => {
    const r = withSuppressed(...reasoned(8));
    expect(r.failures).toEqual([
      "8 exemptions with a reason, above the ceiling of 7: a new exemption needs the ceiling changed in this checker",
    ]);
    expect(r.findings).toEqual([]);
    expect(r.summary).toMatch(/, 8 exempted with a reason$/);
  });

  it("the ceiling counts only the exemptions with a reason: seven of them and one without fail on the one without only", () => {
    const r = withSuppressed(...reasoned(7), exempt(9, ""));
    expect(r.failures).toEqual(["1 exemption(s) without a reason"]);
    expect(r.findings).toEqual([refusedLine(9)]);
    expect(r.summary).toMatch(/, 7 exempted with a reason$/);
  });

  it("no exemption at all passes under the ceiling", () => {
    const r = withSuppressed();
    expect(r.failures).toEqual([]);
    expect(r.summary).toMatch(/, 0 exempted with a reason$/);
  });

  it("a result without the suppressedMessages field passes with a count of 0", () => {
    const results: unknown[] = tree();
    results[0] = { filePath: `${ROOT}/src/m0.ts`, messages: [] };
    const r = gate({ results });
    expect(r.failures).toEqual([]);
    expect(r.summary).toMatch(/, 0 exempted with a reason$/);
  });

  it("a suppressedMessages field that is not a list makes the result not the linter's json", () => {
    for (const bad of [{}, null, "x"]) {
      const results: unknown[] = tree();
      results[0] = { filePath: `${ROOT}/src/m0.ts`, messages: [], suppressedMessages: bad };
      expect(gate({ results }).failures, JSON.stringify(bad)).toEqual([
        "the linter's result file is missing or is not its json list of file results",
      ]);
    }
  });
});

describe("runLintGate (the command-line entry)", () => {
  const CONFIG = JSON.stringify({ rules: GATE_RULES });

  /** `files` by path; besides them the settings file reads as the one on disk, any other path under ROOT as empty text. */
  function run(args: string[], files: Record<string, string>) {
    const lines: string[] = [];
    const code = runLintGate(args, {
      read: (path) => files[path] ?? (path === SETTINGS_AT ? SETTINGS : path.startsWith(`${ROOT}/`) ? "" : null),
      write: (line) => lines.push(line),
      root: ROOT,
    });
    return { code, lines };
  }

  it("returns 0 and writes the summary for a clean result", () => {
    const r = run(["r.json", "0", "c.json"], { "r.json": JSON.stringify(tree()), "c.json": CONFIG });
    expect(r.code).toBe(0);
    expect(r.lines).toEqual([
      "lint gate: 1400 files (500 test files, 1 under scripts/), 0 errors, 0 parse failures, 0 exempted with a reason",
    ]);
  });

  it("returns 1 and writes the finding first, then the summary, then the failure", () => {
    const results = tree();
    results[3] = file("src/m3.ts", [floatingAt(8)]);
    const r = run(["r.json", "1", "c.json"], { "r.json": JSON.stringify(results), "c.json": CONFIG });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      "src/m3.ts:8:5 @typescript-eslint/no-floating-promises Promises must be awaited.",
      "lint gate: 1400 files (500 test files, 1 under scripts/), 1 errors, 0 parse failures, 0 exempted with a reason",
      "lint gate FAILED: 1 finding(s) at error level",
    ]);
  });

  it("returns 1 when the only failure is one exemption without a reason", () => {
    const results = tree();
    results[3] = file("src/m3.ts", [], [exempt(6, "")]);
    const r = run(["r.json", "0", "c.json"], { "r.json": JSON.stringify(results), "c.json": CONFIG });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      "src/m3.ts:6:5 @typescript-eslint/no-floating-promises exempted without a reason",
      "lint gate: 1400 files (500 test files, 1 under scripts/), 0 errors, 0 parse failures, 0 exempted with a reason",
      "lint gate FAILED: 1 exemption(s) without a reason",
    ]);
  });

  it("returns 1 for a lint directive not in the one-line form, writing its finding before the failure", () => {
    const r = run(["r.json", "0", "c.json"], {
      "r.json": JSON.stringify(tree()),
      "c.json": CONFIG,
      [`${ROOT}/src/m3.ts`]: `x();\n${OPEN} ${DISABLE} */\n`,
    });
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([
      refusedAt("src/m3.ts", 2, 1),
      "lint gate: 1400 files (500 test files, 1 under scripts/), 0 errors, 0 parse failures, 0 exempted with a reason",
      "lint gate FAILED: 1 lint directive(s) not in the one-line form",
    ]);
  });

  it("returns 1 when the result path cannot be read", () => {
    const r = run(["missing.json", "0", "c.json"], { "c.json": CONFIG });
    expect(r.code).toBe(1);
    expect(r.lines).toContain("lint gate FAILED: the linter's result file is missing or is not its json list of file results");
  });

  it("returns 1 when the exit-code argument is missing", () => {
    const r = run(["r.json"], { "r.json": JSON.stringify(tree()) });
    expect(r.code).toBe(1);
    expect(r.lines).toContain("lint gate FAILED: the linter exited with code (none), not 0 or 1: it crashed before finishing the run");
  });
});

describe("checkLintGate: only the one-line form of a lint directive", () => {
  const ONE_REFUSED = "1 lint directive(s) not in the one-line form";
  const withText = (text: string) => {
    const results = tree();
    results[0] = file("src/m0.ts");
    return gate({ results, texts: { [`${ROOT}/src/m0.ts`]: text } });
  };

  const refusedForms: Array<[string, string, number, number]> = [
    ["a block comment that disables for the rest of the file", `${OPEN} ${DISABLE} */\nrun();\n`, 1, 1],
    ["a block comment that sets a rule", `const a = 1;\n${OPEN} ${WORD} no-console: "off" */\n`, 2, 1],
    ["the same-line form", `run(); // ${DISABLE}-line no-console\n`, 1, 11],
    ["an enable comment", `// ${ENABLE} no-console\n`, 1, 4],
    ["the one-line directive written as a block comment", `${OPEN} ${NEXT} no-console */\nrun();\n`, 1, 1],
    ["a block comment with white space and a line break before the word", `x();\n  ${OPEN}\n   ${DISABLE} */\n`, 2, 3],
    ["a directive word inside a string", `const s = "${DISABLE}";\n`, 1, 12],
    ["a longer word that begins with the next-line directive", `// ${NEXT}s no-console\n`, 1, 4],
    ["the next-line directive in a line comment after other comment text", `// note: ${NEXT} no-console\n`, 1, 10],
    ["a block comment that sets a rule with a line break before the word", `x();\n${OPEN}\n${WORD} no-console: "off" */\n`, 2, 1],
    ["a line comment whose first word is the linter's word", `run();\n// ${WORD} no-console: "off"\n`, 2, 1],
    ["a doc comment opening on the linter's word", `${OPEN}* ${WORD} no-console: "off" */\n`, 1, 1],
    ["the disable word in upper case", `// ${DISABLE.toUpperCase()} no-console\n`, 1, 4],
    ["a block comment opening on the linter's word in upper case", `${OPEN} ${WORD.toUpperCase()} no-console: "off" */\n`, 1, 1],
  ];
  for (const [name, text, line, column] of refusedForms)
    it(`refuses ${name}, with its finding line`, () => {
      const r = withText(text);
      expect(r.failures).toEqual([ONE_REFUSED]);
      expect(r.findings).toEqual([refusedAt("src/m0.ts", line, column)]);
    });

  it("accepts the one-line form: alone, indented, with two rules, with and without a reason", () => {
    const text = [
      `// ${NEXT} no-console`,
      "run();",
      "function f() {",
      `    // ${NEXT} @typescript-eslint/no-floating-promises -- the caller logs its own failure`,
      "    run();",
      "}",
      `// ${NEXT} no-console, @typescript-eslint/no-floating-promises -- kept on purpose`,
      `run(); // ${NEXT}`,
      "",
    ].join("\n");
    expect(scanDirectives(text)).toEqual({ refused: [], accepted: 4 });
    const r = withText(text);
    expect(r.failures).toEqual([]);
    expect(r.findings).toEqual([]);
  });

  it("a line comment is a directive place only when the linter's word, as a whole word, comes right after the opener", () => {
    const text = `// the ${WORD} job runs in CI\n// ${WORD}rc was the old settings file\n`;
    expect(scanDirectives(text)).toEqual({ refused: [], accepted: 0 });
    const r = withText(text);
    expect(r.failures).toEqual([]);
    expect(r.findings).toEqual([]);
  });

  it("accepts the next-line directive that ends the text", () => {
    expect(scanDirectives(`run();\n// ${NEXT}`)).toEqual({ refused: [], accepted: 1 });
  });

  it("refuses the next-line directive in upper case after a line comment: only the exact lower-case form is accepted", () => {
    expect(scanDirectives(`x();\n// ${NEXT.toUpperCase()} no-console\n`)).toEqual({ refused: [{ line: 2, column: 4 }], accepted: 0 });
  });

  it("checks the files under scripts/ of the result like every other file", () => {
    const r = gate({ texts: { [`${ROOT}/scripts/s0.ts`]: `run(); // ${DISABLE}-line\n` } });
    expect(r.failures).toEqual([ONE_REFUSED]);
    expect(r.findings).toEqual([refusedAt("scripts/s0.ts", 1, 11)]);
  });

  it("scans 200,000 characters of refused places, one per line, in under 500 ms", () => {
    const place = `${OPEN} ${DISABLE} */\n`;
    const n = Math.ceil(200_000 / place.length);
    const start = performance.now();
    const scan = scanDirectives(place.repeat(n));
    const ms = performance.now() - start;
    expect(scan.refused).toHaveLength(n);
    expect(scan.refused[n - 1]).toEqual({ line: n, column: 1 });
    expect(ms).toBeLessThan(500);
  });

  it("scans 200,000 characters of accepted forms on one line in under 500 ms", () => {
    const place = `// ${NEXT} no-console `;
    const n = Math.ceil(200_000 / place.length);
    const start = performance.now();
    const scan = scanDirectives(place.repeat(n));
    const ms = performance.now() - start;
    expect(scan).toEqual({ refused: [], accepted: n });
    expect(ms).toBeLessThan(500);
  });

  it("two refused places in one file and one in another are counted 3, each with its line", () => {
    const results = tree();
    results[0] = file("src/m0.ts");
    results[1] = file("src/m1.ts");
    const r = gate({
      results,
      texts: {
        [`${ROOT}/src/m0.ts`]: `${OPEN} ${DISABLE} */\nrun();\n// ${ENABLE}\n`,
        [`${ROOT}/src/m1.ts`]: `run(); // ${DISABLE}-line\n`,
      },
    });
    expect(r.failures).toEqual(["3 lint directive(s) not in the one-line form"]);
    expect(r.findings).toEqual([refusedAt("src/m0.ts", 1, 1), refusedAt("src/m0.ts", 3, 4), refusedAt("src/m1.ts", 1, 11)]);
  });

  it("a file of the result that cannot be read is its own failure, and the other files are still checked", () => {
    const results = tree();
    results[0] = file("src/m0.ts");
    results[1] = file("src/m1.ts");
    const r = gate({ results, texts: { [`${ROOT}/src/m0.ts`]: null, [`${ROOT}/src/m1.ts`]: `// ${ENABLE}\n` } });
    expect(r.failures).toEqual([
      ONE_REFUSED,
      "1 file(s) of the result could not be read to check their lint directives: src/m0.ts",
    ]);
    expect(r.findings).toEqual([refusedAt("src/m1.ts", 1, 4)]);
  });

  it("names the first three files that cannot be read and counts them all", () => {
    const texts: Record<string, string | null> = {};
    for (let i = 0; i < 5; i++) texts[`${ROOT}/src/m${i}.ts`] = null;
    expect(gate({ texts }).failures).toEqual([
      "5 file(s) of the result could not be read to check their lint directives: src/m0.ts, src/m1.ts, src/m2.ts, …",
    ]);
  });
});

describe("checkLintGate: the settings file is the reviewed one", () => {
  it("passes the settings file whose sha256 is the pinned one", () => {
    expect(gate().failures).toEqual([]);
  });

  it("refuses a settings file with one character changed, giving both hashes", () => {
    const changed = (SETTINGS.startsWith("x") ? "y" : "x") + SETTINGS.slice(1);
    expect(gate({ settings: changed }).failures).toEqual([
      `lint/eslint.config.mjs has sha256 ${sha256(changed)}, not the reviewed ${sha256(SETTINGS)}: ` +
        "a changed settings file needs the pinned hash in this checker changed in the same commit",
    ]);
  });

  it("refuses a settings file that cannot be read", () => {
    expect(gate({ settings: null }).failures).toEqual([
      "lint/eslint.config.mjs cannot be read: the reviewed settings cannot be confirmed",
    ]);
  });

  it("accepts only a hash equal in all 64 characters", () => {
    const pinned = sha256(SETTINGS);
    const last = pinned.slice(-1) === "0" ? "1" : "0";
    expect(settingsHashFailures(pinned)).toEqual([]);
    for (const near of [pinned.slice(0, 63), pinned.slice(0, 63) + last, `${pinned}0`, `0${pinned.slice(1)}`, ""])
      expect(settingsHashFailures(near), near).toHaveLength(1);
  });
});

describe("the repository's own tree", () => {
  it("holds lint directives only in the one-line form under src and scripts, and the settings file has the pinned hash", () => {
    const refused: string[] = [];
    let accepted = 0;
    for (const dir of ["src", "scripts"])
      for (const name of readdirSync(join(REPO, dir), { recursive: true, encoding: "utf8" })) {
        if (!name.endsWith(".ts")) continue;
        const scan = scanDirectives(readFileSync(join(REPO, dir, name), "utf8"));
        accepted += scan.accepted;
        for (const p of scan.refused) refused.push(`${dir}/${name}:${p.line}:${p.column}`);
      }
    expect(refused).toEqual([]);
    expect(accepted).toBeGreaterThanOrEqual(60);
    expect(settingsHashFailures(sha256(SETTINGS))).toEqual([]);
  });
});
