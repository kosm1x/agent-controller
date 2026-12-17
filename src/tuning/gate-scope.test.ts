/**
 * S6 WS3a (deliverable 6): the eval gate scores the record-derived scope
 * groups the live process wires at boot — and, with no declaring record,
 * HEAD's classifier prompt byte for byte. Fresh modules per test (the
 * registrations are boot-once module state).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let dir: string;
// The gate inherits the live service env, so getConfig() loads there; here only
// the MCP config path matters (never the repo's mcp-servers.json).
const cfg = vi.hoisted(() => ({ path: "" }));
vi.mock("../config.js", () => ({ getConfig: () => ({ mcpConfigPath: cfg.path }) }));
// Queue 3j: the classifier's `infer` (never a real LLM call).
const { adapterInfer } = vi.hoisted(() => ({ adapterInfer: vi.fn() }));
vi.mock("../inference/adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/adapter.js")>()),
  infer: adapterInfer,
}));
/** Same pin as src/projects/scope-groups.test.ts (HEAD's classifier prompt). */
const HEAD_PROMPT_SHA256 = "155c8882a94e7295b60da8985f8aece2e9f9d13aad8028bf19718d721d92c60b";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-gate-scope-"));
  writeFileSync(join(dir, "mcp-servers.json"), "{}"); // never the repo's file
  cfg.path = join(dir, "mcp-servers.json");
  vi.resetModules();
});

afterEach(async () => {
  const { closeDatabase } = await import("../db/index.js");
  closeDatabase();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function setup(rows: Array<[string, Record<string, unknown>]>) {
  const { initDatabase } = await import("../db/index.js");
  initDatabase(join(dir, "mc.db"));
  const { createProject } = await import("../db/projects.js");
  for (const [slug, config] of rows) createProject(slug, slug, { status: "active", config });
  vi.spyOn(console, "log").mockImplementation(() => {});
  const { ToolRegistry } = await import("../tools/registry.js");
  const { wireEvalGateProjectScopeGroups } = await import("./gate-tools.js");
  const wired = await wireEvalGateProjectScopeGroups(new ToolRegistry());
  return {
    names: wired.names,
    overrides: wired.scopePatternOverrides,
    classifier: await import("../messaging/scope-classifier.js"),
    scope: await import("../messaging/scope.js"),
  };
}

describe("wireEvalGateProjectScopeGroups", () => {
  it("a synthetic active row with routing.summary: the gate's prompt carries the line and the regex sees the group", async () => {
    const { names, classifier, scope } = await setup([
      ["syn-radar", { aliases: ["Synradar"], routing: { summary: "Synthetic radar runs" } }],
    ]);
    expect(names).toEqual(["syn-radar"]);
    expect(classifier.classifierSystemPrompt()).toContain("- syn-radar: Synthetic radar runs\n\nRULES:");
    expect(scope.detectActiveGroups("qué pasó con synradar", [], scope.DEFAULT_SCOPE_PATTERNS).has("syn-radar")).toBe(true);
  });

  it("the derived regex group is SCORED through runEvaluation (C1): alias case hits only with the gate's overrides", async () => {
    const { overrides, scope } = await setup([
      ["syn-radar", { aliases: ["Synradar"], routing: { summary: "Synthetic radar runs" } }],
    ]);
    expect(overrides).toHaveLength(scope.CODE_SCOPE_PATTERNS.length + 1);
    const { ensureTuningTables, insertTestCase } = await import("./schema.js");
    ensureTuningTables();
    insertTestCase({
      case_id: "sc-syn-radar",
      category: "scope_accuracy",
      input: { message: "qué pasó con synradar ayer" },
      expected: { scope_groups: ["syn-radar"] },
      weight: 1,
      source: "manual",
      active: true,
    });
    const { runEvaluation } = await import("./eval-runner.js");
    const scored = await runEvaluation({ scopePatternOverrides: overrides }, { category: "scope_accuracy" });
    expect(scored.perCase.map((c) => [c.caseId, c.score])).toEqual([["sc-syn-radar", 1]]);
    // HEAD's frozen code patterns alone never see the derived group
    const head = await runEvaluation({}, { category: "scope_accuracy" });
    expect(head.perCase.map((c) => [c.caseId, c.score])).toEqual([["sc-syn-radar", 0]]);
  });

  it("scripts/eval-gate.ts hands the wired overrides to the sandbox before any case runs", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "eval-gate.ts"), "utf-8");
    const wire = src.indexOf("await wireEvalGateProjectScopeGroups(toolRegistry)");
    const assign = src.indexOf("sandbox.scopePatternOverrides = derivedScope.scopePatternOverrides;");
    const firstRun = src.indexOf("await runEvaluation(");
    expect(wire).toBeGreaterThan(-1);
    expect(assign).toBeGreaterThan(wire);
    expect(firstRun).toBeGreaterThan(assign);
  });

  it("queue 3j: the record's routing.summary line is MEASURED — the scope_prompt replay sends it and scores the derived group", async () => {
    const { overrides, classifier } = await setup([
      ["syn-radar", { aliases: ["Synradar"], routing: { summary: "Synthetic radar runs" } }],
    ]);
    const { ensureTuningTables, insertTestCase } = await import("./schema.js");
    ensureTuningTables();
    insertTestCase({
      case_id: "sc-syn-radar",
      category: "scope_accuracy",
      input: { message: "qué pasó con synradar ayer" },
      expected: { scope_groups: ["syn-radar"] },
      weight: 1,
      source: "manual",
      active: true,
    });
    vi.stubEnv("SCOPE_CLASSIFIER_PROVIDER", "sonnet");
    adapterInfer.mockReset();
    adapterInfer.mockResolvedValue({ content: '["syn-radar"]' });
    const { runEvaluation } = await import("./eval-runner.js");
    const r = await runEvaluation(
      { scopePatternOverrides: overrides, scopePromptClassifier: classifier.classifyScopeGroups },
      { category: "scope_accuracy" },
    );
    expect(r.perCase.map((c) => [c.category, c.score])).toEqual([
      ["scope_accuracy", 1],
      ["scope_prompt", 1],
    ]);
    const system = adapterInfer.mock.calls[0][0].messages[0].content as string;
    expect(system).toBe(classifier.classifierSystemPrompt());
    expect(system).toContain("- syn-radar: Synthetic radar runs\n\nRULES:");
  });

  it("scripts/eval-gate.ts hands classifyScopeGroups to the paid run only (never DRY / pre-spend) and records its population", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "eval-gate.ts"), "utf-8");
    const wire = src.indexOf("await wireEvalGateProjectScopeGroups(toolRegistry)");
    const paid = src.indexOf("{ ...sandbox, scopePromptClassifier: classifyScopeGroups }");
    expect(wire).toBeGreaterThan(-1);
    expect(paid).toBeGreaterThan(wire);
    expect(src.match(/scopePromptClassifier:/g)).toHaveLength(1);
    // GATE2: every baseline write goes through nextBaseline with this run's population.
    expect(src).toContain("      probedIds,\n      excludedIds,\n      scopePromptIds,\n");
    expect(src).toContain("scopePromptRefusal(res.perCase, nScopeCases)");
    // R1 W3: the script acts on gateDecision only (no hand-rolled verdict).
    expect(src).toContain("const decision = gateDecision({");
    expect(src).not.toContain("compareToBaseline(");
    expect(src).toContain("process.exit(decision.action === \"pass\" ? 0 : 1);");
    // R1 W1: the floor override is refused on a capture.
    expect(src).toMatch(/if \(promptEpsilonArg !== undefined && doUpdate\) \{\n  badFlag\(/);
    // R2 W1: every refusal / floor input reaches gateDecision (a nulled one is a silent pass).
    for (const input of [
      // anchored: the same line also feeds preSpendRefusal (eval-gate.ts ~346)
      "  const decision = gateDecision({\n    updateBaseline: doCapture,\n",
      "    captureRefusal: baselineCaptureRefusal(probedIds.length, nToolSel, errored),\n",
      "    erroredRefusal: erroredProbeRefusal(errored),\n",
      "    promptRefusal: scopePromptRefusal(res.perCase, nScopeCases),\n",
      "    driftError,\n",
      "    floorRefusal,\n",
      "    shared,\n",
      "    epsilon: resolveEpsilon(baseline?.epsilon, flagEpsilon),\n",
      "    promptEpsilon,\n",
    ]) {
      expect(src).toContain(input);
    }
    // R2 Rec 1: --epsilon parses strictly and is refused on a capture, before the snapshot.
    expect(src).toContain("const parsedEpsilon = parseEpsilonFlag(epsilonArg);");
    expect(src).not.toContain("Number(epsilonArg)");
    expect(src).toMatch(/if \(epsilonArg !== undefined && doUpdate\) \{\n  badFlag\(/);
    expect(src.indexOf("if (epsilonArg !== undefined && doUpdate)")).toBeLessThan(src.indexOf("const snapDir = mkdtempSync("));
  });

  it("GATE2: per-case comparison, default per-case file before spend, PASS adoption only on a default compare", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "eval-gate.ts"), "utf-8");
    const snap = src.indexOf("const snapDir = mkdtempSync(");
    // Every --run gets a per-case file, checked BEFORE the snapshot and any spend.
    expect(src).toContain("percaseOut ?? (doRun ? defaultPercasePath(new Date()) : undefined);");
    const check = src.indexOf("const refusal = percaseOutRefusal(percaseFile, percaseDeps);");
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(snap);
    // --reset-baseline refuses the other capture / epsilon / experiment flags before the snapshot.
    const reset = src.indexOf("  doReset &&\n  (doUpdate || epsilonArg !== undefined || promptEpsilonArg !== undefined || experiment)\n");
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeLessThan(snap);
    expect(src).toContain("const doCapture = doUpdate || doReset;");
    expect(src).toContain("    resetBaseline: doReset,\n");
    // The pre-spend check gets the definitions (shared-case floor) on a compare.
    expect(src).toContain("if (!doCapture && !experiment) {");
    expect(src).toMatch(/preSpendPopulationRefusal\(\n {6}baselineRead,\n {6}\(\) => runEvaluation\(sandbox, filter, mockInfer\),\n {6}defs,\n/);
    // The verdict reads the shared comparison only; the full-population composite never reaches it.
    expect(src).toContain("shared = compareShared(references, res.perCase, defs);");
    expect(src).toContain("floorRefusal = sharedFloorRefusal(shared);");
    expect(src).not.toMatch(/overall: res\.compositeScore/);
    // Captures: append unless --reset-baseline, merged onto a FRESH read made at write time (F2).
    const mode = src.indexOf('const mode = doReset ? "reset" : "append";');
    expect(mode).toBeGreaterThan(-1);
    const prior = src.indexOf(
      "const p = writePrior({ mode, preRunPerCase: references !== undefined, fresh: readBaselineNow(), keyId });",
      mode,
    );
    expect(prior).toBeGreaterThan(mode);
    expect(src.indexOf("const w = writeFrom(mode, p.prior);", prior)).toBeGreaterThan(prior);
    expect(src).toContain("const writeFrom = (mode: \"append\" | \"reset\", prior: Partial<EvalBaseline>) =>\n    nextBaseline({\n      prior,\n");
    // G4 N1: the capture line is baselineWriteLine's own (one prefix), with the first-capture flag
    expect(src).toContain('      `\\n${baselineWriteLine(w, mode, mode === "append" && !isPerCaseBaseline(p.prior as EvalBaseline))}`,\n');
    expect(src).not.toContain("first per-case capture");
    // G2: the population checks key their digests through the definitions
    expect(src).toContain("const drift = populationDrift(baseline, probedIds, excludedIds, defs);");
    expect(src).toContain("const promptDrift = scopePromptDrift(baseline, scopePromptIds, defs);");
    expect(src).not.toContain("priorBaseline(");
    // PASS adoption: the pure adoptionOnPass (gate.test.ts) decides; the script hands it
    // the real flags, a fresh reader and an APPEND from this run, after the verdict lines.
    const adopt = src.indexOf(
      "  const adoption = adoptionOnPass({\n    action: decision.action,\n    epsilonFlag: flagEpsilon !== undefined,\n    promptEpsilonFlag: promptEpsilonArg !== undefined,\n    experiment,\n    keyId,\n    readFresh: readBaselineNow,\n    next: (prior) => writeFrom(\"append\", prior),\n  });",
    );
    expect(adopt).toBeGreaterThan(src.indexOf("for (const line of verdictLines(decision)) console.log(line);"));
    // ...and only writes what it returns; a failed write keeps the PASS (exit 0 below) and names the file.
    expect(src.indexOf("writeBaselineFile(adoption.write);", adopt)).toBeGreaterThan(adopt);
    expect(src).toContain("The PASS stands, but src/tuning/eval-baseline.json could not be written");
    // Exactly two writes of the baseline (the capture and the PASS adoption), one rename,
    // and a failed write removes its temp file (N2: both writes go through writeBaselineFile).
    expect(src.match(/writeBaselineFile\((w\.baseline|adoption\.write)\);/g)).toHaveLength(2);
    expect(src.match(/writeBaselineFile\(/g)).toHaveLength(3);
    expect(src.match(/renameSync\(/g)).toHaveLength(1);
    expect(src).toMatch(/ catch \(err\) \{\n {4}rmSync\(tmpPath, \{ force: true \}\);\n {4}throw err;\n/);
  });

  it("GATE2 F1: the local key's path is checked and its plan decided BEFORE spend; the key is never printed, in argv or in the environment", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "eval-gate.ts"), "utf-8");
    const snap = src.indexOf("const snapDir = mkdtempSync(");
    const pathCheck = src.indexOf("const pathRefusal = percaseOutRefusal(LOCAL_KEY_PATH, percaseDeps);");
    const plan = src.indexOf("const plan = localKeyPlan({");
    expect(pathCheck).toBeGreaterThan(src.indexOf("const refusal = preSpendRefusal({"));
    expect(plan).toBeGreaterThan(pathCheck);
    expect(snap).toBeGreaterThan(plan);
    expect(src).toContain('if (plan.action === "refuse") badFlag(`NO VERDICT (nothing spent): ${plan.reason}. exit 2.`);');
    expect(src).toContain('    mode: experiment ? "experiment" : doReset ? "reset" : doUpdate ? "append" : "compare",\n');
    // K4: the key goes through the shared private-file writer in create-only mode (exclusive temp
    // file of mode 600 beside it, never following a link, flushed, then hard-linked: a lost race is
    // EEXIST; gate.test.ts tests the writer); the key path itself is never opened for writing nor removed
    const cStart = src.indexOf("function createLocalKeyFile(): LocalKey {");
    const create = src.slice(cStart, src.indexOf("\n}\n", cStart));
    expect(create).toContain('  writePrivateFile(LOCAL_KEY_FILE, `${keyText}\\n`, privateFileDeps, "create-only");\n');
    expect(create.match(/LOCAL_KEY_FILE/g)).toHaveLength(1); // the writer's target only
    // the key's path has exactly these uses in the script: its definition, the no-follow read, the
    // writer's target and the existence check (LOCAL_KEY_FILE); the import, that definition, the path
    // check and the "made a new key" line (LOCAL_KEY_PATH). A new direct use of the key file fails here.
    expect(src.match(/\bLOCAL_KEY_FILE\b/g)).toHaveLength(4);
    expect(src).toContain("const LOCAL_KEY_FILE = join(REPO_ROOT, LOCAL_KEY_PATH);\n");
    expect(src).toContain("  const fd = openSync(LOCAL_KEY_FILE, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);\n");
    expect(src).toContain("    key: readLocalKey(() => (existsSync(LOCAL_KEY_FILE) ? readLocalKeyFile() : null)),\n");
    expect(src.match(/\bLOCAL_KEY_PATH\b/g)).toHaveLength(4);
    // the only other writer call is the streak record's, in replace mode (the writer accepts only that name)
    expect(src.match(/writePrivateFile\(/g)).toHaveLength(2);
    expect(src).toContain('writePrivateFile(STREAK_FILE, JSON.stringify(streaks, null, 2) + "\\n", privateFileDeps, "replace");');
    expect(src).toContain("  fsyncSync,\n  closeSync,\n  linkSync,\n");
    expect(src.match(/linkSync\(/g)).toBeNull();
    // the definitions take the key, and so does its public id (G1); no other use of it
    expect(src).toContain("const defs = localKey ? caseDefinitions(allCases, localKey) : undefined;");
    expect(src).toContain("  const keyId = localKeyId(localKey);\n");
    // ...and the streak record's key id, read before the spend
    expect(src).toContain("parseStreakRecord(streakText, localKeyId(localKey), SCORING_VERSION)");
    expect(src.match(/\blocalKey\b/g)).toHaveLength(9);
    // every write and the adoption carry this run's key id (a file made with another is not written onto)
    expect(src).toContain("      keyId,\n      capturedAt: new Date().toISOString(),\n");
    // G4 N6: the folder is tightened to 700 on every --run; the key is read without following a
    // link, with its mode (a group/other bit is refused by readLocalKey)
    expect(src).toContain("  if (!lstatSync(gateDir).isSymbolicLink()) chmodSync(gateDir, 0o700);\n");
    expect(src.indexOf("chmodSync(gateDir, 0o700)")).toBeLessThan(pathCheck);
    expect(src).toContain("const fd = openSync(LOCAL_KEY_FILE, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);");
    expect(src).toContain('    return { text: readFileSync(fd, "utf8"), mode: fstatSync(fd).mode };');
    expect(src).toContain("    key: readLocalKey(() => (existsSync(LOCAL_KEY_FILE) ? readLocalKeyFile() : null)),\n");
    // G4 N5: a failed create (a lost race included) is exit 2 before spend, never an uncaught throw
    expect(src).toMatch(
      /    try \{\n      localKey = createLocalKeyFile\(\);\n    \} catch \(err\) \{\n.*\n      badFlag\(`NO VERDICT \(nothing spent\): could not create the local definition key \(\$\{typeof code === "string" \? code : "error"\}\)\. exit 2\.`\);\n    \}\n/,
    );
    // the key (or its text) never reaches a print, an error, argv or the environment
    for (const line of src.split("\n")) {
      if (/console\.|badFlag\(|process\.env|exec(File)?Sync|spawn|new Error\(|writeBaselineFile|JSON\.stringify/.test(line)) {
        expect(line).not.toMatch(/\blocalKey\b|\bkeyText\b|plan\.key/);
      }
    }
    expect(src.match(/\bkeyText\b/g)).toHaveLength(3);
  });

  it("queue 4e: printBreakdown lists the non-exact scope_prompt rows via scopePromptRowLines, only when rows exist", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "eval-gate.ts"), "utf-8");
    const start = src.indexOf("function printBreakdown(r: EvalResult): void {");
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf("\n}\n", start);
    const body = src.slice(start, end);
    expect(body).toMatch(
      /\n  if \(sp\.cases > 0\) \{\n    const notExact = scopePromptRowLines\(r\.perCase\);\n/,
    );
    expect(body).toContain('"  scope_prompt rows not exact: none"');
    expect(body).toContain("`  scope_prompt rows not exact (${notExact.length}):`");
    expect(body).toContain("for (const line of notExact) console.log(line);");
  });

  it("zero declaring records: the classifier prompt stays byte-identical to HEAD's", async () => {
    const { names, overrides, classifier } = await setup([["syn-plain", { aliases: ["Synplain"] }]]);
    expect(names).toEqual([]);
    expect(overrides).toBeUndefined(); // the gate runs exactly as before
    expect(classifier.classifierSystemPrompt()).toBe(classifier.CLASSIFIER_SYSTEM_PROMPT);
    expect(createHash("sha256").update(classifier.classifierSystemPrompt()).digest("hex")).toBe(HEAD_PROMPT_SHA256);
  });

  it("an MCP-only trusted record gets its group from the loaded config (no server spawned)", async () => {
    const { names, scope } = await setup([
      ["syn-mcp", { trusted: true, repos: [{ path: dir, role: "primary" }], capabilities: { mcp: [{ id: "synmcp", command: "/nonexistent" }] } }],
    ]);
    expect(names).toEqual(["syn-mcp"]);
    expect(scope.detectActiveGroups("run synmcp__digest", [], scope.DEFAULT_SCOPE_PATTERNS).has("syn-mcp")).toBe(true);
  });
});
