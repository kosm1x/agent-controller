/**
 * F1 finance tools — market_quote, market_history, market_watchlist_*,
 * market_budget_stats.
 *
 * All deferred: true (loaded only when `finance` scope activates).
 * A result is pre-formatted text; a returned failure is `{error}` JSON.
 */

import type { Tool } from "../types.js";
import { getDataLayer } from "../../finance/data-layer.js";
import type { AssetClass, MarketBar } from "../../finance/types.js";
import { budgetSummary } from "../../finance/budget.js";
import {
  currentWindow,
  ceilings,
  currentDailyWindow,
  dailyCeilings,
} from "../../finance/rate-limit.js";
import {
  seedSymbol,
  formatSeedResult,
  WATCHLIST_SEED_DEFAULTS,
} from "../../finance/watchlist-seed.js";
import {
  sma,
  ema,
  rsi,
  macd,
  bollingerBands,
  vwap,
  atr,
  roc,
  williamsR,
  latest,
} from "../../finance/indicators.js";
import {
  classifyRegime,
  type MacroSeriesBundle,
  type MacroRegime,
} from "../../finance/macro.js";
import {
  detectAllSignals,
  persistSignals,
  type Signal,
  type SignalType,
} from "../../finance/signals.js";
import {
  PolymarketAdapter,
  persistMarkets,
  type PredictionMarket,
} from "../../finance/prediction-markets.js";
import {
  extractWhalesFromTrades,
  persistWhaleTrades,
  queryRecentWhales,
  DEFAULT_WHALE_USD,
  type WhaleTrade,
} from "../../finance/whales.js";
import {
  getSentimentSnapshot,
  persistSentimentReadings,
  type SentimentReading,
  type SentimentSnapshot,
} from "../../finance/sentiment.js";

// ---------------------------------------------------------------------------
// market_quote
// ---------------------------------------------------------------------------

export const marketQuoteTool: Tool = {
  name: "market_quote",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "market_quote",
      description: `Current price snapshot for a single ticker (last close, intraday high/low, volume).

USE WHEN:
- User asks "how is SPY?", "cotiza AAPL", "precio actual de NVDA"
- Need a one-shot quote, not a time series (for history use market_history)

Any other tool named in this description or its parameters is usable only when it is among your tools.

NOT WHEN:
- User wants historical bars (use market_history)
- User wants indicators/signals (use market_indicators / market_signals)

Source: Alpha Vantage GLOBAL_QUOTE. The reply shows the trading day of the figure, which can be an earlier session than today.

Input: symbol (ticker). Examples: SPY, AAPL, TSLA, BRK.B.
Output: formatted single-line summary (symbol, price, change % and previous close when the source gives them, OHLC with its trading day, volume, source).`,
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description:
              "Ticker symbol. Equity/ETF: SPY, AAPL. Use market_watchlist_list to see tracked symbols.",
          },
        },
        required: ["symbol"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const symbol = (args.symbol as string | undefined)?.trim()?.toUpperCase();
    if (!symbol) return JSON.stringify({ error: "symbol is required" });
    try {
      const bar = await getDataLayer().getQuote(symbol);
      // The adapter refuses an answer without a symbol, but a symbol with an
      // absent or unreadable price parses to NaN: never print that as a price.
      if (!Number.isFinite(bar.close)) {
        return JSON.stringify({
          error: `market_quote: la fuente no dio precio para ${symbol}`,
        });
      }
      return formatQuote(bar);
    } catch (err) {
      return JSON.stringify({
        error: `No pude obtener cotización de ${symbol}: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

/**
 * The OHLC label is the source's trading day (the first ten characters of the
 * timestamp, a New York date), which can be an earlier session than today.
 * Change and previous close appear only when the source gave them.
 */
function formatQuote(bar: MarketBar): string {
  // A value that rounds to 0.00 prints "+0.00", never "-0.00".
  const pct = Math.abs(bar.changePercent ?? 0).toFixed(2);
  const change =
    bar.changePercent === undefined
      ? ""
      : ` · change ${bar.changePercent < 0 && pct !== "0.00" ? "-" : "+"}${pct}%`;
  const prev =
    bar.previousClose === undefined
      ? ""
      : ` · prev close $${bar.previousClose.toFixed(2)}`;
  return `${bar.symbol}: $${bar.close.toFixed(2)}${change}${prev} (OHLC ${bar.timestamp.slice(0, 10)}: O ${bar.open.toFixed(2)} · H ${bar.high.toFixed(2)} · L ${bar.low.toFixed(2)}) · vol ${bar.volume.toLocaleString()} · source: ${bar.provider}`;
}

// ---------------------------------------------------------------------------
// market_history
// ---------------------------------------------------------------------------

export const marketHistoryTool: Tool = {
  name: "market_history",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_history",
      description: `Historical OHLCV bars for a ticker. Pre-formatted as a compact table.

USE WHEN:
- User asks for price history, chart, trend analysis
- Need data for follow-up reasoning (recent highs/lows, moving averages by eye)

Default: daily, 60 bars. Override interval for intraday (1/5/15/60 min) or lookback for longer history.

Source: Polygon primary, Alpha Vantage fallback. Stored in NY market time.

DO NOT USE WHEN:
- You want the current price or the day's change: this tool returns bars with no change or previous-close figure — use market_quote when it is among your tools.
- You want indicators computed: it computes none — use market_indicators when it is among your tools.
- You want weekly bars or more than 500 bars: the interval is daily or intraday only, and lookback stops at 500.
- You want a chart image: it returns text only.

Output: header + table of ≤lookback rows (date/time, O, H, L, C, V). A "STALE" notice in the header means the rows are stored rows returned because no data provider returned bars (daily interval only).`,
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description: "Ticker. Equity/ETF: SPY.",
          },
          interval: {
            type: "string",
            enum: ["daily", "1min", "5min", "15min", "60min"],
            description:
              "Bar interval. Default 'daily'. Use intraday only for recent-day analysis.",
          },
          lookback: {
            type: "number",
            description:
              "Number of bars requested. Default 60; a number is rounded and kept between 1 and 500. Fewer rows can come back.",
          },
        },
        required: ["symbol"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const symbol = (args.symbol as string | undefined)?.trim()?.toUpperCase();
    if (!symbol) return JSON.stringify({ error: "symbol is required" });
    const interval = (args.interval as string) ?? "daily";
    const lookbackRaw = Number(args.lookback ?? 60);
    const lookback = Math.min(500, Math.max(1, Math.round(lookbackRaw)));

    const layer = getDataLayer();
    try {
      const result =
        interval === "daily"
          ? await layer.getDaily(symbol, { lookback })
          : await layer.getIntraday(
              symbol,
              interval as "1min" | "5min" | "15min" | "60min",
              { lookback },
            );
      return formatHistory(symbol, interval, result.bars, {
        stale: result.stale,
        provider: result.provider,
      });
    } catch (err) {
      return JSON.stringify({
        error: `No pude obtener historial de ${symbol} (${interval}): ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

function formatHistory(
  symbol: string,
  interval: string,
  bars: MarketBar[],
  meta: { stale?: boolean; provider: string },
): string {
  if (bars.length === 0)
    return `${symbol} (${interval}): sin datos disponibles.`;
  const lines: string[] = [];
  lines.push(
    `${symbol} — ${bars.length} bars (${interval}) · source: ${meta.provider}${meta.stale ? " · STALE (providers unreachable)" : ""}`,
  );
  lines.push(
    "timestamp                 open     high      low    close      volume",
  );
  for (const b of bars) {
    lines.push(
      `${b.timestamp.padEnd(25)} ${b.open.toFixed(2).padStart(8)} ${b.high.toFixed(2).padStart(8)} ${b.low.toFixed(2).padStart(8)} ${b.close.toFixed(2).padStart(8)} ${String(b.volume).padStart(11)}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// market_watchlist_add / remove / list
// ---------------------------------------------------------------------------

export const marketWatchlistAddTool: Tool = {
  name: "market_watchlist_add",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_watchlist_add",
      description: `Add a ticker to the operator's watchlist.

USE WHEN:
- User says "agrega TSLA a mi watchlist", "add AAPL", "trackea NVDA"
- New symbol is being introduced into rotation

NOT WHEN:
- User wants a one-shot quote (use market_quote when it is among your tools)
- User wants to rename/retag existing symbol (use add again — upserts)

Validation: symbol normalized to UPPERCASE; FX forced to 6-letter form (EURUSD);
rejects if projected daily API usage would exceed the Alpha Vantage tier ceiling.`,
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description:
              "Ticker. Equity/ETF: TSLA. FX: EURUSD. Macro: FEDFUNDS.",
          },
          asset_class: {
            type: "string",
            enum: ["equity", "etf", "fx", "commodity", "crypto", "macro"],
            description:
              "Asset class. Pick ETF for index funds (SPY, QQQ), equity for single stocks.",
          },
          name: {
            type: "string",
            description:
              "Human-readable name, e.g. 'Tesla Inc'. Optional — for display only.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description:
              "Grouping tags: sector, theme, regime-sensitivity. Used later by F4 market tools for filtered scans.",
          },
          notes: {
            type: "string",
            description:
              "Operator note: 'core position', 'hedge leg', 'high-conviction'.",
          },
        },
        required: ["symbol", "asset_class"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const symbol = args.symbol as string | undefined;
    const assetClass = args.asset_class as AssetClass | undefined;
    if (!symbol || !assetClass) {
      return JSON.stringify({ error: "symbol and asset_class are required" });
    }
    let row;
    try {
      row = getDataLayer().addToWatchlist({
        symbol,
        assetClass,
        name: args.name as string | undefined,
        tags: args.tags as string[] | undefined,
        notes: args.notes as string | undefined,
      });
    } catch (err) {
      return JSON.stringify({
        error: `could not add — ${err instanceof Error ? err.message : err}`,
      });
    }
    const tagStr = row.tags.length ? ` [${row.tags.join(", ")}]` : "";
    const head = `OK: added ${row.symbol} (${row.assetClass})${tagStr}${row.notes ? ` — ${row.notes}` : ""}`;

    // Auto-seed weekly history + signals for OHLCV-bearing asset classes.
    // Macro and crypto are skipped: macro is date-only via FRED/AV macro
    // endpoints, crypto is deferred to F10. The watchlist row is never
    // rolled back on seed failure — operator can retry via market_watchlist_reseed.
    const seedable: AssetClass[] = ["equity", "etf", "fx", "commodity"];
    if (!seedable.includes(row.assetClass)) return head;

    const seed = await seedSymbol(row.symbol, {
      minBars: WATCHLIST_SEED_DEFAULTS.minBars,
    });
    if (seed.error) {
      console.warn(
        `[market_watchlist_add] seed error for ${row.symbol}: ${seed.error}`,
      );
      return `${head}\nseed: ${seed.error} (bars ${seed.barsBefore} → ${seed.barsAfter}). Retry with market_watchlist_reseed.`;
    }
    if (seed.skipped) {
      return `${head}\nseed: ${seed.barsBefore} weekly bars already present — skipped`;
    }
    return `${head}\nseed: +${seed.barsInserted} weekly bars, +${seed.signalsInserted} signals`;
  },
};

// ---------------------------------------------------------------------------
// market_watchlist_reseed
// ---------------------------------------------------------------------------

export const marketWatchlistReseedTool: Tool = {
  name: "market_watchlist_reseed",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_watchlist_reseed",
      description: `Refresh a symbol's weekly history + signals. Idempotent —
skips if the symbol already has ≥300 weekly bars. Otherwise fetches via
DataLayer.getWeekly, persists bars, re-runs detectAllSignals, persists firings.

USE WHEN:
- A prior market_watchlist_add returned a seed error (provider down, rate limit)
- User explicitly asks to "refresh" or "re-seed" a symbol's history
- After a long gap where the daily quote seed is stale

NOT WHEN:
- User wants the current price (use market_quote when it is among your tools)
- User wants indicators (use market_indicators when it is among your tools)

Output: one line with bars inserted + signals inserted, or skip reason.`,
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description:
              "Ticker already in the watchlist. Equity/ETF/FX only; macro is skipped.",
          },
          min_bars: {
            type: "number",
            description: `Minimum weekly bars required to skip re-fetch. Default ${WATCHLIST_SEED_DEFAULTS.minBars}.`,
          },
        },
        required: ["symbol"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const rawSymbol = args.symbol as string | undefined;
    if (!rawSymbol) {
      return JSON.stringify({
        error: "market_watchlist_reseed: symbol is required",
      });
    }
    const minBars =
      typeof args.min_bars === "number"
        ? Math.max(1, Math.floor(args.min_bars))
        : WATCHLIST_SEED_DEFAULTS.minBars;
    const result = await seedSymbol(rawSymbol, { minBars });
    if (result.error) {
      return JSON.stringify({
        error: `market_watchlist_reseed:\n${formatSeedResult(result)}`,
      });
    }
    return `market_watchlist_reseed:\n${formatSeedResult(result)}`;
  },
};

export const marketWatchlistRemoveTool: Tool = {
  name: "market_watchlist_remove",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_watchlist_remove",
      description: `Remove (deactivate) a ticker from the watchlist.

USE WHEN: "quita TSLA", "remove AAPL", "drop NVDA from watchlist".
Soft delete — row kept with active=0, can be re-added.

DO NOT USE WHEN:
- You want the ticker's stored prices or signals erased: it only marks the watchlist row inactive; stored bars and signals stay.
- You want to close a paper position in that ticker: it changes no paper position or trade.`,
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Ticker to remove." },
        },
        required: ["symbol"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const symbol = (args.symbol as string | undefined)?.trim()?.toUpperCase();
    if (!symbol) return JSON.stringify({ error: "symbol is required" });
    const removed = getDataLayer().removeFromWatchlist(symbol);
    return removed
      ? `OK: removed ${symbol} from watchlist`
      : `${symbol} was not active in the watchlist.`;
  },
};

export const marketWatchlistListTool: Tool = {
  name: "market_watchlist_list",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_watchlist_list",
      description: `Show active watchlist grouped by asset_class.

USE WHEN: "muestra mi watchlist", "list watchlist", "what am I tracking".
DO NOT USE WHEN:
- You want prices or recent moves of the tickers: it reads the watchlist table only and fetches no market data.
- You want removed tickers: it lists active rows only; a removed ticker is not shown.
- You want how much price history is stored per ticker: it lists asset class, symbol, name, tags and notes, and nothing about stored price history.

Output: compact text table, no API calls.`,
      parameters: { type: "object", properties: {} },
    },
  },

  async execute(): Promise<string> {
    const rows = getDataLayer().listWatchlist();
    if (rows.length === 0) return "Watchlist vacía.";
    const byClass = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byClass.get(r.assetClass) ?? [];
      list.push(r);
      byClass.set(r.assetClass, list);
    }
    const lines: string[] = [`Watchlist — ${rows.length} símbolos`];
    for (const [cls, list] of byClass) {
      lines.push(`\n${cls} (${list.length}):`);
      for (const r of list) {
        const tagStr = r.tags.length ? ` [${r.tags.join(",")}]` : "";
        lines.push(
          `  ${r.symbol}${r.name ? ` — ${r.name}` : ""}${tagStr}${r.notes ? ` · ${r.notes}` : ""}`,
        );
      }
    }
    return lines.join("\n");
  },
};

// ---------------------------------------------------------------------------
// market_budget_stats
// ---------------------------------------------------------------------------

export const marketBudgetStatsTool: Tool = {
  name: "market_budget_stats",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_budget_stats",
      description: `API consumption stats for Alpha Vantage / Polygon / FRED.

USE WHEN: user asks about API usage, rate limits, budget status.
Output: last-60s window usage vs ceilings + daily quota usage (Alpha Vantage
free tier: 25 req/day) + last-hour summary.

DO NOT USE WHEN:
- You want the token budget of the market scan rituals: this tool counts market-data provider calls only — use alert_budget_status when it is among your tools.
- You want model token use or task cost: it reads no model or task figures.
- You want a limit raised or a counter reset: it raises no limit and resets no counter.`,
      parameters: { type: "object", properties: {} },
    },
  },

  async execute(): Promise<string> {
    const window = currentWindow();
    const caps = ceilings();
    const dailyWindow = currentDailyWindow();
    const dailyCaps = dailyCeilings();
    const hourly = budgetSummary();
    const lines: string[] = ["Finance API budget:"];
    for (const [provider, count] of Object.entries(window)) {
      const cap = caps[provider as keyof typeof caps];
      lines.push(
        `  ${provider}: ${count}/${cap ?? "∞"} calls in last 60s (${cap ? Math.round((count / cap) * 100) : 0}% of window)`,
      );
    }
    for (const [provider, count] of Object.entries(dailyWindow)) {
      const cap = dailyCaps[provider as keyof typeof dailyCaps];
      lines.push(
        `  ${provider}: ${count}/${cap ?? "∞"} calls in last 24h (daily quota)`,
      );
    }
    if (hourly.length) {
      lines.push("\nLast hour:");
      for (const h of hourly) {
        lines.push(
          `  ${h.provider}: ${h.calls} calls · ${Math.round(h.successRate * 100)}% success · ${h.costUnits} units`,
        );
      }
    }
    return lines.join("\n");
  },
};

// ---------------------------------------------------------------------------
// market_indicators (F2+F4)
// ---------------------------------------------------------------------------

type AllIndicatorName =
  | "sma"
  | "ema"
  | "rsi"
  | "macd"
  | "bollinger"
  | "vwap"
  | "atr"
  | "roc"
  | "williams";

const ALL_INDICATORS: AllIndicatorName[] = [
  "sma",
  "ema",
  "rsi",
  "macd",
  "bollinger",
  "vwap",
  "atr",
  "roc",
  "williams",
];

/** Daily default excludes VWAP (not meaningful outside intraday sessions). Audit W3+W6. */
const DAILY_DEFAULT_INDICATORS: AllIndicatorName[] = [
  "sma",
  "ema",
  "rsi",
  "macd",
  "bollinger",
  "atr",
  "roc",
  "williams",
];

export const marketIndicatorsTool: Tool = {
  name: "market_indicators",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_indicators",
      description: `Compute technical indicators over a symbol's recent price history.

USE WHEN:
- User asks for RSI, MACD, moving averages, Bollinger bands, or similar quant signals
- Need quick overbought/oversold / trend / momentum read on a ticker

NOT WHEN:
- User wants to scan the watchlist for symbols matching a condition (use market_scan when it is among your tools)
- User wants raw historical bars (use market_history when it is among your tools)

Output: pre-formatted summary of latest indicator values. Default interval=daily, lookback=100 bars, all 9 indicators.

VWAP is meaningful on intraday intervals (1min/5min/15min/60min); on daily bars it returns a cumulative value that is not the intraday-VWAP convention.`,
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description: "Ticker. Equity/ETF: SPY, AAPL.",
          },
          interval: {
            type: "string",
            enum: ["daily", "1min", "5min", "15min", "60min"],
            description: "Bar interval. Default 'daily'.",
          },
          lookback: {
            type: "number",
            description:
              "Number of bars to fetch before computing. Default 100. Must be >= 20 for Bollinger/SMA(20).",
          },
          indicators: {
            type: "array",
            items: {
              type: "string",
              enum: [
                "sma",
                "ema",
                "rsi",
                "macd",
                "bollinger",
                "vwap",
                "atr",
                "roc",
                "williams",
              ],
            },
            description: "Which indicators to compute. Default: all 9.",
          },
        },
        required: ["symbol"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const symbol = (args.symbol as string | undefined)?.trim()?.toUpperCase();
    if (!symbol) return JSON.stringify({ error: "symbol is required" });
    const interval = (args.interval as string) ?? "daily";
    // Audit W4 + R1: min 35 for MACD signal; finite-number guard.
    const rawLookback = Number(args.lookback ?? 100);
    const lookback = Number.isFinite(rawLookback)
      ? Math.min(500, Math.max(35, Math.round(rawLookback)))
      : 100;
    // Audit W3+W6: exclude VWAP from default on daily — cumulative VWAP
    // across multi-session daily bars is actively misleading.
    const defaultIndicators =
      interval === "daily" ? DAILY_DEFAULT_INDICATORS : ALL_INDICATORS;
    const which =
      (args.indicators as AllIndicatorName[] | undefined) ?? defaultIndicators;

    try {
      const layer = getDataLayer();
      const result =
        interval === "daily"
          ? await layer.getDaily(symbol, { lookback })
          : await layer.getIntraday(
              symbol,
              interval as "1min" | "5min" | "15min" | "60min",
              { lookback },
            );
      if (result.bars.length === 0) {
        return `${symbol}: no data available for ${interval}.`;
      }
      return formatIndicators(
        symbol,
        interval,
        result.bars,
        which,
        result.stale,
      );
    } catch (err) {
      return JSON.stringify({
        error: `No pude calcular indicadores de ${symbol}: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

function formatIndicators(
  symbol: string,
  interval: string,
  bars: MarketBar[],
  which: AllIndicatorName[],
  stale: boolean | undefined,
): string {
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  const volumes = bars.map((b) => b.volume);

  const lines: string[] = [
    `${symbol} (${interval}, ${bars.length} bars) — latest values${stale ? " [STALE]" : ""}:`,
  ];

  for (const name of which) {
    appendIndicatorLine(lines, name, interval, {
      closes,
      highs,
      lows,
      volumes,
    });
  }
  return lines.join("\n");
}

/** The four price series one indicator line is computed from. */
interface IndicatorSeries {
  closes: number[];
  highs: number[];
  lows: number[];
  volumes: number[];
}

/** Append one indicator's latest-value line to `lines` (the caller's list, extended in place). */
function appendIndicatorLine(
  lines: string[],
  name: AllIndicatorName,
  interval: string,
  { closes, highs, lows, volumes }: IndicatorSeries,
): void {
  switch (name) {
    case "sma": {
      const v = latest(sma(closes, 20));
      lines.push(`  SMA(20)       = ${fmtValue(v)}`);
      break;
    }
    case "ema": {
      const v = latest(ema(closes, 20));
      lines.push(`  EMA(20)       = ${fmtValue(v)}`);
      break;
    }
    case "rsi": {
      const v = latest(rsi(closes, 14));
      const zone =
        v === null
          ? ""
          : v >= 70
            ? " (overbought)"
            : v <= 30
              ? " (oversold)"
              : " (neutral)";
      lines.push(`  RSI(14)       = ${fmtValue(v)}${zone}`);
      break;
    }
    case "macd": {
      const m = macd(closes);
      const ml = latest(m.macd);
      const sl = latest(m.signal);
      const hl = latest(m.histogram);
      const hint =
        hl === null ? "" : hl > 0 ? " (bullish bias)" : " (bearish bias)";
      lines.push(
        `  MACD(12,26,9) = ${fmtValue(ml)}, signal ${fmtValue(sl)}, hist ${fmtValue(hl)}${hint}`,
      );
      break;
    }
    case "bollinger": {
      const b = bollingerBands(closes, 20, 2);
      lines.push(
        `  Bollinger(20,2) = upper ${fmtValue(latest(b.upper))}, mid ${fmtValue(latest(b.middle))}, lower ${fmtValue(latest(b.lower))}`,
      );
      break;
    }
    case "vwap": {
      // Audit W6: on daily bars VWAP accumulates across sessions with no
      // reset — the value is not the chart-convention intraday VWAP.
      // Skip silently on daily (only emitted when user explicitly requests it).
      if (interval === "daily") {
        lines.push(
          `  VWAP          = (skipped on daily — cumulative across sessions, use intraday interval)`,
        );
      } else {
        const v = latest(vwap(highs, lows, closes, volumes));
        lines.push(`  VWAP          = ${fmtValue(v)}`);
      }
      break;
    }
    case "atr": {
      const v = latest(atr(highs, lows, closes, 14));
      lines.push(`  ATR(14)       = ${fmtValue(v)}`);
      break;
    }
    case "roc": {
      const v = latest(roc(closes, 10));
      const sign = v === null ? "" : v >= 0 ? "+" : "";
      lines.push(`  ROC(10)       = ${sign}${fmtValue(v)}%`);
      break;
    }
    case "williams": {
      const v = latest(williamsR(highs, lows, closes, 14));
      const zone =
        v === null
          ? ""
          : v <= -80
            ? " (oversold)"
            : v >= -20
              ? " (overbought)"
              : " (neutral)";
      lines.push(`  Williams %R(14) = ${fmtValue(v)}${zone}`);
      break;
    }
  }
}

function fmtValue(v: number | null): string {
  return v === null ? "null" : v.toFixed(2);
}

// ---------------------------------------------------------------------------
// market_scan (F4)
// ---------------------------------------------------------------------------

type SingleValueIndicatorName =
  "sma" | "ema" | "rsi" | "macd_hist" | "roc" | "williams";
type ScanOperator = "lt" | "le" | "gt" | "ge" | "eq";

export const marketScanTool: Tool = {
  name: "market_scan",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_scan",
      description: `Scan the active watchlist for symbols matching an indicator threshold.

USE WHEN:
- User asks to find symbols meeting a condition (e.g., "what's oversold today?", "find symbols with RSI < 30", "which are above their 50-day SMA?")

NOT WHEN:
- User wants indicators on one specific symbol (use market_indicators when it is among your tools)
- User wants to add/remove symbols from the watchlist (use market_watchlist_{add,remove,list} when the one you need is among your tools)

The scan iterates the active watchlist, computes one indicator per symbol over recent bars, and filters by the operator+threshold. A repeat of the same scan shortly after may be served from memory.

Output: pre-formatted match list (a match computed from stored rows ends in [STALE]), the skipped symbols with a reason (the first five, then a count of the rest), one line with each scanned symbol's newest bar date, and, when any symbol was answered from stored rows because providers were unreachable, a last STALE line naming those symbols.`,
      parameters: {
        type: "object",
        properties: {
          indicator: {
            type: "string",
            enum: ["sma", "ema", "rsi", "macd_hist", "roc", "williams"],
            description:
              "Single-value indicator to scan against. Excludes multi-output indicators like full MACD or Bollinger.",
          },
          operator: {
            type: "string",
            enum: ["lt", "le", "gt", "ge", "eq"],
            description: "Comparison: lt, le, gt, ge, eq.",
          },
          threshold: {
            type: "number",
            description:
              "Value to compare against. RSI [0,100], Williams [-100,0], ROC percentage, SMA/EMA absolute price.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional: only scan watchlist entries whose tags include ANY of these. Empty = whole watchlist.",
          },
          interval: {
            type: "string",
            enum: ["daily", "60min"],
            description: "Bar interval. Default 'daily'.",
          },
          lookback: {
            type: "number",
            description: "Bars per symbol. Default 60.",
          },
        },
        required: ["indicator", "operator", "threshold"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const indicator = args.indicator as SingleValueIndicatorName | undefined;
    const operator = args.operator as ScanOperator | undefined;
    const threshold = Number(args.threshold);
    if (!indicator || !operator || !Number.isFinite(threshold)) {
      return JSON.stringify({
        error: "indicator, operator, threshold required",
      });
    }
    const interval = (args.interval as "daily" | "60min") ?? "daily";
    // Audit W4+R2: min 35 to ensure MACD signal has data; default raised to 60.
    const rawLookback = Number(args.lookback ?? 60);
    const lookback = Number.isFinite(rawLookback)
      ? Math.min(200, Math.max(35, Math.round(rawLookback)))
      : 60;
    const tagsFilter = (args.tags as string[] | undefined) ?? [];

    const layer = getDataLayer();
    const watchlist = layer.listWatchlist();
    if (watchlist.length === 0) {
      return "market_scan: watchlist is empty. Add symbols with market_watchlist_add first.";
    }
    const filtered = tagsFilter.length
      ? watchlist.filter((w) => w.tags.some((t) => tagsFilter.includes(t)))
      : watchlist;
    if (filtered.length === 0) {
      return `market_scan: no watchlist symbols match tags ${JSON.stringify(tagsFilter)}.`;
    }

    const matches: { symbol: string; value: number; stale: boolean }[] = [];
    const skipped: { symbol: string; reason: string }[] = [];
    // Scanned symbols answered with stored rows (flagged stale), in walk order.
    const stale: string[] = [];
    // Each scanned symbol with its newest bar's date, or "none", in walk order.
    const newest: string[] = [];

    for (const entry of filtered) {
      let newestBar = "none";
      try {
        const result =
          interval === "daily"
            ? await layer.getDaily(entry.symbol, { lookback })
            : await layer.getIntraday(entry.symbol, "60min", { lookback });
        const last = result.bars[result.bars.length - 1];
        if (last) {
          newestBar = last.timestamp.slice(
            0,
            interval === "daily" ? 10 : 16,
          );
        }
        if (result.stale) stale.push(entry.symbol);
        if (result.bars.length < 20) {
          skipped.push({ symbol: entry.symbol, reason: "insufficient bars" });
          continue;
        }
        const value = computeSingleIndicator(indicator, result.bars);
        if (value === null) {
          skipped.push({ symbol: entry.symbol, reason: "indicator null" });
          continue;
        }
        if (matchesOp(value, operator, threshold)) {
          matches.push({
            symbol: entry.symbol,
            value,
            stale: result.stale === true,
          });
        }
      } catch (err) {
        skipped.push({
          symbol: entry.symbol,
          reason: err instanceof Error ? err.message : String(err),
        });
      } finally {
        newest.push(`${entry.symbol} ${newestBar}`);
      }
    }

    return formatScanResult(
      indicator,
      operator,
      threshold,
      filtered.length,
      matches,
      skipped,
      stale,
      newest,
    );
  },
};

function computeSingleIndicator(
  name: SingleValueIndicatorName,
  bars: MarketBar[],
): number | null {
  const closes = bars.map((b) => b.close);
  const highs = bars.map((b) => b.high);
  const lows = bars.map((b) => b.low);
  switch (name) {
    case "sma":
      return latest(sma(closes, 20));
    case "ema":
      return latest(ema(closes, 20));
    case "rsi":
      return latest(rsi(closes, 14));
    case "macd_hist":
      return latest(macd(closes).histogram);
    case "roc":
      return latest(roc(closes, 10));
    case "williams":
      return latest(williamsR(highs, lows, closes, 14));
  }
}

function matchesOp(
  value: number,
  op: ScanOperator,
  threshold: number,
): boolean {
  switch (op) {
    case "lt":
      return value < threshold;
    case "le":
      return value <= threshold;
    case "gt":
      return value > threshold;
    case "ge":
      return value >= threshold;
    case "eq":
      return Math.abs(value - threshold) < 1e-9;
  }
}

function formatScanResult(
  indicator: string,
  operator: string,
  threshold: number,
  scanned: number,
  matches: { symbol: string; value: number; stale: boolean }[],
  skipped: { symbol: string; reason: string }[],
  stale: string[],
  newest: string[],
): string {
  const lines: string[] = [
    `market_scan: indicator=${indicator} operator=${operator} threshold=${threshold} (scanned ${scanned})`,
    `  Matches (${matches.length}):`,
  ];
  if (matches.length === 0) {
    lines.push("    (none)");
  } else {
    // Audit W2: order matches by relevance to the predicate.
    //   lt/le → ascending (deepest-below first)
    //   gt/ge → descending (highest-above first)
    //   eq    → ascending |delta| (closest-to-threshold first)
    if (operator === "gt" || operator === "ge") {
      matches.sort((a, b) => b.value - a.value);
    } else if (operator === "eq") {
      matches.sort(
        (a, b) => Math.abs(a.value - threshold) - Math.abs(b.value - threshold),
      );
    } else {
      matches.sort((a, b) => a.value - b.value);
    }
    for (const m of matches) {
      lines.push(
        `    ${m.symbol}: ${m.value.toFixed(2)}${m.stale ? " [STALE]" : ""}`,
      );
    }
  }
  if (skipped.length > 0) {
    lines.push(`  Skipped (${skipped.length}):`);
    for (const s of skipped.slice(0, 5)) {
      lines.push(`    ${s.symbol}: ${s.reason}`);
    }
    if (skipped.length > 5)
      lines.push(`    ... and ${skipped.length - 5} more`);
  }
  lines.push(`  Newest bars: ${newest.join(", ")}`);
  if (stale.length > 0) {
    lines.push(`STALE (providers unreachable): ${stale.join(", ")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// macro_regime (F5)
// ---------------------------------------------------------------------------

export const macroRegimeTool: Tool = {
  name: "macro_regime",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "macro_regime",
      description: `Classify the current US macro regime from FRED + Alpha Vantage series.

USE WHEN:
- User asks about economic regime, recession risk, yield curve, inflation, fed policy
- Need macro context before interpreting market signals
- Morning briefing wants a regime snapshot

Regimes: expansion / tightening / recession_risk / recovery / mixed
Each classification includes a confidence (0..1); yield curve (10Y-2Y), fed funds, VIX, unemployment,
CPI YoY, M2 YoY and initial jobless claims, each when its input series are available; and a reasons list when there are reasons.
When any series is unavailable, a last line names them; the reply opens with a NOTE line at 3+ missing or a WARNING line at 6+.

DO NOT USE WHEN:
- You want the regime of a past date or of another country: it takes no arguments and classifies only the current US regime from its eight fixed series.
- You want an indicator's history (CPI over a year): it prints one current figure per indicator, not a time series.
- You want crowd or crypto sentiment: it reads macro series only — use sentiment_snapshot when it is among your tools.

Cost: one call pulls 8 macro series (FEDFUNDS + CPI + UNEMPLOYMENT + TREASURY_YIELD x2
via AV, VIXCLS + ICSA + M2SL via FRED). Cache-friendly on repeat queries via the
DataLayer macro cache (6-hour TTL).`,
      parameters: { type: "object", properties: {} },
    },
  },

  async execute(): Promise<string> {
    const layer = getDataLayer();
    const points = await Promise.all(
      MACRO_SERIES.map((series) => safeMacro(layer, series)),
    );
    const [
      fedFunds,
      cpi,
      unemployment,
      treasury2y,
      treasury10y,
      vixcls,
      icsa,
      m2,
    ] = points;
    const bundle: MacroSeriesBundle = {
      fedFunds,
      cpi,
      unemployment,
      treasury2y,
      treasury10y,
      vixcls,
      icsa,
      m2,
    };
    // Audit W4: count unavailable series so the user sees when the regime
    // classification is running on starved inputs. A series is unavailable
    // when its fetch threw or answered with no points; the reply names it by
    // its request name, never by the error text.
    const unavailable = MACRO_SERIES.filter((_, i) => points[i].length === 0);
    const emptyCount = unavailable.length;
    const regime = classifyRegime(bundle);
    let header = formatRegime(regime);
    if (emptyCount >= 6) {
      header =
        `WARNING: ${emptyCount} of 8 macro series unavailable — regime classification unreliable.\n` +
        header;
    } else if (emptyCount >= 3) {
      header =
        `NOTE: ${emptyCount} of 8 macro series unavailable — treat regime with caution.\n` +
        header;
    }
    if (unavailable.length > 0) {
      header += `\n  Unavailable series: ${unavailable.join(", ")}`;
    }
    return header;
  },
};

/** The eight macro series the regime tool requests, in request order. */
const MACRO_SERIES = [
  "FEDFUNDS",
  "CPI",
  "UNEMPLOYMENT",
  "TREASURY_2Y",
  "TREASURY_10Y",
  "VIXCLS",
  "ICSA",
  "M2SL",
] as const;

async function safeMacro(
  layer: ReturnType<typeof getDataLayer>,
  series: string,
) {
  try {
    return await layer.getMacro(series);
  } catch {
    return [];
  }
}

function formatRegime(r: MacroRegime): string {
  const lines: string[] = [
    `Regime: ${r.regime} (confidence ${r.confidence.toFixed(2)})`,
  ];
  if (r.yieldCurve !== null) {
    lines.push(`  Yield curve (10Y-2Y): ${r.yieldCurve.toFixed(2)}`);
  }
  if (r.fedRate !== null) lines.push(`  Fed funds: ${r.fedRate.toFixed(2)}`);
  if (r.vix !== null) lines.push(`  VIX: ${r.vix.toFixed(1)}`);
  if (r.unemployment !== null) {
    lines.push(`  Unemployment: ${r.unemployment.toFixed(1)}`);
  }
  if (r.inflationYoY !== null) {
    lines.push(`  CPI YoY: ${r.inflationYoY.toFixed(1)}%`);
  }
  if (r.m2GrowthYoY !== null) {
    lines.push(`  M2 YoY: ${r.m2GrowthYoY.toFixed(1)}%`);
  }
  if (r.initialClaims !== null) {
    lines.push(`  Initial claims: ${r.initialClaims.toLocaleString()}`);
  }
  if (r.reasons.length > 0) {
    lines.push(`  Reasons: ${r.reasons.join("; ")}`);
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// market_signals (F3)
// ---------------------------------------------------------------------------

const ALL_SIGNAL_TYPES: SignalType[] = [
  "ma_crossover",
  "rsi_extreme",
  "macd_crossover",
  "bollinger_breakout",
  "volume_spike",
  "price_threshold",
];

export const marketSignalsTool: Tool = {
  name: "market_signals",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "market_signals",
      description: `Detect recent technical signals on one symbol or the whole watchlist.

USE WHEN:
- User asks "any signals firing?", "what's triggering?", "show me crossovers/breakouts"
- Morning/EOD scan wants the recent signal list

Detectors (6): ma_crossover (golden/death cross), rsi_extreme (overbought/oversold),
macd_crossover (histogram sign change), bollinger_breakout (close outside bands),
volume_spike (z-score > 2σ), price_threshold (explicit user thresholds).

If 'symbol' is omitted, scans the active watchlist. Persists detected signals
to the market_signals DB table for F7 alpha-combination consumption.

DO NOT USE WHEN:
- You want current indicator values (an RSI level, a moving average): this tool lists detector firings, not an indicator table — use market_indicators when it is among your tools.
- You want firings stored by earlier scans: its reply shows what it detects in the bars this call gets, not rows read from the stored firings.
- You want weekly or minute bars: the interval is daily or 60min only, and a symbol with fewer than 40 bars is skipped.
- You need every firing in the window: the reply shows at most the last 10 per symbol.

Output: after the header, a "Newest bar:" line gives each scanned symbol's newest bar date, marked "(fallback)" when no provider answered and the bars are the stored fallback (the date tells their age), or "none" when no bars were at hand.`,
      parameters: {
        type: "object",
        properties: {
          symbol: {
            type: "string",
            description: "Single symbol to scan. Omit to scan whole watchlist.",
          },
          interval: {
            type: "string",
            enum: ["daily", "60min"],
            description: "Bar interval. Default 'daily'.",
          },
          lookback: {
            type: "number",
            description: "Bars per symbol. Default 100, min 40, max 250.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description:
              "If scanning watchlist, restrict to entries with any of these tags.",
          },
          types: {
            type: "array",
            items: {
              type: "string",
              enum: [
                "ma_crossover",
                "rsi_extreme",
                "macd_crossover",
                "bollinger_breakout",
                "volume_spike",
                "price_threshold",
              ],
            },
            description: "Which detectors to run. Default: all six.",
          },
          price_thresholds: {
            type: "array",
            items: { type: "number" },
            description:
              "Specific price levels to monitor. Used only if types includes 'price_threshold'.",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const interval = (args.interval as "daily" | "60min") ?? "daily";
    const rawLookback = Number(args.lookback ?? 100);
    const lookback = Number.isFinite(rawLookback)
      ? Math.min(250, Math.max(40, Math.round(rawLookback)))
      : 100;
    const typesFilter =
      (args.types as SignalType[] | undefined) ?? ALL_SIGNAL_TYPES;
    const priceThresholds =
      (args.price_thresholds as number[] | undefined) ?? [];
    const tagsFilter = (args.tags as string[] | undefined) ?? [];
    const symbolArg = (args.symbol as string | undefined)
      ?.trim()
      ?.toUpperCase();

    const layer = getDataLayer();
    const targetSymbols: string[] = [];

    if (symbolArg) {
      targetSymbols.push(symbolArg);
    } else {
      const watchlist = layer.listWatchlist();
      if (watchlist.length === 0) {
        return "market_signals: no symbol provided and watchlist is empty.";
      }
      const filtered = tagsFilter.length
        ? watchlist.filter((w) => w.tags.some((t) => tagsFilter.includes(t)))
        : watchlist;
      for (const w of filtered) targetSymbols.push(w.symbol);
      if (targetSymbols.length === 0) {
        return `market_signals: no watchlist entries match tags ${JSON.stringify(tagsFilter)}.`;
      }
      // Audit W5: cap whole-watchlist scans to prevent runaway budget spend.
      // Explicit single-symbol calls bypass the cap (already bounded).
      const SCAN_CAP = 50;
      if (targetSymbols.length > SCAN_CAP) {
        targetSymbols.length = SCAN_CAP;
      }
    }

    const { bySymbol, skipped, newest } = await scanSignals(
      layer,
      targetSymbols,
      { interval, lookback, priceThresholds, typesFilter },
    );

    // Persist
    const allSignals: Signal[] = [];
    for (const sigs of bySymbol.values()) allSignals.push(...sigs);
    const inserted = persistSignals(allSignals);

    return formatSignalsResult(
      targetSymbols,
      bySymbol,
      skipped,
      inserted,
      newest,
    );
  },
};

/** How market_signals fetches each symbol's bars and which firings it keeps. */
interface SignalScanOptions {
  interval: "daily" | "60min";
  lookback: number;
  priceThresholds: number[];
  typesFilter: SignalType[];
}

/** Fetch each target's bars and run the detectors, stopping after three rate-limit errors in a row. */
async function scanSignals(
  layer: ReturnType<typeof getDataLayer>,
  targetSymbols: string[],
  { interval, lookback, priceThresholds, typesFilter }: SignalScanOptions,
): Promise<{
  bySymbol: Map<string, Signal[]>;
  skipped: { symbol: string; reason: string }[];
  newest: Map<string, NewestBar>;
}> {
  const bySymbol = new Map<string, Signal[]>();
  const skipped: { symbol: string; reason: string }[] = [];
  const newest = new Map<string, NewestBar>();
  let consecutiveRateLimit = 0;
  let earlyExit = false;

  for (const symbol of targetSymbols) {
    if (earlyExit) {
      skipped.push({ symbol, reason: "scan aborted (rate-limit cascade)" });
      continue;
    }
    try {
      const result =
        interval === "daily"
          ? await layer.getDaily(symbol, { lookback })
          : await layer.getIntraday(symbol, "60min", { lookback });
      const last = result.bars[result.bars.length - 1];
      if (last) {
        newest.set(symbol, {
          date: last.timestamp.slice(0, interval === "daily" ? 10 : 16),
          fallback: result.stale === true,
        });
      }
      if (result.bars.length < 40) {
        skipped.push({ symbol, reason: "insufficient bars" });
        continue;
      }
      consecutiveRateLimit = 0;
      const all = detectAllSignals(result.bars, {
        priceThresholds,
      });
      const filtered = all.filter((s) => typesFilter.includes(s.type));
      bySymbol.set(symbol, filtered);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      skipped.push({ symbol, reason: msg });
      // Audit W5: 3 consecutive rate-limit errors → bail out rather than
      // burning through the rest of the watchlist with doomed calls.
      if (
        /rate.?limit/i.test(msg) ||
        (err instanceof Error && err.name === "RateLimitedError")
      ) {
        consecutiveRateLimit++;
        if (consecutiveRateLimit >= 3) earlyExit = true;
      } else {
        consecutiveRateLimit = 0;
      }
    }
  }
  return { bySymbol, skipped, newest };
}

/** A scanned symbol's newest bar date, and whether the data layer answered with its stored fallback. */
interface NewestBar {
  date: string;
  fallback: boolean;
}

function formatSignalsResult(
  targets: string[],
  bySymbol: Map<string, Signal[]>,
  skipped: { symbol: string; reason: string }[],
  inserted: number,
  newest: Map<string, NewestBar>,
): string {
  // Line 2 names every target in scan order, so a symbol with no firing (or
  // one the data layer answered with its stored fallback) is still visible.
  const newestLine = targets
    .map((s) => {
      const n = newest.get(s);
      return n
        ? `${s} ${n.date}${n.fallback ? " (fallback)" : ""}`
        : `${s} none`;
    })
    .join(", ");
  const lines: string[] = [
    `market_signals: scanned ${targets.length} symbols · ${inserted} new firings persisted`,
    `  Newest bar: ${newestLine}`,
  ];
  const orderedSymbols = targets.filter((s) => bySymbol.has(s));
  const withSignals = orderedSymbols.filter(
    (s) => (bySymbol.get(s) ?? []).length > 0,
  );
  if (withSignals.length === 0) {
    lines.push("  No signals fired.");
  } else {
    for (const symbol of withSignals) {
      const sigs = bySymbol.get(symbol)!;
      lines.push(`\n${symbol} — ${sigs.length} signals:`);
      for (const s of sigs.slice(-10)) {
        // cap output at last 10 per symbol for readability
        lines.push(
          `  ${s.timestamp} | ${s.type} | ${s.direction.padEnd(7)} | ${s.description}`,
        );
      }
    }
  }
  if (skipped.length > 0) {
    lines.push(`\nSkipped (${skipped.length}):`);
    for (const s of skipped.slice(0, 5)) {
      lines.push(`  ${s.symbol}: ${s.reason}`);
    }
    if (skipped.length > 5) {
      lines.push(`  ... and ${skipped.length - 5} more`);
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// prediction_markets (F6)
// ---------------------------------------------------------------------------

export const predictionMarketsTool: Tool = {
  name: "prediction_markets",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "prediction_markets",
      description: `List / search active Polymarket prediction markets.

USE WHEN:
- User asks about Polymarket odds, binary markets, election markets,
  sports betting markets, crowd-pricing on an outcome
- Morning briefing includes crowd signal layer
- Event grouping needed (e.g. "US election markets" across candidates)

NOT WHEN:
- User wants to place a trade (Phase δ F11 territory — not in v7.0)
- User wants whale-trade activity (use whale_trades when it is among your tools)

Source: Polymarket Gamma API (public, no auth). Results include multi-outcome
event grouping (negRisk flag) and outcome prices (0..1 probability).

Cost: 1 Polymarket call per invocation (cached). Auto-persists metadata to
prediction_markets table for F7 alpha-combination consumption.`,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              "Keyword filter on question text (client-side substring match).",
          },
          category: {
            type: "string",
            description: "Filter by category (Politics, Sports, Crypto, etc.).",
          },
          event_id: {
            type: "string",
            description:
              "If provided, return the full event group (useful for negRisk multi-outcome events).",
          },
          limit: {
            type: "number",
            description: "Max markets. Default 20, hard cap 100.",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const adapter = PolymarketAdapter.create();
    const limit = Math.min(
      100,
      Math.max(
        1,
        Math.round(
          Number.isFinite(Number(args.limit)) ? Number(args.limit) : 20,
        ),
      ),
    );
    const eventId = args.event_id as string | undefined;
    const query = (args.query as string | undefined)?.toLowerCase();
    const category = args.category as string | undefined;

    try {
      let markets: PredictionMarket[];
      if (eventId) {
        markets = await adapter.fetchEventGroup(eventId);
      } else {
        markets = await adapter.fetchActiveMarkets({ limit, category });
      }
      if (query) {
        markets = markets.filter((m) =>
          m.question.toLowerCase().includes(query),
        );
      }
      markets = markets.slice(0, limit);
      persistMarkets(markets);
      return formatPredictionMarkets(markets, {
        eventId,
        query,
        category,
      });
    } catch (err) {
      return JSON.stringify({
        error: `prediction_markets: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

function formatPredictionMarkets(
  markets: PredictionMarket[],
  filters: { eventId?: string; query?: string; category?: string },
): string {
  if (markets.length === 0) {
    return `Polymarket: no markets matched filters ${JSON.stringify(filters)}.`;
  }
  const header = filters.eventId
    ? `Polymarket event ${filters.eventId} — ${markets.length} markets (negRisk grouping: ${markets[0]?.isNegRisk ? "yes" : "no"})`
    : `Polymarket — ${markets.length} active markets${filters.query ? ` matching '${filters.query}'` : ""}${filters.category ? ` in ${filters.category}` : ""}`;
  const lines: string[] = [header + ":"];
  markets.forEach((m, i) => {
    const topOutcomes = m.outcomes
      .slice(0, 2)
      .map((o) => `${o.label} $${o.price.toFixed(2)}`)
      .join(" / ");
    const vol = m.volumeUsd
      ? `${(m.volumeUsd / 1_000_000).toFixed(1)}M vol`
      : "(vol n/a)";
    const resolution = m.resolutionDate
      ? `resolves ${m.resolutionDate.slice(0, 10)}`
      : "";
    lines.push(
      `  ${i + 1}. ${m.question} (${vol}, ${topOutcomes}${resolution ? `, ${resolution}` : ""})`,
    );
  });
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// whale_trades (F6)
// ---------------------------------------------------------------------------

export const whaleTradesTool: Tool = {
  name: "whale_trades",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "whale_trades",
      description: `Recent whale activity (≥$5k default) on Polymarket markets.

USE WHEN:
- User asks about smart-money flow, whale trades, large positions
- Need a smart-money signal alongside technical + macro layers
- Assessing conviction behind a specific market (use market_id filter)

Reads from the whale_trades table (F6 populates via Polymarket trade history).
Only a call with fetch_live=true and a market_id asks Polymarket for that market's recent trades and stores the whale trades found; without both, the call reads stored rows only.

DO NOT USE WHEN:
- You want the largest trades of the whole window: the limit keeps the most recent rows first, and only those are sorted by size.
- You want trades outside prediction markets (stocks, crypto transfers): it reads only the prediction-market trades its own live fetch stored.
- You want to place or copy a trade: it buys and sells nothing.

Default: last 24h, ≥$5,000 USD, 20 results. Output sorted by size descending.`,
      parameters: {
        type: "object",
        properties: {
          market_id: {
            type: "string",
            description: "Filter to a single Polymarket conditionId.",
          },
          min_size_usd: {
            type: "number",
            description:
              "Minimum trade size (USD). Default 5000. Polymarket median trade is ~$100; 5k is the 'clearly not retail' threshold.",
          },
          hours: {
            type: "number",
            description: "Window in hours. Default 24. Max 720 (30 days).",
          },
          limit: {
            type: "number",
            description: "Default 20, max 200.",
          },
          fetch_live: {
            type: "boolean",
            description:
              "If true AND market_id provided, hit Polymarket CLOB live and persist the whale trades found before querying. Default false (DB-only).",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const marketId = args.market_id as string | undefined;
    const minSize = Number.isFinite(Number(args.min_size_usd))
      ? Number(args.min_size_usd)
      : DEFAULT_WHALE_USD;
    const hours = Math.min(
      720,
      Math.max(
        1,
        Math.round(
          Number.isFinite(Number(args.hours)) ? Number(args.hours) : 24,
        ),
      ),
    );
    const limit = Math.min(
      200,
      Math.max(
        1,
        Math.round(
          Number.isFinite(Number(args.limit)) ? Number(args.limit) : 20,
        ),
      ),
    );
    const fetchLive = args.fetch_live === true;

    if (fetchLive && marketId) {
      try {
        const adapter = PolymarketAdapter.create();
        const trades = await adapter.fetchRecentTrades(marketId, {
          limit: 500,
        });
        const whales = extractWhalesFromTrades(trades, minSize);
        persistWhaleTrades(whales);
      } catch (err) {
        // Non-fatal; fall through to DB query.
        console.warn(
          `[whale_trades] live fetch failed: ${err instanceof Error ? err.message : err}`,
        );
      }
    }

    const rows = queryRecentWhales({
      marketId,
      minSizeUsd: minSize,
      hours,
      limit,
    });
    return formatWhaleTrades(rows, { marketId, minSize, hours });
  },
};

function formatWhaleTrades(
  rows: WhaleTrade[],
  opts: { marketId?: string; minSize: number; hours: number },
): string {
  const header = `whale_trades — last ${opts.hours}h, ≥$${opts.minSize.toLocaleString()}${opts.marketId ? `, market=${opts.marketId}` : " (all markets)"}`;
  if (rows.length === 0) {
    return `${header}\n  (no whale activity — try fetch_live=true if filtering a specific market_id)`;
  }
  // Sort by size DESC for readability
  const sorted = [...rows].sort((a, b) => b.sizeUsd - a.sizeUsd);
  const lines = [header + ":"];
  for (const w of sorted) {
    const shortWallet =
      w.wallet.length > 12
        ? `${w.wallet.slice(0, 6)}…${w.wallet.slice(-4)}`
        : w.wallet;
    const priceStr = w.price !== undefined ? ` @ $${w.price.toFixed(2)}` : "";
    const mktStr = w.marketId ? ` | ${w.marketId.slice(0, 16)}` : "";
    lines.push(
      `  ${w.occurredAt} | ${w.source} | ${shortWallet} | ${w.side.toUpperCase().padEnd(5)} | $${w.sizeUsd.toLocaleString()}${priceStr}${mktStr}`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// sentiment_snapshot (F6.5)
// ---------------------------------------------------------------------------

export const sentimentSnapshotTool: Tool = {
  name: "sentiment_snapshot",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "sentiment_snapshot",
      description: `Current crypto sentiment composite: Fear & Greed (2 sources) + funding rates.

USE WHEN:
- User asks about crypto market mood, crowd sentiment, fear/greed
- Morning briefing needs sentiment layer
- Checking crowd extremes before a trading decision (contrarian context)

Sources: alternative.me + CoinMarketCap (Fear & Greed 0-100), Binance premium
index (8h funding rate on BTC/ETH/SOL USDT perps).
Composite interpretation highlights contrarian signals at extremes.

No args — returns current snapshot with interpretation.

DO NOT USE WHEN:
- You want stock-market or single-stock sentiment: it reads only the crypto Fear & Greed indexes and the funding rates of three fixed perps (BTC, ETH, SOL); it takes no symbol.
- You want past readings or a trend: it shows one set of readings and no history.
- You want the odds of an event: it reads no prediction market — use prediction_markets when it is among your tools.`,
      parameters: { type: "object", properties: {} },
    },
  },

  async execute(): Promise<string> {
    try {
      const snap = await getSentimentSnapshot();
      // Audit W2: persist to sentiment_readings so F7 can read historical series.
      // Derives reading rows from the snapshot's embedded sources + funding rates.
      const readings: SentimentReading[] = [];
      if (snap.fearGreed) {
        for (const src of snap.fearGreed.sources) {
          readings.push({
            source: src.source,
            indicator: "fear_greed",
            value: src.value,
            valueText: src.classification,
            observedAt: new Date().toISOString(),
          });
        }
      }
      for (const f of snap.fundingRates) {
        readings.push({
          source: "binance_funding",
          indicator: "funding_rate",
          symbol: f.symbol,
          value: f.rate,
          observedAt: new Date().toISOString(),
        });
      }
      if (readings.length > 0) {
        try {
          persistSentimentReadings(readings);
        } catch {
          // Non-fatal: snapshot rendering must not fail if persistence does.
        }
      }
      return formatSentimentSnapshot(snap);
    } catch (err) {
      return JSON.stringify({
        error: `sentiment_snapshot: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

function formatSentimentSnapshot(snap: SentimentSnapshot): string {
  const lines: string[] = [];
  if (snap.fearGreed) {
    const srcList = snap.fearGreed.sources
      .map((s) => `${s.source}=${s.value.toFixed(0)}`)
      .join(", ");
    lines.push(
      `Fear & Greed: ${snap.fearGreed.value.toFixed(0)} (${snap.fearGreed.classification}) — avg of ${srcList}`,
    );
  } else {
    lines.push("Fear & Greed: (unavailable — both sources down)");
  }
  if (snap.fundingRates.length > 0) {
    const summary = snap.fundingRates
      .map(
        (f) =>
          `${f.symbol.replace("USDT", "")} ${f.rate >= 0 ? "+" : ""}${(f.rate * 100).toFixed(4)}%`,
      )
      .join(", ");
    const avg =
      snap.fundingRates.reduce((a, b) => a + b.rate, 0) /
      snap.fundingRates.length;
    const avgApr = avg * 3 * 365 * 100;
    lines.push(
      `Funding (8h): ${summary} | avg ${avg >= 0 ? "+" : ""}${(avg * 100).toFixed(4)}% (${avgApr >= 0 ? "+" : ""}${avgApr.toFixed(1)}% APR)`,
    );
  } else {
    lines.push("Funding: (unavailable)");
  }
  lines.push(`Interpretation: ${snap.interpretation}`);
  if (snap.degradedSources.length > 0) {
    lines.push(`Degraded: ${snap.degradedSources.length} source(s) down`);
  }
  return lines.join("\n");
}
