/**
 * Spend of paid model replies: the one field-by-field sum, and the meter a
 * run feeds once per reply, at the moment that reply's usage is known, so a
 * throw anywhere later still reports every reply already paid for.
 */

import type { TokenUsage } from "./types.js";

/**
 * `b` added to `a` field by field (`a` absent ⇒ `b` unchanged). Cache fields
 * and cost appear only when a side carries them; the model is `b`'s, else `a`'s
 * (an empty model counts as none, and is never carried).
 */
export function sumSpend(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (!a) return b;
  const cacheRead =
    a.cacheReadTokens === undefined && b.cacheReadTokens === undefined
      ? undefined
      : (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0);
  const cacheCreation =
    a.cacheCreationTokens === undefined && b.cacheCreationTokens === undefined
      ? undefined
      : (a.cacheCreationTokens ?? 0) + (b.cacheCreationTokens ?? 0);
  const cost =
    a.actualCostUsd === undefined && b.actualCostUsd === undefined
      ? undefined
      : (a.actualCostUsd ?? 0) + (b.actualCostUsd ?? 0);
  const model = b.actualModel || a.actualModel || undefined;
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(cacheRead !== undefined && { cacheReadTokens: cacheRead }),
    ...(cacheCreation !== undefined && { cacheCreationTokens: cacheCreation }),
    ...(model !== undefined && { actualModel: model }),
    ...(cost !== undefined && { actualCostUsd: cost }),
  };
}

/** `t` in the result's `tokenUsage` shape; `undefined` when it holds no token and no cost. */
export function spendCounted(t: TokenUsage): TokenUsage | undefined {
  const cacheRead = t.cacheReadTokens ?? 0;
  const cacheCreation = t.cacheCreationTokens ?? 0;
  const tokens = t.promptTokens + t.completionTokens + cacheRead + cacheCreation;
  if (tokens === 0 && t.actualCostUsd === undefined) return undefined;
  return resultShape(t);
}

/** Prompt and completion always, cache fields only above zero, model (never empty) and cost when known. */
function resultShape(t: TokenUsage): TokenUsage {
  const cacheRead = t.cacheReadTokens ?? 0;
  const cacheCreation = t.cacheCreationTokens ?? 0;
  const model = t.actualModel || undefined;
  return {
    promptTokens: t.promptTokens,
    completionTokens: t.completionTokens,
    ...(cacheRead > 0 && { cacheReadTokens: cacheRead }),
    ...(cacheCreation > 0 && { cacheCreationTokens: cacheCreation }),
    ...(model !== undefined && { actualModel: model }),
    ...(t.actualCostUsd !== undefined && { actualCostUsd: t.actualCostUsd }),
  };
}

/**
 * A running total of paid replies. Each reply's usage is added ONCE, where
 * it becomes known; whoever reports the spend reads it here.
 */
export class SpendMeter {
  private total: TokenUsage | undefined;

  /** Adds one paid reply's usage (cost summed, model last-wins). */
  add(usage: TokenUsage): void {
    this.total = sumSpend(this.total, usage);
  }

  /** The total in the result's `tokenUsage` shape; zero tokens when nothing was added. */
  read(): TokenUsage {
    return resultShape(this.total ?? { promptTokens: 0, completionTokens: 0 });
  }

  /** The total, or `undefined` when no token and no cost was counted. */
  counted(): TokenUsage | undefined {
    return spendCounted(this.read());
  }
}
