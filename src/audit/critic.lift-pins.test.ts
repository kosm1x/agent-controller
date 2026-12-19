/**
 * Pins for the reply-to-result mapping of `runCritic`: latency is measured
 * from the start of the call, cost is reported only when the SDK marks it
 * authoritative, on both the captured-verdict and the no-tool-call paths.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { runCritic } from "./critic.js";
import { queryClaudeSdk } from "../inference/claude-sdk.js";
import type { ReportDraft } from "./report-schema.js";

vi.mock("../inference/claude-sdk.js", async () => {
  const actual = await vi.importActual<
    typeof import("../inference/claude-sdk.js")
  >("../inference/claude-sdk.js");
  return {
    ...actual,
    queryClaudeSdk: vi.fn(),
  };
});

const mockQuery = vi.mocked(queryClaudeSdk);

const draftFixture: ReportDraft = {
  report_id: "00000000-0000-4000-8000-0000000000aa",
  started_at: "2026-05-19T00:00:00.000Z",
  surface: "morning_brief",
  verified_against: [
    {
      type: "cost_ledger",
      query_sha: "b".repeat(64),
      row_count: 7,
      window_start: "2026-05-19T00:00:00.000Z",
      window_end: "2026-05-19T01:00:00.000Z",
      queried_at: "2026-05-19T01:00:00.000Z",
    },
  ],
  sample_n: 7,
  window: {
    start: "2026-05-19T00:00:00.000Z",
    end: "2026-05-19T01:00:00.000Z",
  },
  claims: [{ statement: "zz claim one", evidence_index: [0] }],
  concerns: [],
};

let now = 0;

/** Stub the SDK: optionally call the verdict tool, advance the clock, resolve. */
function mockReply(opts: {
  verdict?: { verdict: "pass" | "fail"; critique: string };
  costUsd: number;
  costAuthoritative: boolean;
}) {
  mockQuery.mockImplementationOnce(async (q) => {
    const submitVerdict = q.extraTools?.[0];
    if (opts.verdict && submitVerdict) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (submitVerdict as any).handler(opts.verdict, {});
    }
    now = 1_250;
    return {
      text: "zz free text",
      toolCalls: opts.verdict ? ["submit_verdict"] : [],
      numTurns: 1,
      usage: {
        promptTokens: 10,
        completionTokens: 3,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      costUsd: opts.costUsd,
      costAuthoritative: opts.costAuthoritative,
      durationMs: 9,
      model: "claude-sonnet-4-6",
    };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  now = 1_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runCritic lift pins — reply mapping", () => {
  it("captured verdict: latency from the call start, authoritative cost kept", async () => {
    mockReply({
      verdict: { verdict: "fail", critique: "zz critique text" },
      costUsd: 0.0042,
      costAuthoritative: true,
    });
    const r = await runCritic(draftFixture);
    expect(r).toEqual({
      verdict: "fail",
      critique: "zz critique text",
      latencyMs: 250,
      costUsd: 0.0042,
      error: false,
    });
  });

  it("captured verdict: non-authoritative cost is omitted", async () => {
    mockReply({
      verdict: { verdict: "pass", critique: "" },
      costUsd: 0.5,
      costAuthoritative: false,
    });
    const r = await runCritic(draftFixture);
    expect(r.verdict).toBe("pass");
    expect(r.error).toBe(false);
    expect(r.latencyMs).toBe(250);
    expect(r.costUsd).toBeUndefined();
  });

  it("no tool call: error result carries latency and authoritative cost", async () => {
    mockReply({ costUsd: 0.0077, costAuthoritative: true });
    const r = await runCritic(draftFixture);
    expect(r.verdict).toBe("fail");
    expect(r.error).toBe(true);
    expect(r.latencyMs).toBe(250);
    expect(r.costUsd).toBe(0.0077);
  });

  it("no tool call: non-authoritative cost is omitted", async () => {
    mockReply({ costUsd: 0.3, costAuthoritative: false });
    const r = await runCritic(draftFixture);
    expect(r.error).toBe(true);
    expect(r.latencyMs).toBe(250);
    expect(r.costUsd).toBeUndefined();
  });
});
