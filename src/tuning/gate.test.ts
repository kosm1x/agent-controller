/**
 * Unit tests for the model-swap eval gate verdict math.
 * Pure arithmetic — no LLM, no DB. The --percase-out rule is exercised on a
 * throwaway temp tree (synthetic paths only).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  lstatSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import {
  compareToBaseline,
  resolveEpsilon,
  DEFAULT_EPSILON,
  SCORING_VERSION,
  scoringVersionMismatch,
  percaseOutRefusal,
  percaseOutReservedRefusal,
  percaseTargetRefusal,
  PERCASE_RESERVED_PATHS,
  pathCheck,
  captureWithoutRunRefusal,
  parseEvalGateArgs,
  preSpendRefusal,
  baselineCaptureRefusal,
  MIN_PROBED_SHARE,
  MIN_SCORED_TOOL_WEIGHT,
  caseIdDigest,
  populationDigests,
  populationDrift,
  errorClassLabel,
  percaseOutputRows,
  countErroredProbes,
  erroredProbeRefusal,
  readBaseline,
  parseProbeRounds,
  DEFAULT_PROBE_ROUNDS,
  toolSelectionBreakdown,
  priorBaseline,
  populationIds,
  isLeftOut,
  preSpendPopulationRefusal,
  scopePromptRefusal,
  scopePromptBreakdown,
  scopePromptDrift,
  scopePromptRowLines,
  gateDecision,
  parseEpsilonFlag,
  parsePromptEpsilon,
  SCOPE_PROMPT_EPSILON,
  BASELINE_FORMAT,
  CAPTURE_COMMAND,
  CAPTURE_TREE_NOTE,
  FLIP_PRINT_CAP,
  LOCAL_KEY_LOST,
  LOCAL_KEY_MISMATCH,
  LOCAL_KEY_PATH,
  LocalDefinitionKey,
  adoptionOnPass,
  baselineErrorLabel,
  baselineWriteLine,
  caseDefinitions as caseDefinitionsWith,
  holdsKeyedReferences,
  keyedCaseIdDigest,
  keyedDefinitionDigest,
  localKeyId,
  localKeyMismatch,
  localKeyPlan,
  populationLists,
  probeContextLines,
  scopedOutSlots,
  PROBE_SYSTEM_SUPERSEDED,
  readLocalKey,
  referencesShapeError,
  seedDefinitionDigest,
  writePrior,
  compareShared,
  defaultPercasePath,
  definitionKey,
  isPerCaseBaseline,
  nextBaseline,
  percaseReferenceRows,
  percaseStaleLine,
  sharedComparisonLines,
  sharedFloorRefusal,
  verdictLines,
  assertReferencesNotLowered,
  emptyStreakRecord,
  nextStreakRecord,
  parseStreakRecord,
  streakRecordWrite,
  writePrivateFile,
  LOCAL_KEY_MODE_FIX,
  SECOND_HIT_REMEDY,
  STREAK_RECORD_PATH,
  type BaselineWriteInput,
  type CaseDefinition,
  type CaseReferences,
  type EvalBaseline,
  type GateDecisionInput,
  type PrivateFileDeps,
  type SharedComparison,
  type StreakRecord,
} from "./gate.js";
import { computeCompositeScore } from "./scorer.js";
import type { CaseScore, CaseSourceGroup, TestCase } from "./types.js";

/** The context word of a case probed from its message (probe-context.ts `probeContextWord`). */
const MESSAGE_WORD = "message";

/**
 * {@link caseDefinitionsWith} with every rated / mined tool_selection case
 * probed from its message; the tests of the context word call it directly.
 */
function caseDefinitions<T extends Parameters<typeof caseDefinitionsWith>[0][number]>(
  cases: T[],
  key: LocalDefinitionKey,
): Map<string, CaseDefinition> {
  return caseDefinitionsWith(cases, key, () => MESSAGE_WORD);
}

describe("compareToBaseline", () => {
  it("PASSes when the candidate exactly matches the incumbent", () => {
    const r = compareToBaseline(63.35, 63.35, 2.0);
    expect(r.verdict).toBe("PASS");
    expect(r.regressed).toBe(false);
    expect(r.delta).toBeCloseTo(0, 10);
    expect(r.threshold).toBeCloseTo(61.35, 10);
  });

  it("PASSes when the candidate beats the incumbent", () => {
    const r = compareToBaseline(70, 63.35, 2.0);
    expect(r.verdict).toBe("PASS");
    expect(r.delta).toBeCloseTo(6.65, 10);
  });

  it("PASSes on a small regression WITHIN tolerance", () => {
    const r = compareToBaseline(62.0, 63.35, 2.0); // down 1.35, tol 2.0
    expect(r.verdict).toBe("PASS");
    expect(r.regressed).toBe(false);
    expect(r.delta).toBeCloseTo(-1.35, 10);
  });

  it("PASSes at the exact threshold (inclusive boundary)", () => {
    const r = compareToBaseline(61.35, 63.35, 2.0); // exactly incumbent - epsilon
    expect(r.verdict).toBe("PASS");
    expect(r.regressed).toBe(false);
    expect(r.overall).toBe(r.threshold);
  });

  it("FAILs just below the threshold", () => {
    const r = compareToBaseline(61.34, 63.35, 2.0);
    expect(r.verdict).toBe("FAIL");
    expect(r.regressed).toBe(true);
  });

  it("FAILs on a gross tool-adherence collapse (Sonnet-5 failure mode)", () => {
    const r = compareToBaseline(48.0, 63.35, 2.0);
    expect(r.verdict).toBe("FAIL");
    expect(r.regressed).toBe(true);
    expect(r.delta).toBeCloseTo(-15.35, 10);
  });

  it("applies DEFAULT_EPSILON when epsilon is omitted", () => {
    const r = compareToBaseline(63.35 - DEFAULT_EPSILON, 63.35);
    expect(r.epsilon).toBe(DEFAULT_EPSILON);
    expect(r.verdict).toBe("PASS"); // exactly on the default threshold
  });

  it("rejects a negative epsilon and falls back to DEFAULT_EPSILON", () => {
    const r = compareToBaseline(62, 63.35, -5);
    expect(r.epsilon).toBe(DEFAULT_EPSILON);
    expect(r.verdict).toBe("PASS");
  });

  it("supports epsilon = 0 (zero tolerance: any regression FAILs)", () => {
    expect(compareToBaseline(63.35, 63.35, 0).verdict).toBe("PASS");
    expect(compareToBaseline(63.34, 63.35, 0).verdict).toBe("FAIL");
  });

  it("throws on non-finite inputs (never silently PASS on NaN)", () => {
    expect(() => compareToBaseline(NaN, 63.35, 2)).toThrow();
    expect(() => compareToBaseline(63, Infinity, 2)).toThrow();
  });
});

describe("resolveEpsilon", () => {
  it("prefers the CLI flag over the file value", () => {
    expect(resolveEpsilon(2.0, 5.0)).toBe(5.0);
  });

  it("falls back to the file value when no flag is given", () => {
    expect(resolveEpsilon(3.5, undefined)).toBe(3.5);
  });

  it("falls back to DEFAULT_EPSILON when neither is valid", () => {
    expect(resolveEpsilon(undefined, undefined)).toBe(DEFAULT_EPSILON);
    expect(resolveEpsilon(-1, NaN)).toBe(DEFAULT_EPSILON);
  });

  it("accepts a zero-tolerance override", () => {
    expect(resolveEpsilon(2.0, 0)).toBe(0);
  });
});

describe("scoringVersionMismatch (2026-10-04)", () => {
  it("the current scoring generation is 5 (probe context, 2026-12-17)", () => {
    expect(SCORING_VERSION).toBe(5);
  });

  it("the committed baseline: refusal is null when it has format 2 and this scoring; a format-2 file of version 4 is refused naming --reset-baseline, which rebuilds it; else it equals the capture message", () => {
    const committed = readBaseline(() =>
      readFileSync(new URL("./eval-baseline.json", import.meta.url), "utf8"),
    );
    expect(committed).not.toBeInstanceOf(Error);
    const b = committed as EvalBaseline;
    const at = (o: { updateBaseline?: boolean; resetBaseline?: boolean } = {}) =>
      preSpendRefusal({
        run: true,
        updateBaseline: false,
        experiment: false,
        baseline: committed,
        baselinePath: "/repo/src/tuning/eval-baseline.json",
        ...o,
      });
    const refusal = at();
    if (b.baselineFormat === BASELINE_FORMAT && b.scoringVersion === 4) {
      // Captured before the probe context: compare and append refuse before
      // any spend naming the rebuild; --reset-baseline rebuilds it.
      expect(isPerCaseBaseline(b)).toBe(true);
      expect(refusal).toBe(
        "baseline captured under an older scoring (scoringVersion 4, current 5); rebuild every reference with --run --reset-baseline",
      );
      expect(at({ updateBaseline: true })).toBe(
        "its references come from another scoring and cannot be appended to (baseline captured under an older scoring (scoringVersion 4, current 5)); rebuild every reference with --run --reset-baseline",
      );
      expect(at({ resetBaseline: true })).toBeNull();
      return;
    }
    expect(b.scoringVersion).toBe(SCORING_VERSION);
    if (b.baselineFormat === BASELINE_FORMAT) {
      expect(isPerCaseBaseline(b)).toBe(true);
      expect(refusal).toBeNull();
    } else {
      // Format 1 (the aggregate capture of 2026-10-17): a compare exits 2
      // before any spend naming the one capture that adds references.
      expect(refusal).toBe(
        `baseline /repo/src/tuning/eval-baseline.json has no per-case references (captured ${String(b.capturedAt)}, before per-case comparison); a compare needs them and never falls back to the old aggregate — capture them once: ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`,
      );
    }
  });

  it("a full v3 baseline (the pre-3j capture shape) is refused before spend (exit 2 contract)", () => {
    const v3: EvalBaseline = {
      overall: 85.01,
      scoringVersion: 3,
      toolSelectionProbedIds: [],
      toolSelectionExcludedIds: [],
    };
    expect(
      preSpendRefusal({
        run: true,
        updateBaseline: false,
        experiment: false,
        baseline: v3,
        baselinePath: "/repo/src/tuning/eval-baseline.json",
      }),
    ).toBe(
      "baseline captured under an older scoring (scoringVersion 3, current 5); re-capture with --run --update-baseline",
    );
  });

  it("a baseline with no scoringVersion is generation 1 → older-scoring refusal naming the re-capture", () => {
    const msg = scoringVersionMismatch({ overall: 36.7 });
    expect(msg).toMatch(/older scoring/);
    expect(msg).toMatch(/re-capture with --run --update-baseline/);
    expect(msg).toMatch(/scoringVersion 1, current 5/);
  });

  it("an explicitly older version is refused the same way", () => {
    expect(scoringVersionMismatch({ overall: 50, scoringVersion: 1 })).toMatch(
      /older scoring/,
    );
  });

  it("a NEWER baseline than this checkout is refused too (no verdict across generations)", () => {
    expect(
      scoringVersionMismatch({ overall: 50, scoringVersion: SCORING_VERSION + 1 }),
    ).toMatch(/NEWER scoring/);
  });

  it("the current version is comparable (null)", () => {
    expect(
      scoringVersionMismatch({ overall: 50, scoringVersion: SCORING_VERSION }),
    ).toBeNull();
  });
});

describe("percaseOutRefusal (--percase-out)", () => {
  let repo: string;
  let deps: Parameters<typeof percaseOutRefusal>[1];
  beforeAll(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "gate-percase-")));
    mkdirSync(join(repo, "data", "out"), { recursive: true });
    mkdirSync(join(repo, "data", "tracked"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "outside"), { recursive: true });
    symlinkSync(join(repo, "outside"), join(repo, "data", "escape"));
    symlinkSync(join(repo, "outside", "f.json"), join(repo, "data", "out", "link.json"));
    deps = {
      repoRoot: repo,
      realpath: (p) => realpathSync(p),
      isSymlink: (p) => {
        try {
          return lstatSync(p).isSymbolicLink();
        } catch {
          return false;
        }
      },
      // Synthetic ignore rule: data/ is ignored except data/tracked.
      isGitIgnored: (dir) =>
        dir.startsWith(join(repo, "data")) && !dir.endsWith("tracked"),
    };
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("allows a file under the repo's gitignored data/ (relative or absolute)", () => {
    expect(percaseOutRefusal("data/out/p.json", deps)).toBeNull();
    expect(percaseOutRefusal(join(repo, "data", "p.json"), deps)).toBeNull();
  });

  it("refuses a path outside data/", () => {
    expect(percaseOutRefusal("src/p.json", deps)).toMatch(/outside the repo's data/);
    expect(percaseOutRefusal("/tmp/p.json", deps)).toMatch(/outside the repo's data/);
    expect(percaseOutRefusal("data/../src/p.json", deps)).toMatch(
      /outside the repo's data/,
    );
  });

  it("refuses a data/ directory symlinked out of data/", () => {
    expect(percaseOutRefusal("data/escape/p.json", deps)).toMatch(
      /outside the repo's data/,
    );
  });

  it("refuses a target file that is a symlink", () => {
    expect(percaseOutRefusal("data/out/link.json", deps)).toMatch(/symlink/);
  });

  it("refuses a directory git does not ignore", () => {
    expect(percaseOutRefusal("data/tracked/p.json", deps)).toMatch(
      /not gitignored/,
    );
  });

  it("refuses a missing parent directory", () => {
    expect(percaseOutRefusal("data/nope/p.json", deps)).toMatch(/does not exist/);
  });

  it("pathCheck: the same reasons as percaseOutRefusal; a link at the path itself (its folder allowed) is about the file", () => {
    for (const p of ["data/out/p.json", "data/out/link.json", "data/escape/p.json", "data/tracked/p.json", "data/nope/p.json", "src/p.json"]) {
      expect(pathCheck(p, deps)?.reason ?? null).toBe(percaseOutRefusal(p, deps));
    }
    expect(pathCheck("data/out/p.json", deps)).toBeNull();
    expect(pathCheck("data/out/link.json", deps)).toEqual({ reason: `${join(repo, "data", "out", "link.json")} is a symlink`, about: "file" });
  });

  it("pathCheck: a folder that leaves data/ (a link at its path too), is not ignored, or is a dangling link is about the folder", () => {
    symlinkSync(join(repo, "outside", "g.json"), join(repo, "outside", "l.json"));
    expect(pathCheck("data/escape/p.json", deps)?.about).toBe("folder");
    // a link at the path behind a folder that leaves data/: still the folder (nothing is removed through it)
    expect(pathCheck("data/escape/l.json", deps)).toEqual({ reason: `${join(repo, "data", "escape", "l.json")} is outside the repo's data/ directory`, about: "folder" });
    expect(pathCheck("src/p.json", deps)?.about).toBe("folder");
    expect(pathCheck("data/tracked/p.json", deps)?.about).toBe("folder");
    // a folder that is a link to nothing: the folder, with the missing-folder reason
    symlinkSync(join(repo, "nowhere"), join(repo, "data", "dangling"));
    expect(pathCheck("data/dangling/p.json", deps)).toEqual({
      reason: `parent directory of ${join(repo, "data", "dangling", "p.json")} (or the repo's data/) does not exist`,
      about: "folder",
    });
  });

  it("pathCheck: a missing folder is its own case, with the same reason as percaseOutRefusal", () => {
    expect(pathCheck("data/nope/p.json", deps)).toEqual({
      reason: `parent directory of ${join(repo, "data", "nope", "p.json")} (or the repo's data/) does not exist`,
      about: "missing",
    });
    expect(percaseOutRefusal("data/nope/p.json", deps)).toBe(pathCheck("data/nope/p.json", deps)!.reason);
  });

  it("pathCheck: a link at the path in a folder git does not ignore gives the link reason, about the file", () => {
    symlinkSync(join(repo, "outside", "f.json"), join(repo, "data", "tracked", "link.json"));
    expect(pathCheck("data/tracked/link.json", deps)).toEqual({ reason: `${join(repo, "data", "tracked", "link.json")} is a symlink`, about: "file" });
  });
});

describe("percaseOutReservedRefusal (the per-case output never names the local key or the streak record)", () => {
  const repo = "/repo/mc";
  const reason = (abs: string) =>
    `${abs} is a reserved path; leave --percase-out out for the default data/eval-gate/percase-<UTC yyyymmddThhmmss>.json, or name another file`;

  it("the local key's path in every spelling", () => {
    const abs = `${repo}/data/eval-gate/definition-key`;
    for (const p of [
      LOCAL_KEY_PATH,
      "data/./eval-gate/../eval-gate/definition-key",
      "./data/eval-gate/definition-key",
      abs,
      "data/eval-gate/definition-key/",
    ]) {
      expect(percaseOutReservedRefusal(p, repo)).toBe(reason(abs));
    }
  });

  it("the streak record's path in every spelling", () => {
    const abs = `${repo}/data/eval-gate/streaks.json`;
    for (const p of [
      STREAK_RECORD_PATH,
      "data/eval-gate/./../eval-gate/streaks.json",
      "./data/eval-gate/streaks.json",
      abs,
      "data/eval-gate/streaks.json/",
    ]) {
      expect(percaseOutReservedRefusal(p, repo)).toBe(reason(abs));
    }
  });

  it("a sibling file in the same folder and the default per-case path are allowed", () => {
    expect(percaseOutReservedRefusal("data/eval-gate/percase-x.json", repo)).toBeNull();
    expect(percaseOutReservedRefusal("data/eval-gate/definition-key.old", repo)).toBeNull();
    expect(percaseOutReservedRefusal("data/eval-gate/streaks.json.bak", repo)).toBeNull();
    // another letter case names another file
    expect(percaseOutReservedRefusal("data/eval-gate/Definition-Key", repo)).toBeNull();
    expect(percaseOutReservedRefusal("data/eval-gate/Streaks.json", repo)).toBeNull();
    expect(percaseOutReservedRefusal(defaultPercasePath(new Date("2026-12-17T10:11:12Z")), repo)).toBeNull();
  });
});

describe("percaseTargetRefusal (the per-case write never empties the local key or the streak record under any name)", () => {
  const SAME = "it is the same file as a reserved path";
  const TWO_LINKS = "it has 2 hard links; the per-case output is written only to a file with one";
  const key = { dev: 1, ino: 10 };
  const rec = { dev: 1, ino: 20 };

  it("the same file as the key or the record, or a file with more than one hard link, is refused; an ordinary file is not", () => {
    expect(percaseTargetRefusal({ dev: 1, ino: 10, nlink: 1 }, [key, rec])).toBe(SAME);
    expect(percaseTargetRefusal({ dev: 1, ino: 20, nlink: 1 }, [key, rec])).toBe(SAME);
    expect(percaseTargetRefusal({ dev: 1, ino: 30, nlink: 2 }, [key, rec])).toBe(TWO_LINKS);
    expect(percaseTargetRefusal({ dev: 1, ino: 30, nlink: 1 }, [key, rec])).toBeNull();
    // the same inode on another device is another file
    expect(percaseTargetRefusal({ dev: 2, ino: 10, nlink: 1 }, [key, rec])).toBeNull();
    // no reserved file exists
    expect(percaseTargetRefusal({ dev: 1, ino: 10, nlink: 1 }, [])).toBeNull();
    expect(PERCASE_RESERVED_PATHS).toEqual([LOCAL_KEY_PATH, STREAK_RECORD_PATH]);
  });

  it("real files opened as the per-case write opens them (no truncation): the key under a linked folder name or a second hard link is refused and its bytes are unchanged", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gate-same-file-")));
    try {
      mkdirSync(join(root, "data", "eval-gate"), { recursive: true });
      mkdirSync(join(root, "data", "out"));
      const keyPath = join(root, LOCAL_KEY_PATH);
      writeFileSync(keyPath, "k\n", { mode: 0o600 });
      symlinkSync(join(root, "data", "eval-gate"), join(root, "data", "alias"));
      linkSync(keyPath, join(root, "data", "out", "key-again.json"));
      writeFileSync(join(root, "data", "out", "a.json"), "a\n");
      linkSync(join(root, "data", "out", "a.json"), join(root, "data", "out", "b.json"));
      // the record does not exist: only the key is in the list
      const ids = PERCASE_RESERVED_PATHS.flatMap((p) => {
        const s = statSync(join(root, p), { throwIfNoEntry: false });
        return s ? [{ dev: s.dev, ino: s.ino }] : [];
      });
      expect(ids).toHaveLength(1);
      const flags = fsConstants.O_CREAT | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW;
      const decide = (rel: string) => {
        const fd = openSync(join(root, rel), flags, 0o600);
        try {
          return percaseTargetRefusal(fstatSync(fd), ids);
        } finally {
          closeSync(fd);
        }
      };
      expect(decide("data/alias/definition-key")).toBe(SAME);
      expect(decide("data/out/key-again.json")).toBe(SAME);
      expect(decide("data/out/b.json")).toBe(TWO_LINKS);
      expect(readFileSync(keyPath, "utf8")).toBe("k\n");
      expect(readFileSync(join(root, "data", "out", "a.json"), "utf8")).toBe("a\n");
      // a new per-case file, and an existing one with one name, may be written
      expect(decide("data/out/p.json")).toBeNull();
      expect(decide("data/out/p.json")).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("captureWithoutRunRefusal (a capture flag needs --run)", () => {
  const dry = "without --run the gate makes a DRY run (exit 3) and writes no reference";
  const reset = "npm run eval:gate -- --run --reset-baseline";

  it("--update-baseline alone, --reset-baseline alone and both alone are refused naming the flag and the command to run", () => {
    expect(captureWithoutRunRefusal({ run: false, updateBaseline: true })).toBe(
      `--update-baseline needs --run: ${dry}; run ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`,
    );
    expect(captureWithoutRunRefusal({ run: false, updateBaseline: false, resetBaseline: true })).toBe(
      `--reset-baseline needs --run: ${dry}; run ${reset} (${CAPTURE_TREE_NOTE})`,
    );
    expect(captureWithoutRunRefusal({ run: false, updateBaseline: true, resetBaseline: true })).toBe(
      `--update-baseline and --reset-baseline need --run (and never go together): ${dry}; run ${CAPTURE_COMMAND} to append, or ${reset} to rebuild every reference (${CAPTURE_TREE_NOTE})`,
    );
  });

  it("with --run, or with neither capture flag, it is null", () => {
    expect(captureWithoutRunRefusal({ run: true, updateBaseline: true })).toBeNull();
    expect(captureWithoutRunRefusal({ run: true, updateBaseline: false, resetBaseline: true })).toBeNull();
    expect(captureWithoutRunRefusal({ run: true, updateBaseline: true, resetBaseline: true })).toBeNull();
    expect(captureWithoutRunRefusal({ run: false, updateBaseline: false })).toBeNull();
    expect(captureWithoutRunRefusal({ run: false, updateBaseline: false, resetBaseline: false })).toBeNull();
  });
});


describe("parseEvalGateArgs (N2)", () => {
  it("parses boolean and --flag=value forms", () => {
    expect(
      parseEvalGateArgs([
        "--run",
        "--update-baseline",
        "--epsilon=1.5",
        "--percase-out=data/x/y.json",
        "--cases-file=/tmp/ids.json",
        "--probe-rounds=2",
      ]),
    ).toEqual({
      ok: true,
      args: {
        run: true,
        updateBaseline: true,
        epsilon: "1.5",
        percaseOut: "data/x/y.json",
        casesFile: "/tmp/ids.json",
        probeRounds: "2",
      },
    });
    expect(parseEvalGateArgs([])).toEqual({
      ok: true,
      args: { run: false, updateBaseline: false },
    });
  });

  it("--reset-baseline is a boolean flag, present only when given", () => {
    expect(parseEvalGateArgs(["--run", "--reset-baseline"])).toEqual({
      ok: true,
      args: { run: true, updateBaseline: false, resetBaseline: true },
    });
    expect(parseEvalGateArgs(["--reset-baseline=yes"])).toEqual({
      ok: false,
      error: "--reset-baseline takes no value",
    });
  });

  it("rejects a valueless value flag (space-separated form)", () => {
    for (const argv of [
      ["--run", "--probe-rounds", "2"],
      ["--cases-file", "x"],
      ["--percase-out="],
      ["--epsilon"],
    ]) {
      const r = parseEvalGateArgs(argv);
      expect(r.ok).toBe(false);
    }
    const r = parseEvalGateArgs(["--probe-rounds", "2"]);
    expect(r).toEqual({
      ok: false,
      error: "--probe-rounds needs a value: --probe-rounds=<value>",
    });
  });

  it("--probe-system is refused in every spelling with one line: scoring version 5 superseded it", () => {
    expect(PROBE_SYSTEM_SUPERSEDED).toBe(
      "--probe-system is superseded: since scoring version 5 every tool_selection case is probed with the current system text (a rated or mined case with its request's context when it can be rebuilt); drop the flag",
    );
    for (const argv of [
      ["--run", "--probe-system=jarvis"],
      ["--probe-system", "jarvis"],
      ["--probe-system"],
      ["--probe-system="],
      ["--run", "--cases-file=/tmp/ids.json", "--probe-system=other"],
    ]) {
      expect(parseEvalGateArgs(argv)).toEqual({ ok: false, error: PROBE_SYSTEM_SUPERSEDED });
    }
  });

  it("rejects unknown flags, positional args and valued boolean flags", () => {
    expect(parseEvalGateArgs(["--runn"])).toEqual({
      ok: false,
      error: "unknown flag --runn",
    });
    expect(parseEvalGateArgs(["--dry-run"]).ok).toBe(false);
    expect(parseEvalGateArgs(["-r"]).ok).toBe(false);
    expect(parseEvalGateArgs(["jarvis"]).ok).toBe(false);
    expect(parseEvalGateArgs(["--run=yes"])).toEqual({
      ok: false,
      error: "--run takes no value",
    });
  });
});

const goodBaseline = (): EvalBaseline => ({
  baselineFormat: BASELINE_FORMAT,
  references: {},
  scoringVersion: SCORING_VERSION,
  toolSelectionProbedIds: [],
  toolSelectionExcludedIds: [],
  scopePromptCaseIds: [],
});

/** Synthetic local definition keys (never a real key). */
const KEY_HEX = "ab".repeat(32);
const KEY = LocalDefinitionKey.parse(KEY_HEX)!;
const KEY2 = LocalDefinitionKey.parse("cd".repeat(32))!;
const KEY_ID = localKeyId(KEY);

/**
 * The streak record after two recorded runs with these same rows: every hit
 * among them is at two consecutive hits (a write references it as 1).
 */
function twoHitStreaks(
  perCase: CaseScore[],
  defs: ReadonlyMap<string, CaseDefinition>,
  keyId: string = KEY_ID,
): StreakRecord {
  const once = nextStreakRecord({ prev: emptyStreakRecord(keyId, SCORING_VERSION), perCase, defs, keyId, runAt: "2026-12-13T00:00:00.000Z" });
  return nextStreakRecord({ prev: once, perCase, defs, keyId, runAt: "2026-12-14T00:00:00.000Z" });
}

/** Seed definitions of synthetic tool_selection (`ts`) and scope_accuracy (`sc`) case ids. */
const popDefs = (ts: string[], sc: string[] = []) =>
  caseDefinitions(
    [
      ...ts.map((id) => ({ case_id: id, category: "tool_selection" as const, input: { message: id }, expected: { tools: [`${id}_tool`] }, sourceGroup: "seed" as const })),
      ...sc.map((id) => ({ case_id: id, category: "scope_accuracy" as const, input: { message: id }, expected: { scope_groups: ["g"] }, sourceGroup: "seed" as const })),
    ],
    KEY,
  );

describe("preSpendRefusal (W4: checked before any inference)", () => {
  const base = {
    run: true,
    updateBaseline: false,
    experiment: false,
    baselinePath: "/repo/src/tuning/eval-baseline.json",
  };

  it("a compare run with a current, populated baseline may spend", () => {
    expect(preSpendRefusal({ ...base, baseline: goodBaseline() })).toBeNull();
  });

  it("refuses a missing, unreadable, older-scoring or population-less baseline", () => {
    expect(preSpendRefusal({ ...base, baseline: null })).toMatch(
      /^No baseline at \/repo\/src\/tuning\/eval-baseline\.json/,
    );
    expect(
      preSpendRefusal({ ...base, baseline: new SyntaxError("bad json") }),
    ).toMatch(/unreadable \(SyntaxError\)/);
    expect(
      preSpendRefusal({ ...base, baseline: { overall: 80 } }),
    ).toBe(
      `baseline captured under an older scoring (scoringVersion 1, current ${SCORING_VERSION}); re-capture with --run --update-baseline`,
    );
    expect(
      preSpendRefusal({
        ...base,
        baseline: { overall: 80, scoringVersion: SCORING_VERSION },
      }),
    ).toMatch(/records no tool_selection population/);
    // v4 without the scope_prompt population (queue 3j)
    const noPrompt = goodBaseline();
    delete noPrompt.scopePromptCaseIds;
    expect(preSpendRefusal({ ...base, baseline: noPrompt })).toBe(
      "baseline records no scope_prompt population (scopePromptCaseIds); re-capture with --run --update-baseline",
    );
  });

  it("does not apply to DRY, --update-baseline or experiment runs", () => {
    expect(
      preSpendRefusal({ ...base, run: false, baseline: null }),
    ).toBeNull();
    expect(
      preSpendRefusal({ ...base, updateBaseline: true, baseline: null }),
    ).toBeNull();
    expect(
      preSpendRefusal({ ...base, experiment: true, baseline: { overall: 1 } }),
    ).toBeNull();
  });

  it("a compare against a format-1 baseline (aggregate only) is refused naming the capture command — never compared on its overall", () => {
    const v1: EvalBaseline = { ...goodBaseline(), overall: 78.6, capturedAt: "2026-10-17T22:03:00Z" };
    delete v1.baselineFormat;
    delete v1.references;
    expect(preSpendRefusal({ ...base, baseline: v1 })).toBe(
      `baseline /repo/src/tuning/eval-baseline.json has no per-case references (captured 2026-10-17T22:03:00Z, before per-case comparison); a compare needs them and never falls back to the old aggregate — capture them once: ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`,
    );
    expect(CAPTURE_COMMAND).toBe("npm run eval:gate -- --run --update-baseline");
    // F4: the refusal says which tree the capture runs on.
    expect(CAPTURE_TREE_NOTE).toBe(
      "run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first",
    );
    // format 2 without a references object is not per-case either
    expect(preSpendRefusal({ ...base, baseline: { ...v1, baselineFormat: 2 } })).toMatch(
      /has no per-case references/,
    );
  });

  it("--update-baseline: an absent or format-1 prior is a first full capture; an unreadable or other-scoring per-case prior is refused naming --reset-baseline", () => {
    const upd = { ...base, updateBaseline: true };
    expect(preSpendRefusal({ ...upd, baseline: null })).toBeNull();
    expect(preSpendRefusal({ ...upd, baseline: { overall: 78.6, scoringVersion: 4 } })).toBeNull();
    expect(preSpendRefusal({ ...upd, baseline: goodBaseline() })).toBeNull();
    expect(preSpendRefusal({ ...upd, baseline: new SyntaxError("bad json") })).toBe(
      "baseline /repo/src/tuning/eval-baseline.json unreadable (SyntaxError); an append cannot repair it — rebuild every reference with --run --reset-baseline",
    );
    const other = { ...goodBaseline(), scoringVersion: SCORING_VERSION - 1 };
    expect(preSpendRefusal({ ...upd, baseline: other })).toBe(
      `its references come from another scoring and cannot be appended to (baseline captured under an older scoring (scoringVersion ${SCORING_VERSION - 1}, current ${SCORING_VERSION})); rebuild every reference with --run --reset-baseline`,
    );
  });

  it("a compare against an unreadable file or per-case references of another scoring names --reset-baseline (an append would refuse them)", () => {
    expect(preSpendRefusal({ ...base, baseline: new SyntaxError("bad json") })).toBe(
      "baseline /repo/src/tuning/eval-baseline.json unreadable (SyntaxError); fix it or rebuild every reference with --run --reset-baseline",
    );
    expect(preSpendRefusal({ ...base, baseline: { ...goodBaseline(), scoringVersion: 3 } })).toBe(
      `baseline captured under an older scoring (scoringVersion 3, current ${SCORING_VERSION}); rebuild every reference with --run --reset-baseline`,
    );
  });

  it("--reset-baseline needs no readable prior (it is the way across a corrupt or other-scoring file)", () => {
    const reset = { ...base, updateBaseline: false, resetBaseline: true };
    expect(preSpendRefusal({ ...reset, baseline: new SyntaxError("x") })).toBeNull();
    expect(
      preSpendRefusal({ ...reset, baseline: { ...goodBaseline(), scoringVersion: 1 } }),
    ).toBeNull();
    expect(preSpendRefusal({ ...reset, baseline: null })).toBeNull();
  });
});

describe("baselineCaptureRefusal (W2)", () => {
  it("refuses zero probed cases", () => {
    expect(baselineCaptureRefusal(0, 0, 0, 0)).toMatch(/^refusing to capture: probed 0 of 0/);
    expect(baselineCaptureRefusal(0, 10, 0, 0)).not.toBeNull();
  });

  it("refuses fewer than half the active tool_selection cases, allows exactly half and more", () => {
    expect(MIN_PROBED_SHARE).toBe(0.5);
    expect(baselineCaptureRefusal(49, 100, 0, 0)).toMatch(/probed 49 of 100/);
    expect(baselineCaptureRefusal(50, 100, 0, 0)).toBeNull();
    expect(baselineCaptureRefusal(166, 188, 0, 0)).toBeNull();
  });

  it("E3: erased (left-out) cases are subtracted from the active count once", () => {
    // 100 active, 4 erased: 48 probed of 96 is exactly half — allowed; subtracted twice (92) or not at all (100) would differ
    expect(baselineCaptureRefusal(48, 100, 0, 4)).toBeNull();
    expect(baselineCaptureRefusal(47, 100, 0, 4)).toBe(
      "refusing to capture: probed 47 of 96 active tool_selection cases (need > 0 and >= 50%) — fix the registry/scoping first",
    );
    expect(baselineCaptureRefusal(46, 100, 0, 8)).toBeNull();
    expect(baselineCaptureRefusal(45, 100, 0, 8)).toMatch(/probed 45 of 92 active/);
    // the same count the run's populationIds gives
    const zz = (caseId: string, score: number, details: Record<string, unknown>, excluded?: true): CaseScore => ({
      caseId,
      category: "tool_selection",
      score,
      weight: 1,
      details,
      ...(excluded && { excluded }),
    });
    const run = {
      perCase: [zz("t1", 1, {})],
      reachability: {
        casesExcluded: 2,
        excludedCases: [
          zz("t2", 0, { notReproducible: "source_gone" }, true),
          zz("t3", 0, { notRegistered: ["t3_tool"], scopedOut: [], offered: [] }, true),
        ],
        slotsOffered: 0,
        slotsNotRegistered: 1,
        slotsScopedOut: 0,
      },
    };
    const { probedIds, leftOut } = populationIds(run);
    expect(leftOut.total).toBe(1);
    expect(isLeftOut(run.reachability.excludedCases[0])).toBe(true);
    expect(isLeftOut(run.reachability.excludedCases[1])).toBe(false);
    // 3 active, 1 erased: probed 1 of 2 is exactly half
    expect(baselineCaptureRefusal(probedIds.length, 3, 0, leftOut.total)).toBeNull();
    expect(baselineCaptureRefusal(probedIds.length, 3, 0, 0)).toMatch(/probed 1 of 3 active/);
  });
});

describe("population digests + drift (W3)", () => {
  it("digests are short sha256 hex, sorted, and do not contain the id", () => {
    const d = caseIdDigest("synthetic-case-1");
    expect(d).toMatch(/^[0-9a-f]{16}$/);
    expect(caseIdDigest("synthetic-case-1")).toBe(d);
    const p = populationDigests(["s-b", "s-a"], ["s-c"], ["sc-y", "sc-x"]);
    expect(p.toolSelectionProbedIds).toEqual(
      [caseIdDigest("s-b"), caseIdDigest("s-a")].sort(),
    );
    expect(p.toolSelectionExcludedIds).toEqual([caseIdDigest("s-c")]);
    expect(p.scopePromptCaseIds).toEqual(
      [caseIdDigest("sc-y"), caseIdDigest("sc-x")].sort(),
    );
    expect(JSON.stringify(p)).not.toContain("s-a");
    expect(JSON.stringify(p)).not.toContain("sc-x");
    // the baseline's lists (populationLists): seed ids keep exactly these plain digests
    expect(populationLists(popDefs(["s-a", "s-b", "s-c"], ["sc-x", "sc-y"]), ["s-b", "s-a"], ["s-c"], ["sc-y", "sc-x"])).toEqual(p);
    // a case with no definition is never digested by a fallback
    expect(() => populationLists(popDefs(["s-a"]), ["s-a", "s-zz"], [], [])).toThrow(/no case definition for tool_selection case s-zz/);
  });

  const drift4 = popDefs(["s-1", "s-2", "s-3", "s-4", "s-5"], ["sc-1", "sc-2", "sc-3", "sc-4"]);

  it("a case the baseline probed that is now excluded is an error naming it", () => {
    const baseline = populationLists(drift4, ["s-1", "s-2"], ["s-3"], []);
    const drift = populationDrift(baseline, ["s-1"], ["s-2", "s-3"], drift4);
    expect(drift.newlyExcluded).toEqual(["s-2"]);
    expect(drift.error).toBe(
      "scoping/registry changed the scored population: fix it or re-capture (1 case(s) the baseline probed are now excluded: s-2)",
    );
  });

  it("new, removed and newly-probed cases are counts, not errors", () => {
    const baseline = populationLists(drift4, ["s-1", "s-2"], ["s-3"], []);
    // s-2 removed, s-3 now probed, s-4 new probed, s-5 new excluded.
    const drift = populationDrift(baseline, ["s-1", "s-3", "s-4"], ["s-5"], drift4);
    expect(drift).toEqual({
      newlyExcluded: [],
      changedNowExcluded: 0,
      newlyProbed: 1,
      newSinceBaseline: 2,
      goneSinceBaseline: 1,
      error: null,
    });
  });

  it("scope_prompt population drift is counts only", () => {
    const baseline = populationLists(drift4, [], [], ["sc-1", "sc-2"]);
    expect(scopePromptDrift(baseline, ["sc-1", "sc-3", "sc-4"], drift4)).toEqual({
      newSinceBaseline: 2,
      goneSinceBaseline: 1,
    });
    expect(scopePromptDrift(baseline, ["sc-2", "sc-1"], drift4)).toEqual({
      newSinceBaseline: 0,
      goneSinceBaseline: 0,
    });
  });

  it("K3: scope_prompt drift digests a mined id WITH the key — seed ids plus one mined id on both sides is no drift", () => {
    const defs = caseDefinitions(
      [
        ...["sc-1", "sc-2"].map((id) => ({ case_id: id, category: "scope_accuracy" as const, input: { message: id }, expected: { scope_groups: ["g"] }, sourceGroup: "seed" as const })),
        { case_id: "m-sc", category: "scope_accuracy" as const, input: { message: "m-sc" }, expected: { scope_groups: ["g"] }, sourceGroup: "mined" as const },
      ],
      KEY,
    );
    // the stored list, recomputed here: plain for seed, keyed for the mined case
    const baseline = { scopePromptCaseIds: [caseIdDigest("sc-1"), caseIdDigest("sc-2"), keyedCaseIdDigest(KEY, "m-sc")].sort() };
    expect(scopePromptDrift(baseline, ["sc-2", "m-sc", "sc-1"], defs)).toEqual({ newSinceBaseline: 0, goneSinceBaseline: 0 });
  });

  it("an unchanged population has no drift", () => {
    const baseline = populationLists(drift4, ["s-1"], ["s-3"], []);
    expect(populationDrift(baseline, ["s-1"], ["s-3"], drift4)).toEqual({
      newlyExcluded: [],
      changedNowExcluded: 0,
      newlyProbed: 0,
      newSinceBaseline: 0,
      goneSinceBaseline: 0,
      error: null,
    });
  });
});

describe("per-case output rows (N3)", () => {
  it("errorClassLabel keeps only the error class name", () => {
    expect(errorClassLabel("TypeError: cannot read secret-ish thing")).toBe(
      "TypeError",
    );
    expect(errorClassLabel("AbortError")).toBe("AbortError");
    expect(errorClassLabel("Error: synthetic message text")).toBe("Error");
    expect(errorClassLabel("some thrown string with data")).toBe("Error");
  });

  it("replaces details.error with the class name and leaves other rows untouched", () => {
    const ok = { caseId: "s-1", details: { called: ["web_search"] } };
    const bad = {
      caseId: "s-2",
      details: { error: "RangeError: synthetic payload zq9" },
    };
    const out = percaseOutputRows([ok, bad]);
    expect(out[0]).toBe(ok);
    expect(out[1]).toEqual({ caseId: "s-2", details: { error: "RangeError" } });
    expect(JSON.stringify(out)).not.toContain("zq9");
    expect(bad.details.error).toContain("zq9"); // input not mutated
  });
});

describe("errored probes (R2-W1)", () => {
  const row = (
    caseId: string,
    category: CaseScore["category"],
    details: Record<string, unknown>,
  ): CaseScore => ({ caseId, category, score: 0, weight: 1, details });

  it("countErroredProbes counts tool_selection rows with details.error only", () => {
    expect(
      countErroredProbes([
        row("s-1", "tool_selection", { error: "Error" }),
        row("s-2", "tool_selection", { called: [] }),
        row("s-3", "scope_accuracy", { error: "Error" }),
        row("s-4", "tool_selection", { error: "TypeError: x" }),
      ]),
    ).toBe(2);
    expect(countErroredProbes([])).toBe(0);
  });

  it("capture refuses ANY errored probe, even with a full probed population", () => {
    expect(baselineCaptureRefusal(188, 188, 1, 0)).toBe(
      "refusing to capture: 1 tool_selection probe(s) errored — a baseline must come from a clean run",
    );
    expect(baselineCaptureRefusal(163, 188, 163, 0)).toMatch(/163 tool_selection probe\(s\) errored/);
    expect(baselineCaptureRefusal(188, 188, 0, 0)).toBeNull();
  });

  it("compare gives no verdict when any probe errored", () => {
    expect(erroredProbeRefusal(0)).toBeNull();
    expect(erroredProbeRefusal(3)).toBe(
      "3 tool_selection probe(s) errored (scored 0) — rerun when inference is healthy",
    );
  });
});

describe("scope_prompt refusal + breakdown (queue 3j)", () => {
  const sp = (caseId: string, score: number, details: Record<string, unknown> = {}): CaseScore => ({
    caseId,
    category: "scope_prompt",
    score,
    weight: 1,
    details,
  });

  it("a complete, clean scope_prompt population may judge / capture", () => {
    expect(scopePromptRefusal([sp("sc-1", 1), sp("sc-2", 0.5)], 2)).toBeNull();
    expect(scopePromptRefusal([], 0)).toBeNull();
  });

  it("any errored classifier call = no verdict and no capture", () => {
    expect(
      scopePromptRefusal([sp("sc-1", 1), sp("sc-2", 0, { error: "classifier returned null" })], 2),
    ).toBe("1 scope_prompt classifier call(s) errored (scored 0) — rerun when inference is healthy");
  });

  it("fewer scope_prompt rows than active scope_accuracy cases (scorer not wired) is refused", () => {
    expect(scopePromptRefusal([], 43)).toBe(
      "scope_prompt replayed 0 of 43 active scope_accuracy cases — the prompt scorer must run on every one",
    );
    // scope_accuracy rows do not count as replayed
    expect(
      scopePromptRefusal([{ ...sp("sc-1", 1), category: "scope_accuracy" }], 1),
    ).toMatch(/replayed 0 of 1/);
  });

  it("breakdown partitions exact / partial / wrong / errored and weights the subscore", () => {
    const b = scopePromptBreakdown([
      sp("sc-1", 1),
      sp("sc-2", 0.5),
      sp("sc-3", 0),
      sp("sc-4", 0, { error: "Error: x" }),
      { ...sp("sc-5", 1), category: "scope_accuracy" },
    ]);
    expect(b).toEqual({
      cases: 4,
      providers: { unreported: 4 },
      exact: 1,
      partial: 1,
      wrong: 1,
      errored: 1,
      subscore: 37.5,
    });
    expect(
      scopePromptBreakdown([
        sp("sc-1", 1, { provider: "jev" }),
        sp("sc-2", 1, { provider: "sonnet" }),
        sp("sc-3", 1, { provider: "sonnet" }),
        sp("sc-4", 0, { provider: "none", error: "classifier returned null" }),
      ]).providers,
    ).toEqual({ jev: 1, sonnet: 2, none: 1 });
    expect(scopePromptBreakdown([]).subscore).toBe(0);
  });
});

describe("scopePromptRowLines (queue 4e: non-exact rows, ids + group names only)", () => {
  const sp = (caseId: string, score: number, details: Record<string, unknown> = {}): CaseScore => ({
    caseId,
    category: "scope_prompt",
    score,
    weight: 1,
    details,
  });

  it("omits exact rows and non-scope_prompt rows; formats partial / wrong / errored exactly, sorted by caseId", () => {
    const lines = scopePromptRowLines([
      sp("sc-d", 0, { expected_groups: ["wordpress"], answered_groups: ["coding"], provider: "sonnet" }),
      sp("sc-a", 1, { expected_groups: ["coding"], answered_groups: ["coding"], provider: "sonnet" }),
      sp("sc-c", 0, { expected_groups: ["google", "coding"], answered_groups: [], provider: "none", error: "classifier returned null" }),
      sp("sc-b", 0.5, { expected_groups: ["coding", "google"], answered_groups: ["coding"], provider: "jev" }),
      { ...sp("sc-0", 0, { expected_groups: ["coding"], answered_groups: [], provider: "sonnet" }), category: "scope_accuracy" },
    ]);
    expect(lines).toEqual([
      "    sc-b  partial  expected=coding,google  answered=coding  provider=jev",
      "    sc-c  errored  expected=google,coding  answered=-  provider=none",
      "    sc-d  wrong  expected=wordpress  answered=coding  provider=sonnet",
    ]);
  });

  it("an empty group list prints '-' on both sides; a missing provider prints 'unreported'", () => {
    expect(scopePromptRowLines([sp("sc-neg", 0, { expected_groups: [], answered_groups: [] })])).toEqual([
      "    sc-neg  wrong  expected=-  answered=-  provider=unreported",
    ]);
  });

  it("all-exact (or no rows) = empty list", () => {
    expect(
      scopePromptRowLines([
        sp("sc-1", 1, { expected_groups: ["coding"], answered_groups: ["coding"], provider: "sonnet" }),
        sp("sc-2", 1, { expected_groups: [], answered_groups: ["coding"], provider: "jev" }),
      ]),
    ).toEqual([]);
    expect(scopePromptRowLines([])).toEqual([]);
  });

  it("never prints message text, input or error text, whatever else details carries", () => {
    const out = scopePromptRowLines([
      sp("sc-x", 0, {
        message: "SENTINEL-MSG",
        input: { message: "SENTINEL-2" },
        error: "SENTINEL-ERR",
        text: "SENTINEL-TXT",
        prompt: "SENTINEL-PROMPT",
        expected_groups: ["coding"],
        answered_groups: [],
        provider: "none",
      }),
      sp("sc-y", 0.5, {
        message: "SENTINEL-MSG",
        input: { message: "SENTINEL-2" },
        expected_groups: ["coding", "google"],
        answered_groups: ["coding"],
        provider: "sonnet",
      }),
    ]).join("\n");
    expect(out).toBe(
      "    sc-x  errored  expected=coding  answered=-  provider=none\n" +
        "    sc-y  partial  expected=coding,google  answered=coding  provider=sonnet",
    );
    expect(out).not.toContain("SENTINEL");
  });
});

describe("readBaseline / priorBaseline (R2-W2)", () => {
  it("absent file → null; prior {}", () => {
    expect(readBaseline(() => null)).toBeNull();
    expect(priorBaseline(null)).toEqual({});
  });

  it("valid JSON with numeric overall → the baseline; prior carries it", () => {
    const b = readBaseline(() => '{"overall": 81.5, "epsilon": 1.5}');
    expect(b).toEqual({ overall: 81.5, epsilon: 1.5 });
    expect(priorBaseline(b).epsilon).toBe(1.5);
  });

  it("corrupt, non-object, overall-less or unreadable → an Error, never a throw; prior {}", () => {
    for (const text of ["{not json", "[]", "null", "42", '{"epsilon": 2}', '{"overall": "80"}']) {
      const r = readBaseline(() => text);
      expect(r).toBeInstanceOf(Error);
      expect(priorBaseline(r)).toEqual({});
    }
    const unreadable = readBaseline(() => {
      throw Object.assign(new Error("synthetic EACCES"), { code: "EACCES" });
    });
    expect(unreadable).toBeInstanceOf(Error);
    expect(priorBaseline(unreadable)).toEqual({});
  });
});

describe("pre-spend population check (R2-N1)", () => {
  const ts = (caseId: string, excluded = false): CaseScore => ({
    caseId,
    category: "tool_selection",
    score: 0,
    weight: 1,
    ...(excluded ? { excluded: true } : {}),
    details: {},
  });
  const free = (probed: string[], excluded: string[]) => async () => ({
    perCase: [
      ...probed.map((id) => ts(id)),
      { caseId: "sc-1", category: "scope_accuracy" as const, score: 1, weight: 1, details: {} },
    ],
    reachability: {
      casesExcluded: excluded.length,
      excludedCases: excluded.map((id) => ts(id, true)),
      slotsOffered: 0,
      slotsNotRegistered: 0,
      slotsScopedOut: 0,
    },
  });

  it("populationIds takes tool_selection probed ids and the excluded ids", () => {
    expect(
      populationIds({
        perCase: [ts("s-1"), { ...ts("sc-1"), category: "scope_accuracy" }],
        reachability: {
          casesExcluded: 1,
          excludedCases: [ts("s-2", true)],
          slotsOffered: 0,
          slotsNotRegistered: 0,
          slotsScopedOut: 0,
        },
      }),
    ).toEqual({ probedIds: ["s-1"], excludedIds: ["s-2"], scopePromptIds: [], leftOut: { total: 0, byReason: {} } });
    expect(
      populationIds({
        perCase: [
          ts("s-1"),
          { ...ts("sc-1"), category: "scope_accuracy" },
          { ...ts("sc-1"), category: "scope_prompt" },
        ],
        reachability: {
          casesExcluded: 0,
          excludedCases: [],
          slotsOffered: 0,
          slotsNotRegistered: 0,
          slotsScopedOut: 0,
        },
      }).scopePromptIds,
    ).toEqual(["sc-1"]);
  });

  /** A row the runner left out because its source was erased (eval-runner `details.notReproducible`). */
  const erasedRow = (caseId: string, reason = "erased"): CaseScore => ({
    ...ts(caseId, true),
    details: { notReproducible: reason, tokensUsed: 0, sourceGroup: "mined", context: "v1", notRegistered: [], scopedOut: [], offered: [] },
  });

  it("an erased case is absent from the run: in neither id list, counted per reason beside them", () => {
    expect(
      populationIds({
        perCase: [ts("s-1")],
        reachability: {
          casesExcluded: 4,
          excludedCases: [ts("s-2", true), erasedRow("m-1"), erasedRow("m-2"), erasedRow("m-3", "zz_other")],
          slotsOffered: 0,
          slotsNotRegistered: 0,
          slotsScopedOut: 0,
        },
      }),
    ).toEqual({
      probedIds: ["s-1"],
      excludedIds: ["s-2"],
      scopePromptIds: [],
      leftOut: { total: 3, byReason: { erased: 2, zz_other: 1 } },
    });
  });

  it("an erased case the baseline probed never makes a drift refusal (it counts as gone), before or after the spend", async () => {
    const defs = popDefs(["s-1", "m-1"]);
    const baseline = populationLists(defs, ["s-1", "m-1"], [], []);
    const run = async () => {
      const r = await free(["s-1"], [])();
      return { ...r, reachability: { ...r.reachability, casesExcluded: 1, excludedCases: [erasedRow("m-1")] } };
    };
    expect(await preSpendPopulationRefusal(baseline, run, defs)).toBeNull();
    const { probedIds, excludedIds } = populationIds(await run());
    expect(populationDrift(baseline, probedIds, excludedIds, defs)).toEqual({
      newlyExcluded: [],
      changedNowExcluded: 0,
      newlyProbed: 0,
      newSinceBaseline: 0,
      goneSinceBaseline: 1,
      error: null,
    });
    // the same case excluded for another reason (nothing checkable offered) IS drift
    expect(await preSpendPopulationRefusal(baseline, free(["s-1"], ["m-1"]), defs)).toMatch(/now excluded: m-1\)$/);
  });

  it("refuses before spend when a baseline-probed case is now excluded", async () => {
    const defs = popDefs(["s-1", "s-2"]);
    const baseline = populationLists(defs, ["s-1", "s-2"], [], []);
    expect(
      await preSpendPopulationRefusal(baseline, free(["s-1"], ["s-2"]), defs),
    ).toMatch(/now excluded: s-2\)$/);
  });

  it("allows an unchanged or grown population", async () => {
    const defs = popDefs(["s-1", "s-3", "s-9"]);
    const baseline = populationLists(defs, ["s-1"], ["s-3"], []);
    expect(
      await preSpendPopulationRefusal(baseline, free(["s-1", "s-9"], ["s-3"]), defs),
    ).toBeNull();
  });
});

describe("probeContextLines (scoring v5)", () => {
  const row = (caseId: string, details: Record<string, unknown>, excluded = false): CaseScore => ({
    caseId,
    category: "tool_selection",
    score: excluded ? 0 : 1,
    weight: 1,
    ...(excluded ? { excluded: true } : {}),
    details: { context: "v1", ...details },
  });
  const probedDetails = (turns: number, chars: number, offered: number, minimal: number) => ({
    historyTurns: turns,
    systemChars: chars,
    toolsOffered: offered,
    toolsDeferred: minimal,
  });
  const result = (perCase: CaseScore[], excludedCases: CaseScore[]) => ({
    perCase,
    reachability: { casesExcluded: excludedCases.length, excludedCases, slotsOffered: 0, slotsNotRegistered: 0, slotsScopedOut: 0 },
  });
  const sample = () =>
    result(
      [
        row("task-zz-1", { contextFrom: "request", ...probedDetails(4, 1000, 12, 3), toolsNotRegistered: 1 }),
        row("task-zz-2", { contextFrom: "request", ...probedDetails(2, 900, 10, 2) }),
        row("t-zz-seed", { contextFrom: "message", ...probedDetails(0, 500, 8, 1) }),
        row("m-zz-1", { contextFrom: "message", noRequestContext: "source_gone", ...probedDetails(0, 400, 7, 0) }),
        row("m-zz-2", { contextFrom: "message", noRequestContext: "no_source", ...probedDetails(1, 300, 6, 0) }),
        row("m-zz-3", { contextFrom: "message", noRequestContext: "ambiguous", ...probedDetails(0, 200, 5, 0) }),
        row("m-zz-4", { contextFrom: "message", noRequestContext: "no_tools", ...probedDetails(0, 100, 4, 0) }),
        row("m-zz-5", { contextFrom: "message", noRequestContext: "zz_unknown", ...probedDetails(0, 50, 3, 0) }),
        // not a tool_selection row, and a row without context: not counted
        { caseId: "sc-zz", category: "scope_accuracy", score: 1, details: {} },
        { caseId: "t-zz-bare", category: "tool_selection", score: 1, details: { historyTurns: 99 } },
      ],
      [
        row("task-zz-3", { contextFrom: "request", notRegistered: [], scopedOut: ["zz_tool"] }, true),
        row("t-zz-cut", { contextFrom: "message", notRegistered: ["zz_other"], scopedOut: [] }, true),
        row("m-zz-6", { notReproducible: "erased", sourceGroup: "mined", notRegistered: [], scopedOut: [], offered: [] }, true),
        row("flywheel-auto-zz", { notReproducible: "erased", sourceGroup: "flywheel", notRegistered: [], scopedOut: [], offered: [] }, true),
      ],
    );

  it("counts request / message per reason / erased and sums the probed rows' numbers", () => {
    expect(probeContextLines(sample())).toEqual([
      "  probe context: request's context 3 case(s) (1 of them excluded)   message only 7 case(s) (1 of them excluded; seed 2, source gone 1, no source 1, ambiguous 1, no tools 1, other 1)   left out as erased 2",
      "  probed with context: history turns 7   system chars 3450   tools offered 55   tools sent minimal 6",
    ]);
  });

  it("scopedOutSlots splits the scoped-out slots: request-path cuts are 'not in the request's tool list'; the two add up", () => {
    const cuts = (n: number) => Array.from({ length: n }, (_, i) => `zz_cut_${i}`);
    const r = result(
      [
        row("task-zz-1", { contextFrom: "request", scopedOut: cuts(2) }),
        row("t-zz-1", { contextFrom: "message", scopedOut: cuts(1) }),
        row("t-zz-2", { scopedOut: cuts(4) }),
        // another category's field is not a slot
        { caseId: "sc-zz", category: "scope_accuracy", score: 1, details: { scopedOut: cuts(9), contextFrom: "request" } },
      ],
      [
        row("task-zz-2", { contextFrom: "request", scopedOut: cuts(3) }, true),
        row("t-zz-3", { contextFrom: "message", scopedOut: cuts(5) }, true),
        row("m-zz-9", { notReproducible: "erased", scopedOut: [] }, true),
      ],
    );
    expect(scopedOutSlots(r)).toEqual({ scopedOut: 10, notInRequestList: 5 });
    expect(scopedOutSlots(result([], []))).toEqual({ scopedOut: 0, notInRequestList: 0 });
  });

  it("a run whose rows carry no context says so in one line", () => {
    expect(probeContextLines(result([{ caseId: "t-zz", category: "tool_selection", score: 1, details: {} }], []))).toEqual([
      "  probe context: none (no tool_selection row carried a context)",
    ]);
    expect(probeContextLines(result([], []))).toEqual(["  probe context: none (no tool_selection row carried a context)"]);
  });

  it("canary: no case id and no text of a row reaches the lines, whatever details carries", () => {
    const s = sample();
    const canary = "zzCANARYzz";
    const withText = (c: CaseScore): CaseScore => ({
      ...c,
      details: { ...c.details, message: canary, sourceTaskId: canary, tools: [canary], error: canary },
    });
    const out = probeContextLines({
      perCase: s.perCase.map(withText),
      reachability: { ...s.reachability, excludedCases: s.reachability.excludedCases.map(withText) },
    }).join("\n");
    expect(out).toBe(probeContextLines(s).join("\n"));
    expect(out).not.toContain(canary);
    for (const c of [...s.perCase, ...s.reachability.excludedCases]) expect(out).not.toContain(c.caseId);
    expect(out).not.toMatch(/zz/);
  });
});

describe("--probe-rounds (scoring v3)", () => {
  it("parses as a value flag; a valueless spelling is refused", () => {
    const ok = parseEvalGateArgs(["--run", "--probe-rounds=2"]);
    expect(ok.ok && ok.args.probeRounds).toBe("2");
    expect(parseEvalGateArgs(["--probe-rounds"])).toEqual({
      ok: false,
      error: "--probe-rounds needs a value: --probe-rounds=<value>",
    });
  });

  it("absent = default 3, not an experiment; other 1-5 = experiment; else refused", () => {
    expect(DEFAULT_PROBE_ROUNDS).toBe(3);
    expect(parseProbeRounds(undefined)).toEqual({ ok: true, rounds: 3, experiment: false });
    expect(parseProbeRounds("3")).toEqual({ ok: true, rounds: 3, experiment: false });
    expect(parseProbeRounds("1")).toEqual({ ok: true, rounds: 1, experiment: true });
    expect(parseProbeRounds("5")).toEqual({ ok: true, rounds: 5, experiment: true });
    for (const bad of ["0", "6", "2.5", "x", "03", "-1"]) {
      expect(parseProbeRounds(bad).ok).toBe(false);
    }
  });

  it("an experiment needs no baseline (no compare), so preSpendRefusal passes it", () => {
    expect(
      preSpendRefusal({
        run: true,
        updateBaseline: false,
        experiment: true,
        baseline: null,
        baselinePath: "/x",
      }),
    ).toBeNull();
  });
});

describe("toolSelectionBreakdown (counts only)", () => {
  const row = (
    group: string | undefined,
    score: number,
    hitRound: number | null,
    calledByRound: string[][],
    weight = 1,
    extra: Record<string, unknown> = {},
  ): CaseScore => ({
    caseId: `c-${Math.random()}`,
    category: "tool_selection",
    score,
    weight,
    details: { ...(group && { sourceGroup: group }), hitRound, calledByRound, ...extra },
  });
  const none = {
    hitRound1: 0,
    hitRound2Plus: 0,
    forbiddenOnlyPass: 0,
    violation: 0,
    calledOther: 0,
    calledNothing: 0,
    errored: 0,
  };

  it("groups by source x outcome with a weighted subscore per group", () => {
    const rows: CaseScore[] = [
      row("seed", 1, 1, [["t_a"], [], []]),
      row("seed", 1, 2, [["t_b"], ["t_a"], []]),
      row(undefined, 0, null, [["t_b"], [], []]),
      row("seed", 0, null, [[], [], []], 2),
      row("mined", 1, 3, [["t_b"], ["t_c"], ["t_a"]]),
      row("flywheel", 0, null, [], 1),
      // An expected tool hit in round 1 plus a forbidden call: violation, not a hit.
      row("flywheel", 0, 1, [["t_a", "t_x"]], 1, { violations: ["t_x"] }),
      row("flywheel", 1, null, [[]], 1, { scoring: "forbidden_only", violations: [] }),
      {
        caseId: "err",
        category: "tool_selection",
        score: 0,
        weight: 1,
        details: { error: "Error: synthetic outage", sourceGroup: "flywheel" },
      },
      { caseId: "scope", category: "scope_accuracy", score: 1, weight: 1, details: {} },
    ];
    const out = toolSelectionBreakdown(rows);
    expect(out.map((b) => b.group)).toEqual(["seed", "mined", "flywheel"]);
    expect(out[0]).toEqual({
      group: "seed",
      cases: 4,
      outcomes: { ...none, hitRound1: 1, hitRound2Plus: 1, calledOther: 1, calledNothing: 1 },
      subscore: (2 / 5) * 100,
    });
    expect(out[1].outcomes).toEqual({ ...none, hitRound2Plus: 1 });
    expect(out[1].subscore).toBe(100);
    expect(out[2].outcomes).toEqual({
      ...none,
      violation: 1,
      forbiddenOnlyPass: 1,
      calledNothing: 1,
      errored: 1,
    });
    expect(out[2].subscore).toBe(25);
    // Buckets partition the probed cases and agree with the score.
    for (const b of out) {
      const o = b.outcomes;
      expect(Object.values(o).reduce((x, y) => x + y, 0)).toBe(b.cases);
    }
    const o = out[2].outcomes;
    expect(((o.hitRound1 + o.hitRound2Plus + o.forbiddenOnlyPass) / out[2].cases) * 100).toBe(
      out[2].subscore,
    );
  });

  it("omits empty groups", () => {
    expect(toolSelectionBreakdown([])).toEqual([]);
  });
});

describe("--prompt-epsilon + gateDecision (queue 3j R1 W1/W3)", () => {
  it("--prompt-epsilon parses as a value flag; absent = SCOPE_PROMPT_EPSILON 10; bad values are errors", () => {
    expect(SCOPE_PROMPT_EPSILON).toBe(10);
    const a = parseEvalGateArgs(["--run", "--prompt-epsilon=5"]);
    expect(a.ok && a.args.promptEpsilon).toBe("5");
    expect(parseEvalGateArgs(["--prompt-epsilon"]).ok).toBe(false);
    expect(parsePromptEpsilon(undefined)).toEqual({ ok: true, epsilon: 10 });
    expect(parsePromptEpsilon("2.5")).toEqual({ ok: true, epsilon: 2.5 });
    expect(parsePromptEpsilon("0")).toEqual({ ok: true, epsilon: 0 });
    for (const bad of ["-1", "abc", "Infinity", " "]) {
      expect(parsePromptEpsilon(bad).ok).toBe(false);
    }
  });

  it("--epsilon parses strictly (R2 Rec 1): absent = undefined (resolveEpsilon decides); bad values are errors, never a silent fallback", () => {
    expect(parseEpsilonFlag(undefined)).toEqual({ ok: true, epsilon: undefined });
    expect(parseEpsilonFlag("1.5")).toEqual({ ok: true, epsilon: 1.5 });
    expect(parseEpsilonFlag("0")).toEqual({ ok: true, epsilon: 0 });
    for (const bad of ["-1", "abc", "Infinity", "NaN", " ", ""]) {
      const r = parseEpsilonFlag(bad);
      expect(r.ok).toBe(false);
      expect(!r.ok && r.error).toContain("--epsilon takes a number >= 0");
    }
  });

  /** A shared comparison whose incumbent scored 85 (scope_prompt 90) on the shared cases; null = no scope_prompt row. */
  const sharedWith = (
    overall = 85,
    scopePrompt: number | null = 90,
    incumbentPrompt: number | null = 90,
  ): SharedComparison => {
    const zero = { tool_selection: 0, scope_prompt: 0, scope_accuracy: 0, classification: 0 };
    return {
      active: { ...zero, tool_selection: 10 },
      shared: { ...zero, tool_selection: 10 },
      newCases: zero,
      changed: zero,
      newToolSelection: { hits: 0, bySource: { seed: 0, mined: 0, flywheel: 0 } },
      weightChanged: 0,
      gone: 0,
      goneToolSelection: 0,
      incumbent: {
        compositeScore: 85,
        subscores: { toolSelection: 70, scopeAccuracy: 100, classification: 100, ...(incumbentPrompt !== null && { scopePrompt: incumbentPrompt }) },
      },
      candidate: {
        compositeScore: overall,
        subscores: { toolSelection: 70, scopeAccuracy: 100, classification: 100, ...(scopePrompt !== null && { scopePrompt }) },
      },
      flips: [],
      improved: 0,
      notReproduced: { total: 0, bySource: { seed: 0, mined: 0, flywheel: 0 }, hitNow: 0 },
      scoredToolWeight: 10,
    };
  };
  const input = (o: Partial<GateDecisionInput> = {}): GateDecisionInput => ({
    updateBaseline: false,
    captureRefusal: null,
    erroredRefusal: null,
    promptRefusal: null,
    driftError: null,
    floorRefusal: null,
    shared: sharedWith(),
    epsilon: 2,
    promptEpsilon: SCOPE_PROMPT_EPSILON,
    ...o,
  });

  it("capture: refuses on a tool_selection capture refusal or a scope_prompt refusal, else captures", () => {
    expect(gateDecision(input({ updateBaseline: true, shared: null }))).toEqual({ action: "capture", reasons: [] });
    expect(gateDecision(input({ updateBaseline: true, captureRefusal: "refusing to capture: x" }))).toEqual({
      action: "refuse",
      reasons: ["refusing to capture: x"],
    });
    expect(gateDecision(input({ updateBaseline: true, promptRefusal: "1 scope_prompt classifier call(s) errored" }))).toEqual({
      action: "refuse",
      reasons: ["1 scope_prompt classifier call(s) errored"],
    });
    // compare-only inputs never block a capture
    expect(gateDecision(input({ updateBaseline: true, erroredRefusal: "e", driftError: "d", floorRefusal: "f" })).action).toBe("capture");
  });

  it("compare: refuses on no per-case baseline, an errored probe, a scope_prompt refusal, drift or too few shared cases", () => {
    expect(gateDecision(input({ shared: null }))).toEqual({
      action: "refuse",
      reasons: [`baseline has no per-case references; capture them: ${CAPTURE_COMMAND}`],
    });
    expect(gateDecision(input({ erroredRefusal: "2 tool_selection probe(s) errored" })).reasons).toEqual([
      "2 tool_selection probe(s) errored",
    ]);
    const p = gateDecision(input({ promptRefusal: "scope_prompt replayed 0 of 43" }));
    expect([p.action, p.reasons]).toEqual(["refuse", ["scope_prompt replayed 0 of 43"]]);
    expect(gateDecision(input({ driftError: "scoping/registry changed" })).action).toBe("refuse");
    expect(gateDecision(input({ floorRefusal: "too little" }))).toEqual({ action: "refuse", reasons: ["too little"] });
    // a refusal wins over a composite that would PASS
    expect(gateDecision(input({ promptRefusal: "x", shared: sharedWith(99, 100) })).action).toBe("refuse");
  });

  it("compare: no shared scope_prompt row on either side = composite only, no floor", () => {
    const r = gateDecision(input({ shared: sharedWith(85, null, null) }));
    expect([r.action, r.prompt]).toEqual(["pass", undefined]);
  });

  it("compare: the composite rule (incumbent - epsilon, inclusive)", () => {
    const pass = gateDecision(input({ shared: sharedWith(83) }));
    expect([pass.action, pass.composite!.threshold]).toEqual(["pass", 83]);
    const fail = gateDecision(input({ shared: sharedWith(82.99) }));
    expect(fail.action).toBe("fail");
    expect(fail.reasons).toEqual(["composite 82.99 < threshold 83.00 (incumbent 85.00 - epsilon 2)"]);
  });

  it("compare: the scope_prompt floor FAILS a run the composite epsilon would PASS (W1)", () => {
    // composite unchanged, prompt subscore -13: hidden by the 2-point composite epsilon
    const r = gateDecision(input({ shared: sharedWith(85, 77) }));
    expect(r.action).toBe("fail");
    expect(r.prompt).toEqual({ incumbent: 90, candidate: 77, delta: -13, epsilon: 10, floor: 80, regressed: true });
    expect(r.reasons).toEqual(["scope_prompt 77.00 < floor 80.00 (incumbent 90.00 - prompt epsilon 10)"]);
    // inclusive boundary
    expect(gateDecision(input({ shared: sharedWith(85, 80) })).action).toBe("pass");
    // the explicit override moves the floor
    expect(gateDecision(input({ shared: sharedWith(85, 77), promptEpsilon: 15 })).action).toBe("pass");
    // a bad epsilon never widens the floor
    expect(gateDecision(input({ shared: sharedWith(85, 77), promptEpsilon: Number.NaN })).action).toBe("fail");
    // both rules failing: both reasons
    expect(gateDecision(input({ shared: sharedWith(80, 70) })).reasons).toHaveLength(2);
  });

  it("compare: an unchanged run PASSes and reports the prompt delta", () => {
    const r = gateDecision(input());
    expect(r.action).toBe("pass");
    expect(r.reasons).toEqual([]);
    expect(r.prompt!.delta).toBe(0);
    expect(r.composite!.verdict).toBe("PASS");
  });
});

describe("per-case references (GATE2 2026-12-14)", () => {
  type Cat = TestCase["category"];
  const D = (
    case_id: string,
    category: Cat,
    sourceGroup: CaseSourceGroup = "seed",
    tools: string[] = [`${case_id}_tool`],
  ) => ({
    case_id,
    category,
    input: { message: `message of ${case_id}` },
    expected:
      category === "tool_selection"
        ? { tools }
        : category === "scope_accuracy"
          ? { scope_groups: ["g"] }
          : { agent_type: "fast" },
    sourceGroup,
  });
  const row = (
    caseId: string,
    category: CaseScore["category"],
    score: number,
    weight = 1,
    details: Record<string, unknown> = {},
  ): CaseScore => ({ caseId, category, score, weight, details });
  const hit = (id: string, w = 1) =>
    row(id, "tool_selection", 1, w, { hitRound: 1, calledByRound: [[`${id}_tool`]] });
  const miss = (id: string, w = 1, details: Record<string, unknown> = { calledByRound: [["other_tool"]] }) =>
    row(id, "tool_selection", 0, w, { hitRound: null, ...details });
  const common = (): CaseScore[] => [
    row("sc-1", "scope_accuracy", 1),
    row("sc-2", "scope_accuracy", 0.5),
    // same case ids, another category and other scores: keyed apart
    row("sc-1", "scope_prompt", 0.5),
    row("sc-2", "scope_prompt", 1),
    row("cl-1", "classification", 1),
  ];
  const otherDefs = [D("sc-1", "scope_accuracy"), D("sc-2", "scope_accuracy"), D("cl-1", "classification")];
  const seedDefs = ["t1", "t2", "t3", "t4"].map((id) => D(id, "tool_selection"));
  const defsA = caseDefinitions([...seedDefs, D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY);
  const defsB = caseDefinitions([...seedDefs, D("flywheel-auto-9", "tool_selection", "flywheel"), ...otherDefs], KEY);
  /** The referencing run: one easy mined case (weight 0.8) hit. */
  const runA = (): CaseScore[] => [hit("t1"), hit("t2"), miss("t3"), hit("t4"), hit("m-easy", 0.8), ...common()];
  /** Today, the swap: the easy mined case retired, a hard flywheel case (miss, weight 1.0) pinned. */
  const runB = (): CaseScore[] => [hit("t1"), hit("t2"), miss("t3"), hit("t4"), miss("flywheel-auto-9"), ...common()];
  const probed = (rows: CaseScore[]) =>
    rows.filter((r) => r.category === "tool_selection").map((r) => r.caseId);
  const write = (o: Partial<BaselineWriteInput> = {}) =>
    nextBaseline({
      prior: {},
      mode: "append",
      perCase: runA(),
      defs: defsA,
      probedIds: probed(runA()),
      excludedIds: [],
      scopePromptIds: ["sc-1", "sc-2"],
      keyId: KEY_ID,
      capturedAt: "2026-12-14T10:00:00.000Z",
      model: "INFERENCE_PRIMARY_PROVIDER=claude-sdk",
      classifierPromptSha256: "abc",
      classifierJevEnabled: false,
      // unless a test passes its own record: every hit of the run is a second consecutive hit
      streaks: twoHitStreaks(o.perCase ?? runA(), o.defs ?? defsA, o.keyId ?? KEY_ID),
      ...o,
    });
  const refA = (): EvalBaseline => write().baseline;
  /** The baseline's id digest of a mined / flywheel case (keyed with KEY). */
  const kid = (id: string) => keyedCaseIdDigest(KEY, id);
  const decide = (cmp: SharedComparison, o: Partial<GateDecisionInput> = {}) =>
    gateDecision({
      updateBaseline: false,
      captureRefusal: null,
      erroredRefusal: null,
      promptRefusal: null,
      driftError: null,
      floorRefusal: sharedFloorRefusal(cmp),
      shared: cmp,
      epsilon: 2,
      promptEpsilon: SCOPE_PROMPT_EPSILON,
      ...o,
    });
  /** {@link sharedFloorRefusal}'s last clause: the cause (changed / absent tool_selection references) and the capture remedy. */
  const floorCause = (changed: number, absent: number) =>
    `not usable of the baseline's tool_selection references: ${changed} because their definition changed (an aged-out request changes it), ${absent} because their case is absent from this run (erased, retired, deleted or excluded); neither is a regression or drift; a capture run adds references for the changed and new cases (a tool_selection one is scored only once its case hit in two consecutive recorded runs, so this can take two capture runs): ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`;
  /** {@link sharedFloorRefusal}'s scored-weight reason, then the cause clause (`absent` = tool_selection references with no row today). */
  const weightFloorReason = (weight: string, notReproduced: number, absent = 0) =>
    `too few reproducible tool_selection references (scored tool_selection weight ${weight}, need >= 30.0; ${notReproduced} not reproduced, not scored)${notReproduced > 0 ? `; ${SECOND_HIT_REMEDY}; then run the compare again` : ""}; ${floorCause(0, absent)}`;
  const allRefs = (r: CaseReferences) =>
    Object.fromEntries(Object.entries(r).flatMap(([cat, m]) => Object.entries(m ?? {}).map(([d, v]) => [`${cat}:${d}`, v])));

  it("MUST-HAVE: a swap (easy referenced case retired, new hard flywheel miss of weight 1.0) gives shared delta exactly 0 and PASS; the PASS adds one reference and changes no other", () => {
    const base = refA();
    // The aggregate rule would have failed this run: the full population sank.
    const sank =
      computeCompositeScore(runA()).compositeScore - computeCompositeScore(runB()).compositeScore;
    expect(sank).toBeGreaterThan(2);

    const cmp = compareShared(base.references!, runB(), defsB);
    expect(cmp.candidate.compositeScore - cmp.incumbent.compositeScore).toBe(0);
    // t3 (reference 0) is not reproduced: the scored tool_selection rows are t1, t2, t4
    expect(cmp.incumbent.compositeScore).toBeCloseTo(92.5, 10);
    expect([cmp.active.tool_selection, cmp.shared.tool_selection, cmp.newCases.tool_selection, cmp.gone, cmp.goneToolSelection]).toEqual([5, 3, 1, 1, 1]);
    expect(cmp.notReproduced).toEqual({ total: 1, bySource: { seed: 1, mined: 0, flywheel: 0 }, hitNow: 0 });
    expect(cmp.scoredToolWeight).toBe(3);
    expect(cmp.newToolSelection).toEqual({ hits: 0, bySource: { seed: 0, mined: 0, flywheel: 1 } });
    expect(cmp.flips).toEqual([]);
    // this fixture's scored tool_selection weight (3) is below MIN_SCORED_TOOL_WEIGHT: the
    // weight floor is its only objection, so the verdict is taken with the floor set aside
    expect(sharedFloorRefusal(cmp)).toBe(weightFloorReason("3.00", 1, 1));
    const d = decide(cmp, { floorRefusal: null });
    expect(d.action).toBe("pass");
    expect(d.composite!.delta).toBe(0);

    const next = (prior: Partial<EvalBaseline>) =>
      write({ prior, perCase: runB(), defs: defsB, probedIds: probed(runB()), capturedAt: "2026-12-15T09:00:00.000Z" });
    const w = next(base);
    expect([w.added, w.rereferenced, w.kept, w.discarded]).toEqual([1, 0, 9, 0]);
    // the PASS adopts exactly this write, merged onto a fresh read of the file
    expect(
      adoptionOnPass({ action: d.action, epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: KEY_ID, readFresh: () => base, next }),
    ).toEqual({
      write: w.baseline,
      line: "[eval-gate] baseline gained 1 reference(s) from this PASS; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
    });
    const before = allRefs(base.references!);
    const after = allRefs(w.baseline.references!);
    expect(Object.keys(after)).toHaveLength(Object.keys(before).length + 1);
    for (const [k, v] of Object.entries(before)) expect(after[k]).toEqual(v);
    expect(w.baseline.references!.tool_selection![kid("flywheel-auto-9")]).toEqual({
      score: 0,
      weight: 1,
      source: "flywheel",
      def: keyedDefinitionDigest(KEY, D("flywheel-auto-9", "tool_selection", "flywheel"), MESSAGE_WORD),
      at: "2026-12-15",
    });
    // the retired case keeps its reference (not compared while inactive)
    expect(after[`tool_selection:${kid("m-easy")}`]).toEqual(before[`tool_selection:${kid("m-easy")}`]);
    expect(baselineWriteLine(w, "pass")).toBe(
      "[eval-gate] baseline gained 1 reference(s) from this PASS; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
    );
  });

  it("sample PASS lines (the swap run)", () => {
    const cmp = compareShared(refA().references!, runB(), defsB);
    expect([...sharedComparisonLines(cmp), ...verdictLines(decide(cmp, { floorRefusal: null }))]).toEqual([
      "  per-case reference: tool_selection shared 3 of 5 probed (definition changed 0, weight changed 0, referenced but not active today 1)",
      "  not reproduced (reference = miss, not scored): 1 (flywheel 0, mined 0, seed 1); hit this run: 0",
      "  shared: scope_prompt 2 of 2 · scope_accuracy 2 of 2 · classification 1 of 1",
      "  new since the reference (scored, not judged): tool_selection 1 (hit 0 of 1; flywheel 1, mined 0, seed 0) · scope_prompt 0 · scope_accuracy 0 · classification 0",
      "  flips reference-hit -> candidate-miss: 0 (tool_selection 0, scope_prompt 0, scope_accuracy 0, classification 0); miss -> hit: 0",
      "\n  shared-population incumbent 92.50  candidate 92.50  delta +0.00",
      "  composite on 8 scored shared cases (1 not reproduced, not scored)",
      "  threshold 90.50 (incumbent - epsilon 2)",
      "  scope_prompt incumbent 75.00  candidate 75.00  delta +0.00  floor 65.00 (incumbent - prompt epsilon 10)",
      "\nVERDICT: PASS — no regression beyond tolerance on the shared cases.",
    ]);
  });

  it("sample FAIL lines: flips listed by part, then source, then id, with the candidate's outcome and the noise caveat", () => {
    const runC = runB().map((r) =>
      r.caseId === "t1" && r.category === "tool_selection"
        ? miss("t1", 1, { calledByRound: [] })
        : r.caseId === "t2" && r.category === "tool_selection"
          ? miss("t2", 1, { calledByRound: [["t2_tool", "bad_tool"]], violations: ["bad_tool"] })
          : r.caseId === "sc-2" && r.category === "scope_prompt"
            ? row("sc-2", "scope_prompt", 0)
            : r,
    );
    const cmp = compareShared(refA().references!, runC, defsB);
    expect(sharedFloorRefusal(cmp)).toBe(weightFloorReason("3.00", 1, 1));
    const d = decide(cmp, { floorRefusal: null });
    expect(d.action).toBe("fail");
    // a FAIL writes nothing and prints nothing about the baseline (the file is never even read)
    const never = () => {
      throw new Error("must not be called on a FAIL");
    };
    expect(
      adoptionOnPass({ action: d.action, epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: KEY_ID, readFresh: never, next: never }),
    ).toBeNull();
    expect([...sharedComparisonLines(cmp).slice(4), ...verdictLines(d)]).toEqual([
      "  flips reference-hit -> candidate-miss: 3 (tool_selection 2, scope_prompt 1, scope_accuracy 0, classification 0); miss -> hit: 0",
      "    t1  tool_selection  seed  reference 1.00 -> now 0.00  called-nothing",
      "    t2  tool_selection  seed  reference 1.00 -> now 0.00  violation",
      "    sc-2  scope_prompt  seed  reference 1.00 -> now 0.00",
      "  (a single flip can be run-to-run noise; the verdict is the shared-population delta)",
      "\n  shared-population incumbent 92.50  candidate 51.67  delta -40.83",
      "  composite on 8 scored shared cases (1 not reproduced, not scored)",
      "  threshold 90.50 (incumbent - epsilon 2)",
      "  scope_prompt incumbent 75.00  candidate 25.00  delta -50.00  floor 65.00 (incumbent - prompt epsilon 10)",
      "\nVERDICT: FAIL — composite 51.67 < threshold 90.50 (incumbent 92.50 - epsilon 2); scope_prompt 25.00 < floor 65.00 (incumbent 75.00 - prompt epsilon 10). Do NOT ship this change.",
    ]);
  });

  it("sample exit 2: too few shared cases is refused before the verdict, naming the capture command", () => {
    const onlyT1: CaseReferences = { tool_selection: { [caseIdDigest("t1")]: refA().references!.tool_selection![caseIdDigest("t1")] } };
    const cmp = compareShared(onlyT1, runB(), defsB);
    const reason =
      "the per-case references cover too little of today's population (tool_selection shared 1 of 5 probed (need >= 50%); scope_prompt has no shared case (2 scored today); scope_accuracy has no shared case (2 scored today); classification has no shared case (1 scored today)); too few reproducible tool_selection references (scored tool_selection weight 1.00, need >= 30.0; 0 not reproduced, not scored); not usable of the baseline's tool_selection references: 0 because their definition changed (an aged-out request changes it), 0 because their case is absent from this run (erased, retired, deleted or excluded); neither is a regression or drift; a capture run adds references for the changed and new cases (a tool_selection one is scored only once its case hit in two consecutive recorded runs, so this can take two capture runs): npm run eval:gate -- --run --update-baseline (run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first)";
    expect(sharedFloorRefusal(cmp)).toBe(reason);
    // the capture command is named once in the whole refusal
    expect(sharedFloorRefusal(cmp)!.split(CAPTURE_COMMAND)).toHaveLength(2);
    expect(decide(cmp)).toEqual({ action: "refuse", reasons: [reason] });
  });

  it("the floor: every part with rows today needs a shared row; tool_selection needs >= 50 % of today's probed (exactly half passes)", () => {
    const refs = refA().references!;
    // classification case redefined: no shared classification row
    const defsCl = caseDefinitions([...seedDefs, D("flywheel-auto-9", "tool_selection", "flywheel"), D("sc-1", "scope_accuracy"), D("sc-2", "scope_accuracy"), { ...D("cl-1", "classification"), expected: { agent_type: "heavy" } }], KEY);
    expect(sharedFloorRefusal(compareShared(refs, runB(), defsCl))).toBe(
      `the per-case references cover too little of today's population (classification has no shared case (1 scored today)); ${weightFloorReason("3.00", 1, 1)}`,
    );
    // 2 of 4 probed shared = exactly half: allowed (only the scored-weight floor of this small fixture remains); 1 of 4: refused
    const two: CaseReferences = { ...refs, tool_selection: { [caseIdDigest("t1")]: refs.tool_selection![caseIdDigest("t1")], [caseIdDigest("t2")]: refs.tool_selection![caseIdDigest("t2")] } };
    const runFour = runB().filter((r) => r.caseId !== "flywheel-auto-9");
    expect(sharedFloorRefusal(compareShared(two, runFour, defsB))).toBe(weightFloorReason("2.00", 0));
    const one: CaseReferences = { ...refs, tool_selection: { [caseIdDigest("t1")]: refs.tool_selection![caseIdDigest("t1")] } };
    expect(sharedFloorRefusal(compareShared(one, runFour, defsB))).toMatch(/tool_selection shared 1 of 4 probed/);
    // a part with no rows today on either side is no problem (scope_prompt absent: the free pass)
    const noPrompt = runB().filter((r) => r.category !== "scope_prompt");
    expect(sharedFloorRefusal(compareShared(refs, noPrompt, defsB))).toBe(weightFloorReason("3.00", 1, 1));
  });

  it("the free pre-spend check applies the floor with the case definitions", async () => {
    const base = { ...refA(), toolSelectionProbedIds: [], toolSelectionExcludedIds: [] };
    const free = (rows: CaseScore[]) => async () => ({
      perCase: rows,
      reachability: { casesExcluded: 0, excludedCases: [], slotsOffered: 0, slotsNotRegistered: 0, slotsScopedOut: 0 },
    });
    // the free pass makes no classifier call: no scope_prompt rows
    const freeRows = runB().filter((r) => r.category !== "scope_prompt");
    expect(await preSpendPopulationRefusal(base, free(freeRows), defsB)).toBe(weightFloorReason("3.00", 1, 1));
    // weight 10 on each tool_selection row: the scored t1, t2, t4 reach 30.0
    const heavyRows = freeRows.map((r) => (r.category === "tool_selection" ? { ...r, weight: 10 } : r));
    expect(await preSpendPopulationRefusal(base, free(heavyRows), defsB)).toBeNull();
    const onlyT1 = { ...base, references: { tool_selection: { [caseIdDigest("t1")]: base.references!.tool_selection![caseIdDigest("t1")] } } };
    expect(await preSpendPopulationRefusal(onlyT1, free(freeRows), defsB)).toMatch(/cover too little/);
  });

  it("F6: the free pre-spend check stands scope_prompt in for the paid replay — a baseline without shared scope_prompt references refuses BEFORE the spend", async () => {
    const base = { ...refA(), toolSelectionProbedIds: [], toolSelectionExcludedIds: [] };
    const free = (rows: CaseScore[]) => async () => ({
      perCase: rows,
      reachability: { casesExcluded: 0, excludedCases: [], slotsOffered: 0, slotsNotRegistered: 0, slotsScopedOut: 0 },
    });
    const freeRows = runB().filter((r) => r.category !== "scope_prompt");
    const noPromptRefs = { ...base, references: { ...base.references!, scope_prompt: undefined } };
    expect(await preSpendPopulationRefusal(noPromptRefs, free(freeRows), defsB)).toBe(
      `the per-case references cover too little of today's population (scope_prompt has no shared case (2 scored today)); ${weightFloorReason("3.00", 1, 1)}`,
    );
    // the stand-in rows are counted, never added to the free result
    expect(freeRows.some((r) => r.category === "scope_prompt")).toBe(false);
  });

  it("a new case is reported, never judged: a new hit cannot lift the verdict and a new miss cannot sink it", () => {
    const base = refA();
    const withNewHit = runB().map((r) => (r.caseId === "flywheel-auto-9" ? hit("flywheel-auto-9") : r));
    const a = compareShared(base.references!, runB(), defsB);
    const b = compareShared(base.references!, withNewHit, defsB);
    expect(b.candidate.compositeScore).toBe(a.candidate.compositeScore);
    expect(b.newToolSelection.hits).toBe(1);
  });

  it("a case whose definition changed is another case: left out of the shared set, counted, and re-referenced by a write", () => {
    const base = refA();
    const defsT2 = caseDefinitions([...seedDefs.filter((x) => x.case_id !== "t2"), D("t2", "tool_selection", "seed", ["another_tool"]), D("flywheel-auto-9", "tool_selection", "flywheel"), ...otherDefs], KEY);
    const runT2 =runB().map((r) => (r.caseId === "t2" ? miss("t2") : r));
    const cmp = compareShared(base.references!, runT2, defsT2);
    // t3 (reference 0) is not reproduced; t2 is changed; t1, t4 are scored
    expect([cmp.shared.tool_selection, cmp.changed.tool_selection, cmp.notReproduced.total]).toEqual([2, 1, 1]);
    expect(cmp.flips).toEqual([]);
    expect(cmp.candidate.compositeScore - cmp.incumbent.compositeScore).toBe(0);
    const w = write({ prior: base, perCase: runT2, defs: defsT2, probedIds: probed(runT2) });
    expect([w.added, w.rereferenced]).toEqual([1, 1]);
    expect(w.baseline.references!.tool_selection![caseIdDigest("t2")]).toMatchObject({
      score: 0,
      def: seedDefinitionDigest(D("t2", "tool_selection", "seed", ["another_tool"])),
    });
  });

  it("both sides use TODAY's weight: a weight change alone never moves the delta", () => {
    const base = refA();
    const runW = runA().map((r) => (r.caseId === "m-easy" ? { ...r, weight: 0.4 } : r));
    const cmp = compareShared(base.references!, runW, defsA);
    expect(cmp.weightChanged).toBe(1);
    expect(cmp.candidate.compositeScore - cmp.incumbent.compositeScore).toBe(0);
    // the reference keeps the weight it was taken with
    expect(base.references!.tool_selection![kid("m-easy")].weight).toBe(0.8);
  });

  it("scope_prompt and scope_accuracy rows of the same case are referenced apart", () => {
    const refs = refA().references!;
    expect(refs.scope_accuracy![caseIdDigest("sc-1")].score).toBe(1);
    expect(refs.scope_prompt![caseIdDigest("sc-1")].score).toBe(0.5);
    expect(refs.scope_prompt![caseIdDigest("sc-2")].score).toBe(1);
    const cmp = compareShared(refs, runA(), defsA);
    expect(cmp.flips).toEqual([]);
    expect([cmp.shared.scope_prompt, cmp.shared.scope_accuracy]).toEqual([2, 2]);
    expect(cmp.incumbent.subscores.scopePrompt).toBe(75);
  });

  it("append never touches an existing reference of an unchanged case, whatever this run scored (a first hit on a reference of 0 included); errored rows are never referenced", () => {
    const base = refA();
    const better = runA().map((r) => (r.caseId === "t3" ? hit("t3") : r));
    const perCase = [...better, miss("x-err", 1, { error: "TypeError" })];
    const defs = caseDefinitions([...seedDefs, D("m-easy", "tool_selection", "mined"), D("x-err", "tool_selection"), ...otherDefs], KEY);
    // t3's hit is its first in a row (one recorded run): its reference of 0 stays
    const firstHit = nextStreakRecord({ prev: emptyStreakRecord(KEY_ID, SCORING_VERSION), perCase, defs, keyId: KEY_ID, runAt: "2026-12-14T00:00:00.000Z" });
    const w = write({ prior: base, perCase, defs, streaks: firstHit });
    expect(w.baseline.references!.tool_selection![caseIdDigest("t3")].score).toBe(0);
    expect(w.baseline.references!.tool_selection![caseIdDigest("x-err")]).toBeUndefined();
    expect([w.added, w.rereferenced, w.kept]).toEqual([0, 0, 10]);
    // t3's reference is 0: its hit is shown as not reproduced, never counted as an improvement
    const cmp = compareShared(base.references!, better, defsA);
    expect([cmp.improved, cmp.notReproduced.hitNow]).toEqual([0, 1]);
    // a better score on a scored row is counted, not a flip
    const betterScope = runA().map((r) => (r.caseId === "sc-2" && r.category === "scope_accuracy" ? row("sc-2", "scope_accuracy", 1) : r));
    expect(compareShared(base.references!, betterScope, defsA).improved).toBe(1);
  });

  it("reset rebuilds every reference from the run and reports what it discarded; append onto a format-1 prior is a first full capture", () => {
    const base = refA();
    const better = runA().map((r) => (r.caseId === "t3" ? hit("t3") : r));
    const r = write({ prior: base, mode: "reset", perCase: better });
    expect(r.baseline.references!.tool_selection![caseIdDigest("t3")].score).toBe(1);
    expect([r.discarded, r.added]).toEqual([10, 10]);
    expect(baselineWriteLine(r, "reset")).toBe(
      "[eval-gate] RESET: 10 reference(s) discarded, 10 written; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
    );
    const first = write({ prior: { overall: 78.6, scoringVersion: 4, epsilon: 1.5, toolSelectionProbedIds: ["zz"] } });
    expect([first.added, first.kept]).toEqual([10, 0]);
    expect(first.baseline.epsilon).toBe(1.5);
    expect(first.baseline.overall).toBeUndefined();
    expect(first.baseline.toolSelectionProbedIds).not.toContain("zz");
    expect(baselineWriteLine(first, "append")).toBe(
      "[eval-gate] references: added 10, re-referenced 0 changed case(s), kept 0 unchanged; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
    );
    // G4 N1: a first capture says so after ONE prefix: what the file held, that its content was replaced in place, and where the old one is
    expect(baselineWriteLine(first, "append", true)).toBe(
      "[eval-gate] first per-case capture: src/tuning/eval-baseline.json held no per-case references (it was absent or an older aggregate-only file); its old content was replaced in place, not moved beside it (git history keeps it if it was committed). references: added 10, re-referenced 0 changed case(s), kept 0 unchanged; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
    );
  });

  it("G4 N2: a PASS line counts added references and re-referenced changed cases apart", () => {
    const w = (added: number, rereferenced: number) => ({ baseline: {}, added, rereferenced, kept: 0, discarded: 0, raisedFromMiss: 0, waitingForSecondHit: 0 });
    const tail = "; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)";
    expect(baselineWriteLine(w(2, 0), "pass")).toBe(
      `[eval-gate] baseline gained 2 reference(s) from this PASS${tail}`,
    );
    expect(baselineWriteLine(w(0, 3), "pass")).toBe(
      `[eval-gate] baseline re-referenced 3 changed case(s) from this PASS${tail}`,
    );
    expect(baselineWriteLine(w(1, 1), "pass")).toBe(
      `[eval-gate] baseline gained 1 reference(s), re-referenced 1 changed case(s) from this PASS${tail}`,
    );
  });

  it("the written baseline: format 2, scoring version, digests only, population merged on append", () => {
    const base = refA();
    expect(base.baselineFormat).toBe(BASELINE_FORMAT);
    expect(BASELINE_FORMAT).toBe(2);
    expect(isPerCaseBaseline(base)).toBe(true);
    expect(base.scoringVersion).toBe(SCORING_VERSION);
    expect(base.epsilon).toBe(DEFAULT_EPSILON);
    expect([base.capturedAt, base.model, base.classifierPromptSha256, base.classifierJevEnabled]).toEqual([
      "2026-12-14T10:00:00.000Z",
      "INFERENCE_PRIMARY_PROVIDER=claude-sdk",
      "abc",
      false,
    ]);
    expect(JSON.stringify(base)).not.toMatch(/m-easy|message of|t1_tool/);
    // today t3 is excluded: it leaves the probed list and joins the excluded one
    const w = write({ prior: base, perCase: runB().filter((r) => r.caseId !== "t3"), defs: defsB, probedIds: ["t1", "t2", "t4", "flywheel-auto-9"], excludedIds: ["t3"] });
    expect(w.baseline.toolSelectionExcludedIds).toEqual([caseIdDigest("t3")]);
    expect(w.baseline.toolSelectionProbedIds).toEqual(
      [...["t1", "t2", "t4"].map(caseIdDigest), kid("m-easy"), kid("flywheel-auto-9")].sort(),
    );
    expect(w.baseline.definitionKeyId).toBe(KEY_ID);
    expect(readBaseline(() => JSON.stringify(w.baseline))).toEqual(w.baseline);
  });

  it("readBaseline accepts format 2 without an overall", () => {
    const text = JSON.stringify({ baselineFormat: 2, references: {}, scoringVersion: 4 });
    expect(readBaseline(() => text)).toEqual({ baselineFormat: 2, references: {}, scoringVersion: 4 });
    expect(readBaseline(() => JSON.stringify({ baselineFormat: 2, references: [] }))).toBeInstanceOf(Error);
    // a written baseline reads back unchanged (every reference well-formed)
    const b = refA();
    expect(readBaseline(() => JSON.stringify(b))).toEqual(b);
  });

  it("F3: a malformed format-2 file is a TypeError, so compare and append refuse it naming --reset-baseline", () => {
    const good = { score: 1, weight: 1, source: "seed", def: "0123456789abcdef", at: "2026-12-14" };
    const file = (references: unknown) =>
      JSON.stringify({ ...goodBaseline(), references });
    const d1 = "00000000000000d1";
    const cases: Array<[unknown, string]> = [
      [[], "references is not an object"],
      [{ tool_select: {} }, 'unknown reference category "tool_select"'],
      [{ tool_selection: [] }, "references.tool_selection is not an object"],
      [{ tool_selection: { [d1]: null } }, `tool_selection reference ${d1} is not an object`],
      [{ tool_selection: { [d1]: { ...good, score: undefined } } }, `tool_selection reference ${d1}: score is not a number in [0, 1]`],
      [{ tool_selection: { [d1]: { ...good, score: "1" } } }, `tool_selection reference ${d1}: score is not a number in [0, 1]`],
      [{ tool_selection: { [d1]: { ...good, score: 1.5 } } }, `tool_selection reference ${d1}: score is not a number in [0, 1]`],
      [{ tool_selection: { [d1]: { ...good, score: -0.1 } } }, `tool_selection reference ${d1}: score is not a number in [0, 1]`],
      [{ classification: { [d1]: { ...good, weight: "1" } } }, `classification reference ${d1}: weight is not a finite number`],
      [{ classification: { [d1]: { ...good, weight: undefined } } }, `classification reference ${d1}: weight is not a finite number`],
      [{ scope_prompt: { [d1]: { ...good, def: undefined } } }, `scope_prompt reference ${d1}: def is not 16 lowercase hex characters`],
      [{ scope_prompt: { [d1]: { ...good, def: "0123456789ABCDEF" } } }, `scope_prompt reference ${d1}: def is not 16 lowercase hex characters`],
      [{ scope_prompt: { [d1]: { ...good, def: "0123456789abcde" } } }, `scope_prompt reference ${d1}: def is not 16 lowercase hex characters`],
      [{ scope_accuracy: { [d1]: { ...good, source: "manual" } } }, `scope_accuracy reference ${d1}: source is not seed, mined or flywheel`],
      [{ scope_accuracy: { [d1]: { ...good, at: 20261214 } } }, `scope_accuracy reference ${d1}: at is not a string`],
      // G4 N4: every key of a reference map is an id digest (16 lowercase hex)
      [{ tool_selection: { d1: good } }, 'tool_selection reference key "d1" is not 16 lowercase hex characters'],
      [{ tool_selection: { m_easy: good } }, 'tool_selection reference key "m_easy" is not 16 lowercase hex characters'],
      [{ classification: { "0123456789ABCDEF": good } }, 'classification reference key "0123456789ABCDEF" is not 16 lowercase hex characters'],
      [JSON.parse('{"scope_prompt":{"__proto__":{"score":1}}}'), 'scope_prompt reference key "__proto__" is not 16 lowercase hex characters'],
      [{ scope_accuracy: { constructor: good } }, 'scope_accuracy reference key "constructor" is not 16 lowercase hex characters'],
    ];
    for (const [refs, why] of cases) {
      expect(referencesShapeError(JSON.parse(JSON.stringify(refs)))).toBe(why);
      const r = readBaseline(() => file(refs));
      expect(r).toBeInstanceOf(TypeError);
      expect((r as Error).message).toBe(`per-case baseline malformed: ${why}`);
      // compare and append both refuse before any spend, naming --reset-baseline
      // and (G4 N8) the shape detail after the error name
      expect(preSpendRefusal({ run: true, updateBaseline: false, experiment: false, baseline: r, baselinePath: "P" })).toBe(
        `baseline P unreadable (TypeError: per-case baseline malformed: ${why}); fix it or rebuild every reference with --run --reset-baseline`,
      );
      expect(preSpendRefusal({ run: true, updateBaseline: true, experiment: false, baseline: r, baselinePath: "P" })).toBe(
        `baseline P unreadable (TypeError: per-case baseline malformed: ${why}); an append cannot repair it — rebuild every reference with --run --reset-baseline`,
      );
    }
    // G4 N3 and the key id: top-level shape of a format-2 file
    for (const [top, why] of [
      [{ scoringVersion: "4" }, "scoringVersion is not a number"],
      [{ scoringVersion: undefined }, "scoringVersion is not a number"],
      [{ scoringVersion: null }, "scoringVersion is not a number"],
      [{ definitionKeyId: "ABCDEF0123456789" }, "definitionKeyId is not 16 lowercase hex characters"],
      [{ definitionKeyId: 7 }, "definitionKeyId is not 16 lowercase hex characters"],
    ] as Array<[Record<string, unknown>, string]>) {
      const r = readBaseline(() => JSON.stringify({ ...goodBaseline(), ...top }));
      expect(r).toBeInstanceOf(TypeError);
      expect((r as Error).message).toBe(`per-case baseline malformed: ${why}`);
    }
    expect(readBaseline(() => JSON.stringify({ ...goodBaseline(), definitionKeyId: KEY_ID }))).toEqual({ ...goodBaseline(), definitionKeyId: KEY_ID });
    // N8: only the malformed-shape detail is printed; any other error keeps its name only
    expect(baselineErrorLabel(new SyntaxError("Unexpected token x in JSON"))).toBe("SyntaxError");
    expect(baselineErrorLabel(new TypeError("something else"))).toBe("TypeError");
    expect(writePrior({ mode: "append", preRunPerCase: true, fresh: new TypeError("per-case baseline malformed: references is not an object"), keyId: KEY_ID })).toEqual({
      refusal: "src/tuning/eval-baseline.json became unreadable during the run (TypeError: per-case baseline malformed: references is not an object)",
    });
    // every category and every source is accepted; NaN/Infinity cannot survive JSON (they become null)
    const a = "000000000000000a";
    expect(
      referencesShapeError({
        tool_selection: { [a]: good },
        scope_prompt: { [a]: { ...good, source: "mined", score: 0 } },
        scope_accuracy: { [a]: { ...good, source: "flywheel", score: 0.5 } },
        classification: { [a]: { ...good, weight: 0 } },
      }),
    ).toBeNull();
    expect(referencesShapeError({ tool_selection: { [a]: { ...good, weight: Infinity } } })).toBe(
      `tool_selection reference ${a}: weight is not a finite number`,
    );
  });

  it("flips: flywheel, then mined, then seed, then case id; at most FLIP_PRINT_CAP rows printed, the rest counted", () => {
    const ids = Array.from({ length: 23 }, (_, i) => `s-${String(i).padStart(2, "0")}`);
    const defs = caseDefinitions([
      ...ids.map((id) => D(id, "tool_selection")),
      D("m-1", "tool_selection", "mined"),
      D("flywheel-auto-1", "tool_selection", "flywheel"),
    ], KEY);
    const all =[...ids, "m-1", "flywheel-auto-1"];
    const refs = nextBaseline({ prior: {}, mode: "append", perCase: all.map((id) => hit(id)), defs, probedIds: all, excludedIds: [], scopePromptIds: [], keyId: KEY_ID, capturedAt: "2026-12-14T00:00:00.000Z", model: "m", classifierPromptSha256: "x", classifierJevEnabled: false, streaks: twoHitStreaks(all.map((id) => hit(id)), defs) }).baseline.references!;
    const cmp = compareShared(refs, all.map((id) => miss(id)), defs);
    expect(cmp.flips.map((f) => f.caseId).slice(0, 3)).toEqual(["flywheel-auto-1", "m-1", "s-00"]);
    expect(cmp.flips).toHaveLength(25);
    expect(FLIP_PRINT_CAP).toBe(20);
    const lines = sharedComparisonLines(cmp);
    expect(lines.filter((l) => l.startsWith("    ") && l.includes("reference 1.00"))).toHaveLength(20);
    expect(lines).toContain("    … and 5 more (all in the per-case file)");
  });

  it("per-case file rows carry their reference (status, score, flip); excluded rows unchanged", () => {
    const refs = refA().references!;
    const runC = runB().map((r) => (r.caseId === "t1" ? miss("t1") : r));
    const excluded: CaseScore = { ...row("t9", "tool_selection", 0), excluded: true };
    const out = percaseReferenceRows([...runC, excluded], refs, SCORING_VERSION, defsB);
    const by = (id: string, cat = "tool_selection") => out.find((r) => r.caseId === id && r.category === cat)!;
    expect(by("t1").reference).toEqual({ status: "shared", score: 1, flip: true });
    expect(by("t2").reference).toEqual({ status: "shared", score: 1, flip: false });
    expect(by("flywheel-auto-9").reference).toEqual({ status: "new", score: null, flip: false });
    expect(by("sc-1", "scope_prompt").reference).toEqual({ status: "shared", score: 0.5, flip: false });
    expect(by("t9")).toEqual(excluded);
    expect(percaseReferenceRows(runC, undefined, SCORING_VERSION, defsB)).toEqual(runC);
    expect(percaseStaleLine(refs, SCORING_VERSION)).toBeNull();
    expect(percaseStaleLine(undefined, 4)).toBeNull();
  });

  it("E1: references of another scoring version are never compared — a version-4 seed reference at 1 and a version-5 miss: no flip, status 'stale', and one fixed line", () => {
    const base = refA();
    expect(base.references!.tool_selection![caseIdDigest("t1")]!.score).toBe(1);
    const runC = runA().map((r) => (r.caseId === "t1" ? miss("t1") : r));
    const excluded: CaseScore = { ...row("t9", "tool_selection", 0), excluded: true };
    for (const version of [SCORING_VERSION - 1, SCORING_VERSION + 1, undefined]) {
      const out = percaseReferenceRows([...runC, excluded], base.references, version, defsA);
      for (const r of out.filter((x) => !x.excluded)) {
        expect(r.reference).toEqual({ status: "stale", score: null, flip: false });
      }
      expect(out.find((r) => r.caseId === "t9")).toEqual(excluded);
    }
    expect(percaseStaleLine(base.references, 4)).toBe(
      '[eval-gate] per-case results: the stored references are of another scoring version (scoringVersion 4, current 5) and were not used; every scored row\'s reference status is "stale" (no reference score, no flip).',
    );
    expect(percaseStaleLine(base.references, undefined)).toMatch(/\(scoringVersion not recorded, current 5\)/);
    // the current version: as before, t1 is a flip
    const now = percaseReferenceRows(runC, base.references, SCORING_VERSION, defsA);
    expect(now.find((r) => r.caseId === "t1")!.reference).toEqual({ status: "shared", score: 1, flip: true });
  });

  describe("E2: the floors stay; a refusal names the references lost to a changed definition or an absent case, and the capture remedy", () => {
    /** `nSeed` seed cases of weight 1 plus one keyed (mined) case of weight 1, all referenced at 1. */
    const story = (nSeed: number) => {
      const seeds = Array.from({ length: nSeed }, (_, n) => `s-${String(n).padStart(2, "0")}`);
      const all = [...seeds, "m-k"];
      const tcs = [...seeds.map((id) => D(id, "tool_selection")), D("m-k", "tool_selection", "mined")];
      const defs = caseDefinitions(tcs, KEY);
      const perCase = all.map((id) => hit(id));
      const refs = nextBaseline({ prior: {}, mode: "append", perCase, defs, probedIds: all, excludedIds: [], scopePromptIds: [], keyId: KEY_ID, capturedAt: "2026-12-17T00:00:00.000Z", model: "m", classifierPromptSha256: "x", classifierJevEnabled: false, streaks: twoHitStreaks(perCase, defs) }).baseline.references!;
      /** m-k's definition today is not the referenced one (another context word). */
      const defsChanged = caseDefinitionsWith(tcs, KEY, (tc) => (tc.case_id === "m-k" ? `request:${"c".repeat(64)}` : MESSAGE_WORD));
      return {
        changed: compareShared(refs, perCase, defsChanged),
        // m-k erased: left out of the run, so it has no row
        absent: compareShared(refs, perCase.filter((r) => r.caseId !== "m-k"), defs),
      };
    };
    const below = (changed: number, absent: number) =>
      `too few reproducible tool_selection references (scored tool_selection weight 29.00, need >= 30.0; 0 not reproduced, not scored); ${floorCause(changed, absent)}`;

    it("(i) 29 seed cases plus one keyed case at the floor: the keyed case's definition changed → refused, naming 1 changed definition and the capture command", () => {
      const { changed } = story(29);
      expect([changed.changed.tool_selection, changed.goneToolSelection, changed.scoredToolWeight]).toEqual([1, 0, 29]);
      const reason = sharedFloorRefusal(changed)!;
      expect(reason).toBe(below(1, 0));
      expect(reason).toContain("1 because their definition changed (an aged-out request changes it), 0 because their case is absent from this run");
      expect(reason.endsWith(`: ${CAPTURE_COMMAND} (${CAPTURE_TREE_NOTE})`)).toBe(true);
      // a changed case's new reference is scored only after a second consecutive hit: the remedy says two capture runs
      expect(reason).toMatch(/two consecutive recorded runs, so this can take two capture runs/);
      // an aged-out request counts as a changed definition, never as an absent case
      expect(reason).toMatch(/definition changed \(an aged-out request[^;]*absent from this run \((?![^)]*aged)/);
    });

    it("(ii) the keyed case erased (absent from the run) → refused, naming 1 absent case", () => {
      const { absent } = story(29);
      expect([absent.changed.tool_selection, absent.goneToolSelection, absent.scoredToolWeight]).toEqual([0, 1, 29]);
      expect(sharedFloorRefusal(absent)).toBe(below(0, 1));
      expect(sharedFloorRefusal(absent)).toContain("0 because their definition changed (an aged-out request changes it), 1 because their case is absent from this run");
    });

    it("(iii) one seed case more: neither story refuses", () => {
      const { changed, absent } = story(30);
      expect(changed.scoredToolWeight).toBe(30);
      expect(absent.scoredToolWeight).toBe(30);
      expect(sharedFloorRefusal(changed)).toBeNull();
      expect(sharedFloorRefusal(absent)).toBeNull();
    });
  });

  it("C: per-case file rows carry notReproduced exactly on the shared tool_selection rows whose reference is 0", () => {
    const refs = refA().references!;
    // t3 (reference 0) hits today; flywheel-auto-9 (no reference) misses
    const runH = runB().map((r) => (r.caseId === "t3" ? hit("t3") : r));
    const out = percaseReferenceRows(runH, refs, SCORING_VERSION, defsB);
    expect(out.find((r) => r.caseId === "t3")!.reference).toEqual({ status: "shared", score: 0, flip: false, notReproduced: true });
    expect(out.filter((r) => r.reference?.notReproduced).map((r) => r.caseId)).toEqual(["t3"]);
    // the markers are exactly the rows compareShared leaves unscored
    expect(compareShared(refs, runH, defsB).notReproduced.total).toBe(1);
  });

  describe("C: tool_selection references of 0 are not reproduced and not scored", () => {
    const defsC = caseDefinitions(
      [
        D("p-1", "tool_selection"),
        D("p-half", "tool_selection"),
        D("s-0", "tool_selection"),
        D("m-0", "tool_selection", "mined"),
        D("flywheel-auto-0", "tool_selection", "flywheel"),
      ],
      KEY,
    );
    const refsOf = (perCase: CaseScore[], defs: ReadonlyMap<string, CaseDefinition>) =>
      nextBaseline({ prior: {}, mode: "append", perCase, defs, probedIds: probed(perCase), excludedIds: [], scopePromptIds: [], keyId: KEY_ID, capturedAt: "2026-12-17T00:00:00.000Z", model: "m", classifierPromptSha256: "x", classifierJevEnabled: false, streaks: twoHitStreaks(perCase, defs) }).baseline.references!;
    /** A write references a partial tool_selection score as 0: a partial reference is set directly. */
    const withPartial = (refs: CaseReferences, id: string, score: number): CaseReferences => ({
      ...refs,
      tool_selection: { ...refs.tool_selection, [caseIdDigest(id)]: { ...refs.tool_selection![caseIdDigest(id)], score } },
    });
    /** References 1 (weight 2), 0.5 (weight 1) and three of 0, one per source. */
    const refsC = withPartial(
      refsOf([hit("p-1", 2), row("p-half", "tool_selection", 0.5), miss("s-0"), miss("m-0"), miss("flywheel-auto-0")], defsC),
      "p-half",
      0.5,
    );
    /** Today: p-1 hits, p-half misses (a flip below 0.5), m-0 as given, the other zeros miss. */
    const runToday = (m0: CaseScore) => [hit("p-1", 2), miss("p-half"), miss("s-0"), m0, miss("flywheel-auto-0")];

    it("only the 1 and the 0.5 are scored; composites equal the hand computation; per-source counts", () => {
      const cmp = compareShared(refsC, runToday(miss("m-0")), defsC);
      // tool_selection carries 0.5 of the composite (no other part has rows)
      expect(cmp.incumbent.compositeScore).toBeCloseTo(((1 * 2 + 0.5 * 1) / 3) * 100 * 0.5, 10);
      expect(cmp.candidate.compositeScore).toBeCloseTo(((1 * 2 + 0 * 1) / 3) * 100 * 0.5, 10);
      expect([cmp.active.tool_selection, cmp.shared.tool_selection, cmp.scoredToolWeight]).toEqual([5, 2, 3]);
      expect(cmp.notReproduced).toEqual({ total: 3, bySource: { seed: 1, mined: 1, flywheel: 1 }, hitNow: 0 });
      expect(cmp.flips.map((f) => [f.caseId, f.reference, f.candidate])).toEqual([["p-half", 0.5, 0]]);
      expect(cmp.improved).toBe(0);
    });

    it("a 0-reference case that hits now changes neither composite, nor flips, nor improvements; it is counted as a hit this run", () => {
      const missed = compareShared(refsC, runToday(miss("m-0")), defsC);
      const hitNow = compareShared(refsC, runToday(hit("m-0")), defsC);
      expect(hitNow.candidate).toEqual(missed.candidate);
      expect(hitNow.incumbent).toEqual(missed.incumbent);
      expect(hitNow.flips).toEqual(missed.flips);
      expect([hitNow.improved, hitNow.notReproduced.hitNow]).toEqual([0, 1]);
      // an errored row is never a hit
      expect(compareShared(refsC, runToday(hit("m-0", 1)).map((r) => (r.caseId === "m-0" ? { ...r, details: { ...r.details, error: "TypeError" } } : r)), defsC).notReproduced.hitNow).toBe(0);
    });

    it("the compare prints the not-reproduced line with 0 such cases and with some", () => {
      const some = sharedComparisonLines(compareShared(refsC, runToday(hit("m-0")), defsC));
      expect(some[1]).toBe("  not reproduced (reference = miss, not scored): 3 (flywheel 1, mined 1, seed 1); hit this run: 1");
      const noZeros = withPartial(refsOf([hit("p-1", 2), row("p-half", "tool_selection", 0.5)], defsC), "p-half", 0.5);
      const none = sharedComparisonLines(compareShared(noZeros, [hit("p-1", 2), miss("p-half")], defsC));
      expect(none[1]).toBe("  not reproduced (reference = miss, not scored): 0 (flywheel 0, mined 0, seed 0); hit this run: 0");
    });

    it("the verdict names the scored shared cases and the not-reproduced ones; the decision is the composite rule", () => {
      const cmp = compareShared(refsC, runToday(hit("m-0")), defsC);
      const d = decide(cmp, { floorRefusal: null });
      expect(d.scored).toEqual({ shared: 2, notReproduced: 3 });
      // 33.33 < 41.67 - 2: FAIL on the scored cases alone
      expect(d.action).toBe("fail");
      expect(verdictLines(d)[1]).toBe("  composite on 2 scored shared cases (3 not reproduced, not scored)");
    });

    it("the probed-share floor counts not-reproduced cases as accounted for: 62 of 160 references at 0 (plus 40 new cases) do not trip it", () => {
      const ids = Array.from({ length: 200 }, (_, n) => `c-${String(n).padStart(3, "0")}`);
      const defs = caseDefinitions(ids.map((id) => D(id, "tool_selection")), KEY);
      // 160 referenced: the first 62 as a miss, the next 98 as a hit; the last 40 are new
      const refRun = ids.slice(0, 160).map((id, n) => (n < 62 ? miss(id) : hit(id)));
      const refs = refsOf(refRun, defs);
      const cmp = compareShared(refs, ids.map((id) => hit(id)), defs);
      expect([cmp.active.tool_selection, cmp.shared.tool_selection, cmp.notReproduced.total, cmp.newCases.tool_selection]).toEqual([200, 98, 62, 40]);
      // scored alone: 98 of 200 (< 50 %); scored + not reproduced: 160 of 200
      expect(cmp.shared.tool_selection).toBeLessThan(MIN_PROBED_SHARE * 200);
      expect(sharedFloorRefusal(cmp)).toBeNull();
    });

    it("the scored-weight floor: 29.9 refuses with no verdict, 30.0 passes; not-reproduced weight never counts", () => {
      expect(MIN_SCORED_TOOL_WEIGHT).toBe(30);
      const defs = caseDefinitions([D("a", "tool_selection"), D("z", "tool_selection")], KEY);
      const refs = refsOf([hit("a", 30), miss("z", 5)], defs);
      const at = (w: number) => compareShared(refs, [hit("a", w), hit("z", 5)], defs);
      expect(at(29.9).scoredToolWeight).toBe(29.9);
      expect(sharedFloorRefusal(at(29.9))).toBe(weightFloorReason("29.90", 1));
      expect(decide(at(29.9))).toEqual({ action: "refuse", reasons: [weightFloorReason("29.90", 1)] });
      expect(sharedFloorRefusal(at(30))).toBeNull();
      expect(decide(at(30)).action).toBe("pass");
    });

    it("the scored-weight floor passes a summed 30.0: 25 rows of weight 1.2 and 150 rows of weight 0.2", () => {
      const sumOf = (n: number, w: number) => {
        const ids = Array.from({ length: n }, (_, k) => `w-${String(k).padStart(3, "0")}`);
        const defs = caseDefinitions(ids.map((id) => D(id, "tool_selection")), KEY);
        const refs = refsOf(ids.map((id) => hit(id, w)), defs);
        return compareShared(refs, ids.map((id) => hit(id, w)), defs);
      };
      const a = sumOf(25, 1.2);
      // the float sum lands just below 30
      expect(a.scoredToolWeight).toBeLessThan(30);
      expect(sharedFloorRefusal(a)).toBeNull();
      expect(sharedFloorRefusal(sumOf(150, 0.2))).toBeNull();
    });

    it("the scored-weight floor refuses a weight that is not a number, and prints a refused weight rounded down", () => {
      const cmp = compareShared(refsC, runToday(miss("m-0")), defsC);
      expect(sharedFloorRefusal({ ...cmp, scoredToolWeight: Number.NaN })).toBe(weightFloorReason("NaN", 3));
      expect(sharedFloorRefusal({ ...cmp, scoredToolWeight: 29.996 })).toBe(weightFloorReason("29.99", 3));
    });
  });

  it("F5 adoptionOnPass: only a default compare's PASS writes; a FAIL, a refusal, a capture, an epsilon flag, a prompt-epsilon flag or an experiment writes nothing", () => {
    const base = refA();
    const next = (prior: Partial<EvalBaseline>) =>
      write({ prior, perCase: runB(), defs: defsB, probedIds: probed(runB()) });
    let reads = 0;
    const ok = {
      action: "pass" as const,
      epsilonFlag: false,
      promptEpsilonFlag: false,
      experiment: false,
      keyId: KEY_ID,
      readFresh: () => {
        reads++;
        return base;
      },
      next,
    };
    expect(adoptionOnPass(ok)!.write).toEqual(next(base).baseline);
    expect(reads).toBe(1);
    for (const action of ["fail", "refuse", "capture"] as const) {
      expect(adoptionOnPass({ ...ok, action })).toBeNull();
    }
    const untouched = {
      line: "[eval-gate] baseline untouched: a run with --epsilon, --prompt-epsilon or an experiment flag never adds references.",
    };
    expect(adoptionOnPass({ ...ok, epsilonFlag: true })).toEqual(untouched);
    expect(adoptionOnPass({ ...ok, promptEpsilonFlag: true })).toEqual(untouched);
    expect(adoptionOnPass({ ...ok, experiment: true })).toEqual(untouched);
    expect(reads).toBe(1); // none of them read the file
    // nothing new: nothing written
    expect(adoptionOnPass({ ...ok, next: (prior) => write({ prior }) })).toEqual({
      line: "[eval-gate] baseline unchanged: every scored case already has a reference.",
    });
  });

  it("F2: a PASS merges onto a FRESH read — a reference written during the run is kept (never 1 -> 0); an unreadable or no-longer-per-case file is never written", () => {
    const stale = refA(); // the read before the ~15-minute run: no flywheel-auto-9 reference
    // another run adopted flywheel-auto-9 (a hit, 1) while this one ran
    const other = write({
      prior: stale,
      perCase: runB().map((r) => (r.caseId === "flywheel-auto-9" ? hit("flywheel-auto-9") : r)),
      defs: defsB,
      probedIds: probed(runB()),
    }).baseline;
    expect(other.references!.tool_selection![kid("flywheel-auto-9")].score).toBe(1);
    // this run scored it 0 (a miss) and PASSes
    const next = (prior: Partial<EvalBaseline>) =>
      write({ prior, perCase: runB(), defs: defsB, probedIds: probed(runB()) });
    const ok = { action: "pass" as const, epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: KEY_ID, next };
    const fresh = adoptionOnPass({ ...ok, readFresh: () => other });
    expect(fresh).toEqual({ line: "[eval-gate] baseline unchanged: every scored case already has a reference." });
    // the stale merge would have written 0 over nothing — and lost the other run's 1 if it landed
    expect(next(stale).baseline.references!.tool_selection![kid("flywheel-auto-9")].score).toBe(0);
    // unreadable, gone, format 1 or another scoring at write time: one plain line, no write
    for (const [f, why] of [
      [new SyntaxError("x"), "src/tuning/eval-baseline.json became unreadable during the run (SyntaxError)"],
      [null, "src/tuning/eval-baseline.json is no longer a per-case baseline (it changed during the run)"],
      [{ overall: 80, scoringVersion: 4 }, "src/tuning/eval-baseline.json is no longer a per-case baseline (it changed during the run)"],
      [{ ...stale, scoringVersion: 3 }, "src/tuning/eval-baseline.json now holds references from another scoring (baseline captured under an older scoring (scoringVersion 3, current 5))"],
    ] as Array<[EvalBaseline | null | Error, string]>) {
      expect(adoptionOnPass({ ...ok, readFresh: () => f })).toEqual({
        line: `[eval-gate] The PASS stands, but no reference was added: ${why}.`,
      });
    }
  });

  it("F2 writePrior for captures: an append merges onto the fresh file and refuses one that changed under it; a reset takes whatever is there", () => {
    const fresh = refA();
    const keyId = KEY_ID;
    expect(writePrior({ mode: "append", preRunPerCase: true, fresh, keyId })).toEqual({ prior: fresh });
    expect(writePrior({ mode: "append", preRunPerCase: false, fresh, keyId })).toEqual({ prior: fresh });
    // first full capture: an absent or format-1 file is still fine when it was so before the run
    expect(writePrior({ mode: "append", preRunPerCase: false, fresh: null, keyId })).toEqual({ prior: {} });
    const v1 = { overall: 78.6, scoringVersion: 4, epsilon: 1.5 };
    expect(writePrior({ mode: "append", preRunPerCase: false, fresh: v1, keyId })).toEqual({ prior: v1 });
    // but not when the pre-run read was per-case
    expect(writePrior({ mode: "append", preRunPerCase: true, fresh: v1, keyId })).toEqual({
      refusal: "src/tuning/eval-baseline.json is no longer a per-case baseline (it changed during the run)",
    });
    expect(writePrior({ mode: "append", preRunPerCase: false, fresh: new TypeError("x"), keyId })).toEqual({
      refusal: "src/tuning/eval-baseline.json became unreadable during the run (TypeError)",
    });
    expect(writePrior({ mode: "append", preRunPerCase: false, fresh: { ...fresh, scoringVersion: 6 }, keyId })).toEqual({
      refusal: "src/tuning/eval-baseline.json now holds references from another scoring (baseline captured under a NEWER scoring (scoringVersion 6, current 5))",
    });
    // G1: a file rewritten with another key during the run is never written onto
    expect(writePrior({ mode: "append", preRunPerCase: true, fresh, keyId: localKeyId(KEY2) })).toEqual({
      refusal: "src/tuning/eval-baseline.json now holds references made with another local definition key (it changed during the run)",
    });
    // reset: an unreadable file is rebuilt, a readable one only lends its epsilon
    expect(writePrior({ mode: "reset", preRunPerCase: true, fresh: new SyntaxError("x"), keyId })).toEqual({ prior: {} });
    expect(writePrior({ mode: "reset", preRunPerCase: true, fresh, keyId: localKeyId(KEY2) })).toEqual({ prior: fresh });
  });

  it("seed definition digest: 16 hex, stable, changes with the question or the expected answer", () => {
    const a = D("t1", "tool_selection");
    expect(seedDefinitionDigest(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(seedDefinitionDigest({ ...a })).toBe(seedDefinitionDigest(a));
    expect(seedDefinitionDigest({ ...a, input: { message: "other" } })).not.toBe(seedDefinitionDigest(a));
    expect(seedDefinitionDigest({ ...a, expected: { tools: ["x"] } })).not.toBe(seedDefinitionDigest(a));
    // unchanged for seed cases: plain sha256 over [category, input, expected]
    expect(seedDefinitionDigest(a)).toBe(
      createHash("sha256").update(JSON.stringify([a.category, a.input, a.expected])).digest("hex").slice(0, 16),
    );
    const defs = caseDefinitions([a, { ...D("sc-1", "scope_accuracy"), sourceGroup: undefined }], KEY);
    expect(defs.get(definitionKey("tool_selection", "t1"))).toEqual({ id: caseIdDigest("t1"), def: seedDefinitionDigest(a), source: "seed" } satisfies CaseDefinition);
    expect(defs.get(definitionKey("scope_accuracy", "sc-1"))).toEqual({ id: caseIdDigest("sc-1"), def: seedDefinitionDigest(D("sc-1", "scope_accuracy")), source: "seed" });
  });

  it("F1 keyed digest (mined / flywheel): changes with the key, the case id, the expected answer and the context word — never with the input", () => {
    const m = D("m-1", "tool_selection", "mined");
    const k = keyedDefinitionDigest(KEY, m, MESSAGE_WORD);
    expect(k).toMatch(/^[0-9a-f]{16}$/);
    expect(keyedDefinitionDigest(KEY2, m, MESSAGE_WORD)).not.toBe(k);
    expect(keyedDefinitionDigest(KEY, { ...m, case_id: "m-2" }, MESSAGE_WORD)).not.toBe(k);
    expect(keyedDefinitionDigest(KEY, { ...m, expected: { tools: ["other_tool"] } }, MESSAGE_WORD)).not.toBe(k);
    expect(keyedDefinitionDigest(KEY, { ...m, input: { message: "another message" } } as typeof m, MESSAGE_WORD)).toBe(k);
    // exactly HMAC-SHA256(key, [id, category, expected, "ctx:v1", word]), recomputed here
    expect(k).toBe(
      createHmac("sha256", Buffer.from(KEY_HEX, "hex")).update(JSON.stringify([m.case_id, m.category, m.expected, "ctx:v1", MESSAGE_WORD])).digest("hex").slice(0, 16),
    );
    // caseDefinitions: seed plain, mined and flywheel keyed
    const f = D("flywheel-auto-1", "tool_selection", "flywheel");
    const defs = caseDefinitions([m, f, D("t1", "tool_selection")], KEY);
    expect(defs.get(definitionKey("tool_selection", "m-1"))).toEqual({ id: keyedCaseIdDigest(KEY, "m-1"), def: k, source: "mined" });
    expect(defs.get(definitionKey("tool_selection", "flywheel-auto-1"))).toEqual({ id: keyedCaseIdDigest(KEY, "flywheel-auto-1"), def: keyedDefinitionDigest(KEY, f, MESSAGE_WORD), source: "flywheel" });
    expect(defs.get(definitionKey("tool_selection", "t1"))!.def).toBe(seedDefinitionDigest(D("t1", "tool_selection")));
    // two mined cases with the same tools never share a value
    expect(keyedDefinitionDigest(KEY, { ...D("m-2", "tool_selection", "mined"), expected: m.expected }, MESSAGE_WORD)).not.toBe(k);
  });

  it("v5 context word: a keyed tool_selection digest differs between two words and is equal for equal words; it is not the version-4 digest", () => {
    const m = D("m-1", "tool_selection", "mined");
    const words = [MESSAGE_WORD, "erased", `request:${"1".repeat(64)}`, `request:${"2".repeat(64)}`];
    const digests = words.map((w) => keyedDefinitionDigest(KEY, m, w));
    expect(new Set(digests).size).toBe(words.length);
    for (const [i, w] of words.entries()) expect(keyedDefinitionDigest(KEY, { ...m }, w)).toBe(digests[i]);
    // the version-4 digest of this case (HMAC over [id, category, expected]), taken before the change
    expect(keyedDefinitionDigest(KEY, m, null)).toBe("d96eb725b201fef6");
    expect(digests).not.toContain("d96eb725b201fef6");
    // caseDefinitions asks the word of a rated / mined tool_selection case only, and uses it
    const asked: string[] = [];
    const cases = [m, D("flywheel-auto-1", "tool_selection", "flywheel"), D("t1", "tool_selection"), D("m-sc", "scope_accuracy", "mined"), D("m-cl", "classification", "mined")];
    const defs = caseDefinitionsWith(cases, KEY, (tc) => {
      asked.push(tc.case_id);
      return `request:${tc.case_id}`;
    });
    expect(asked).toEqual(["m-1", "flywheel-auto-1"]);
    expect(defs.get(definitionKey("tool_selection", "m-1"))!.def).toBe(keyedDefinitionDigest(KEY, m, "request:m-1"));
    expect(defs.get(definitionKey("tool_selection", "m-1"))!.def).not.toBe(caseDefinitions(cases, KEY).get(definitionKey("tool_selection", "m-1"))!.def);
  });

  it("v5: seed digests and keyed digests of the other categories are byte-equal to version 4 (literals taken before the change)", () => {
    const defs = caseDefinitionsWith(
      [D("t1", "tool_selection"), D("sc-1", "scope_accuracy"), D("m-sc", "scope_accuracy", "mined"), D("m-cl", "classification", "mined")],
      KEY,
      () => "request:zz-never-used",
    );
    expect(defs.get(definitionKey("tool_selection", "t1"))!.def).toBe("fe178d76b6f0cb30");
    expect(defs.get(definitionKey("scope_accuracy", "sc-1"))!.def).toBe("77b2d8764f344b9b");
    expect(defs.get(definitionKey("scope_accuracy", "m-sc"))!.def).toBe("370c32c26b1de7c5");
    expect(defs.get(definitionKey("classification", "m-cl"))!.def).toBe("e3108f332c858b06");
    expect(keyedDefinitionDigest(KEY, D("m-sc", "scope_accuracy", "mined"), null)).toBe("370c32c26b1de7c5");
    // the keyed id digest is unchanged too
    expect(defs.get(definitionKey("scope_accuracy", "m-sc"))!.id).toBe(keyedCaseIdDigest(KEY, "m-sc"));
    expect(keyedCaseIdDigest(KEY, "m-1")).toBe("b0cab42a3565efce");
  });

  it("v5: a case whose context word changed is another case — not compared, re-referenced alone (at 0) by a capture, its streak restarted; every other reference unchanged", () => {
    const req = `request:${"a".repeat(64)}`;
    const withWord = (word: string) =>
      caseDefinitionsWith([...seedDefs, D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY, (tc) => (tc.case_id === "m-easy" ? word : MESSAGE_WORD));
    const defsReq = withWord(req);
    const base = write({ defs: defsReq }).baseline;
    expect(base.references!.tool_selection![kid("m-easy")]).toMatchObject({ score: 1, def: keyedDefinitionDigest(KEY, D("m-easy", "tool_selection", "mined"), req) });
    // its request aged out: probed from its message now, and missed
    const defsMsg = withWord(MESSAGE_WORD);
    const runMsg = runA().map((r) => (r.caseId === "m-easy" ? miss("m-easy", 0.8) : r));
    const cmp = compareShared(base.references!, runMsg, defsMsg);
    expect(cmp.changed.tool_selection).toBe(1);
    expect(cmp.flips).toEqual([]);
    expect(cmp.candidate.compositeScore - cmp.incumbent.compositeScore).toBe(0);
    // the verdict is what it would be without the case
    const without = compareShared(base.references!, runMsg.filter((r) => r.caseId !== "m-easy"), defsMsg);
    expect([cmp.candidate.compositeScore, cmp.incumbent.compositeScore]).toEqual([without.candidate.compositeScore, without.incumbent.compositeScore]);
    for (const mode of ["append", "reset"] as const) {
      const w = write({ prior: base, mode, perCase: runMsg, defs: defsMsg, streaks: twoHitStreaks(runMsg, defsMsg) });
      expect(w.baseline.references!.tool_selection![kid("m-easy")]).toEqual({
        score: 0,
        weight: 0.8,
        source: "mined",
        def: keyedDefinitionDigest(KEY, D("m-easy", "tool_selection", "mined"), MESSAGE_WORD),
        at: "2026-12-14",
      });
      if (mode === "append") expect([w.added, w.rereferenced, w.kept]).toEqual([0, 1, 9]);
      const before = allRefs(base.references!);
      const after = allRefs(w.baseline.references!);
      for (const [k, v] of Object.entries(before)) if (k !== `tool_selection:${kid("m-easy")}`) expect(after[k]).toEqual(v);
    }
    // a hit under the new word starts its streak over at 1
    const s1 = twoHitStreaks(runA(), defsReq);
    expect(s1.cases[kid("m-easy")].streak).toBe(2);
    const s2 = nextStreakRecord({ prev: s1, perCase: runA(), defs: defsMsg, keyId: KEY_ID, runAt: "2026-12-15T00:00:00.000Z" });
    expect(s2.cases[kid("m-easy")].streak).toBe(1);
  });

  it("v5: an erased case's stored reference survives every capture mode it can meet as absent: an append keeps it (never lowered) with its population entries; nothing compares it", () => {
    const base = refA();
    // m-easy erased: the runner leaves it out (excluded, details.notReproducible), so it is in no list
    const erased: CaseScore = { ...hit("m-easy", 0.8), score: 0, excluded: true, details: { notReproducible: "erased", context: "v1" } };
    const perCase = runA().filter((r) => r.caseId !== "m-easy");
    const ids = populationIds({
      perCase,
      reachability: { casesExcluded: 1, excludedCases: [erased], slotsOffered: 0, slotsNotRegistered: 0, slotsScopedOut: 0 },
    });
    expect(ids.excludedIds).toEqual([]);
    expect(ids.leftOut).toEqual({ total: 1, byReason: { erased: 1 } });
    const defsErased = caseDefinitionsWith([...seedDefs, D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY, (tc) => (tc.case_id === "m-easy" ? "erased" : MESSAGE_WORD));
    // compare: counted as gone, never compared, never a drift error
    const cmp = compareShared(base.references!, perCase, defsErased);
    expect(cmp.gone).toBe(1);
    expect(cmp.changed.tool_selection).toBe(0);
    expect(populationDrift(base, ids.probedIds, ids.excludedIds, defsErased).error).toBeNull();
    // append: the reference and the population entry stay exactly as they were
    const w = write({ prior: base, perCase, defs: defsErased, probedIds: ids.probedIds, excludedIds: ids.excludedIds, streaks: twoHitStreaks(perCase, defsErased) });
    expect(w.baseline.references!.tool_selection![kid("m-easy")]).toEqual(base.references!.tool_selection![kid("m-easy")]);
    expect(w.baseline.references!.tool_selection![kid("m-easy")].score).toBe(1);
    expect(w.baseline.toolSelectionProbedIds).toContain(kid("m-easy"));
    expect(w.baseline.toolSelectionExcludedIds).not.toContain(kid("m-easy"));
    expect(w.rereferenced).toBe(0);
    // reset: only this run's references and lists (the erased one is discarded)
    const r = write({ prior: base, mode: "reset", perCase, defs: defsErased, probedIds: ids.probedIds, excludedIds: ids.excludedIds, streaks: twoHitStreaks(perCase, defsErased) });
    expect(r.baseline.references!.tool_selection![kid("m-easy")]).toBeUndefined();
    expect(r.baseline.toolSelectionProbedIds).not.toContain(kid("m-easy"));
    // streak: its entry is dropped
    expect(nextStreakRecord({ prev: twoHitStreaks(runA(), defsA), perCase, defs: defsErased, keyId: KEY_ID, runAt: "2026-12-15T00:00:00.000Z" }).cases[kid("m-easy")]).toBeUndefined();
  });

  describe("D2: a baseline-probed case whose definition changed and that is now excluded is a count, never drift", () => {
    const NEW_WORD = `request:${"b".repeat(64)}`;
    /** m-easy's definition is not the one its stored reference was made with (refA used the message word). */
    const defsChanged = caseDefinitionsWith([...seedDefs, D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY, (tc) =>
      tc.case_id === "m-easy" ? NEW_WORD : MESSAGE_WORD,
    );
    /** A row excluded by the pre-check: its expected tool was cut. */
    const excl = (id: string): CaseScore => ({
      ...miss(id),
      excluded: true,
      details: { notRegistered: [], scopedOut: [`${id}_tool`], offered: [], contextFrom: "message" },
    });
    const freeRun = (out: string[]) => async () => ({
      perCase: runA().filter((r) => !out.includes(r.caseId)),
      reachability: { casesExcluded: out.length, excludedCases: out.map(excl), slotsOffered: 0, slotsNotRegistered: 0, slotsScopedOut: out.length },
    });
    const notDrift = (r: string | null) => expect(r ?? "").not.toMatch(/scoping\/registry changed/);

    it("(a) definition changed, now excluded: no drift error before or after the spend; counted", async () => {
      const base = refA();
      expect(base.toolSelectionProbedIds).toContain(kid("m-easy"));
      notDrift(await preSpendPopulationRefusal(base, freeRun(["m-easy"]), defsChanged));
      const { probedIds, excludedIds } = populationIds(await freeRun(["m-easy"])());
      expect(populationDrift(base, probedIds, excludedIds, defsChanged)).toEqual({
        newlyExcluded: [],
        changedNowExcluded: 1,
        newlyProbed: 0,
        newSinceBaseline: 0,
        goneSinceBaseline: 0,
        error: null,
      });
      // the same case with its reference's definition: drift, as before
      expect(populationDrift(base, probedIds, excludedIds, defsA).error).toMatch(/now excluded: m-easy\)$/);
    });

    it("(c) one changed and one unchanged case both now excluded: the error names only the unchanged one", async () => {
      const base = refA();
      const { probedIds, excludedIds } = populationIds(await freeRun(["m-easy", "t4"])());
      const drift = populationDrift(base, probedIds, excludedIds, defsChanged);
      expect(drift.newlyExcluded).toEqual(["t4"]);
      expect(drift.changedNowExcluded).toBe(1);
      expect(drift.error).toBe(
        "scoping/registry changed the scored population: fix it or re-capture (1 case(s) the baseline probed are now excluded: t4)",
      );
      expect(await preSpendPopulationRefusal(base, freeRun(["m-easy", "t4"]), defsChanged)).toBe(drift.error);
    });

    it("(e) a baseline-probed case without a stored reference counts as drift, as before", async () => {
      const base = refA();
      const rest = Object.fromEntries(Object.entries(base.references!.tool_selection!).filter(([d]) => d !== kid("m-easy")));
      const noRef: EvalBaseline = { ...base, references: { ...base.references, tool_selection: rest } };
      const { probedIds, excludedIds } = populationIds(await freeRun(["m-easy"])());
      const drift = populationDrift(noRef, probedIds, excludedIds, defsChanged);
      expect([drift.newlyExcluded, drift.changedNowExcluded]).toEqual([["m-easy"], 0]);
      expect(await preSpendPopulationRefusal(noRef, freeRun(["m-easy"]), defsChanged)).toMatch(/now excluded: m-easy\)$/);
      // and a baseline with no references at all (format 1 lists only)
      const listsOnly = populationLists(defsChanged, probed(runA()), [], []);
      expect(populationDrift(listsOnly, probedIds, excludedIds, defsChanged).newlyExcluded).toEqual(["m-easy"]);
    });

    it("(d) a capture: its old reference stays under its old definition only (never one of the new); its population entry moves to the excluded ids; its streak entry is dropped; reset discards it", async () => {
      const base = refA();
      const run = await freeRun(["m-easy"])();
      const { probedIds, excludedIds } = populationIds(run);
      const oldRef = base.references!.tool_selection![kid("m-easy")];
      const newDef = defsChanged.get(definitionKey("tool_selection", "m-easy"))!.def;
      expect(oldRef.def).not.toBe(newDef);
      const streaks = twoHitStreaks(run.perCase, defsChanged);
      const capture = (o: Partial<BaselineWriteInput> = {}) =>
        write({ prior: base, perCase: run.perCase, defs: defsChanged, probedIds, excludedIds, streaks, ...o });
      // append (--update-baseline)
      const a = capture();
      expect(a.baseline.references!.tool_selection![kid("m-easy")]).toEqual(oldRef);
      expect(a.rereferenced).toBe(0);
      expect(a.baseline.toolSelectionProbedIds).not.toContain(kid("m-easy"));
      expect(a.baseline.toolSelectionExcludedIds).toContain(kid("m-easy"));
      // the next compare: the stored reference is "changed" for that case, never shared
      expect(compareShared(a.baseline.references!, [...run.perCase, hit("m-easy", 0.8)], defsChanged).changed.tool_selection).toBe(1);
      // and it is no longer baseline-probed: excluded again is neither drift nor a count
      expect(populationDrift(a.baseline, probedIds, excludedIds, defsChanged)).toMatchObject({ newlyExcluded: [], changedNowExcluded: 0, error: null });
      // reset (--reset-baseline)
      const r = capture({ mode: "reset" });
      expect(r.baseline.references!.tool_selection![kid("m-easy")]).toBeUndefined();
      expect(r.baseline.toolSelectionProbedIds).not.toContain(kid("m-easy"));
      expect(r.baseline.toolSelectionExcludedIds).toEqual([kid("m-easy")]);
      // streak: dropped (an excluded case is not in the run's rows)
      const prev = twoHitStreaks(runA(), defsA);
      expect(prev.cases[kid("m-easy")]).toBeDefined();
      expect(nextStreakRecord({ prev, perCase: run.perCase, defs: defsChanged, keyId: KEY_ID, runAt: "2026-12-15T00:00:00.000Z" }).cases[kid("m-easy")]).toBeUndefined();
      // adoption on PASS: the same append onto a fresh read; written only when it adds, re-references or raises
      const adopt = (perCase: CaseScore[], defs: ReadonlyMap<string, CaseDefinition>, ex: string[]) =>
        adoptionOnPass({
          action: "pass",
          epsilonFlag: false,
          promptEpsilonFlag: false,
          experiment: false,
          keyId: KEY_ID,
          readFresh: () => base,
          next: (prior) => capture({ prior, perCase, defs, probedIds: probed(perCase), excludedIds: ex, streaks: twoHitStreaks(perCase, defs) }),
        });
      // nothing to add: the file is not written; the case stays in the probed list and the next compare counts it again (not drift)
      expect(adopt(run.perCase, defsChanged, excludedIds)).toEqual({
        line: "[eval-gate] baseline unchanged: every scored case already has a reference.",
      });
      // with a new case to add: written, the same as the append above for this case
      const defsPlus = caseDefinitionsWith(
        [...seedDefs, D("m-easy", "tool_selection", "mined"), D("flywheel-auto-9", "tool_selection", "flywheel"), ...otherDefs],
        KEY,
        (tc) => (tc.case_id === "m-easy" ? NEW_WORD : MESSAGE_WORD),
      );
      const withNew = [...run.perCase, miss("flywheel-auto-9")];
      const w = adopt(withNew, defsPlus, excludedIds)!.write!;
      expect(w.references!.tool_selection![kid("m-easy")]).toEqual(oldRef);
      expect(w.toolSelectionProbedIds).not.toContain(kid("m-easy"));
      expect(w.toolSelectionExcludedIds).toContain(kid("m-easy"));
    });
  });

  it("F1 the written baseline holds no unkeyed digest of any mined or flywheel case, and never the key", () => {
    const nonSeed = [D("m-easy", "tool_selection", "mined"), D("flywheel-auto-9", "tool_selection", "flywheel")];
    const unkeyed = nonSeed.flatMap((tc) =>
      [
        [tc.category, tc.input, tc.expected],
        [tc.case_id, tc.category, tc.expected],
        [tc.case_id, tc.category, tc.input, tc.expected],
        [tc.case_id, tc.category, tc.expected, "ctx:v1", MESSAGE_WORD],
      ]
        .map((x) => createHash("sha256").update(JSON.stringify(x)).digest("hex"))
        // G2: nor a plain digest of the id itself
        .concat(createHash("sha256").update(tc.case_id).digest("hex")),
    );
    const base = refA();
    const both = write({ prior: base, perCase: runB(), defs: defsB, probedIds: probed(runB()) }).baseline;
    const values: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === "string") values.push(v);
      if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          values.push(k);
          walk(x);
        }
      }
    };
    walk(JSON.parse(JSON.stringify(both)));
    expect(values.filter((v) => /^[0-9a-f]{16}$/.test(v)).length).toBeGreaterThan(10);
    expect(values.filter((v) => v.length >= 8 && unkeyed.some((u) => u.startsWith(v)))).toEqual([]);
    // both non-seed references are there, keyed
    expect(both.references!.tool_selection![kid("m-easy")].def).toBe(keyedDefinitionDigest(KEY, nonSeed[0], MESSAGE_WORD));
    expect(both.references!.tool_selection![kid("flywheel-auto-9")].def).toBe(keyedDefinitionDigest(KEY, nonSeed[1], MESSAGE_WORD));
    expect(JSON.stringify(both)).not.toContain(KEY_HEX);
    // the key never serializes or prints its bytes
    expect(JSON.stringify({ k: KEY })).toBe('{"k":"[local definition key]"}');
    expect(inspect(KEY)).toBe("[local definition key]");
    expect(inspect({ k: KEY })).not.toContain("abab");
    expect(`${String(KEY)}`).not.toContain(KEY_HEX);
  });

  it("default per-case path: data/eval-gate/percase-<UTC yyyymmddThhmmss>.json", () => {
    expect(defaultPercasePath(new Date("2026-12-14T07:05:09.123Z"))).toBe(
      "data/eval-gate/percase-20261214T070509.json",
    );
  });

  it("F1: why a lost key refuses — another key loses every mined / flywheel reference (each reads as new, its reference as gone; a write would add a second one)", () => {
    const refs = refA().references!;
    const otherKey = caseDefinitions([...seedDefs, D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY2);
    const cmp = compareShared(refs, runA(), otherKey);
    expect([cmp.shared.tool_selection, cmp.notReproduced.total, cmp.newCases.tool_selection, cmp.gone]).toEqual([3, 1, 1, 1]);
    expect(localKeyPlan({ mode: "compare", baseline: refA(), key: { state: "absent" } })).toEqual({
      action: "refuse",
      reason: LOCAL_KEY_LOST,
    });
  });

  it("G1: the same population captured with key A and read with key B refuses for compare and append before spend; nothing is compared or re-referenced", () => {
    const captured = refA(); // made with KEY
    expect(captured.definitionKeyId).toBe(KEY_ID);
    expect(KEY_ID).toMatch(/^[0-9a-f]{16}$/);
    expect(localKeyId(KEY2)).not.toBe(KEY_ID);
    // the id is an HMAC of a fixed label: recomputed here, and it is not the key
    expect(KEY_ID).toBe(createHmac("sha256", Buffer.from(KEY_HEX, "hex")).update("eval-gate definition key id").digest("hex").slice(0, 16));
    expect(KEY_HEX).not.toContain(KEY_ID);
    const b = { state: "ok" as const, key: KEY2 };
    for (const mode of ["compare", "append"] as const) {
      expect(localKeyPlan({ mode, baseline: captured, key: b })).toEqual({ action: "refuse", reason: LOCAL_KEY_MISMATCH });
      // the same key: used
      expect(localKeyPlan({ mode, baseline: captured, key: { state: "ok", key: KEY } })).toEqual({ action: "use", key: KEY });
    }
    // reset rebuilds with whatever valid key there is, and stores its id
    expect(localKeyPlan({ mode: "reset", baseline: captured, key: b })).toEqual({ action: "use", key: KEY2 });
    const rebuilt = write({ prior: captured, mode: "reset", defs: caseDefinitions([...seedDefs, D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY2), keyId: localKeyId(KEY2) });
    expect(rebuilt.baseline.definitionKeyId).toBe(localKeyId(KEY2));
    // a PASS that read the file with key B never writes onto it
    const never = () => {
      throw new Error("must not build a write");
    };
    expect(
      adoptionOnPass({ action: "pass", epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: localKeyId(KEY2), readFresh: () => captured, next: never }),
    ).toEqual({
      line: "[eval-gate] The PASS stands, but no reference was added: src/tuning/eval-baseline.json now holds references made with another local definition key (it changed during the run).",
    });
    expect(LOCAL_KEY_MISMATCH).toBe(
      `this checkout's local definition key (data/eval-gate/definition-key) is not the one these references were made with (they were made with another key; with this key every rated and mined case would read as changed); if another checkout holds the key these references were made with, copy its data/eval-gate/definition-key here (mode 600) and rerun; only if that key is gone, rebuild every reference: if a key file is at data/eval-gate/definition-key, first rename it within the same folder (for example to definition-key.old; the gate never overwrites a key file and makes a new one only where none exists), then rebuild in two capture runs: npm run eval:gate -- --run --reset-baseline (${CAPTURE_TREE_NOTE}), then ${SECOND_HIT_REMEDY}; commit src/tuning/eval-baseline.json after each`,
    );
  });

  it("G1 localKeyMismatch: another stored id, or none beside mined / flywheel references; a seed-only file without an id never mismatches", () => {
    const captured = refA();
    expect(localKeyMismatch(captured, KEY_ID)).toBe(false);
    expect(localKeyMismatch(captured, localKeyId(KEY2))).toBe(true);
    const noId = { ...captured };
    delete noId.definitionKeyId;
    expect(localKeyMismatch(noId, KEY_ID)).toBe(true);
    const seedRefs = { ...goodBaseline(), references: { tool_selection: { [caseIdDigest("t1")]: captured.references!.tool_selection![caseIdDigest("t1")] } } };
    expect(localKeyMismatch(seedRefs, KEY_ID)).toBe(false);
    // a seed-only file written with a key may still list keyed digests: another id mismatches
    expect(localKeyMismatch({ ...seedRefs, definitionKeyId: localKeyId(KEY2) }, KEY_ID)).toBe(true);
    for (const b of [null, new SyntaxError("x"), { overall: 80, scoringVersion: 4 }] as Array<EvalBaseline | null | Error>) {
      expect(localKeyMismatch(b, KEY_ID)).toBe(false);
    }
  });

  it("G2: the baseline holds no plain digest of any mined / flywheel case id — in the references or any list — and seed ids keep their plain digest", () => {
    const nonSeedIds = ["m-easy", "flywheel-auto-9"];
    // a population where both are referenced, probed, and one also excluded and replayed
    const defsAll = caseDefinitions(
      [...seedDefs, D("m-easy", "tool_selection", "mined"), D("flywheel-auto-9", "tool_selection", "flywheel"), D("m-sc", "scope_accuracy", "mined"), ...otherDefs],
      KEY,
    );
    const rows = [...runA(), miss("flywheel-auto-9"), row("m-sc", "scope_accuracy", 1), row("m-sc", "scope_prompt", 1)];
    const b = write({
      perCase: rows,
      defs: defsAll,
      probedIds: ["t1", "t2", "t4", "m-easy", "flywheel-auto-9"],
      excludedIds: ["t3"],
      scopePromptIds: ["sc-1", "sc-2", "m-sc"],
    }).baseline;
    // recomputed independently: the plain sha256 of every non-seed id, at every length a file could store
    const plain = [...nonSeedIds, "m-sc"].map((id) => createHash("sha256").update(id).digest("hex"));
    const stored = [
      ...Object.values(b.references!).flatMap((m) => Object.keys(m ?? {})),
      ...b.toolSelectionProbedIds!,
      ...b.toolSelectionExcludedIds!,
      ...b.scopePromptCaseIds!,
    ];
    expect(stored.filter((d) => plain.some((p) => p.startsWith(d)))).toEqual([]);
    expect(JSON.stringify(b)).not.toMatch(new RegExp(plain.map((p) => p.slice(0, 12)).join("|")));
    // the keyed ones are there instead
    expect(b.references!.tool_selection![kid("m-easy")]).toBeDefined();
    expect(b.references!.scope_prompt![kid("m-sc")]).toBeDefined();
    expect(b.toolSelectionProbedIds).toContain(kid("flywheel-auto-9"));
    expect(b.scopePromptCaseIds).toContain(kid("m-sc"));
    // seed ids: the same plain digest as before this change
    const seedPlain = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
    expect(caseIdDigest("t1")).toBe(seedPlain("t1"));
    expect(b.references!.tool_selection![seedPlain("t1")]).toBeDefined();
    expect(b.toolSelectionExcludedIds).toEqual([seedPlain("t3")]);
    expect(b.scopePromptCaseIds).toEqual([seedPlain("sc-1"), seedPlain("sc-2"), kid("m-sc")].sort());
    // the id digest changes with the key, and is HMAC(key, label + id)
    expect(keyedCaseIdDigest(KEY2, "m-easy")).not.toBe(kid("m-easy"));
    expect(kid("m-easy")).toBe(createHmac("sha256", Buffer.from(KEY_HEX, "hex")).update("eval-gate case id\nm-easy").digest("hex").slice(0, 16));
    // the pre-spend population check and the gone count still work on keyed digests
    const drift = populationDrift(b, ["t1", "t2", "t4", "m-easy"], ["t3", "flywheel-auto-9"], defsAll);
    expect([drift.newlyExcluded, drift.goneSinceBaseline, drift.newSinceBaseline]).toEqual([["flywheel-auto-9"], 0, 0]);
    expect(scopePromptDrift(b, ["sc-1", "sc-2"], defsAll)).toEqual({ newSinceBaseline: 0, goneSinceBaseline: 1 });
    // gone: m-easy (retired) and m-sc's two rows; flywheel-auto-9 is matched through its keyed id
    const cmp = compareShared(b.references!, runB(), defsB);
    expect([cmp.gone, cmp.shared.tool_selection, cmp.notReproduced.total, cmp.newCases.tool_selection]).toEqual([3, 3, 2, 0]);
  });

  it("K2: every category's reference map is written with its keys sorted (and categories in a fixed order) — the file order never follows case-id order", () => {
    const ids = Array.from({ length: 12 }, (_, n) => `m-${n}`);
    const scIds = Array.from({ length: 6 }, (_, n) => `ms-${n}`);
    const defs = caseDefinitions(
      [
        D("cl-9", "classification", "mined"),
        D("cl-1", "classification"),
        ...scIds.map((id) => D(id, "scope_accuracy", "flywheel")),
        ...ids.map((id) => D(id, "tool_selection", "mined")),
      ],
      KEY,
    );
    // precondition: in case order the keyed digests are NOT sorted (else the assertion below proves nothing)
    for (const list of [ids.map(kid), scIds.map(kid)]) expect(list).not.toEqual([...list].sort());
    const rows = [
      row("cl-9", "classification", 1),
      row("cl-1", "classification", 0),
      ...scIds.flatMap((id) => [row(id, "scope_accuracy", 1), row(id, "scope_prompt", 0.5)]),
      ...ids.slice(0, 8).map((id) => hit(id)),
    ];
    const first = write({ perCase: rows, defs, probedIds: ids.slice(0, 8), excludedIds: [], scopePromptIds: scIds }).baseline;
    // an append adds keys after the prior ones: sorted again
    const appended = write({ prior: first, perCase: ids.slice(8).map((id) => hit(id)), defs, probedIds: ids.slice(8), excludedIds: [], scopePromptIds: [] }).baseline;
    expect(Object.keys(appended.references!.tool_selection!)).toHaveLength(12);
    for (const b of [first, appended]) {
      for (const obj of [b, JSON.parse(JSON.stringify(b)) as EvalBaseline]) {
        expect(Object.keys(obj.references!)).toEqual(["tool_selection", "scope_prompt", "scope_accuracy", "classification"]);
        for (const m of Object.values(obj.references!)) {
          const keys = Object.keys(m!);
          expect(keys.length).toBeGreaterThan(1);
          expect(keys).toEqual([...keys].sort());
        }
      }
    }
  });

  describe("tool_selection hit streaks: a reference is 1 only after two consecutive hits", () => {
    const R1 = "2026-12-15T00:00:00.000Z";
    const R2 = "2026-12-16T00:00:00.000Z";
    const R3 = "2026-12-17T00:00:00.000Z";
    /** The streak record after ONE recorded run with these rows (every hit at a streak of 1). */
    const oneRun = (rows: CaseScore[], defs: ReadonlyMap<string, CaseDefinition> = defsA): StreakRecord =>
      nextStreakRecord({ prev: emptyStreakRecord(KEY_ID, SCORING_VERSION), perCase: rows, defs, keyId: KEY_ID, runAt: R1 });
    const streakOf = (r: StreakRecord, id: string, defs: ReadonlyMap<string, CaseDefinition> = defsA) => {
      const d = defs.get(definitionKey("tool_selection", id))!;
      return r.cases[d.id]?.streak;
    };
    const defOf = (id: string) => defsA.get(definitionKey("tool_selection", id))!;
    /** runA with t3 a hit (its reference from runA is 0). */
    const t3Hits = (): CaseScore[] => runA().map((r) => (r.caseId === "t3" ? hit("t3") : r));
    /** `refs` with the tool_selection reference of seed case `id` set to `score` (same definition). */
    const withPartialRef = (refs: CaseReferences, id: string, score: number): CaseReferences => ({
      ...refs,
      tool_selection: { ...refs.tool_selection, [caseIdDigest(id)]: { ...refs.tool_selection![caseIdDigest(id)]!, score } },
    });

    it("streak transitions: a hit counts on the previous recorded run only (same stamp, definition, key and scoring version); anything else is 0; unprobed cases are dropped", () => {
      const rows1 = [
        hit("t1"),
        miss("t2"),
        row("t3", "tool_selection", 0.5),
        { ...hit("t4"), excluded: true },
        row("m-easy", "tool_selection", 1, 0.8, { hitRound: 1, error: "TypeError: x" }),
        ...common(),
      ];
      const s1 = nextStreakRecord({ prev: emptyStreakRecord(KEY_ID, SCORING_VERSION), perCase: rows1, defs: defsA, keyId: KEY_ID, runAt: R1 });
      expect(s1).toMatchObject({ format: 1, keyId: KEY_ID, scoringVersion: SCORING_VERSION, lastRunAt: R1 });
      // only tool_selection rows are recorded: a hit is 1; miss, partial, excluded and errored are 0
      expect(Object.keys(s1.cases)).toHaveLength(5);
      expect(["t1", "t2", "t3", "t4", "m-easy"].map((id) => streakOf(s1, id))).toEqual([1, 0, 0, 0, 0]);
      expect(Object.keys(s1.cases)).toEqual(Object.keys(s1.cases).sort());
      for (const e of Object.values(s1.cases)) expect(e.lastRunAt).toBe(R1);
      // digests only: the id digest key and the definition digest
      expect(s1.cases[defOf("m-easy").id]!.def).toBe(defOf("m-easy").def);
      expect(JSON.stringify(s1)).not.toContain("m-easy");

      // second run: t1 hits again → 2; t2 hits after a miss → 1; t3 not probed → dropped
      const s2 = nextStreakRecord({ prev: s1, perCase: [hit("t1"), hit("t2")], defs: defsA, keyId: KEY_ID, runAt: R2 });
      expect(Object.keys(s2.cases)).toHaveLength(2);
      expect(["t1", "t2", "t3"].map((id) => streakOf(s2, id))).toEqual([2, 1, undefined]);
      // third: capped at 2; a miss resets to 0
      const s3 = nextStreakRecord({ prev: s2, perCase: [hit("t1"), miss("t2")], defs: defsA, keyId: KEY_ID, runAt: R3 });
      expect(["t1", "t2"].map((id) => streakOf(s3, id))).toEqual([2, 0]);

      // an entry not set by the record's last run does not count: it starts over at 1
      const t1 = defOf("t1");
      const stale: StreakRecord = { ...s2, cases: { [t1.id]: { def: t1.def, streak: 2, lastRunAt: R1 } } };
      expect(streakOf(nextStreakRecord({ prev: stale, perCase: [hit("t1")], defs: defsA, keyId: KEY_ID, runAt: R3 }), "t1")).toBe(1);
      // a changed definition, another key, another scoring version: start over at 1
      const changed: StreakRecord = { ...s2, cases: { ...s2.cases, [t1.id]: { def: "0".repeat(16), streak: 2, lastRunAt: R2 } } };
      expect(streakOf(nextStreakRecord({ prev: changed, perCase: [hit("t1")], defs: defsA, keyId: KEY_ID, runAt: R3 }), "t1")).toBe(1);
      expect(streakOf(nextStreakRecord({ prev: { ...s2, keyId: localKeyId(KEY2) }, perCase: [hit("t1")], defs: defsA, keyId: KEY_ID, runAt: R3 }), "t1")).toBe(1);
      expect(streakOf(nextStreakRecord({ prev: { ...s2, scoringVersion: SCORING_VERSION - 1 }, perCase: [hit("t1")], defs: defsA, keyId: KEY_ID, runAt: R3 }), "t1")).toBe(1);
      // sanity: the same previous record, unchanged, carries
      expect(streakOf(nextStreakRecord({ prev: s2, perCase: [hit("t1")], defs: defsA, keyId: KEY_ID, runAt: R3 }), "t1")).toBe(2);
    });

    it("parse: a good record reads back; absent, not JSON, another format / key / scoring version or a wrong shape read as EMPTY with one plain line, never a refusal", () => {
      const good = oneRun(runA());
      expect(parseStreakRecord(JSON.stringify(good, null, 2) + "\n", KEY_ID, SCORING_VERSION)).toEqual({ record: good, line: null });
      const empty = emptyStreakRecord(KEY_ID, SCORING_VERSION);
      expect(empty).toEqual({ format: 1, keyId: KEY_ID, scoringVersion: SCORING_VERSION, lastRunAt: "", cases: {} });
      const tail =
        "an empty or lost record only delays raising a miss reference to 1 (that needs two consecutive hits); it never raises or lowers a reference by itself.";
      expect(parseStreakRecord(null, KEY_ID, SCORING_VERSION)).toEqual({
        record: empty,
        line: `[eval-gate] streak record ${STREAK_RECORD_PATH}: none existed, so it started empty (no case had a hit streak) and this run created it (mode 600, never committed); ${tail}`,
      });
      const bad = (text: string, why: string) =>
        expect(parseStreakRecord(text, KEY_ID, SCORING_VERSION)).toEqual({
          record: empty,
          line: `[eval-gate] streak record data/eval-gate/streaks.json ${why}, so it is read as empty (no case has a hit streak) and replaced by the next recorded run; ${tail}`,
        });
      const [digest, entry] = Object.entries(good.cases)[0]!;
      const shape = "is malformed (a case entry is not a 16-hex digest with a 16-hex def, a streak of 0, 1 or 2 and a lastRunAt string)";
      bad("{not json", "is not valid JSON");
      bad("", "is not valid JSON");
      bad("[]", "is not an object");
      bad("null", "is not an object");
      bad(JSON.stringify({ ...good, format: 2 }), "has another format (expected 1)");
      bad(JSON.stringify({ ...good, keyId: localKeyId(KEY2) }), "was made with another local definition key");
      bad(JSON.stringify({ ...good, scoringVersion: SCORING_VERSION - 1 }), `comes from another scoring version (expected ${SCORING_VERSION})`);
      bad(JSON.stringify({ ...good, lastRunAt: 5 }), "is malformed (lastRunAt is not a string)");
      bad(JSON.stringify({ ...good, cases: [] }), "is malformed (cases is not an object)");
      bad(JSON.stringify({ ...good, cases: { [digest]: { ...entry, streak: 3 } } }), shape);
      bad(JSON.stringify({ ...good, cases: { [digest]: { ...entry, def: "not-hex" } } }), shape);
      bad(JSON.stringify({ ...good, cases: { "t1-plain-id": entry } }), shape);
      bad(JSON.stringify({ ...good, cases: { [digest]: { ...entry, lastRunAt: null } } }), shape);
      // the line never quotes the file's content
      expect(parseStreakRecord('{"secret-ish": 1', KEY_ID, SCORING_VERSION).line).not.toContain("secret-ish");
    });

    it("raise only at a streak of 2 on append and PASS adoption; a FAIL writes no reference but records the streaks; an experiment, an errored probe or a DRY run records nothing", () => {
      const base = refA();
      expect(base.references!.tool_selection![caseIdDigest("t3")]!.score).toBe(0);
      // first hit in a row: the reference of 0 stays
      const once = write({ prior: base, perCase: t3Hits(), streaks: oneRun(t3Hits()) });
      expect(once.baseline.references!.tool_selection![caseIdDigest("t3")]!.score).toBe(0);
      expect([once.raisedFromMiss, once.kept, once.added]).toEqual([0, 10, 0]);
      // second consecutive hit: raised to 1 (weight and date from this run; source and definition kept)
      const twice = write({ prior: base, perCase: t3Hits(), capturedAt: "2026-12-16T09:00:00.000Z", streaks: twoHitStreaks(t3Hits(), defsA) });
      expect(twice.baseline.references!.tool_selection![caseIdDigest("t3")]).toEqual({
        ...base.references!.tool_selection![caseIdDigest("t3")]!,
        score: 1,
        at: "2026-12-16",
      });
      expect([twice.raisedFromMiss, twice.kept, twice.added, twice.rereferenced]).toEqual([1, 9, 0, 0]);
      expect(baselineWriteLine(twice, "append")).toContain("raised from miss: 1 (two consecutive hits)");

      // PASS adoption: the same rule
      const adopt = (streaks: StreakRecord) =>
        adoptionOnPass({
          action: "pass",
          epsilonFlag: false,
          promptEpsilonFlag: false,
          experiment: false,
          keyId: KEY_ID,
          readFresh: () => base,
          next: (prior) => write({ prior, perCase: t3Hits(), streaks }),
        });
      expect(adopt(oneRun(t3Hits()))).toEqual({ line: "[eval-gate] baseline unchanged: every scored case already has a reference." });
      const raised = adopt(twoHitStreaks(t3Hits(), defsA))!;
      expect(raised.write!.references!.tool_selection![caseIdDigest("t3")]!.score).toBe(1);
      expect(raised.line).toBe(
        "[eval-gate] baseline gained no new reference from this PASS; raised from miss: 1 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
      );
      // a FAIL and an experiment write no reference
      for (const action of ["fail", "refuse"] as const) {
        expect(adoptionOnPass({ action, epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: KEY_ID, readFresh: () => base, next: () => twice })).toBeNull();
      }
      expect(adoptionOnPass({ action: "pass", epsilonFlag: false, promptEpsilonFlag: false, experiment: true, keyId: KEY_ID, readFresh: () => base, next: () => twice })!.write).toBeUndefined();

      // when the streak record is written
      const cmp = compareShared(base.references!, t3Hits(), defsA);
      const inputs = { updateBaseline: false, promptRefusal: null, driftError: null, floorRefusal: null, shared: cmp };
      const plan = (o: Partial<Parameters<typeof streakRecordWrite>[0]> = {}) =>
        streakRecordWrite({ run: true, experiment: false, erroredProbes: 0, action: "pass", inputs, ...o });
      expect(plan()).toBe(true);
      expect(plan({ action: "fail" })).toBe(true);
      expect(plan({ action: "capture", inputs: { ...inputs, updateBaseline: true, shared: null } })).toBe(true);
      // no verdict only for drift or the shared-case floor: its outcomes are real
      expect(plan({ action: "refuse", inputs: { ...inputs, driftError: "drift" } })).toBe(true);
      expect(plan({ action: "refuse", inputs: { ...inputs, floorRefusal: "too few" } })).toBe(true);
      // any other no-verdict: not written
      expect(plan({ action: "refuse" })).toBe(false);
      expect(plan({ action: "refuse", inputs: { ...inputs, updateBaseline: true, shared: null, driftError: "drift" } })).toBe(false);
      expect(plan({ action: "refuse", inputs: { ...inputs, shared: null, driftError: "drift" } })).toBe(false);
      expect(plan({ action: "refuse", inputs: { ...inputs, promptRefusal: "prompt", floorRefusal: "too few" } })).toBe(false);
      // an experiment, an errored probe or a DRY run: never, whatever the verdict
      for (const action of ["pass", "fail", "capture"] as const) {
        expect(plan({ action, experiment: true })).toBe(false);
        expect(plan({ action, erroredProbes: 1 })).toBe(false);
        expect(plan({ action, run: false })).toBe(false);
      }
    });

    it("an append or a PASS adoption never lowers a reference of an unchanged definition, and a write that would throws", () => {
      const base = refA();
      // t1 (reference 1) misses, p reference 0.5 stays even for a confirmed hit (only a 0 is raised)
      const missesT1 = runA().map((r) => (r.caseId === "t1" ? miss("t1") : r));
      const w = write({ prior: base, perCase: missesT1, streaks: twoHitStreaks(missesT1, defsA) });
      expect(w.baseline.references!.tool_selection![caseIdDigest("t1")]).toEqual(base.references!.tool_selection![caseIdDigest("t1")]);
      expect([w.raisedFromMiss, w.kept]).toEqual([0, 10]);
      const adopted = adoptionOnPass({
        action: "pass", epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: KEY_ID,
        readFresh: () => base,
        next: (prior) => write({ prior, perCase: missesT1, streaks: twoHitStreaks(missesT1, defsA) }),
      });
      expect(adopted).toEqual({ line: "[eval-gate] baseline unchanged: every scored case already has a reference." });
      const partial = withPartialRef(base.references!, "t2", 0.5);
      const kept = write({ prior: { ...base, references: partial }, streaks: twoHitStreaks(runA(), defsA) });
      expect(kept.baseline.references!.tool_selection![caseIdDigest("t2")]!.score).toBe(0.5);

      // the assertion: lowering a reference of the same definition throws; another definition or an equal score does not
      const refs = base.references!;
      const lowered = withPartialRef(refs, "t1", 0);
      expect(() => assertReferencesNotLowered(refs, lowered)).toThrow(
        `tool_selection reference ${caseIdDigest("t1")} would be lowered from 1 to 0; an append or a PASS adoption never lowers a reference`,
      );
      const t1 = refs.tool_selection![caseIdDigest("t1")]!;
      const otherDef = { ...lowered, tool_selection: { ...lowered.tool_selection, [caseIdDigest("t1")]: { ...t1, score: 0, def: "0".repeat(16) } } };
      expect(() => assertReferencesNotLowered(refs, otherDef)).not.toThrow();
      expect(() => assertReferencesNotLowered(refs, refs)).not.toThrow();
      expect(() => assertReferencesNotLowered(undefined, lowered)).not.toThrow();
      // the PASS adoption runs it on what it would write
      expect(() =>
        adoptionOnPass({
          action: "pass", epsilonFlag: false, promptEpsilonFlag: false, experiment: false, keyId: KEY_ID,
          readFresh: () => base,
          next: () => ({ ...w, baseline: { ...w.baseline, references: lowered }, added: 1 }),
        }),
      ).toThrow("would be lowered from 1 to 0");
    });

    it("a new case's hit is written 0 with a streak of 1; a reset with no previous run writes every tool_selection reference 0; after a scored hit run, a reset writes the second hit 1", () => {
      const base = refA();
      // a new flywheel case hits once: referenced 0, counted as waiting
      const firstHit = runB().map((r) => (r.caseId === "flywheel-auto-9" ? hit("flywheel-auto-9") : r));
      const streaks = nextStreakRecord({ prev: emptyStreakRecord(KEY_ID, SCORING_VERSION), perCase: firstHit, defs: defsB, keyId: KEY_ID, runAt: R1 });
      expect(streakOf(streaks, "flywheel-auto-9", defsB)).toBe(1);
      const w = write({ prior: base, perCase: firstHit, defs: defsB, probedIds: probed(firstHit), streaks });
      expect(w.baseline.references!.tool_selection![kid("flywheel-auto-9")]!.score).toBe(0);
      expect([w.added, w.waitingForSecondHit, w.raisedFromMiss]).toEqual([1, 1, 0]);
      expect(baselineWriteLine(w, "append")).toBe(
        "[eval-gate] references: added 1, re-referenced 0 changed case(s), kept 9 unchanged; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 1 (commit src/tuning/eval-baseline.json)",
      );
      // a changed definition is re-referenced the same way
      const defsChanged = caseDefinitions([...seedDefs.map((d) => (d.case_id === "t1" ? D("t1", "tool_selection", "seed", ["other_tool"]) : d)), D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY);
      const rerun = write({ prior: base, defs: defsChanged, streaks: oneRun(runA(), defsChanged) });
      expect(rerun.rereferenced).toBe(1);
      expect(rerun.baseline.references!.tool_selection![caseIdDigest("t1")]!.score).toBe(0);
      expect(rerun.waitingForSecondHit).toBe(1);

      // reset with no previous recorded run: every tool_selection reference is 0; other categories take this run's scores
      const reset0 = write({ prior: base, mode: "reset", streaks: oneRun(runA()) });
      expect(Object.values(reset0.baseline.references!.tool_selection!).map((r) => r.score)).toEqual([0, 0, 0, 0, 0]);
      expect([reset0.discarded, reset0.waitingForSecondHit, reset0.raisedFromMiss]).toEqual([10, 4, 0]);
      for (const cat of ["scope_accuracy", "scope_prompt", "classification"] as const) {
        expect(reset0.baseline.references![cat]).toEqual(base.references![cat]);
      }
      // after a scored run in which they hit, the second hit is written 1 (t3 missed: 0)
      const reset2 = write({ prior: base, mode: "reset", streaks: twoHitStreaks(runA(), defsA) });
      expect(reset2.baseline.references!.tool_selection).toEqual(base.references!.tool_selection);
      expect(reset2.baseline.references!.tool_selection![caseIdDigest("t1")]!.score).toBe(1);
      expect(reset2.baseline.references!.tool_selection![caseIdDigest("t3")]!.score).toBe(0);
      expect([reset2.waitingForSecondHit, reset2.raisedFromMiss]).toEqual([0, 0]);
      // a record made with another key confirms nothing
      const reset2k = write({ prior: base, mode: "reset", streaks: twoHitStreaks(runA(), defsA, localKeyId(KEY2)) });
      expect(Object.values(reset2k.baseline.references!.tool_selection!).map((r) => r.score)).toEqual([0, 0, 0, 0, 0]);
    });

    it("a new rated case that hit once leaves the next compare's composites exactly as without it", () => {
      const base = refA();
      const rated = runB().map((r) => (r.caseId === "flywheel-auto-9" ? hit("flywheel-auto-9") : r));
      const firstStreaks = nextStreakRecord({ prev: emptyStreakRecord(KEY_ID, SCORING_VERSION), perCase: rated, defs: defsB, keyId: KEY_ID, runAt: R1 });
      const withIt = write({ prior: base, perCase: rated, defs: defsB, probedIds: probed(rated), streaks: firstStreaks }).baseline.references!;
      expect(withIt.tool_selection![kid("flywheel-auto-9")]).toBeDefined();
      // the next run: the rated case hits again, t2 misses (so the scored mean is not all ones)
      const next = rated.map((r) => (r.caseId === "t2" ? miss("t2") : r));
      const a = compareShared(withIt, next, defsB);
      const b = compareShared(base.references!, next, defsB);
      expect(a.candidate.compositeScore).toBe(b.candidate.compositeScore);
      expect(a.incumbent.compositeScore).toBe(b.incumbent.compositeScore);
      expect(a.scoredToolWeight).toBe(b.scoredToolWeight);
      expect(a.notReproduced.hitNow).toBe(b.notReproduced.hitNow + 1);
    });

    it("after a reset that wrote every tool_selection reference 0, a compare refuses before the spend and names one more capture run; that capture run is not refused before the spend, reaches a capture and raises every case that hits again", async () => {
      const ids = Array.from({ length: 40 }, (_, k) => `w-${k}`);
      const defs = caseDefinitions(ids.map((id) => D(id, "tool_selection")), KEY);
      const hits = (): CaseScore[] => ids.map((id) => hit(id));
      const freeRun = async () => ({
        perCase: hits(),
        reachability: { casesExcluded: 0, excludedCases: [], slotsOffered: 0, slotsNotRegistered: 0, slotsScopedOut: 0 },
      });
      // the reset run: every case hit once; its streak record is written (a capture), every reference is 0
      const capturePlan = { run: true, experiment: false, erroredProbes: 0, action: "capture" as const };
      const captureInputs = { updateBaseline: true, promptRefusal: null, driftError: null, floorRefusal: null, shared: null };
      expect(streakRecordWrite({ ...capturePlan, inputs: captureInputs })).toBe(true);
      const rec1 = nextStreakRecord({ prev: emptyStreakRecord(KEY_ID, SCORING_VERSION), perCase: hits(), defs, keyId: KEY_ID, runAt: R1 });
      const reset = write({ prior: {}, mode: "reset", perCase: hits(), defs, probedIds: ids, scopePromptIds: [], streaks: rec1, capturedAt: R1 });
      expect(Object.values(reset.baseline.references!.tool_selection!).map((r) => r.score)).toEqual(ids.map(() => 0));
      expect(reset.waitingForSecondHit).toBe(40);
      expect(baselineWriteLine(reset, "reset").endsWith(`(commit src/tuning/eval-baseline.json); then ${SECOND_HIT_REMEDY}`)).toBe(true);

      // a default compare: refused before the spend by the scored-weight floor, with the way out
      expect(await preSpendPopulationRefusal(reset.baseline, freeRun, defs)).toBe(
        "too few reproducible tool_selection references (scored tool_selection weight 0.00, need >= 30.0; 40 not reproduced, not scored); run npm run eval:gate -- --run --update-baseline once more (run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first): a tool_selection reference of 0 becomes 1 only when its case hits in two consecutive recorded runs; then run the compare again; " + floorCause(0, 0),
      );

      // the way out, --run --update-baseline: the pre-spend baseline check lets it through, and the
      // pre-spend population and floor check runs for a compare only (gate-scope.test.ts pins that
      // condition in the script: `if (!doCapture && !experiment) {`)
      expect(preSpendRefusal({ run: true, updateBaseline: true, experiment: false, baseline: reset.baseline, baselinePath: "src/tuning/eval-baseline.json" })).toBeNull();
      // after the paid run it is a capture although the floor would refuse a compare
      const second = hits().map((r) => (r.caseId === "w-0" ? miss("w-0") : r));
      const cmp = compareShared(reset.baseline.references!, second, defs);
      expect(sharedFloorRefusal(cmp)).not.toBeNull();
      const d = gateDecision({
        updateBaseline: true,
        captureRefusal: baselineCaptureRefusal(40, 40, 0, 0),
        erroredRefusal: null,
        promptRefusal: null,
        driftError: null,
        floorRefusal: sharedFloorRefusal(cmp),
        shared: cmp,
        epsilon: 2,
        promptEpsilon: SCOPE_PROMPT_EPSILON,
      });
      expect(d).toEqual({ action: "capture", reasons: [] });
      expect(streakRecordWrite({ ...capturePlan, action: d.action, inputs: captureInputs })).toBe(true);
      // its write raises every case that hit again; the one that missed stays 0
      const rec2 = nextStreakRecord({ prev: rec1, perCase: second, defs, keyId: KEY_ID, runAt: R2 });
      const app = write({ prior: reset.baseline, perCase: second, defs, probedIds: ids, scopePromptIds: [], streaks: rec2, capturedAt: R2 });
      expect([app.raisedFromMiss, app.kept, app.added, app.waitingForSecondHit]).toEqual([39, 1, 0, 0]);
      const after = app.baseline.references!.tool_selection!;
      expect(after[caseIdDigest("w-0")]!.score).toBe(0);
      for (const id of ids.slice(1)) expect(after[caseIdDigest(id)]!.score).toBe(1);
      // ...and the next compare is no longer refused before the spend
      expect(await preSpendPopulationRefusal(app.baseline, freeRun, defs)).toBeNull();
    });

    it("the scored-weight floor names one more capture run only when references are not reproduced", () => {
      const ids = ["t1", "t2", "t4"];
      const b1 = write({ perCase: ids.map((id) => hit(id)), probedIds: ids, scopePromptIds: [] }).baseline;
      const without = compareShared(b1.references!, ids.map((id) => hit(id)), defsA);
      expect(without.notReproduced.total).toBe(0);
      expect(sharedFloorRefusal(without)).toBe(
        `too few reproducible tool_selection references (scored tool_selection weight 3.00, need >= 30.0; 0 not reproduced, not scored); ${floorCause(0, 0)}`,
      );
      // t3 added after its first hit: a reference of 0, not reproduced
      const b2 = write({ prior: b1, perCase: [hit("t3")], probedIds: ["t3"], scopePromptIds: [], streaks: oneRun([hit("t3")]) }).baseline;
      const withOne = compareShared(b2.references!, [...ids, "t3"].map((id) => hit(id)), defsA);
      expect(withOne.notReproduced.total).toBe(1);
      expect(sharedFloorRefusal(withOne)).toBe(
        `too few reproducible tool_selection references (scored tool_selection weight 3.00, need >= 30.0; 1 not reproduced, not scored); ${SECOND_HIT_REMEDY}; then run the compare again; ${floorCause(0, 0)}`,
      );
    });

    it("a partial tool_selection score is never written as a reference: a new case in append and in reset, and a changed definition, are written 0", () => {
      const defsP = caseDefinitions([...seedDefs, D("m-easy", "tool_selection", "mined"), D("p-new", "tool_selection"), ...otherDefs], KEY);
      const rows = (): CaseScore[] => [...runA(), row("p-new", "tool_selection", 0.5)];
      const base = refA();
      // every hit of the run at two consecutive hits: only the partial is in question
      const app = write({ prior: base, perCase: rows(), defs: defsP, probedIds: probed(rows()), streaks: twoHitStreaks(rows(), defsP) });
      expect(app.baseline.references!.tool_selection![caseIdDigest("p-new")]!.score).toBe(0);
      expect([app.added, app.waitingForSecondHit]).toEqual([1, 0]);
      const reset = write({ prior: base, mode: "reset", perCase: rows(), defs: defsP, probedIds: probed(rows()), streaks: twoHitStreaks(rows(), defsP) });
      expect(reset.baseline.references!.tool_selection![caseIdDigest("p-new")]!.score).toBe(0);
      expect(reset.baseline.references!.tool_selection![caseIdDigest("t1")]!.score).toBe(1);
      // a changed definition that scored 0.5
      const defsC1 = caseDefinitions([...seedDefs.map((d) => (d.case_id === "t1" ? D("t1", "tool_selection", "seed", ["other_tool"]) : d)), D("m-easy", "tool_selection", "mined"), ...otherDefs], KEY);
      const partialT1 = runA().map((r) => (r.caseId === "t1" ? row("t1", "tool_selection", 0.5) : r));
      const changed = write({ prior: base, perCase: partialT1, defs: defsC1, streaks: twoHitStreaks(partialT1, defsC1) });
      expect(changed.rereferenced).toBe(1);
      expect(changed.baseline.references!.tool_selection![caseIdDigest("t1")]!.score).toBe(0);
      // other categories still take a partial score (scope_accuracy 0.5)
      expect(reset.baseline.references!.scope_accuracy![caseIdDigest("sc-2")]!.score).toBe(0.5);
    });

    it("the write line counts raised and waiting cases, zero included, in every mode", () => {
      const w = { baseline: {}, added: 2, rereferenced: 1, kept: 7, discarded: 3, raisedFromMiss: 4, waitingForSecondHit: 5 };
      const tail = "; raised from miss: 4 (two consecutive hits); new, waiting for a second hit: 5 (commit src/tuning/eval-baseline.json)";
      expect(baselineWriteLine(w, "append")).toBe(`[eval-gate] references: added 2, re-referenced 1 changed case(s), kept 7 unchanged${tail}`);
      expect(baselineWriteLine(w, "pass")).toBe(`[eval-gate] baseline gained 2 reference(s), re-referenced 1 changed case(s) from this PASS${tail}`);
      // a reset or a first capture with cases waiting says how they become 1 (one more capture run)
      const remedy =
        "; then run npm run eval:gate -- --run --update-baseline once more (run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first): a tool_selection reference of 0 becomes 1 only when its case hits in two consecutive recorded runs";
      expect(`; then ${SECOND_HIT_REMEDY}`).toBe(remedy);
      expect(baselineWriteLine(w, "reset")).toBe(`[eval-gate] RESET: 3 reference(s) discarded, 3 written${tail}${remedy}`);
      expect(baselineWriteLine(w, "append", true)).toBe(
        `[eval-gate] first per-case capture: src/tuning/eval-baseline.json held no per-case references (it was absent or an older aggregate-only file); its old content was replaced in place, not moved beside it (git history keeps it if it was committed). references: added 2, re-referenced 1 changed case(s), kept 7 unchanged${tail}${remedy}`,
      );
      const zero = { ...w, raisedFromMiss: 0, waitingForSecondHit: 0 };
      const zeroTail = "; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)";
      expect(baselineWriteLine(zero, "append")).toBe(
        "[eval-gate] references: added 2, re-referenced 1 changed case(s), kept 7 unchanged; raised from miss: 0 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
      );
      // nothing waiting: no remedy, in a reset or a first capture
      expect(baselineWriteLine(zero, "reset")).toBe(`[eval-gate] RESET: 3 reference(s) discarded, 3 written${zeroTail}`);
      expect(baselineWriteLine(zero, "append", true).endsWith(`kept 7 unchanged${zeroTail}`)).toBe(true);
      expect(baselineWriteLine({ ...zero, added: 0, rereferenced: 0, raisedFromMiss: 1 }, "pass")).toBe(
        "[eval-gate] baseline gained no new reference from this PASS; raised from miss: 1 (two consecutive hits); new, waiting for a second hit: 0 (commit src/tuning/eval-baseline.json)",
      );
    });
  });
});

describe("F1 local definition key (read, plan; the script owns the file)", () => {
  const seedOnly = (): EvalBaseline => ({
    ...goodBaseline(),
    references: { tool_selection: { "0123456789abcdef": { score: 1, weight: 1, source: "seed", def: "0123456789abcdef", at: "2026-12-14" } } },
  });
  const keyed = (): EvalBaseline => ({
    ...goodBaseline(),
    definitionKeyId: KEY_ID,
    references: { classification: { "0123456789abcdef": { score: 1, weight: 1, source: "flywheel", def: "0123456789abcdef", at: "2026-12-14" } } },
  });
  /** A key file of mode 600 (regular file bits included). */
  const file600 = (text: string) => () => ({ text, mode: 0o100600 });

  it("readLocalKey: absent, a valid key (64 lowercase hex, optional final newline), or unusable with a reason that never quotes the text", () => {
    expect(readLocalKey(() => null)).toEqual({ state: "absent" });
    for (const text of [KEY_HEX, `${KEY_HEX}\n`]) {
      const r = readLocalKey(file600(text));
      expect(r.state).toBe("ok");
      // the same key: the same digest
      const m = { case_id: "m-1", category: "tool_selection" as const, expected: { tools: ["x"] } };
      expect(keyedDefinitionDigest((r as { key: LocalDefinitionKey }).key, m, MESSAGE_WORD)).toBe(keyedDefinitionDigest(KEY, m, MESSAGE_WORD));
    }
    for (const text of ["", KEY_HEX.toUpperCase(), KEY_HEX.slice(1), `${KEY_HEX}0`, ` ${KEY_HEX}`, `${KEY_HEX}\n\n`, `${KEY_HEX.slice(2)}zz`]) {
      expect(readLocalKey(file600(text))).toEqual({ state: "unusable", reason: "not 64 hex characters" });
    }
    // owner-only modes are fine (0400 too)
    expect(readLocalKey(() => ({ text: KEY_HEX, mode: 0o100400 })).state).toBe("ok");
    expect(
      readLocalKey(() => {
        throw Object.assign(new Error("synthetic"), { code: "EACCES" });
      }),
    ).toEqual({ state: "unusable", reason: "unreadable (EACCES)" });
    expect(LOCAL_KEY_PATH).toBe("data/eval-gate/definition-key");
  });

  it("holdsKeyedReferences: a format-2 baseline with at least one mined or flywheel reference", () => {
    expect(holdsKeyedReferences(keyed())).toBe(true);
    expect(holdsKeyedReferences(seedOnly())).toBe(false);
    expect(holdsKeyedReferences(goodBaseline())).toBe(false);
    expect(holdsKeyedReferences({ overall: 80, scoringVersion: 4 })).toBe(false);
    expect(holdsKeyedReferences(null)).toBe(false);
    expect(holdsKeyedReferences(new SyntaxError("x"))).toBe(false);
  });

  it("a compare or an append against mined / flywheel references with no usable key refuses before spend — never 'all changed, re-reference'", () => {
    // G3: it names the move-aside step (what, where), the capture tree, the two capture runs a rebuild takes and what to commit
    expect(LOCAL_KEY_LOST).toBe(
      "the local definition key (data/eval-gate/definition-key) is missing, unreadable or malformed, so the references of rated and mined cases cannot be matched (they are never re-referenced as changed); if another checkout holds the key these references were made with, copy its data/eval-gate/definition-key here (mode 600) and rerun; only if that key is gone, rebuild every reference: if a key file is at data/eval-gate/definition-key, first rename it within the same folder (for example to definition-key.old; the gate never overwrites a key file and makes a new one only where none exists), then rebuild in two capture runs: npm run eval:gate -- --run --reset-baseline (run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first), then run npm run eval:gate -- --run --update-baseline once more (run it on a tree whose model-visible text (prompts, tool descriptions, model ids) equals the live build: stash the candidate change first): a tool_selection reference of 0 becomes 1 only when its case hits in two consecutive recorded runs; commit src/tuning/eval-baseline.json after each",
    );
    expect(LOCAL_KEY_MISMATCH.endsWith(`then rebuild in two capture runs: npm run eval:gate -- --run --reset-baseline (${CAPTURE_TREE_NOTE}), then ${SECOND_HIT_REMEDY}; commit src/tuning/eval-baseline.json after each`)).toBe(true);
    // K1: copying the key that made the references comes first (it costs nothing); a rebuild only without it
    for (const r of [LOCAL_KEY_LOST, LOCAL_KEY_MISMATCH]) {
      const copy = r.indexOf("if another checkout holds the key these references were made with, copy its data/eval-gate/definition-key here (mode 600) and rerun; only if that key is gone, rebuild every reference:");
      expect(copy).toBeGreaterThan(-1);
      expect(r.indexOf("rebuild every reference")).toBeGreaterThan(copy);
    }
    expect(LOCAL_KEY_MISMATCH).not.toContain("cannot be compared or appended to here");
    for (const mode of ["compare", "append"] as const) {
      for (const key of [{ state: "absent" as const }, { state: "unusable" as const, reason: "not 64 hex characters" }]) {
        expect(localKeyPlan({ mode, baseline: keyed(), key })).toEqual({ action: "refuse", reason: LOCAL_KEY_LOST });
        // a baseline made with a key (its id recorded) needs it even with seed references only
        const seedWithId = { ...goodBaseline(), definitionKeyId: KEY_ID };
        expect(localKeyPlan({ mode, baseline: seedWithId, key })).toEqual({ action: "refuse", reason: LOCAL_KEY_LOST });
      }
    }
  });

  it("G4 N6: a key file open to group or others is refused in every mode before spend — never used, never overwritten", () => {
    for (const mode of [0o100644, 0o100640, 0o100604, 0o100660, 0o100601]) {
      const r = readLocalKey(() => ({ text: KEY_HEX, mode }));
      expect(r).toEqual({ state: "exposed", mode: mode & 0o777 });
      for (const m of ["compare", "append", "reset", "experiment"] as const) {
        expect(localKeyPlan({ mode: m, baseline: null, key: r })).toEqual({
          action: "refuse",
          reason: `the local definition key (data/eval-gate/definition-key) has mode ${(mode & 0o777).toString(8).padStart(4, "0")}: users other than its owner have permissions on it, so it is never used; make it readable by its owner only, from the repository root: chmod 600 data/eval-gate/definition-key, then rerun`,
        });
      }
    }
    // even a malformed text: the mode is judged first, the text never quoted
    expect(readLocalKey(() => ({ text: "zz", mode: 0o100644 }))).toEqual({ state: "exposed", mode: 0o644 });
  });

  it("seed references only: no key needed — an absent key is simply made (nothing depends on an older one)", () => {
    for (const mode of ["compare", "append"] as const) {
      expect(localKeyPlan({ mode, baseline: seedOnly(), key: { state: "absent" } })).toEqual({ action: "create" });
    }
  });

  it("a key is made by a first full capture and by --reset-baseline when none exists; an existing readable key is kept", () => {
    expect(localKeyPlan({ mode: "append", baseline: null, key: { state: "absent" } })).toEqual({ action: "create" });
    expect(localKeyPlan({ mode: "append", baseline: { overall: 78.6, scoringVersion: 4 }, key: { state: "absent" } })).toEqual({ action: "create" });
    expect(localKeyPlan({ mode: "reset", baseline: keyed(), key: { state: "absent" } })).toEqual({ action: "create" });
    for (const mode of ["compare", "append", "reset", "experiment"] as const) {
      expect(localKeyPlan({ mode, baseline: keyed(), key: { state: "ok", key: KEY } })).toEqual({ action: "use", key: KEY });
    }
    // G1: another valid key refuses a compare or an append; a reset or an experiment uses it
    for (const mode of ["compare", "append"] as const) {
      expect(localKeyPlan({ mode, baseline: keyed(), key: { state: "ok", key: KEY2 } })).toEqual({ action: "refuse", reason: LOCAL_KEY_MISMATCH });
    }
    for (const mode of ["reset", "experiment"] as const) {
      expect(localKeyPlan({ mode, baseline: keyed(), key: { state: "ok", key: KEY2 } })).toEqual({ action: "use", key: KEY2 });
    }
  });

  it("an unusable key file is never overwritten: where a key would be made, the run refuses and says to move it aside", () => {
    const bad = { state: "unusable" as const, reason: "unreadable (EACCES)" };
    const reason =
      "the local definition key (data/eval-gate/definition-key) is unreadable (EACCES) and is never overwritten; move it aside and rerun (a new key is made when none exists)";
    expect(localKeyPlan({ mode: "reset", baseline: keyed(), key: bad })).toEqual({ action: "refuse", reason });
    expect(localKeyPlan({ mode: "append", baseline: null, key: bad })).toEqual({ action: "refuse", reason });
    expect(localKeyPlan({ mode: "compare", baseline: seedOnly(), key: bad })).toEqual({ action: "refuse", reason });
  });

  it("an experiment never makes a key: without a usable one its per-case rows carry no reference", () => {
    expect(localKeyPlan({ mode: "experiment", baseline: keyed(), key: { state: "absent" } })).toEqual({ action: "none" });
    expect(localKeyPlan({ mode: "experiment", baseline: null, key: { state: "unusable", reason: "x" } })).toEqual({ action: "none" });
  });
});

describe("writePrivateFile (the one writer of the local key and the streak record)", () => {
  let root: string;
  let n = 0;
  let dir: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "gate-private-"));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });
  /** A fresh folder per check. */
  const fresh = () => {
    dir = join(root, `d${n++}`);
    mkdirSync(dir);
    return dir;
  };
  const realDeps = (calls: string[] = []): PrivateFileDeps => {
    const log =
      <A extends unknown[], R>(name: string, f: (...a: A) => R) =>
      (...a: A): R => {
        calls.push(name);
        return f(...a);
      };
    return {
      openSync: log("open", (p: string, flags: number, mode: number) => openSync(p, flags, mode)),
      fchmodSync: log("fchmod", (fd: number, mode: number) => fchmodSync(fd, mode)),
      writeSync: log("write", (fd: number, text: string) => writeSync(fd, text)),
      fsyncSync: log("fsync", (fd: number) => fsyncSync(fd)),
      closeSync: log("close", (fd: number) => closeSync(fd)),
      linkSync: log("link", (a: string, b: string) => linkSync(a, b)),
      renameSync: log("rename", (a: string, b: string) => renameSync(a, b)),
      rmSync: log("rm", (p: string, o: { force: true }) => rmSync(p, o)),
      constants: fsConstants,
      tempTag: () => "42.abc",
    };
  };
  const modeOf = (p: string) => statSync(p).mode & 0o777;

  it("create-only: writes the file whole with mode 600, flushed before it is closed, hard-linked into place; the temp name is gone", () => {
    const d = fresh();
    const key = join(d, "definition-key");
    const calls: string[] = [];
    writePrivateFile(key, "k\n", realDeps(calls), "create-only");
    expect(readFileSync(key, "utf8")).toBe("k\n");
    expect(modeOf(key)).toBe(0o600);
    expect(readdirSync(d)).toEqual(["definition-key"]);
    expect(calls).toEqual(["open", "fchmod", "write", "fsync", "close", "link", "rm"]);
    // the fix line the key's mode messages name
    expect(LOCAL_KEY_MODE_FIX).toBe(`chmod 600 ${LOCAL_KEY_PATH}`);
  });

  it("create-only never replaces or truncates an existing target, nor follows a link there; the temp name is gone after the refused link step", () => {
    const d = fresh();
    const key = join(d, "definition-key");
    writeFileSync(key, "old key\n");
    chmodSync(key, 0o600);
    expect(() => writePrivateFile(key, "new\n", realDeps(), "create-only")).toThrow(/EEXIST/);
    expect(readFileSync(key, "utf8")).toBe("old key\n");
    expect(readdirSync(d)).toEqual(["definition-key"]);
    // a link at the target: refused, the link and the file it names untouched
    const other = join(d, "other");
    writeFileSync(other, "other\n");
    const linked = join(d, "linked-key");
    symlinkSync(other, linked);
    expect(() => writePrivateFile(linked, "new\n", realDeps(), "create-only")).toThrow(/EEXIST/);
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
    expect(readFileSync(other, "utf8")).toBe("other\n");
    expect(readdirSync(d).sort()).toEqual(["definition-key", "linked-key", "other"]);
    // a link already at the temp name: never followed (exclusive, no-follow open)
    const victim = join(d, "victim");
    writeFileSync(victim, "victim\n");
    symlinkSync(victim, join(d, "fresh-key.42.abc.tmp"));
    expect(() => writePrivateFile(join(d, "fresh-key"), "new\n", realDeps(), "create-only")).toThrow(/EEXIST/);
    expect(readFileSync(victim, "utf8")).toBe("victim\n");
    expect(readdirSync(d)).not.toContain("fresh-key");
  });

  it("a regular file already at the temp name: the call fails with EEXIST, nothing is written to that file, and the file at the temp name is removed", () => {
    for (const [name, mode] of [["definition-key", "create-only"], ["streaks.json", "replace"]] as const) {
      const d = fresh();
      const target = join(d, name);
      writeFileSync(join(d, `${name}.42.abc.tmp`), "someone else's\n");
      const calls: string[] = [];
      expect(() => writePrivateFile(target, "new\n", realDeps(calls), mode)).toThrow(/EEXIST/);
      // the exclusive open fails: no mode change, write, flush or placing step; only the temp name's removal
      expect(calls).toEqual(["open", "rm"]);
      expect(readdirSync(d)).toEqual([]);
    }
  });

  it("a write error or a short write leaves no temp name and no target", () => {
    const d = fresh();
    const target = join(d, "streaks.json");
    const failing = { ...realDeps(), writeSync: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } };
    expect(() => writePrivateFile(target, "{}\n", failing, "replace")).toThrow("disk full");
    expect(readdirSync(d)).toEqual([]);
    const short = { ...realDeps(), writeSync: (fd: number, text: string) => writeSync(fd, text.slice(0, 1)) };
    expect(() => writePrivateFile(join(d, "definition-key"), "abc\n", short, "create-only")).toThrow("short write to the temp file");
    expect(readdirSync(d)).toEqual([]);
  });

  it("replace: renames over the streak record (mode 600, a link there replaced, not followed) and accepts no other file name — never the key", () => {
    const d = fresh();
    const target = join(d, "streaks.json");
    writeFileSync(target, "old\n");
    chmodSync(target, 0o644);
    const calls: string[] = [];
    writePrivateFile(target, "new\n", realDeps(calls), "replace");
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(modeOf(target)).toBe(0o600);
    expect(readdirSync(d)).toEqual(["streaks.json"]);
    expect(calls).toEqual(["open", "fchmod", "write", "fsync", "close", "rename", "rm"]);
    // a link at the record's path is replaced by the file; what it named is untouched
    const other = join(d, "other");
    writeFileSync(other, "other\n");
    rmSync(target);
    symlinkSync(other, target);
    writePrivateFile(target, "newer\n", realDeps(), "replace");
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("newer\n");
    expect(readFileSync(other, "utf8")).toBe("other\n");
    // the key (or any other name) is refused before anything is opened
    const key = join(d, "definition-key");
    writeFileSync(key, "old key\n");
    for (const p of [key, join(d, "streaks.json.bak"), join(d, "percase.json")]) {
      const c: string[] = [];
      expect(() => writePrivateFile(p, "x\n", realDeps(c), "replace")).toThrow(/^replace mode writes only streaks\.json, never /);
      expect(c).toEqual([]);
    }
    expect(readFileSync(key, "utf8")).toBe("old key\n");
    expect(readdirSync(d).sort()).toEqual(["definition-key", "other", "streaks.json"]);
    expect(STREAK_RECORD_PATH).toBe("data/eval-gate/streaks.json");
  });

  it("a temp tag outside letters, digits, dots and dashes is refused before anything is opened", () => {
    const d = fresh();
    const c: string[] = [];
    expect(() => writePrivateFile(join(d, "streaks.json"), "x\n", { ...realDeps(c), tempTag: () => "../x" }, "replace")).toThrow(
      "the temp name tag must be letters, digits, dots or dashes",
    );
    expect(c).toEqual([]);
    expect(readdirSync(d)).toEqual([]);
  });
});
