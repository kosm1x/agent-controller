import { describe, expect, it } from "vitest";
import {
  simulatePnL,
  type BarReturnRow,
  type WeightsAtBar,
} from "./backtest-sim.js";

describe("simulatePnL — return indexing pins", () => {
  it("checks schedule order before the return rows", () => {
    expect(() =>
      simulatePnL({
        bars: [{ timestamp: "2024-01-01", symbol: "ZZA", ret: NaN }],
        weightsSchedule: [
          { timestamp: "2024-01-08", weights: {} },
          { timestamp: "2024-01-01", weights: {} },
        ],
        costBps: 5,
      }),
    ).toThrow(/not strictly ascending/);
  });

  it("an empty schedule returns before the return rows are read", () => {
    const result = simulatePnL({
      bars: [{ timestamp: "2024-01-01", symbol: "ZZA", ret: NaN }],
      weightsSchedule: [],
      costBps: 5,
      initialEquity: 3,
    });
    expect(result).toEqual({
      steps: [],
      finalEquity: 3,
      cumReturn: 0,
      totalTrades: 0,
    });
  });

  it("a later row for the same bar and symbol replaces the earlier one", () => {
    const bars: BarReturnRow[] = [
      { timestamp: "2024-01-01", symbol: "ZZA", ret: 0 },
      { timestamp: "2024-01-08", symbol: "ZZA", ret: 0.5 },
      { timestamp: "2024-01-08", symbol: "ZZB", ret: 0.25 },
      { timestamp: "2024-01-08", symbol: "ZZA", ret: 0.1 },
    ];
    const schedule: WeightsAtBar[] = [
      { timestamp: "2024-01-01", weights: { ZZA: 0.5, ZZB: 0.5 } },
      { timestamp: "2024-01-08", weights: { ZZA: 0.5, ZZB: 0.5 } },
    ];
    const result = simulatePnL({ bars, weightsSchedule: schedule, costBps: 0 });
    expect(result.steps[1]!.gross).toBe(0.5 * 0.1 + 0.5 * 0.25);
  });

  it("uses every return row, first and last included", () => {
    const bars: BarReturnRow[] = [
      { timestamp: "2024-01-08", symbol: "ZZA", ret: 0.2 },
      { timestamp: "2024-01-08", symbol: "ZZB", ret: -0.1 },
    ];
    const schedule: WeightsAtBar[] = [
      { timestamp: "2024-01-01", weights: { ZZA: 0.25, ZZB: 0.75 } },
      { timestamp: "2024-01-08", weights: { ZZA: 0.25, ZZB: 0.75 } },
    ];
    const result = simulatePnL({ bars, weightsSchedule: schedule, costBps: 0 });
    expect(result.steps[1]!.gross).toBe(0.25 * 0.2 + 0.75 * -0.1);
  });

  it("a return row that is not a finite number throws", () => {
    const bars: BarReturnRow[] = [
      { timestamp: "2024-01-01", symbol: "ZZA", ret: 0 },
      { timestamp: "2024-01-08", symbol: "ZZB", ret: Infinity },
    ];
    const schedule: WeightsAtBar[] = [
      { timestamp: "2024-01-01", weights: { ZZA: 1 } },
      { timestamp: "2024-01-08", weights: { ZZA: 1 } },
    ];
    expect(() =>
      simulatePnL({ bars, weightsSchedule: schedule, costBps: 0 }),
    ).toThrow(/non-finite return at 2024-01-08 ZZB/);
  });
});
