/**
 * Pins for runAlphaCombination: exact numeric results (every weight, residual,
 * sigma, normalized forward return, IC and ISQ dimension) and the order of
 * exclusions, on inputs that reach every step of the pipeline. Pure function:
 * no database, no network, no inference.
 */

import { describe, it, expect } from "vitest";
import {
  runAlphaCombination,
  F7CorrelatedSignalsError,
  F7ConfigError,
  type AlphaRunResult,
  type RunAlphaOpts,
} from "./alpha-combination.js";
import type { BarRow, FiringRow } from "./alpha-matrix.js";

function makeDays(asOf: string, count: number): string[] {
  const base = new Date(asOf + "T12:00:00Z");
  const days: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86400000);
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

/** Compact exact view of a result (timestamps and duration left out). */
function view(r: AlphaRunResult) {
  return {
    runId: r.runId,
    mode: r.mode,
    regime: r.regime,
    N: r.N,
    NExcluded: r.NExcluded,
    NEffective: r.NEffective,
    signals: r.signals.map((s) => [
      s.signalKey,
      s.signalType,
      s.symbol,
      s.excluded,
      s.excludeReason,
      s.weight,
      s.epsilon,
      s.sigma,
      s.eNorm,
      s.ic30d,
      s.isq == null
        ? null
        : [
            s.isq.efficiency,
            s.isq.timeliness,
            s.isq.coverage,
            s.isq.stability,
            s.isq.forward_ic,
          ],
    ]),
    flags: r.flags.map((f) => [f.signalKey, f.s, f.reason]),
  };
}

/**
 * Rich input: active signals of three types, a correlated twin pair, a flat
 * symbol with many and with few firings, a short signal on a rising symbol,
 * a symbol with missing bars, firings before the window and on its last day.
 */
function richInputs(): { bars: BarRow[]; firings: FiringRow[] } {
  const days = makeDays("2026-04-17", 40);
  const bars: BarRow[] = [];
  const firings: FiringRow[] = [];
  const bar = (symbol: string, i: number, close: number) =>
    bars.push({ symbol, timestamp: days[i]!, close });
  const fire = (
    symbol: string,
    signal_type: string,
    direction: "long" | "short",
    i: number,
  ) =>
    firings.push({
      symbol,
      signal_type,
      direction,
      strength: 0.5,
      triggered_at: days[i]!,
    });
  for (let i = 0; i < 40; i++) {
    bar("AAA", i, 100 + i * 0.4 + Math.sin(i * 0.9) * 3);
    bar("BBB", i, 80 + i * 0.25 + Math.cos(i * 1.3) * 2);
    bar("CCC", i, 50 + i * 0.1 + Math.sin(i * 2.1 + 1) * 1.5);
    bar("DUA", i, 60 + i * 0.3 + Math.sin(i * 0.7) * 2);
    bar("DUB", i, 60 + i * 0.3 + Math.sin(i * 0.7) * 2);
    bar("FLT", i, 42);
    bar("DWN", i, 30 + i * 0.5);
    if (i % 4 !== 1) bar("GAP", i, 70 + i * 0.2 + Math.cos(i));
  }
  for (let i = 0; i < 40; i++) {
    if (i % 3 !== 0) fire("AAA", "ma_crossover", "long", i);
    if (i % 2 === 0 || i === 39) fire("BBB", "ma_crossover", "long", i);
    if (i % 5 < 2) {
      fire("CCC", "rsi_extreme", i % 10 < 5 ? "long" : "short", i);
    }
    if (i % 3 === 1) {
      fire("DUA", "breakout", "long", i);
      fire("DUB", "breakout", "long", i);
    }
    if (i % 4 === 0 && i >= 8) fire("FLT", "flat_many", "long", i);
    if (i === 10 || i === 20 || i === 30) fire("FLT", "flat_few", "long", i);
    if (i % 2 === 1) fire("DWN", "rsi_extreme", "short", i);
    if (i % 3 === 2) fire("GAP", "ma_crossover", "long", i);
  }
  return { bars, firings };
}

function richOpts(): RunAlphaOpts {
  return {
    mode: "returns",
    ...richInputs(),
    watchlistSize: 7,
    regime: "range",
    asOf: "2026-04-17",
    windowM: 36,
    windowD: 5,
    horizon: 2,
    correlationThreshold: 0.9,
    flatVarianceEpsilon: 1e-4,
    minFiringsForIc: 6,
    runId: "run-zz-1",
  };
}

/** Same input with every optional knob left to its default. */
function richDefaultOpts(): RunAlphaOpts {
  return {
    mode: "returns",
    ...richInputs(),
    watchlistSize: 7,
    regime: null,
    asOf: "2026-04-17",
    runId: "run-zz-2",
  };
}

/** Two signals that fire only early in the window: every residual is zero. */
function equalWeightOpts(): RunAlphaOpts {
  const days = makeDays("2026-04-17", 30);
  const bars: BarRow[] = [];
  const firings: FiringRow[] = [];
  for (let i = 0; i < 30; i++) {
    bars.push({ symbol: "EQA", timestamp: days[i]!, close: 40 + Math.sin(i) });
    bars.push({
      symbol: "EQB",
      timestamp: days[i]!,
      close: 90 + Math.cos(i * 1.7) * 2,
    });
  }
  for (let i = 0; i < 15; i++) {
    if (i % 2 === 0) {
      firings.push({
        symbol: "EQA",
        signal_type: "ma_crossover",
        direction: "long",
        strength: 0.5,
        triggered_at: days[i]!,
      });
    }
    if (i % 3 === 0) {
      firings.push({
        symbol: "EQB",
        signal_type: "ma_crossover",
        direction: "short",
        strength: 0.5,
        triggered_at: days[i]!,
      });
    }
  }
  firings.sort((a, b) => a.triggered_at.localeCompare(b.triggered_at));
  return {
    mode: "returns",
    firings,
    bars,
    watchlistSize: 4,
    regime: "bull",
    asOf: "2026-04-17",
    windowM: 30,
    windowD: 5,
    horizon: 1,
    minFiringsForIc: 50,
    runId: "run-zz-3",
  };
}

/** One period only: the window truncation leaves nothing (degenerate). */
function degenerateOpts(): RunAlphaOpts {
  const bars: BarRow[] = [
    { symbol: "AAA", timestamp: "2026-04-17", close: 10 },
    { symbol: "BBB", timestamp: "2026-04-17", close: 20 },
  ];
  const firings: FiringRow[] = [
    {
      symbol: "AAA",
      signal_type: "ma_crossover",
      direction: "long",
      strength: 0.5,
      triggered_at: "2026-04-10",
    },
    {
      symbol: "AAA",
      signal_type: "ma_crossover",
      direction: "long",
      strength: 0.5,
      triggered_at: "2026-04-17",
    },
    {
      symbol: "BBB",
      signal_type: "rsi_extreme",
      direction: "short",
      strength: 0.5,
      triggered_at: "2026-04-17",
    },
  ];
  return {
    mode: "returns",
    firings,
    bars,
    watchlistSize: 3,
    regime: null,
    asOf: "2026-04-17",
    windowM: 3,
    windowD: 1,
    horizon: 1,
    minFiringsForIc: 1,
    flatVarianceEpsilon: -1,
    runId: "run-zz-4",
  };
}

/** Five identical signals: the correlation guard runs out of iterations. */
function twinsOpts(correlationThreshold?: number): RunAlphaOpts {
  const days = makeDays("2026-04-17", 30);
  const bars: BarRow[] = [];
  const firings: FiringRow[] = [];
  for (const symbol of ["VVA", "VVB", "VVC", "VVD", "VVE"]) {
    for (let i = 0; i < 30; i++) {
      bars.push({ symbol, timestamp: days[i]!, close: 100 + i });
    }
  }
  for (let i = 0; i < 20; i++) {
    for (const symbol of ["VVE", "VVC", "VVA", "VVD", "VVB"]) {
      firings.push({
        symbol,
        signal_type: "breakout",
        direction: "long",
        strength: 0.5,
        triggered_at: days[i]!,
      });
    }
  }
  return {
    mode: "returns",
    firings,
    bars,
    watchlistSize: 5,
    regime: null,
    asOf: "2026-04-17",
    windowM: 30,
    windowD: 4,
    horizon: 1,
    minFiringsForIc: 5,
    ...(correlationThreshold === undefined ? {} : { correlationThreshold }),
    runId: "run-zz-5",
  };
}

/** Wide swings: sigma near one, so the ISQ efficiency is not clamped. */
function wildOpts(): RunAlphaOpts {
  const days = makeDays("2026-04-17", 24);
  const bars: BarRow[] = [];
  const firings: FiringRow[] = [];
  for (let i = 0; i < 24; i++) {
    bars.push({ symbol: "WLA", timestamp: days[i]!, close: i % 2 ? 30 : 10 });
    bars.push({
      symbol: "WLB",
      timestamp: days[i]!,
      close: [10, 25, 15, 40][i % 4]!,
    });
    bars.push({ symbol: "WLC", timestamp: days[i]!, close: 20 + (i % 3) * 15 });
  }
  for (let i = 0; i < 24; i++) {
    const at = days[i]!;
    if (i % 3 === 0) {
      firings.push({
        symbol: "WLA",
        signal_type: "breakout",
        direction: "long",
        strength: 0.5,
        triggered_at: at,
      });
    }
    if (i % 2 === 1) {
      firings.push({
        symbol: "WLB",
        signal_type: "rsi_extreme",
        direction: "short",
        strength: 0.5,
        triggered_at: at,
      });
    }
    if (i % 2 === 1 && i < 23) {
      firings.push({
        symbol: "WLC",
        signal_type: "breakout",
        direction: "long",
        strength: 0.5,
        triggered_at: at,
      });
    }
  }
  return {
    mode: "returns",
    firings,
    bars,
    watchlistSize: 5,
    regime: "bear",
    asOf: "2026-04-17",
    windowM: 24,
    windowD: 6,
    horizon: 1,
    correlationThreshold: 0.99,
    minFiringsForIc: 3,
    runId: "run-zz-6",
  };
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

// Expected values below are the exact outputs of the pipeline on these inputs
// (toEqual compares numbers with Object.is: every bit must match).

describe("runAlphaCombination — lift pins: exact results", () => {
  it("rich input: weights, residuals, sigmas, ICs, ISQ, exclusions and flags", () => {
    expect(view(runAlphaCombination(richOpts()))).toEqual({
      runId: "run-zz-1",
      mode: "returns",
      regime: "range",
      N: 9,
      NExcluded: 5,
      NEffective: 2.792260443364392,
      signals: [
        [
          "breakout:DUA",
          "breakout",
          "DUA",
          false,
          null,
          0.3089090399852588,
          0.17431135851801746,
          0.01705399099726624,
          0.14015785980574605,
          0.009203110673627854,
          [
            1, 0.5, 0.14285714285714285, 0.14355718067596956,
            0.5306770355787596,
          ],
        ],
        [
          "breakout:DUB",
          "breakout",
          "DUB",
          true,
          "correlated",
          0,
          null,
          null,
          null,
          0.009203110673627854,
          null,
        ],
        [
          "flat_few:FLT",
          "flat_few",
          "FLT",
          true,
          "flat_variance",
          0,
          null,
          0,
          null,
          null,
          null,
        ],
        [
          "flat_many:FLT",
          "flat_many",
          "FLT",
          true,
          "ic_le_zero",
          0,
          null,
          null,
          null,
          0,
          null,
        ],
        [
          "ma_crossover:AAA",
          "ma_crossover",
          "AAA",
          false,
          null,
          0.08040825196376547,
          0.06553574546729438,
          0.024632505166216814,
          -0.00686014093288196,
          0.008562181058936759,
          [
            1, 0.5, 0.2857142857142857, 0.3691450528208182, 0.5285406035297892,
          ],
        ],
        [
          "ma_crossover:BBB",
          "ma_crossover",
          "BBB",
          false,
          null,
          0.4921244030988233,
          0.3691640514326933,
          0.02267124979334794,
          0.3739757563423984,
          0.006572070079590421,
          [1, 1, 0.2857142857142857, 0.7149748061687123, 0.5219069002653014],
        ],
        [
          "ma_crossover:GAP",
          "ma_crossover",
          "GAP",
          true,
          "missing_data",
          0,
          null,
          null,
          null,
          null,
          null,
        ],
        [
          "rsi_extreme:CCC",
          "rsi_extreme",
          "CCC",
          false,
          null,
          0.1185583049521525,
          0.08769172489618873,
          0.02235412065958549,
          0.18942940509892978,
          0.0017215455258507587,
          [1, 0.5, 0.14285714285714285, 0, 0.5057384850861693],
        ],
        [
          "rsi_extreme:DWN",
          "rsi_extreme",
          "DWN",
          true,
          "ic_le_zero",
          0,
          null,
          null,
          null,
          -0.025062415574869244,
          null,
        ],
      ],
      flags: [
        ["ma_crossover:AAA", 34, "out_of_window_forward"],
        ["ma_crossover:BBB", 34, "out_of_window_forward"],
        ["ma_crossover:BBB", 35, "out_of_window_forward"],
        ["ma_crossover:GAP", 1, "missing_close_now"],
        ["ma_crossover:GAP", 7, "missing_close_forward"],
        ["ma_crossover:GAP", 13, "missing_close_now"],
        ["ma_crossover:GAP", 19, "missing_close_forward"],
        ["ma_crossover:GAP", 25, "missing_close_now"],
        ["ma_crossover:GAP", 31, "missing_close_forward"],
        ["ma_crossover:GAP", 34, "out_of_window_forward"],
        ["rsi_extreme:DWN", 35, "out_of_window_forward"],
      ],
    });
  });

  it("rich input with every optional knob at its default", () => {
    expect(view(runAlphaCombination(richDefaultOpts()))).toEqual({
      runId: "run-zz-2",
      mode: "returns",
      regime: null,
      N: 9,
      NExcluded: 4,
      NEffective: 4.356389888394299,
      signals: [
        [
          "breakout:DUA",
          "breakout",
          "DUA",
          false,
          null,
          0.350327340081547,
          0.14920671849653272,
          0.008745159001520321,
          0.3998160026690804,
          null,
          [1, 0.5, 0.14285714285714285, 0.7468049731936204, 0.5],
        ],
        [
          "breakout:DUB",
          "breakout",
          "DUB",
          true,
          "correlated",
          0,
          null,
          null,
          null,
          null,
          null,
        ],
        [
          "flat_few:FLT",
          "flat_few",
          "FLT",
          true,
          "flat_variance",
          0,
          null,
          0,
          null,
          null,
          null,
        ],
        [
          "flat_many:FLT",
          "flat_many",
          "FLT",
          true,
          "flat_variance",
          0,
          null,
          0,
          null,
          null,
          null,
        ],
        [
          "ma_crossover:AAA",
          "ma_crossover",
          "AAA",
          false,
          null,
          -0.17651483493182432,
          -0.12048037512378024,
          0.014014850288969547,
          0.07337160994751499,
          null,
          [1, 0.5, 0.2857142857142857, 0.746268330971686, 0.5],
        ],
        [
          "ma_crossover:BBB",
          "ma_crossover",
          "BBB",
          false,
          null,
          0.18278365417059636,
          0.12388753114699,
          0.01391693521745097,
          0.2970282521002595,
          null,
          [1, 1, 0.2857142857142857, 0.9052583942541949, 0.5],
        ],
        [
          "ma_crossover:GAP",
          "ma_crossover",
          "GAP",
          true,
          "missing_data",
          0,
          null,
          null,
          null,
          null,
          null,
        ],
        [
          "rsi_extreme:CCC",
          "rsi_extreme",
          "CCC",
          false,
          null,
          -0.13837938639846667,
          -0.15262324209257755,
          0.02264658058184032,
          -0.12751115158092596,
          null,
          [1, 0.5, 0.2857142857142857, 0, 0.5],
        ],
        [
          "rsi_extreme:DWN",
          "rsi_extreme",
          "DWN",
          false,
          null,
          0.15199478441756573,
          0.049251319951889694,
          0.006653383413591544,
          -0.5934627607568719,
          null,
          [1, 1, 0.2857142857142857, 0.7628387126790752, 0.5],
        ],
      ],
      flags: [
        ["ma_crossover:BBB", 39, "out_of_window_forward"],
        ["ma_crossover:GAP", 5, "missing_close_now"],
        ["ma_crossover:GAP", 8, "missing_close_forward"],
        ["ma_crossover:GAP", 17, "missing_close_now"],
        ["ma_crossover:GAP", 20, "missing_close_forward"],
        ["ma_crossover:GAP", 29, "missing_close_now"],
        ["ma_crossover:GAP", 32, "missing_close_forward"],
        ["rsi_extreme:DWN", 39, "out_of_window_forward"],
      ],
    });
  });

  it("wide swings: the ISQ efficiency reads the residual and sigma unclamped", () => {
    expect(view(runAlphaCombination(wildOpts()))).toEqual({
      runId: "run-zz-6",
      mode: "returns",
      regime: "bear",
      N: 3,
      NExcluded: 0,
      NEffective: 2.52100711257015,
      signals: [
        [
          "breakout:WLA",
          "breakout",
          "WLA",
          false,
          null,
          0.12801912588714853,
          0.35666389764877326,
          0.8493627430274748,
          0.26163405923614175,
          0.6666666666666665,
          [0.3063155146069874, 0.5, 0.4, 0.33333333333333326, 1],
        ],
        [
          "breakout:WLC",
          "breakout",
          "WLC",
          false,
          null,
          0.42882626357380466,
          0.564993269308637,
          0.40167130876369506,
          0.4890281360477534,
          0.26493506493506486,
          [1, 0.5, 0.4, 0.7299755593041117, 1],
        ],
        [
          "rsi_extreme:WLB",
          "rsi_extreme",
          "WLB",
          false,
          null,
          0.4431546105390468,
          0.4492149728377798,
          0.3090351394118545,
          0.6202099445112952,
          0.5590909090909091,
          [1, 1, 0.2, 0.788774291759893, 1],
        ],
      ],
      flags: [["rsi_extreme:WLB", 23, "out_of_window_forward"]],
    });
  });

  it("all residuals zero: equal weights and N_effective = 2", () => {
    expect(view(runAlphaCombination(equalWeightOpts()))).toEqual({
      runId: "run-zz-3",
      mode: "returns",
      regime: "bull",
      N: 2,
      NExcluded: 0,
      NEffective: 2,
      signals: [
        [
          "ma_crossover:EQA",
          "ma_crossover",
          "EQA",
          false,
          null,
          0.5,
          0,
          0.00902482214258501,
          0,
          null,
          [0, 0.5, 0.5, 0.989995034147807, 0.5],
        ],
        [
          "ma_crossover:EQB",
          "ma_crossover",
          "EQB",
          false,
          null,
          0.5,
          0,
          0.009436922426248199,
          0,
          null,
          [0, 0.5, 0.5, 0, 0.5],
        ],
      ],
      flags: [],
    });
  });

  it("one period: the degenerate-window result keeps sigma, IC and flags", () => {
    expect(view(runAlphaCombination(degenerateOpts()))).toEqual({
      runId: "run-zz-4",
      mode: "returns",
      regime: null,
      N: 2,
      NExcluded: 0,
      NEffective: 0,
      signals: [
        [
          "ma_crossover:AAA",
          "ma_crossover",
          "AAA",
          false,
          null,
          0,
          null,
          0,
          null,
          null,
          null,
        ],
        [
          "rsi_extreme:BBB",
          "rsi_extreme",
          "BBB",
          false,
          null,
          0,
          null,
          0,
          null,
          null,
          null,
        ],
      ],
      flags: [
        ["ma_crossover:AAA", 0, "out_of_window_forward"],
        ["rsi_extreme:BBB", 0, "out_of_window_forward"],
      ],
    });
  });

  it("five identical signals at threshold 1: nothing is dropped", () => {
    const row = (sym: string) => [
      `breakout:${sym}`,
      "breakout",
      sym,
      false,
      null,
      0.2,
      0,
      0.004409211003201105,
      0,
      0.009157871819022046,
      [0, 0.5, 1, 0.9407804671848714, 0.5305262393967402],
    ];
    expect(view(runAlphaCombination(twinsOpts(1)))).toEqual({
      runId: "run-zz-5",
      mode: "returns",
      regime: null,
      N: 5,
      NExcluded: 0,
      NEffective: 4.999999999999999,
      signals: ["VVA", "VVB", "VVC", "VVD", "VVE"].map(row),
      flags: [],
    });
  });

  it("five identical signals: three drops in order, then the guard aborts", () => {
    const err = caught(() => runAlphaCombination(twinsOpts()));
    expect(err).toBeInstanceOf(F7CorrelatedSignalsError);
    expect((err as F7CorrelatedSignalsError).excluded).toEqual([
      "breakout:VVB",
      "breakout:VVC",
      "breakout:VVD",
    ]);
  });
});

describe("runAlphaCombination — lift pins: option checks keep their order", () => {
  it("probability mode is refused before any window check", () => {
    const err = caught(() =>
      runAlphaCombination({
        ...degenerateOpts(),
        mode: "probability",
        windowM: 2,
      }),
    );
    expect(err).not.toBeInstanceOf(F7ConfigError);
    expect(String(err)).toMatch(/not implemented/);
  });

  it("windowM is checked before windowD", () => {
    const err = caught(() =>
      runAlphaCombination({ ...degenerateOpts(), windowM: 2, windowD: 0 }),
    );
    expect(err).toBeInstanceOf(F7ConfigError);
    expect(String(err)).toMatch(/windowM must be/);
  });

  it("windowD is checked before horizon", () => {
    const err = caught(() =>
      runAlphaCombination({ ...degenerateOpts(), windowD: 0, horizon: 0 }),
    );
    expect(err).toBeInstanceOf(F7ConfigError);
    expect(String(err)).toMatch(/windowD must be/);
  });

  it("horizon is checked last", () => {
    const err = caught(() =>
      runAlphaCombination({ ...degenerateOpts(), horizon: 0 }),
    );
    expect(err).toBeInstanceOf(F7ConfigError);
    expect(String(err)).toMatch(/horizon must be/);
  });
});
