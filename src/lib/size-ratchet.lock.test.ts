/**
 * Lock test: six numbers about the production code under src/ that may only
 * fall, read with the TypeScript parser (syntax only: no program, no type
 * checker; nothing of the scanned code is imported or run). Each number in
 * size-ratchet.lock.json must EQUAL the tree's number:
 * - higher: the change added what the number counts; shorten the code
 *   instead (for the function counts the message lists the ten longest);
 * - lower: the number fell; lower it in the json in the same commit, so the
 *   stored number always equals the tree and cannot drift back up unseen.
 * On top, CEILING below holds the numbers of the day the lock was made; a
 * json number above its ceiling fails. A ceiling is never raised.
 *
 * Files measured: every `.ts` file under src/ except `*.test.ts` and `*.d.ts`
 * (test utilities and fixtures included).
 * - functionsOver100 / Over200 / Over500: function declarations, methods,
 *   arrow functions, function expressions, constructors, get and set
 *   accessors, each on its own (a nested function counts apart from the one
 *   around it); length = end line - start line + 1, start = first token
 *   (leading comments are not part of it).
 * - consoleCalls: calls whose callee is a property access on the identifier
 *   `console` (`console.log(…)`, `console.warn(…)`, …). The service logs
 *   through src/lib/logger.ts.
 * - envReadsOutsideConfig: `process.env.<NAME>` property reads in every file
 *   but src/config.ts, which is where settings are read. An element access
 *   (`process.env[name]`) is not counted.
 * - unreferencedTypeExports: a top-level exported type alias or interface
 *   whose name occurs exactly once as an identifier-shaped word in all the
 *   reference files (see below), that is only at its own declaration.
 * And one list: unreferencedValueExports, the same rule for exported,
 * non-default functions, classes, consts/lets and enums. The json names each
 * allowed one (file, name, a reason of at least 20 characters); a found one
 * that is not listed fails, and so does a listed one that is referenced again
 * or gone.
 * Reference files for the two export rules: every `.ts .mts .cjs .mjs .js`
 * file under src/ (tests included, `.d.ts` not) and every such file or `.sh`
 * file under scripts/. A word in a comment or a string counts as a reference.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(SELF_DIR, "..", "..");
const LOCK_PATH = join(SELF_DIR, "size-ratchet.lock.json");

const COUNTS = [
  "functionsOver100",
  "functionsOver200",
  "functionsOver500",
  "consoleCalls",
  "envReadsOutsideConfig",
  "unreferencedTypeExports",
] as const;
type Count = (typeof COUNTS)[number];
type Counts = Record<Count, number>;

/**
 * The numbers of the day this lock was made. A ceiling is never raised; shorten the code.
 * When a commit lowers a json number, it lowers the matching ceiling to the same value in the same commit.
 */
const CEILING: Counts = {
  functionsOver100: 206,
  functionsOver200: 36,
  functionsOver500: 4,
  consoleCalls: 898,
  envReadsOutsideConfig: 202,
  unreferencedTypeExports: 13,
};

const CONFIG_HOME = "src/config.ts";
const MIN_REASON = 20;
const WORD = /[A-Za-z_$][A-Za-z0-9_$]*/g;

interface Source {
  path: string;
  text: string;
}
interface LongFunction {
  file: string;
  name: string;
  length: number;
}
interface ExportName {
  file: string;
  name: string;
}
interface AllowedExport extends ExportName {
  reason: string;
}
type Lock = Counts & { unreferencedValueExports: AllowedExport[] };
interface Measurement {
  counts: Counts;
  /** Every function over 100 lines, longest first. */
  longFunctions: LongFunction[];
  unreferencedValueExports: ExportName[];
  unreferencedTypeExports: ExportName[];
}

const isMeasuredFunction = (n: ts.Node): boolean =>
  ts.isFunctionDeclaration(n) ||
  ts.isMethodDeclaration(n) ||
  ts.isArrowFunction(n) ||
  ts.isFunctionExpression(n) ||
  ts.isConstructorDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) ||
  ts.isSetAccessorDeclaration(n);

function functionName(n: ts.Node, sf: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(n)) return "constructor";
  const own = (n as { name?: ts.Node }).name;
  if (own) return own.getText(sf);
  if (ts.isVariableDeclaration(n.parent)) return n.parent.name.getText(sf);
  if (ts.isPropertyAssignment(n.parent)) return `${n.parent.name.getText(sf)}:`;
  return "(anonymous)";
}

const isExported = (st: ts.Statement): boolean => {
  const mods = ts.canHaveModifiers(st) ? (ts.getModifiers(st) ?? []) : [];
  return mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && !mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
};

/**
 * Measures `code` (the production files, parsed once each); `others` are the
 * remaining reference files, read as text only. Paths are relative to the
 * repository root with `/`.
 */
function measure(code: Source[], others: Source[]): Measurement {
  const counts: Counts = { functionsOver100: 0, functionsOver200: 0, functionsOver500: 0, consoleCalls: 0, envReadsOutsideConfig: 0, unreferencedTypeExports: 0 };
  const longFunctions: LongFunction[] = [];
  const declared: Array<ExportName & { kind: "value" | "type" }> = [];
  const words = new Map<string, number>();
  const countWords = (text: string): void => {
    for (const w of text.match(WORD) ?? []) words.set(w, (words.get(w) ?? 0) + 1);
  };

  for (const { path, text } of code) {
    countWords(text);
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (n: ts.Node): void => {
      if (isMeasuredFunction(n)) {
        const start = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line;
        const end = sf.getLineAndCharacterOfPosition(n.end).line;
        const length = end - start + 1;
        if (length > 100) {
          counts.functionsOver100++;
          longFunctions.push({ file: path, name: functionName(n, sf), length });
        }
        if (length > 200) counts.functionsOver200++;
        if (length > 500) counts.functionsOver500++;
      }
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const target = n.expression.expression;
        if (ts.isIdentifier(target) && target.text === "console") counts.consoleCalls++;
      }
      if (
        path !== CONFIG_HOME &&
        ts.isPropertyAccessExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.getText(sf) === "process.env" &&
        n.getText(sf).startsWith("process.env.")
      ) {
        counts.envReadsOutsideConfig++;
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);

    for (const st of sf.statements) {
      if (!isExported(st)) continue;
      if (ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) {
        declared.push({ file: path, name: st.name.text, kind: "type" });
      } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name) {
        declared.push({ file: path, name: st.name.text, kind: "value" });
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name)) declared.push({ file: path, name: d.name.text, kind: "value" });
        }
      }
    }
  }
  for (const { text } of others) countWords(text);

  // The declaration itself is one occurrence: exactly one in all files means referenced nowhere.
  const nowhere = declared.filter((d) => words.get(d.name) === 1);
  const pick = (kind: "value" | "type"): ExportName[] => nowhere.filter((d) => d.kind === kind).map(({ file, name }) => ({ file, name }));
  const unreferencedTypeExports = pick("type");
  counts.unreferencedTypeExports = unreferencedTypeExports.length;
  longFunctions.sort((a, b) => b.length - a.length || a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
  return { counts, longFunctions, unreferencedValueExports: pick("value"), unreferencedTypeExports };
}

/** The repository's production files and the other reference files, read from disk. */
function readTree(root: string): { code: Source[]; others: Source[] } {
  const code: Source[] = [];
  const others: Source[] = [];
  const walk = (dir: string, take: (name: string) => boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) walk(abs, take);
      else if (entry.isFile() && take(entry.name)) {
        const source = { path: relative(root, abs).split(sep).join("/"), text: readFileSync(abs, "utf8") };
        const production = source.path.startsWith("src/") && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts");
        (production ? code : others).push(source);
      }
    }
  };
  walk(join(root, "src"), (n) => /\.(?:ts|mts|cjs|mjs|js)$/.test(n) && !n.endsWith(".d.ts"));
  walk(join(root, "scripts"), (n) => /\.(?:ts|mts|cjs|mjs|js|sh)$/.test(n));
  return { code, others };
}

const topTen = (m: Measurement): string =>
  m.longFunctions
    .slice(0, 10)
    .map((f) => `    ${f.length} lines  ${f.file}  ${f.name}`)
    .join("\n");

/** Each number of the lock against the tree and its ceiling; one line per finding. */
function compareCounts(lock: Counts, now: Measurement, ceiling: Counts): string[] {
  const findings: string[] = [];
  for (const c of COUNTS) {
    if (lock[c] > ceiling[c]) {
      findings.push(`${c}: the json holds ${lock[c]}, above its ceiling ${ceiling[c]}; a ceiling is never raised; shorten the code`);
    }
    const tree = now.counts[c];
    if (tree > lock[c]) {
      const longest = c.startsWith("functionsOver") ? `\n  the ten longest functions:\n${topTen(now)}` : "";
      findings.push(`${c} rose: the json holds ${lock[c]}, the tree has ${tree}; shorten the code, the number may only fall${longest}`);
    } else if (tree < lock[c]) {
      findings.push(`${c} fell from ${lock[c]} to ${tree}: lower it in src/lib/size-ratchet.lock.json to ${tree} in the same commit`);
    }
  }
  return findings;
}

/** Found unreferenced value exports against the allowed list, both directions. */
function compareValueExports(allowed: AllowedExport[], found: ExportName[]): string[] {
  const key = (e: ExportName): string => `${e.file} ${e.name}`;
  const allowedKeys = new Set(allowed.map(key));
  const foundKeys = new Set(found.map(key));
  return [
    ...found
      .filter((e) => !allowedKeys.has(key(e)))
      .map((e) => `NEW unreferenced export: ${key(e)} (referenced nowhere under src/ or scripts/: remove it)`),
    ...allowed
      .filter((e) => !foundKeys.has(key(e)))
      .map((e) => `STALE entry: ${key(e)} is referenced again or gone: delete the entry in the same commit`),
    ...allowed.filter((e) => e.reason.trim().length < MIN_REASON).map((e) => `entry ${key(e)}: the reason must have at least ${MIN_REASON} characters`),
  ];
}

/** A function of exactly `lines` lines. */
const fn = (name: string, lines: number): string => `function ${name}() {\n${"  step();\n".repeat(lines - 2)}}\n`;
const only = (path: string, text: string): Measurement => measure([{ path, text }], []);

describe("size-ratchet counters, on in-memory sources", () => {
  it("a 101-line function counts, a 100-line one does not; the 200 and 500 bands the same way", () => {
    const m = only("src/a.ts", [fn("a100", 100), fn("a101", 101), fn("b200", 200), fn("b201", 201), fn("c500", 500), fn("c501", 501)].join(""));
    expect(m.counts).toMatchObject({ functionsOver100: 5, functionsOver200: 3, functionsOver500: 1 });
    expect(m.longFunctions.map((f) => [f.name, f.length])).toEqual([
      ["c501", 501],
      ["c500", 500],
      ["b201", 201],
      ["b200", 200],
      ["a101", 101],
    ]);
  });

  it("leading comments are not part of a function's length", () => {
    const m = only("src/a.ts", `/**\n * doc\n * more\n */\n${fn("f", 100)}`);
    expect(m.counts.functionsOver100).toBe(0);
  });

  it("methods, constructors, accessors, arrows and function expressions each count on their own, nested ones apart", () => {
    const body = "    step();\n".repeat(99);
    const text = [
      "class K {",
      `  constructor() {\n${body}  }`,
      `  get g() {\n${body}  }`,
      `  set s(v: number) {\n${body}  }`,
      `  m() {\n${body}  }`,
      "}",
      `const arrow = () => {\n${body}};`,
      `const expr = function () {\n${body}};`,
      `const obj = { prop: () => {\n${body}} };`,
      // An outer function of 150 lines around an inner arrow of 120: both count.
      `function outer() {\n  const inner = () => {\n${"    step();\n".repeat(118)}  };\n${"  step();\n".repeat(28)}}`,
    ].join("\n");
    const m = only("src/a.ts", text);
    expect(m.longFunctions.map((f) => f.name).sort()).toEqual(["arrow", "constructor", "expr", "g", "inner", "m", "outer", "prop:", "s"]);
    expect(m.longFunctions.find((f) => f.name === "outer")?.length).toBe(150);
    expect(m.longFunctions.find((f) => f.name === "inner")?.length).toBe(120);
  });

  it("console.log counts, logger.info and a console passed as a value do not", () => {
    const m = only("src/a.ts", 'console.log("x");\nconsole.warn("y");\nlogger.info("z");\nconst c = console;\nc.log("w");\n');
    expect(m.counts.consoleCalls).toBe(2);
  });

  it("a process.env.X read counts outside src/config.ts only; an element access does not", () => {
    const text = 'const a = process.env.ALPHA;\nconst b = process.env["BETA"];\nif (process.env.GAMMA) {}\n';
    expect(only("src/a.ts", text).counts.envReadsOutsideConfig).toBe(2);
    expect(only(CONFIG_HOME, text).counts.envReadsOutsideConfig).toBe(0);
  });

  it("an export used nowhere is found; one used in another file, in a script or twice in its own file is not", () => {
    const code: Source[] = [
      {
        path: "src/a.ts",
        text: [
          "export function lonelyFn() {}",
          "export const lonelyConst = 1, usedInB = 2;",
          "export class UsedInScript {}",
          "export enum UsedTwiceHere { A }",
          "const x = UsedTwiceHere.A;",
          "export type LonelyType = number;",
          "export interface UsedType {}",
          "export default function defaultOne() {}",
          "function notExported() {}",
        ].join("\n"),
      },
      { path: "src/b.ts", text: 'import { usedInB } from "./a.js";\nexport const b = usedInB;\n' },
    ];
    const others: Source[] = [
      { path: "src/b.test.ts", text: "const t: UsedType = {};\nexpect(b).toBe(2);\n" },
      { path: "scripts/run.sh", text: "# calls UsedInScript\n" },
    ];
    const m = measure(code, others);
    expect(m.unreferencedValueExports).toEqual([
      { file: "src/a.ts", name: "lonelyFn" },
      { file: "src/a.ts", name: "lonelyConst" },
    ]);
    expect(m.unreferencedTypeExports).toEqual([{ file: "src/a.ts", name: "LonelyType" }]);
    expect(m.counts.unreferencedTypeExports).toBe(1);
  });
});

describe("size-ratchet comparison, both directions", () => {
  const lock: Counts = { functionsOver100: 10, functionsOver200: 5, functionsOver500: 1, consoleCalls: 20, envReadsOutsideConfig: 7, unreferencedTypeExports: 3 };
  const now = (counts: Partial<Counts>): Measurement => ({
    counts: { ...lock, ...counts },
    longFunctions: [...Array(12).keys()].map((i) => ({ file: `src/f${i}.ts`, name: `f${i}`, length: 300 - i })),
    unreferencedValueExports: [],
    unreferencedTypeExports: [],
  });

  it("equal numbers give no finding", () => {
    expect(compareCounts(lock, now({}), lock)).toEqual([]);
  });

  it("a rise names the number; for a function count it lists the ten longest", () => {
    const [rose] = compareCounts(lock, now({ functionsOver100: 11 }), lock);
    expect(rose).toContain("functionsOver100 rose: the json holds 10, the tree has 11");
    expect(rose).toContain("300 lines  src/f0.ts  f0");
    expect(rose).toContain("291 lines  src/f9.ts  f9");
    expect(rose).not.toContain("src/f10.ts");
    expect(compareCounts(lock, now({ consoleCalls: 21 }), lock)).toEqual([
      "consoleCalls rose: the json holds 20, the tree has 21; shorten the code, the number may only fall",
    ]);
  });

  it("a fall asks for the json to be lowered in the same commit", () => {
    expect(compareCounts(lock, now({ envReadsOutsideConfig: 6 }), lock)).toEqual([
      "envReadsOutsideConfig fell from 7 to 6: lower it in src/lib/size-ratchet.lock.json to 6 in the same commit",
    ]);
  });

  it("a json number above its ceiling fails even when the tree matches it", () => {
    const raised = { ...lock, unreferencedTypeExports: 4 };
    expect(compareCounts(raised, now({ unreferencedTypeExports: 4 }), lock)).toEqual([
      "unreferencedTypeExports: the json holds 4, above its ceiling 3; a ceiling is never raised; shorten the code",
    ]);
  });

  it("the value-export list: a new one, a stale entry and a short reason fail", () => {
    const reason = "kept for the operator's one-off repair";
    expect(compareValueExports([], [])).toEqual([]);
    expect(compareValueExports([{ file: "src/a.ts", name: "kept", reason }], [{ file: "src/a.ts", name: "kept" }])).toEqual([]);
    expect(compareValueExports([], [{ file: "src/a.ts", name: "lonely" }])).toEqual([
      "NEW unreferenced export: src/a.ts lonely (referenced nowhere under src/ or scripts/: remove it)",
    ]);
    expect(compareValueExports([{ file: "src/a.ts", name: "back", reason }], [])).toEqual([
      "STALE entry: src/a.ts back is referenced again or gone: delete the entry in the same commit",
    ]);
    expect(compareValueExports([{ file: "src/a.ts", name: "kept", reason: "short" }], [{ file: "src/a.ts", name: "kept" }])).toEqual([
      "entry src/a.ts kept: the reason must have at least 20 characters",
    ]);
  });
});

describe("the numbers of src/ equal size-ratchet.lock.json and may only fall", () => {
  let scanned: Measurement | undefined;
  let read: { code: Source[]; others: Source[] } | undefined;
  const tree = (): Measurement => {
    if (!scanned) {
      read = readTree(REPO);
      scanned = measure(read.code, read.others);
    }
    return scanned;
  };
  const lock = (): Lock => JSON.parse(readFileSync(LOCK_PATH, "utf8")) as Lock;

  // This case pays for reading and parsing the whole tree; the later ones reuse the scan.
  it("the scan reads the production tree, the tests and the scripts", { timeout: 60_000 }, () => {
    tree();
    const code = read!.code.map((s) => s.path);
    const others = read!.others.map((s) => s.path);
    expect(code.length).toBeGreaterThan(500);
    expect(code).toContain("src/index.ts");
    expect(code.filter((p) => p.endsWith(".test.ts") || p.endsWith(".d.ts") || !p.startsWith("src/"))).toEqual([]);
    expect(others).toContain("src/lib/size-ratchet.lock.test.ts");
    expect(others.some((p) => p.startsWith("scripts/") && p.endsWith(".sh"))).toBe(true);
  });

  it("the json holds exactly the six numbers and the list, each a whole number", () => {
    const l = lock();
    expect(Object.keys(l).sort()).toEqual([...COUNTS, "unreferencedValueExports"].sort());
    expect(Object.keys(CEILING).sort()).toEqual([...COUNTS].sort());
    for (const c of COUNTS) expect(Number.isInteger(l[c]) && l[c] >= 0, c).toBe(true);
  });

  it("each number equals the tree's", () => {
    const findings = compareCounts(lock(), tree(), CEILING);
    expect(findings, findings.join("\n")).toEqual([]);
  });

  it("exported values referenced nowhere: only the listed ones", () => {
    const m = tree();
    const findings = compareValueExports(lock().unreferencedValueExports, m.unreferencedValueExports);
    expect(findings, findings.join("\n")).toEqual([]);
  });

  it("exported types referenced nowhere are named when their number changes", () => {
    const m = tree();
    const names = m.unreferencedTypeExports.map((e) => `${e.file} ${e.name}`);
    expect(names, `exported types referenced nowhere:\n${names.join("\n")}`).toHaveLength(lock().unreferencedTypeExports);
  });
});
