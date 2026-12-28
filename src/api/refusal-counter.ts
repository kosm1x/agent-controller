/**
 * Counts the callers the web server refuses: a missing or wrong access key, a
 * missing or wrong token on the tool-server route, or too many requests. Only
 * the reason is counted; nothing about the caller is kept. It lives in this
 * folder because the three guards are here and the tool-server folder may not
 * import the metrics folder. Closed label set, every reason at 0 from module
 * load, so a rate is defined from the first scrape.
 */

import { counter } from "../observability/outcome-counters.js";

const API_REFUSAL_REASONS = [
  "no_key",
  "wrong_key",
  "no_token",
  "wrong_token",
  "rate_limited",
] as const;
export type ApiRefusalReason = (typeof API_REFUSAL_REASONS)[number];

const apiRefusalsTotal = counter(
  "mc_api_refusals_total",
  "Refused callers of the web server by reason (missing or wrong key, missing or wrong token, over the request limit)",
  ["reason"] as const,
);

for (const reason of API_REFUSAL_REASONS) apiRefusalsTotal.inc({ reason }, 0);

/** One refused caller. An unknown reason folds to `wrong_key`, so it still
 *  raises an alert. */
export function recordApiRefusal(reason: ApiRefusalReason): void {
  apiRefusalsTotal.inc({
    reason: API_REFUSAL_REASONS.includes(reason) ? reason : "wrong_key",
  });
}
