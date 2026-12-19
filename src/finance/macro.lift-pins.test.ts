/**
 * Pins for classifyRegime: full results compared exactly, with inputs on each
 * threshold and inputs that satisfy two rules at once (the earlier rule must
 * keep winning a soft tie, a hard rule must beat an earlier soft one).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  classifyRegime,
  latestMacroValue,
  yoyChange,
  type MacroRegime,
  type MacroSeriesBundle,
} from "./macro.js";
import type { MacroPoint } from "./types.js";

const NOW = Date.parse("2025-10-01T12:00:00Z");

/** Monthly points ending on 2025-10-01. */
function pts(name: string, values: number[]): MacroPoint[] {
  return values.map((value, i) => ({
    series: name,
    date: `2025-${String(11 - values.length + i).padStart(2, "0")}-01`,
    value,
    provider: "fred" as const,
  }));
}

function ramp(start: number, step: number): number[] {
  return Array.from({ length: 10 }, (_, i) => start + i * step);
}

function level(v: number): number[] {
  return Array.from({ length: 10 }, () => v);
}

/** Steep rise, then nearly flat: classifies as normalizing. */
const NORM = [1, 1.5, 2, 2.5, 3, 3.5, 4, 4, 4.02, 4.04];

function emptyBundle(): MacroSeriesBundle {
  return {
    fedFunds: [],
    treasury2y: [],
    treasury10y: [],
    cpi: [],
    unemployment: [],
    m2: [],
    vixcls: [],
    icsa: [],
  };
}

function expected(
  b: MacroSeriesBundle,
  regime: MacroRegime["regime"],
  confidence: number,
  yieldCurve: number | null,
  reasons: string[],
  staleness: string[] = [],
): MacroRegime {
  return {
    regime,
    confidence,
    yieldCurve,
    fedRate: latestMacroValue(b.fedFunds),
    vix: latestMacroValue(b.vixcls),
    unemployment: latestMacroValue(b.unemployment),
    inflationYoY: yoyChange(b.cpi),
    m2GrowthYoY: yoyChange(b.m2),
    initialClaims: latestMacroValue(b.icsa),
    reasons,
    staleness,
  };
}

beforeEach(() => {
  vi.spyOn(Date, "now").mockReturnValue(NOW);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("classifyRegime lift pins — single rules", () => {
  it("recession_risk hard", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", level(3));
    b.treasury2y = pts("T2", level(4));
    b.unemployment = pts("UE", ramp(3.5, 0.2));
    expect(classifyRegime(b)).toEqual(
      expected(b, "recession_risk", 0.85, -1, [
        "yield curve inverted (-1.00)",
        "unemployment rising",
      ]),
    );
  });

  it("tightening soft on fed funds alone", () => {
    const b = emptyBundle();
    b.fedFunds = pts("FF", ramp(2, 0.2));
    b.m2 = pts("M2", level(20_000));
    expect(classifyRegime(b)).toEqual(
      expected(b, "tightening", 0.55, null, ["fed funds rising"]),
    );
  });

  it("tightening soft on M2 alone", () => {
    const b = emptyBundle();
    b.fedFunds = pts("FF", level(4));
    b.m2 = pts("M2", ramp(20_000, -50));
    expect(classifyRegime(b)).toEqual(
      expected(b, "tightening", 0.55, null, ["M2 contracting"]),
    );
  });

  it("expansion hard", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", level(4.5));
    b.treasury2y = pts("T2", level(3));
    b.unemployment = pts("UE", ramp(4.5, -0.1));
    b.vixcls = pts("VIX", level(15));
    expect(classifyRegime(b)).toEqual(
      expected(b, "expansion", 0.85, 1.5, [
        "yield curve positive (+1.50)",
        "unemployment falling",
        "VIX low (15.0)",
      ]),
    );
  });

  it("expansion with one of three conditions does not fire", () => {
    const b = emptyBundle();
    b.vixcls = pts("VIX", level(15));
    expect(classifyRegime(b)).toEqual(
      expected(b, "mixed", 0.3, null, ["no rule conditions met cleanly"]),
    );
  });

  it("recovery hard beats an earlier soft recession_risk", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", NORM);
    b.treasury2y = pts("T2", level(6));
    b.unemployment = pts("UE", NORM);
    expect(classifyRegime(b)).toEqual(
      expected(b, "recovery", 0.85, 4.04 - 6, [
        "yield curve normalizing",
        "unemployment normalizing",
      ]),
    );
  });

  it("recovery soft on the yield curve alone", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", NORM);
    b.treasury2y = pts("T2", level(4));
    b.unemployment = pts("UE", level(3.5));
    expect(classifyRegime(b)).toEqual(
      expected(b, "recovery", 0.55, 4.04 - 4, ["yield curve normalizing"]),
    );
  });
});

describe("classifyRegime lift pins — thresholds", () => {
  it("a curve of exactly 0 is not inverted", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", level(4));
    b.treasury2y = pts("T2", level(4));
    b.unemployment = pts("UE", ramp(3.5, 0.2));
    expect(classifyRegime(b)).toEqual(
      expected(b, "recession_risk", 0.55, 0, ["unemployment rising"]),
    );
  });

  it("a curve of exactly 0.5 is not positive enough for expansion", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", level(4.5));
    b.treasury2y = pts("T2", level(4));
    b.unemployment = pts("UE", ramp(4.5, -0.1));
    b.vixcls = pts("VIX", level(15));
    expect(classifyRegime(b)).toEqual(
      expected(b, "expansion", 0.55, 0.5, [
        "unemployment falling",
        "VIX low (15.0)",
      ]),
    );
  });

  it("a VIX of exactly 20 is not low", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", level(4.5));
    b.treasury2y = pts("T2", level(3));
    b.unemployment = pts("UE", ramp(4.5, -0.1));
    b.vixcls = pts("VIX", level(20));
    expect(classifyRegime(b)).toEqual(
      expected(b, "expansion", 0.55, 1.5, [
        "yield curve positive (+1.50)",
        "unemployment falling",
      ]),
    );
  });

  it("staleness: 60 days is fresh, 61 and 92 are stale, empty is skipped", () => {
    const b = emptyBundle();
    b.fedFunds = [
      { series: "FF", date: "2025-07-01", value: 4, provider: "fred" },
    ];
    b.vixcls = [
      { series: "VIX", date: "2025-08-02", value: 25, provider: "fred" },
    ];
    b.icsa = [
      { series: "IC", date: "2025-08-01", value: 220_000, provider: "fred" },
    ];
    expect(classifyRegime(b)).toEqual(
      expected(
        b,
        "mixed",
        0.3,
        null,
        [
          "no rule conditions met cleanly",
          "stale series: fedFunds:92d, icsa:61d",
        ],
        ["fedFunds:92d", "icsa:61d"],
      ),
    );
  });

  it("staleness line follows the chosen rule's reasons", () => {
    const b = emptyBundle();
    b.fedFunds = pts("FF", ramp(2, 0.2));
    b.icsa = [
      { series: "IC", date: "2025-08-01", value: 220_000, provider: "fred" },
    ];
    expect(classifyRegime(b)).toEqual(
      expected(
        b,
        "tightening",
        0.55,
        null,
        ["fed funds rising", "stale series: icsa:61d"],
        ["icsa:61d"],
      ),
    );
  });
});

describe("classifyRegime lift pins — two rules at once", () => {
  it("soft recession_risk and soft tightening tie: recession_risk wins", () => {
    const b = emptyBundle();
    b.unemployment = pts("UE", ramp(3.5, 0.2));
    b.fedFunds = pts("FF", ramp(2, 0.2));
    expect(classifyRegime(b)).toEqual(
      expected(b, "recession_risk", 0.55, null, ["unemployment rising"]),
    );
  });

  it("soft tightening and soft recovery tie: tightening wins", () => {
    const b = emptyBundle();
    b.fedFunds = pts("FF", ramp(2, 0.2));
    b.unemployment = pts("UE", NORM);
    expect(classifyRegime(b)).toEqual(
      expected(b, "tightening", 0.55, null, ["fed funds rising"]),
    );
  });

  it("soft recession_risk and soft recovery tie: recession_risk wins", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", NORM);
    b.treasury2y = pts("T2", level(6));
    b.unemployment = pts("UE", level(3.5));
    expect(classifyRegime(b)).toEqual(
      expected(b, "recession_risk", 0.55, 4.04 - 6, [
        "yield curve inverted (-1.96)",
      ]),
    );
  });

  it("soft expansion (2 of 3) beats an earlier soft recession_risk (1 of 2)", () => {
    const b = emptyBundle();
    b.treasury10y = pts("T10", level(4.5));
    b.treasury2y = pts("T2", level(3));
    b.unemployment = pts("UE", ramp(3.5, 0.2));
    b.vixcls = pts("VIX", level(15));
    expect(classifyRegime(b)).toEqual(
      expected(b, "expansion", 0.55, 1.5, [
        "yield curve positive (+1.50)",
        "VIX low (15.0)",
      ]),
    );
  });

  it("hard tightening and hard expansion: tightening wins, expansion folds in", () => {
    const b = emptyBundle();
    b.fedFunds = pts("FF", ramp(2, 0.2));
    b.m2 = pts("M2", ramp(20_000, -50));
    b.treasury10y = pts("T10", level(4.5));
    b.treasury2y = pts("T2", level(3));
    b.unemployment = pts("UE", ramp(4.5, -0.1));
    b.vixcls = pts("VIX", level(15));
    expect(classifyRegime(b)).toEqual(
      expected(b, "tightening", 0.85, 1.5, [
        "fed funds rising",
        "M2 contracting",
        "also fired hard: expansion",
      ]),
    );
  });

  it("hard tightening and hard recovery over a soft recession_risk", () => {
    const b = emptyBundle();
    b.fedFunds = pts("FF", ramp(2, 0.2));
    b.m2 = pts("M2", ramp(20_000, -50));
    b.treasury10y = pts("T10", NORM);
    b.treasury2y = pts("T2", level(6));
    b.unemployment = pts("UE", NORM);
    expect(classifyRegime(b)).toEqual(
      expected(b, "tightening", 0.85, 4.04 - 6, [
        "fed funds rising",
        "M2 contracting",
        "also fired hard: recovery",
      ]),
    );
  });
});
