// The cases share the module's state on purpose and run in this order.
import { afterAll, describe, expect, it } from "vitest";
import client from "prom-client";
import {
  recordTelegramPollSuccess,
  startTelegramPollClock,
} from "./prometheus.js";

const T1 = 1_700_000_000_000;
const T2 = T1 + 60_000;
const T3 = T1 + 120_000;
const T4 = T1 + 180_000;

afterAll(() => {
  client.register.resetMetrics();
});

/** The last-success gauge in milliseconds, read from the scrape text. */
async function gaugeMs(): Promise<number> {
  const out = await client.register.metrics();
  const line = /^mc_telegram_poll_last_success_timestamp_seconds (\S+)$/m.exec(out);
  return Number(line?.[1]) * 1000;
}

describe("startTelegramPollClock", () => {
  it("stamps the gauge on the first call in a process", async () => {
    startTelegramPollClock(T1);
    expect(await gaugeMs()).toBe(T1);
  });

  it("leaves the gauge alone on a later call", async () => {
    startTelegramPollClock(T2);
    expect(await gaugeMs()).toBe(T1);
  });

  it("lets a successful poll move the gauge", async () => {
    recordTelegramPollSuccess(T3);
    expect(await gaugeMs()).toBe(T3);
  });

  it("leaves the gauge at the last successful poll", async () => {
    startTelegramPollClock(T4);
    expect(await gaugeMs()).toBe(T3);
  });
});
