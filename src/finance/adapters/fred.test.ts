/**
 * FRED adapter tests — mock fetch + DB, verify request/response shape.
 */

import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type MockInstance,
} from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const mockDb = {
  prepare: vi.fn(() => ({
    run: vi.fn(),
    all: vi.fn(() => []),
  })),
};

vi.mock("../../db/index.js", () => ({
  getDatabase: () => mockDb,
}));

vi.mock("../../config.js", () => ({
  getConfig: () => ({ fredApiKey: "test-fred-key" }),
}));

import { FredAdapter } from "./fred.js";
import { MARKET_FETCH_LIMIT_MS, RateLimitedError } from "../types.js";
import { __resetForTests } from "../rate-limit.js";

const vixclsFixture = JSON.parse(
  readFileSync(resolve(__dirname, "../__fixtures__/fred-vixcls.json"), "utf8"),
);

describe("FredAdapter", () => {
  beforeEach(() => {
    __resetForTests();
    mockDb.prepare.mockClear();
  });

  it("fetches VIXCLS series and parses observations", async () => {
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(vixclsFixture), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const adapter = new FredAdapter("test-key", fakeFetch);
    const result = await adapter.fetchMacro("VIXCLS");

    // 4 observations in fixture, 1 missing ("."); expect 3 back
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({
      series: "VIXCLS",
      date: "2026-04-14",
      value: 15.82,
      provider: "fred",
    });
    expect(result[2].value).toBe(17.05);
  });

  it("throws informative error on missing API key", () => {
    expect(() => new FredAdapter("")).toThrow(/FRED_API_KEY is required/);
  });

  it("throws RateLimitedError on 429", async () => {
    const fakeFetch = vi
      .fn()
      .mockResolvedValue(
        new Response("rate limited", { status: 429 }),
      ) as unknown as typeof fetch;

    const adapter = new FredAdapter("test-key", fakeFetch);
    await expect(adapter.fetchMacro("VIXCLS")).rejects.toBeInstanceOf(
      RateLimitedError,
    );
  });

  it("surfaces FRED API error_code in message", async () => {
    const errBody = {
      error_code: 400,
      error_message: "Bad series ID",
      observations: [],
    };
    const fakeFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(errBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof fetch;

    const adapter = new FredAdapter("test-key", fakeFetch);
    await expect(adapter.fetchMacro("BOGUS")).rejects.toThrow(
      /FRED error 400: Bad series ID/,
    );
  });
});

describe("FredAdapter time limit", () => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  let timeoutSpy: MockInstance<typeof AbortSignal.timeout>;

  beforeEach(() => {
    __resetForTests();
    mockDb.prepare.mockClear();
    timeoutSpy = vi.spyOn(AbortSignal, "timeout");
  });
  afterEach(() => timeoutSpy.mockRestore());

  it("is 45 seconds", () => {
    expect(MARKET_FETCH_LIMIT_MS).toBe(45_000);
  });

  it("gives each call its own limit signal", async () => {
    const signals: unknown[] = [];
    const fakeFetch = (async (_input: unknown, init?: RequestInit) => {
      signals.push(init?.signal);
      return new Response(JSON.stringify(vixclsFixture), { status: 200 });
    }) as typeof fetch;
    const adapter = new FredAdapter("test-key", fakeFetch);
    await adapter.fetchMacro("VIXCLS");
    await adapter.fetchMacro("VIXCLS");

    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).toBeInstanceOf(AbortSignal);
    expect(signals[1]).not.toBe(signals[0]);
    expect(timeoutSpy.mock.calls).toEqual([
      [MARKET_FETCH_LIMIT_MS],
      [MARKET_FETCH_LIMIT_MS],
    ]);
  });

  it("ends a hung call like any other network failure", async () => {
    timeoutSpy.mockImplementation(() => realTimeout(5));
    const hungFetch = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) return reject(new Error("no limit on this call"));
        signal.addEventListener("abort", () => reject(signal.reason));
      })) as typeof fetch;
    const run = vi.fn();
    mockDb.prepare.mockReturnValueOnce({ run, all: vi.fn(() => []) });
    const err = await new FredAdapter("test-key", hungFetch)
      .fetchMacro("VIXCLS")
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RateLimitedError);
    expect((err as Error).message).toBe(
      "The operation was aborted due to timeout",
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[2]).toBe("error");
  });
});
