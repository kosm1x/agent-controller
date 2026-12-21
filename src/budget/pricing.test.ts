/**
 * Model pricing tests.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { calculateCost, getPricing, loadPricingOverride } from "./pricing.js";

describe("pricing", () => {
  describe("claude-* fallback rows carry list rates (logic audit F7)", () => {
    it("a claude row without a cost override is not booked at $0", () => {
      expect(calculateCost("claude-sonnet-4-6", 1000, 1000)).toBeCloseTo(0.018, 6);
      expect(calculateCost("claude-opus-4-8", 1000, 0)).toBeCloseTo(0.005, 6);
      expect(calculateCost("claude-haiku-4-5", 0, 1000)).toBeCloseTo(0.005, 6);
    });
    it("prompt_tokens is inclusive of cache tokens — reads 0.1x, creation 1.25x (qa C2)", () => {
      // 1000 prompt of which 800 cache-read, 100 cache-creation, 100 uncached
      const usd = calculateCost("claude-sonnet-4-6", 1000, 0, 800, 100);
      expect(usd).toBeCloseTo(0.1 * 0.003 + 0.8 * 0.003 * 0.1 + 0.1 * 0.003 * 1.25, 9);
    });
  });

  describe("claude 5.x exact entries (model-tier re-run 2026-10-06)", () => {
    // Per-MTok list rates: in / out / cache read / cache write.
    const cases: Array<[string, number, number, number, number]> = [
      ["claude-opus-5-5", 4, 20, 0.2, 5],
      ["claude-opus-5", 5, 25, 0.5, 6.25],
      ["claude-sonnet-5-6", 2, 10, 0.2, 2.5],
      ["claude-sonnet-5-5", 2, 10, 0.2, 2.5],
    ];
    for (const [model, inp, out, read, write] of cases) {
      it(`${model} prices input, output, cache read and cache write at list`, () => {
        const M = 1_000_000;
        expect(calculateCost(model, M, 0)).toBeCloseTo(inp, 9);
        expect(calculateCost(model, 0, M)).toBeCloseTo(out, 9);
        expect(calculateCost(model, M, 0, M, 0)).toBeCloseTo(read, 9);
        expect(calculateCost(model, M, 0, 0, M)).toBeCloseTo(write, 9);
      });
    }
    it("a claude-opus-5 prefix never prices claude-opus-5-5 (longest prefix wins)", () => {
      expect(getPricing("claude-opus-5-5").promptCostPer1k).toBe(0.004);
      expect(getPricing("claude-opus-5-5-20261001").promptCostPer1k).toBe(0.004);
      expect(getPricing("claude-opus-5-5[1m]").completionCostPer1k).toBe(0.02);
      expect(getPricing("claude-opus-5-20260601").promptCostPer1k).toBe(0.005);
    });
    it("a mixed Opus 5.5 call sums uncached, read, write and output", () => {
      // 100k prompt = 80k read + 10k write + 10k uncached; 2k output
      const usd = calculateCost("claude-opus-5-5", 100_000, 2_000, 80_000, 10_000);
      expect(usd).toBeCloseTo(10_000 * 4e-6 + 80_000 * 0.2e-6 + 10_000 * 5e-6 + 2_000 * 20e-6, 9);
    });
  });

  describe("getPricing", () => {
    it("should return exact match for known model", () => {
      const p = getPricing("qwen3.5-plus");
      expect(p.promptCostPer1k).toBe(0.0008);
      expect(p.completionCostPer1k).toBe(0.002);
    });

    it("should match prefix for model variants", () => {
      const p = getPricing("deepseek-v3.2-0624");
      expect(p.promptCostPer1k).toBe(0.0014);
    });

    it("should return fallback for unknown model", () => {
      const p = getPricing("totally-unknown-model");
      expect(p.promptCostPer1k).toBe(0.001);
      expect(p.completionCostPer1k).toBe(0.003);
    });

    it("should price Fireworks p-notation aliases (bare)", () => {
      expect(getPricing("minimax-m2p7")).toEqual({
        promptCostPer1k: 0.0003,
        completionCostPer1k: 0.0012,
      });
      expect(getPricing("kimi-k2p5")).toEqual({
        promptCostPer1k: 0.0006,
        completionCostPer1k: 0.003,
      });
      expect(getPricing("qwen3p6-plus")).toEqual({
        promptCostPer1k: 0.0008,
        completionCostPer1k: 0.002,
      });
    });

    it("should price Fireworks aliases when given full path", () => {
      const p = getPricing("accounts/fireworks/models/minimax-m2p7");
      expect(p.promptCostPer1k).toBe(0.0003);
      expect(p.completionCostPer1k).toBe(0.0012);
    });

    it("prices the full-path SDK last-line model at its alias (glm-5p3-flash)", () => {
      const p = getPricing("accounts/fireworks/models/glm-5p3-flash");
      expect(p.promptCostPer1k).toBe(0.00015);
      expect(p.completionCostPer1k).toBe(0.0005);
    });
  });

  describe("loadPricingOverride", () => {
    beforeEach(() => {
      // Reset overrides by loading empty
      loadPricingOverride("{}");
    });

    it("should override pricing for specific model", () => {
      loadPricingOverride(
        JSON.stringify({
          "custom-model": { promptCostPer1k: 0.01, completionCostPer1k: 0.02 },
        }),
      );

      const p = getPricing("custom-model");
      expect(p.promptCostPer1k).toBe(0.01);
      expect(p.completionCostPer1k).toBe(0.02);
    });

    it("should fall back to defaults if override parse fails", () => {
      loadPricingOverride("not valid json{{{");
      const p = getPricing("qwen3.5-plus");
      expect(p.promptCostPer1k).toBe(0.0008);
    });
  });

  describe("calculateCost", () => {
    it("should calculate correct cost for known model", () => {
      // 10,000 prompt tokens at $0.0008/1k = $0.008
      // 2,000 completion tokens at $0.002/1k = $0.004
      const cost = calculateCost("qwen3.5-plus", 10_000, 2_000);
      expect(cost).toBeCloseTo(0.012, 6);
    });

    it("should return 0 for zero tokens", () => {
      expect(calculateCost("qwen3.5-plus", 0, 0)).toBe(0);
    });

    it("should use fallback pricing for unknown model", () => {
      // 1,000 prompt at $0.001/1k = $0.001
      // 1,000 completion at $0.003/1k = $0.003
      const cost = calculateCost("unknown-model", 1_000, 1_000);
      expect(cost).toBeCloseTo(0.004, 6);
    });
  });
});
