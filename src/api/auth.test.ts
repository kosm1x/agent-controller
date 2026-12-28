/**
 * The access-key check: what it answers, and which refusal reason it counts.
 * The registry of the metrics library is shared by the whole file, so every
 * case compares the counts before and after.
 */

import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import client from "prom-client";

vi.mock("../config.js", () => ({ getConfig: () => ({ apiKey: "test-key" }) }));

import { apiKeyAuth, hasValidApiKey, privateOrApiKeyAuth } from "./auth.js";
import { recordApiRefusal, type ApiRefusalReason } from "./refusal-counter.js";

const NONE = { no_key: 0, wrong_key: 0, no_token: 0, wrong_token: 0, rate_limited: 0 };

/** The exported text as it stands before any case has run. */
const TEXT_AT_LOAD = await client.register.metrics();

async function counts(): Promise<Record<string, number>> {
  const metric = await client.register.getSingleMetric("mc_api_refusals_total")!.get();
  return Object.fromEntries(metric.values.map((v) => [String(v.labels.reason), v.value]));
}

/** How much each reason moved while `act` ran. */
async function moved(act: () => unknown): Promise<Record<string, number>> {
  const before = await counts();
  await act();
  const after = await counts();
  return Object.fromEntries(Object.keys(after).map((r) => [r, after[r] - (before[r] ?? 0)]));
}

const app = new Hono();
app.get("/key", apiKeyAuth, (c) => c.text("in"));
app.get("/private", privateOrApiKeyAuth, (c) => c.text("in"));
app.get("/ask", (c) => c.text(String(hasValidApiKey(c))));

async function get(path: string, key?: string, address = "203.0.113.7") {
  const headers: Record<string, string> = key === undefined ? {} : { "X-Api-Key": key };
  const env = { incoming: { socket: { remoteAddress: address } } };
  const res = await app.request(path, { headers }, env);
  return { status: res.status, body: await res.text() };
}

describe("the refusal counter", () => {
  it("exports exactly the five reasons, each at 0, from module load", () => {
    const lines = TEXT_AT_LOAD.split("\n").filter((l) => l.startsWith("mc_api_refusals_total"));
    expect(lines.sort()).toEqual(
      Object.keys(NONE)
        .map((reason) => `mc_api_refusals_total{reason="${reason}"} 0`)
        .sort(),
    );
  });

  it("an unknown reason counts as wrong_key and adds no new reason", async () => {
    const unknown = "test-reason" as ApiRefusalReason;
    expect(await moved(() => recordApiRefusal(unknown))).toEqual({ ...NONE, wrong_key: 1 });
  });
});

describe("apiKeyAuth", () => {
  it("no key: 401, and only no_key moves", async () => {
    let res;
    const delta = await moved(async () => (res = await get("/key")));
    expect(res).toEqual({ status: 401, body: '{"error":"Missing X-Api-Key header"}' });
    expect(delta).toEqual({ ...NONE, no_key: 1 });
  });

  it("a wrong key, of the same or another length: 403, and only wrong_key moves", async () => {
    for (const key of ["tset-key", "another-test-key"]) {
      let res;
      const delta = await moved(async () => (res = await get("/key", key)));
      expect(res).toEqual({ status: 403, body: '{"error":"Invalid API key"}' });
      expect(delta).toEqual({ ...NONE, wrong_key: 1 });
    }
  });

  it("the right key: the next handler runs and no reason moves", async () => {
    let res;
    const delta = await moved(async () => (res = await get("/key", "test-key")));
    expect(res).toEqual({ status: 200, body: "in" });
    expect(delta).toEqual(NONE);
  });
});

describe("the two other checks", () => {
  it("hasValidApiKey is a question, not a refusal: no reason moves", async () => {
    let res;
    const delta = await moved(async () => (res = await get("/ask", "another-test-key")));
    expect(res).toEqual({ status: 200, body: "false" });
    expect(delta).toEqual(NONE);
  });

  it("privateOrApiKeyAuth: a caller on the same machine passes without a key and no reason moves", async () => {
    let res;
    const delta = await moved(async () => (res = await get("/private", undefined, "127.0.0.1")));
    expect(res).toEqual({ status: 200, body: "in" });
    expect(delta).toEqual(NONE);
  });

  it("privateOrApiKeyAuth: a public caller without a key is refused, and only no_key moves", async () => {
    let res;
    const delta = await moved(async () => (res = await get("/private")));
    expect(res).toMatchObject({ status: 401 });
    expect(delta).toEqual({ ...NONE, no_key: 1 });
  });
});
