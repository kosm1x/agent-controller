// A fresh copy of the module: the poll is answered before the start step.
import { afterAll, describe, expect, it } from "vitest";
import client from "prom-client";
import {
  recordTelegramPollSuccess,
  startTelegramPollClock,
} from "./prometheus.js";

const T1 = 1_700_000_000_000;
const T2 = T1 + 60_000;

afterAll(() => {
  client.register.resetMetrics();
});

/** The last-success gauge in milliseconds, read from the scrape text. */
async function gaugeMs(): Promise<number> {
  const out = await client.register.metrics();
  const line = /^mc_telegram_poll_last_success_timestamp_seconds (\S+)$/m.exec(out);
  return Number(line?.[1]) * 1000;
}

describe("the poll clock in a fresh process", () => {
  it("keeps the time of an answered poll when the start step comes later", async () => {
    recordTelegramPollSuccess(T1);
    startTelegramPollClock(T2);
    expect(await gaugeMs()).toBe(T1);
  });
});
