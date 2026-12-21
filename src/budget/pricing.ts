/**
 * Model pricing configuration for cost calculation.
 *
 * Defaults: `DEFAULT_PRICING`, per-model rates in USD per 1K tokens.
 * `loadPricingOverride` can add custom models; the service does not call it.
 */

export interface ModelPricing {
  /** USD per 1,000 prompt tokens. */
  promptCostPer1k: number;
  /** USD per 1,000 completion tokens. */
  completionCostPer1k: number;
  /** USD per 1,000 cache-read tokens. Unset = 0.1x the prompt rate. */
  cacheReadCostPer1k?: number;
  /** USD per 1,000 cache-creation tokens. Unset = 1.25x the prompt rate. */
  cacheWriteCostPer1k?: number;
}

/**
 * Default pricing for known models (USD per 1K tokens).
 * Source of the DashScope rows: DashScope pricing as of 2026-03.
 */
const DEFAULT_PRICING: Record<string, ModelPricing> = {
  // Qwen series
  "qwen-plus": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  "qwen3-plus": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  "qwen3.5-plus": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  "qwen3.6-plus": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  "qwen-turbo": { promptCostPer1k: 0.0003, completionCostPer1k: 0.0006 },
  "qwen-max": { promptCostPer1k: 0.002, completionCostPer1k: 0.006 },
  // Qwen coder series
  "qwen3-coder-plus": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  "qwen3-coder-next": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  // GLM series (ZhipuAI via DashScope)
  "glm-5": { promptCostPer1k: 0.0005, completionCostPer1k: 0.0015 },
  "glm-4.7": { promptCostPer1k: 0.0005, completionCostPer1k: 0.0015 },
  // Kimi (Moonshot via DashScope)
  "kimi-k2.5": { promptCostPer1k: 0.001, completionCostPer1k: 0.003 },
  // MiniMax
  "MiniMax-M2.5": { promptCostPer1k: 0.001, completionCostPer1k: 0.003 },
  // Fireworks-hosted aliases (post-2026-05-06 provider migration). p-notation
  // is the Fireworks naming convention (e.g. "minimax-m2p7" == "MiniMax-M2.7").
  // Cost source: 2026-05-06 live benchmark on this account, see
  // feedback_fireworks_qwen3p6_retry_storm.md.
  "minimax-m2p7": { promptCostPer1k: 0.0003, completionCostPer1k: 0.0012 },
  "kimi-k2p5": { promptCostPer1k: 0.0006, completionCostPer1k: 0.003 },
  "kimi-k2p6": { promptCostPer1k: 0.00095, completionCostPer1k: 0.004 },
  "qwen3p6-plus": { promptCostPer1k: 0.0008, completionCostPer1k: 0.002 },
  "glm-5p1": { promptCostPer1k: 0.0014, completionCostPer1k: 0.0044 },
  "deepseek-v4-pro": { promptCostPer1k: 0.00174, completionCostPer1k: 0.00348 },
  // SDK last-line candidates (source: docs.fireworks.ai/serverless/pricing,
  // 2026-10-23; per-1k = $/1M ÷ 1000).
  "minimax-m3": { promptCostPer1k: 0.0003, completionCostPer1k: 0.0012 },
  "minimax-m3p1-flash": { promptCostPer1k: 0.00015, completionCostPer1k: 0.0006 },
  "glm-5p3-flash": { promptCostPer1k: 0.00015, completionCostPer1k: 0.0005 },
  "glm-5p3": { promptCostPer1k: 0.0014, completionCostPer1k: 0.0044 },
  "deepseek-v4p1-flash": { promptCostPer1k: 0.0003, completionCostPer1k: 0.0012 },
  "kimi-k3": { promptCostPer1k: 0.003, completionCostPer1k: 0.015 },
  "qwen3p8-max": { promptCostPer1k: 0.002, completionCostPer1k: 0.006 },
  "gpt-oss-120b": { promptCostPer1k: 0.00015, completionCostPer1k: 0.0006 },
  // DeepSeek series
  "deepseek-v3": { promptCostPer1k: 0.0014, completionCostPer1k: 0.0028 },
  "deepseek-v3.2": { promptCostPer1k: 0.0014, completionCostPer1k: 0.0028 },
  "deepseek-r1": { promptCostPer1k: 0.004, completionCostPer1k: 0.016 },
  // Claude (Anthropic) — auth'd via ~/.claude/.credentials.json under
  // Max subscription. recordCost prefers the SDK-reported cost via
  // costUsdOverride; these entries are the fallback for paths that omit it,
  // at list rates so the ledger stays in one currency with the SDK-reported
  // costs.
  // 2026-09-10 (logic audit F7): the SDK reports total_cost_usd at LIST rates
  // and recordCost prefers it, so the ledger is a list-price-equivalent usage
  // metric — 18,136 rows/60d carry it. Paths that omit the override (v82:*,
  // audit:critic, some fast rows) booked 14.1 M tokens at $0.00 next to them,
  // under-reporting every budget window. Same list rates here, so the ledger
  // is one currency; genuine $0 SDK reports still win via costUsdOverride.
  // 2026-10-06: exact 5.x ids for the model-tier re-run (the benchmark
  // harnesses recompute cost from usage to check the SDK's own figure).
  // Opus 5.5 cache reads are 0.05x its prompt rate, not the 0.1x default,
  // so its cache rates are explicit. Lookup is exact first, then the LONGEST
  // matching prefix, so "claude-opus-5" never prices a "claude-opus-5-5*" id.
  "claude-opus-5-5": {
    promptCostPer1k: 0.004,
    completionCostPer1k: 0.02,
    cacheReadCostPer1k: 0.0002,
    cacheWriteCostPer1k: 0.005,
  },
  "claude-opus-5": { promptCostPer1k: 0.005, completionCostPer1k: 0.025 },
  "claude-sonnet-5-6": { promptCostPer1k: 0.002, completionCostPer1k: 0.01 },
  "claude-sonnet-5-5": { promptCostPer1k: 0.002, completionCostPer1k: 0.01 },
  "claude-sonnet-5": { promptCostPer1k: 0.002, completionCostPer1k: 0.01 },
  "claude-sonnet-4-6": { promptCostPer1k: 0.003, completionCostPer1k: 0.015 },
  "claude-sonnet-4-5": { promptCostPer1k: 0.003, completionCostPer1k: 0.015 },
  "claude-opus-4-7": { promptCostPer1k: 0.005, completionCostPer1k: 0.025 },
  "claude-opus-4-8": { promptCostPer1k: 0.005, completionCostPer1k: 0.025 },
  "claude-haiku-4-5": { promptCostPer1k: 0.001, completionCostPer1k: 0.005 },
};

/** Fallback for unknown models. */
const FALLBACK_PRICING: ModelPricing = {
  promptCostPer1k: 0.001,
  completionCostPer1k: 0.003,
};

let _pricingOverride: Record<string, ModelPricing> | null = null;

/**
 * Load custom pricing from a JSON string; `getPricing` checks it before the
 * defaults. The service does not call it (only its tests do).
 */
export function loadPricingOverride(json: string): void {
  try {
    _pricingOverride = JSON.parse(json) as Record<string, ModelPricing>;
  } catch {
    console.error(
      "[budget] Failed to parse BUDGET_PRICING_JSON, using defaults",
    );
    _pricingOverride = null;
  }
}

/** Strip known provider path prefixes so callers can pass either bare alias
 * or full path (e.g. "accounts/fireworks/models/minimax-m2p7"). */
function stripFireworksPrefix(model: string): string {
  return model.replace(/^accounts\/fireworks\/models\//, "");
}

/** Get pricing for a model, checking overrides then defaults then fallback. */
export function getPricing(model: string): ModelPricing {
  const normalized = stripFireworksPrefix(model);
  // Check override first — try both raw and normalized so a key in either
  // form matches (the map is filled only by `loadPricingOverride`, which the
  // service does not call).
  if (_pricingOverride?.[model]) return _pricingOverride[model];
  if (_pricingOverride?.[normalized]) return _pricingOverride[normalized];
  // Check default map (try exact match, then the LONGEST matching prefix —
  // first-match would let "claude-opus-5" price a dated "claude-opus-5-5-…")
  if (DEFAULT_PRICING[normalized]) return DEFAULT_PRICING[normalized];
  let best: string | undefined;
  for (const key of Object.keys(DEFAULT_PRICING)) {
    if (normalized.startsWith(key) && (!best || key.length > best.length)) {
      best = key;
    }
  }
  return best ? DEFAULT_PRICING[best] : FALLBACK_PRICING;
}

/** Calculate cost in USD for a given model and token counts. */
export function calculateCost(
  model: string,
  promptTokens: number,
  completionTokens: number,
  cacheReadTokens = 0,
  cacheCreationTokens = 0,
): number {
  const pricing = getPricing(model);
  // `prompt_tokens` is INCLUSIVE of cache reads/creation (the SDK's own
  // total_cost_usd discounts them: a live row priced 2.06 M prompt tokens with
  // 1.92 M cache reads at $1.63, not $6.17). List convention: cache read
  // 0.1x, cache creation 1.25x, the uncached remainder 1x (qa C2) — unless
  // the entry carries explicit cache rates.
  const uncached = Math.max(
    0,
    promptTokens - cacheReadTokens - cacheCreationTokens,
  );
  const readPer1k = pricing.cacheReadCostPer1k ?? pricing.promptCostPer1k * 0.1;
  const writePer1k =
    pricing.cacheWriteCostPer1k ?? pricing.promptCostPer1k * 1.25;
  return (
    (uncached / 1000) * pricing.promptCostPer1k +
    (cacheReadTokens / 1000) * readPer1k +
    (cacheCreationTokens / 1000) * writePer1k +
    (completionTokens / 1000) * pricing.completionCostPer1k
  );
}
