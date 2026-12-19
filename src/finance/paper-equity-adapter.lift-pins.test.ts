import { describe, it, expect, vi, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { readFileSync } from "fs";
import { resolve } from "path";

let db: Database.Database;

function freshDb() {
  const d = new Database(":memory:");
  const schema = readFileSync(resolve(__dirname, "../db/schema.sql"), "utf8");
  const f1 = schema.substring(schema.indexOf("-- F1 Data Layer"));
  d.exec(f1);
  return d;
}

vi.mock("../db/index.js", () => ({
  getDatabase: () => db,
}));

import { FixedClock } from "./clock.js";
import { PaperEquityAdapter } from "./paper-equity-adapter.js";
import { readFills, readPortfolio } from "./paper-persist.js";
import type { DataLayer } from "./data-layer.js";
import type { MarketBar } from "./types.js";
import { isFill, isOrderReject } from "./venue-types.js";

/** Build a mock DataLayer whose getWeekly returns one synthetic bar. */
function mockDataLayer(quotesBySymbol: Record<string, number>): DataLayer {
  return {
    async getWeekly(symbol: string): Promise<{
      bars: MarketBar[];
      provider: "alpha_vantage";
    }> {
      const close = quotesBySymbol[symbol];
      if (close === undefined) return { bars: [], provider: "alpha_vantage" };
      const bar: MarketBar = {
        symbol,
        timestamp: LAST_BAR,
        open: close,
        high: close,
        low: close,
        close,
        volume: 1,
        provider: "alpha_vantage",
        interval: "weekly",
      };
      return { bars: [bar], provider: "alpha_vantage" };
    },
  } as unknown as DataLayer;
}

const NOW = new Date("2026-04-20T16:00:00Z");
const NOW_ISO = NOW.toISOString();
const LAST_BAR = "2026-04-17T16:00:00-04:00";

function adapterAt(close: number, initialCash = 10_000) {
  return new PaperEquityAdapter({
    clock: new FixedClock(NOW),
    dataLayer: mockDataLayer({ ZZQ: close }),
    slippageBps: 20,
    commissionBps: 10,
    initialCash,
  });
}

function order(side: "buy" | "sell", quantity: number, id: string) {
  return {
    clientOrderId: id,
    symbol: "ZZQ",
    side,
    quantity,
    type: "market" as const,
    timeInForce: "day" as const,
  };
}

function storedFills() {
  return readFills({}).map((r) => ({
    fill_id: r.fill_id,
    thesis_id: r.thesis_id,
    account: r.account,
    symbol: r.symbol,
    side: r.side,
    shares: r.shares,
    fill_price: r.fill_price,
    gross_notional: r.gross_notional,
    commission: r.commission,
    slippage_bps: r.slippage_bps,
    realized_pnl: r.realized_pnl,
    filled_at: r.filled_at,
  }));
}

describe("PaperEquityAdapter.placeOrder — commit pins", () => {
  beforeEach(() => {
    db = freshDb();
  });

  it("a buy writes position, cash and one fill row with every value distinct", async () => {
    const adapter = adapterAt(200);
    const result = await adapter.placeOrder(order("buy", 3, "zz-buy-1"));
    expect(isFill(result)).toBe(true);
    if (!isFill(result)) return;

    const fillPrice = 200 * (1 + 20 / 10_000);
    const grossNotional = fillPrice * 3;
    const commission = (10 / 10_000) * grossNotional;

    expect(storedFills()).toEqual([
      {
        fill_id: result.fillId,
        thesis_id: null,
        account: "default",
        symbol: "ZZQ",
        side: "buy",
        shares: 3,
        fill_price: fillPrice,
        gross_notional: grossNotional,
        commission,
        slippage_bps: 20,
        realized_pnl: null,
        filled_at: NOW_ISO,
      },
    ]);
    expect(result).toEqual({
      fillId: result.fillId,
      clientOrderId: "zz-buy-1",
      symbol: "ZZQ",
      side: "buy",
      quantity: 3,
      price: fillPrice,
      grossNotional,
      commission,
      slippageBps: 20,
      filledAt: NOW_ISO,
    });
    expect((await adapter.getBalance()).cash).toBe(
      10_000 - grossNotional - commission,
    );
    const rows = readPortfolio("default");
    expect(rows.map((r) => [r.symbol, r.shares, r.avg_cost])).toEqual([
      ["ZZQ", 3, fillPrice],
    ]);
  });

  it("a sell writes the realized P&L on its fill row and credits gross minus commission", async () => {
    await adapterAt(200).placeOrder(order("buy", 4, "zz-buy-2"));
    const seller = adapterAt(250);
    const cashBefore = (await seller.getBalance()).cash;
    const result = await seller.placeOrder(order("sell", 1, "zz-sell-2"));
    expect(isFill(result)).toBe(true);
    if (!isFill(result)) return;

    const fillPrice = 250 * (1 - 20 / 10_000);
    const grossNotional = fillPrice * 1;
    const commission = (10 / 10_000) * grossNotional;

    const sellRow = storedFills().find((r) => r.side === "sell")!;
    expect(sellRow).toEqual({
      fill_id: result.fillId,
      thesis_id: null,
      account: "default",
      symbol: "ZZQ",
      side: "sell",
      shares: 1,
      fill_price: fillPrice,
      gross_notional: grossNotional,
      commission,
      slippage_bps: 20,
      realized_pnl: sellRow.realized_pnl,
      filled_at: NOW_ISO,
    });
    expect(typeof sellRow.realized_pnl).toBe("number");
    expect(sellRow.realized_pnl).toBeGreaterThan(0);
    // (249.5 sell fill − 200.4 average cost) × 1 share, rounded to cents.
    expect(sellRow.realized_pnl).toBe(49.1);
    const buyFill = 200 * (1 + 20 / 10_000);
    const buyGross = buyFill * 4;
    const buyCommission = (10 / 10_000) * buyGross;
    expect(cashBefore).toBe(10_000 - buyGross - buyCommission);
    expect((await seller.getBalance()).cash).toBe(
      cashBefore + grossNotional - commission,
    );
    expect((await seller.getBalance()).cash).toBe(
      10_000 - buyGross - buyCommission + grossNotional - commission,
    );
    expect(readPortfolio("default").map((r) => r.shares)).toEqual([3]);
  });

  it("a rejected buy (insufficient cash) writes nothing", async () => {
    const adapter = adapterAt(200, 100);
    const result = await adapter.placeOrder(order("buy", 3, "zz-buy-3"));
    expect({
      reason: isOrderReject(result) ? result.reason : null,
      fills: storedFills().length,
      positions: readPortfolio("default").length,
      cash: (await adapter.getBalance()).cash,
    }).toEqual({ reason: "insufficient_cash", fills: 0, positions: 0, cash: 100 });
  });

  it("a failing fill write rolls back the position and the cash", async () => {
    const adapter = adapterAt(200);
    db.exec(
      "CREATE TRIGGER zz_fail_fill BEFORE INSERT ON paper_fills BEGIN SELECT RAISE(ABORT, 'zz-forced'); END;",
    );
    await expect(
      adapter.placeOrder(order("buy", 3, "zz-buy-4")),
    ).rejects.toThrow(/zz-forced/);
    expect({
      fills: storedFills().length,
      positions: readPortfolio("default").length,
      cash: (await adapter.getBalance()).cash,
    }).toEqual({ fills: 0, positions: 0, cash: 10_000 });
  });
});
