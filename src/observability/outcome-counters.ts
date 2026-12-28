/**
 * Counters for tool-call outcomes, outbound-send outcomes and given-up tool
 * servers, bumped at the event. Kept apart from prometheus.ts so that the
 * tool registry and the messaging entry can import them without loading that
 * module's database, budget and inference imports. They register on the same
 * default registry, so /metrics exports them. Closed label sets, every
 * combination at 0 from module load, so a rate is defined from the first
 * scrape.
 */

import client from "prom-client";

/** The registered counter of that name, or a new one: a test that resets
 *  modules evaluates this file again against the same default registry. */
export function counter<T extends string>(
  name: string,
  help: string,
  labelNames: readonly T[],
): client.Counter<T> {
  return (
    (client.register.getSingleMetric(name) as client.Counter<T> | undefined) ??
    new client.Counter({ name, help, labelNames })
  );
}

export const TOOL_EXECUTIONS_METRIC = "mc_tool_executions_total";
export const OUTBOUND_SENDS_METRIC = "mc_outbound_sends_total";

const TOOL_OUTCOMES = ["ok", "error", "thrown"] as const;
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number];

const SEND_CHANNELS = ["whatsapp", "telegram", "email", "unknown"] as const;
const SEND_OUTCOMES = ["sent", "queued", "failed"] as const;
export type SendOutcome = (typeof SEND_OUTCOMES)[number];

const toolExecutionsTotal = counter(
  TOOL_EXECUTIONS_METRIC,
  "Tool executions through the registry by outcome (ok, returned error, thrown)",
  ["outcome"] as const,
);
const outboundSendsTotal = counter(
  OUTBOUND_SENDS_METRIC,
  "Outbound channel sends by channel kind and outcome (sent, queued, failed)",
  ["channel", "outcome"] as const,
);

const toolServerGivenUpTotal = counter(
  "mc_tool_server_given_up_total",
  "Tool servers given up after the last reconnect attempt, since the start",
  [] as const,
);

for (const outcome of TOOL_OUTCOMES) toolExecutionsTotal.inc({ outcome }, 0);
for (const channel of SEND_CHANNELS)
  for (const outcome of SEND_OUTCOMES)
    outboundSendsTotal.inc({ channel, outcome }, 0);

export function recordToolExecution(outcome: ToolOutcome): void {
  toolExecutionsTotal.inc({
    outcome: TOOL_OUTCOMES.includes(outcome) ? outcome : "error",
  });
}

/** The reconnect loop stopped trying one tool server. */
export function recordToolServerGivenUp(): void {
  toolServerGivenUpTotal.inc();
}

/** `email:<id>` folds to `email`; a name outside the three kinds to `unknown`. */
export function recordOutboundSend(
  channel: string,
  outcome: SendOutcome,
): void {
  const kind = channel.startsWith("email:") ? "email" : channel;
  outboundSendsTotal.inc({
    channel: (SEND_CHANNELS as readonly string[]).includes(kind)
      ? kind
      : "unknown",
    outcome: SEND_OUTCOMES.includes(outcome) ? outcome : "failed",
  });
}
