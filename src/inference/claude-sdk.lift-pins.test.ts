/**
 * Pins for two blocks of queryClaudeSdk that no other test runs: the cache
 * diagnostic line (behind DEBUG_CACHE_DIAG) and the failure branch of the
 * outbound scrub of the prompt pair. Also pins that a throw inside the
 * message loop keeps what the loop had already written: the streamed text of
 * a turn whose block scan throws, and the cost and usage a success result
 * wrote before its dominant-model pick threw. The SDK, the registry, the
 * trace seam, the budget writes and the config are replaced for the whole
 * file.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const queryCalls = vi.hoisted(() => ({ count: 0 }));
const stream = vi.hoisted(() => ({ messages: null as unknown[] | null }));
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, desc: string, shape: unknown, handler: unknown) => ({
    name,
    desc,
    shape,
    handler,
  }),
  createSdkMcpServer: (config: unknown) => ({ type: "mcp", config }),
  query: () => {
    queryCalls.count++;
    return (async function* () {
      if (stream.messages) {
        yield* stream.messages;
        return;
      }
      yield {
        type: "result",
        subtype: "success",
        result: "ok",
        num_turns: 1,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    })();
  },
}));
vi.mock("../tools/registry.js", () => ({
  toolRegistry: { get: () => undefined, execute: async () => "" },
}));
vi.mock("../observability/task-trace.js", () => ({ emitTraceEvent: vi.fn() }));
vi.mock("../config.js", () => ({
  getConfig: () => ({ budgetEnabled: false, budgetEnforce: false }),
}));
const recordCost = vi.hoisted(() => vi.fn());
vi.mock("../budget/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../budget/service.js")>()),
  recordCost,
}));
const metricRecord = vi.hoisted(() => vi.fn());
vi.mock("./provider-metrics.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider-metrics.js")>();
  // The singleton is a class instance: shadow its one method in place.
  actual.providerMetrics.record = metricRecord;
  return { ...actual };
});

const scrub = vi.hoisted(() => ({ throws: null as Error | null }));
vi.mock("./adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./adapter.js")>();
  return {
    ...actual,
    scrubOutboundText: (text: string) => {
      if (scrub.throws) throw scrub.throws;
      return actual.scrubOutboundText(text);
    },
  };
});
const traceScrub = vi.hoisted(() => vi.fn());
vi.mock("../lib/secret-ref-trace.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/secret-ref-trace.js")>()),
  traceScrubUnavailable: traceScrub,
}));

import { OPUS_MODEL_ID, queryClaudeSdk } from "./claude-sdk.js";
import { SecretScrubUnavailableError } from "./adapter.js";
import { circuitRegistry } from "../lib/circuit-breaker.js";

const short = (text: string, n: number) =>
  createHash("sha256").update(text).digest("hex").slice(0, n);

beforeEach(() => {
  queryCalls.count = 0;
  stream.messages = null;
  scrub.throws = null;
  traceScrub.mockReset();
  circuitRegistry.reset();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  circuitRegistry.reset();
});

describe("queryClaudeSdk cache diagnostic line", () => {
  const diagLines = (log: ReturnType<typeof vi.spyOn>) =>
    log.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith("[claude-sdk] cache_diag"));

  it("flag on: one line with the prompt hash, the sorted tool-list hash, the count, the length and the model", async () => {
    vi.stubEnv("DEBUG_CACHE_DIAG", "true");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const systemPrompt = "zz system text for the pin";
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt,
      toolNames: ["zz_b", "zz_a"],
      model: OPUS_MODEL_ID,
      costLedger: false,
    });
    const lines = diagLines(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`systemPromptHash=${short(systemPrompt, 12)}`);
    expect(lines[0]).toContain(`toolsHash=${short("zz_a,zz_b", 8)}`);
    expect(lines[0]).toContain("toolsN=2");
    expect(lines[0]).toContain(`chars=${systemPrompt.length}`);
    expect(lines[0]).toContain(`model=${OPUS_MODEL_ID}`);
  });

  it("flag off: no line", async () => {
    vi.stubEnv("DEBUG_CACHE_DIAG", "");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      costLedger: false,
    });
    expect(diagLines(log)).toEqual([]);
  });
});

describe("queryClaudeSdk outbound scrub failure on the prompt pair", () => {
  const openOpus = () => {
    const opus = circuitRegistry.get("claude-sdk-opus", {
      failureThreshold: 1,
      cooldownMs: 0,
    });
    opus.recordFailure();
    expect(opus.getStatus().state).toBe("OPEN");
    return opus;
  };
  const call = () =>
    queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      model: OPUS_MODEL_ID,
      costLedger: false,
    });

  it("an unavailable secret index: rethrown, traced once, nothing sent, the HALF_OPEN probe handed back", async () => {
    const opus = openOpus();
    const err = new SecretScrubUnavailableError(new Error("zz index gone"));
    scrub.throws = err;
    await expect(call()).rejects.toBe(err);
    expect(traceScrub.mock.calls).toEqual([["claude_sdk"]]);
    expect(queryCalls.count).toBe(0);
    expect(opus.getStatus().state).toBe("OPEN");
    expect(opus.allowRequest()).toBe(true);
  });

  it("any other scrub failure: rethrown, not traced, nothing sent, the probe handed back", async () => {
    const opus = openOpus();
    const err = new TypeError("zz unexpected");
    scrub.throws = err;
    await expect(call()).rejects.toBe(err);
    expect(traceScrub).not.toHaveBeenCalled();
    expect(queryCalls.count).toBe(0);
    expect(opus.allowRequest()).toBe(true);
  });
});

describe("queryClaudeSdk keeps what the loop wrote before a throw in it", () => {
  beforeEach(() => {
    recordCost.mockClear();
    metricRecord.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("a turn whose block scan throws after a text block: that text is the result and the run is a success", async () => {
    stream.messages = [
      {
        type: "assistant",
        // `null` passes the object test and then throws on `"type" in null`.
        message: { content: [{ type: "text", text: "zz streamed" }, null] },
      },
    ];
    const result = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      costLedger: false,
    });
    expect(result.text).toBe("zz streamed");
    expect(metricRecord).toHaveBeenCalledTimes(1);
    expect(metricRecord.mock.calls[0][1]).toMatchObject({ success: true });
  });

  it("a success result whose model-usage pick throws: its turns, usage and cost reach the cost row and the provider metric", async () => {
    stream.messages = [
      {
        type: "result",
        subtype: "success",
        result: "zz final",
        num_turns: 2,
        usage: {
          input_tokens: 7,
          output_tokens: 5,
          cache_read_input_tokens: 3,
        },
        total_cost_usd: 0.25,
        duration_ms: 400,
        duration_api_ms: 300,
        // `null` throws on its costUSD read inside dominantModel.
        modelUsage: { "zz-model": null },
      },
    ];
    const result = await queryClaudeSdk({
      prompt: "p",
      systemPrompt: "s",
      toolNames: [],
      model: OPUS_MODEL_ID,
    });
    expect(result).toMatchObject({
      text: "zz final",
      numTurns: 2,
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        cacheReadTokens: 3,
        cacheCreationTokens: 0,
      },
      model: OPUS_MODEL_ID,
      costUsd: 0.25,
      costAuthoritative: true,
      durationMs: 400,
    });
    expect(recordCost).toHaveBeenCalledTimes(1);
    expect(recordCost.mock.calls[0][0]).toMatchObject({
      model: OPUS_MODEL_ID,
      promptTokens: 10,
      completionTokens: 5,
      costUsdOverride: 0.25,
      cacheReadTokens: 3,
      cacheCreationTokens: 0,
    });
    expect(metricRecord).toHaveBeenCalledTimes(1);
    expect(metricRecord.mock.calls[0]).toEqual([
      "claude-sdk-opus",
      expect.objectContaining({
        // duration_api_ms over num_turns: both survived the throw.
        latencyMs: 150,
        success: true,
        promptTokens: 10,
        completionTokens: 5,
      }),
      OPUS_MODEL_ID,
    ]);
  });
});
