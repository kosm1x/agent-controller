/**
 * Pins for `auditAggregate`: the full stratification (values and order, ties
 * kept in first-seen order) and the ORDER of warnings and notes when every
 * check fires on one input.
 */

import { describe, it, expect } from "vitest";
import { auditAggregate, type Sample } from "./self-audit.js";

/** Interleave the buckets so the n-descending sort is observable. */
function mixedSamples(): Sample[] {
  const out: Sample[] = [];
  for (let i = 0; i < 3; i++) out.push({ bucket: "zz-tiny", value: 0 });
  for (let i = 0; i < 12; i++) out.push({ bucket: "zz-mid", value: 0 });
  for (let i = 0; i < 80; i++) out.push({ bucket: "zz-big", value: 1 });
  return out;
}

describe("auditAggregate lift pins", () => {
  it("stratifies every bucket, sorted by n descending", () => {
    const r = auditAggregate(mixedSamples(), { claim: "zz claim" });
    expect(r.stratification).toEqual([
      { bucket: "zz-big", n: 80, sum: 80, mean: 1 },
      { bucket: "zz-mid", n: 12, sum: 0, mean: 0 },
      { bucket: "zz-tiny", n: 3, sum: 0, mean: 0 },
    ]);
  });

  it("keeps first-seen order for buckets of equal n, and skips unbucketed samples", () => {
    const samples: Sample[] = [
      { value: 1 },
      { bucket: "zz-b", value: 1 },
      { bucket: "zz-a", value: 0 },
      { bucket: "zz-b", value: 0 },
      { bucket: "zz-a", value: 0 },
      { value: 0 },
    ];
    const r = auditAggregate(samples, { claim: "zz claim" });
    expect(r.n).toBe(6);
    expect(r.stratification).toEqual([
      { bucket: "zz-b", n: 2, sum: 1, mean: 0.5 },
      { bucket: "zz-a", n: 2, sum: 0, mean: 0 },
    ]);
  });

  it("emits warnings and notes in check order when every check fires", () => {
    const r = auditAggregate(mixedSamples(), {
      claim: "zz claim",
      minN: 1000,
      baseline: 0.3,
    });
    expect(r.warnings).toEqual([
      "small-n",
      "single-bucket-dominance",
      "stratification-divergence",
      "baseline-divergence",
    ]);
    expect(r.verified).toBe(false);
    expect(r.notes).toHaveLength(6);
    // small-n: n and minN
    expect(r.notes[0]).toContain("95");
    expect(r.notes[0]).toContain("1000");
    // dominance: top bucket, its share and its delta
    expect(r.notes[1]).toContain("zz-big");
    expect(r.notes[1]).toContain("84%");
    expect(r.notes[1]).toContain("15.8%");
    // divergence: each qualifying bucket in stratification order
    expect(r.notes[2]).toContain("zz-big");
    expect(r.notes[2]).toContain("n=80");
    expect(r.notes[2]).toContain("15.8%");
    expect(r.notes[2]).toContain("100.0%");
    expect(r.notes[3]).toContain("zz-mid");
    expect(r.notes[3]).toContain("n=12");
    expect(r.notes[3]).toContain("84.2%");
    expect(r.notes[3]).toContain("0.0%");
    // baseline: delta and baseline value
    expect(r.notes[4]).toContain("54.2%");
    expect(r.notes[4]).toContain("30.0%");
    // insufficient bucket annotation last
    expect(r.notes[5]).toContain("zz-tiny");
    expect(r.notes[5]).toContain("n=3");
    expect(r.baselineDelta).toBeCloseTo(80 / 95 - 0.3, 10);
  });

  it("divergence pass uses the per-bucket minimum and threshold given in the options", () => {
    const r = auditAggregate(mixedSamples(), {
      claim: "zz claim",
      minBucketN: 2,
      minDivergencePct: 0.5,
    });
    // tiny (n=3) now qualifies; only buckets ≥ 0.5 from 84.2% diverge.
    expect(r.warnings).toEqual(["stratification-divergence"]);
    expect(r.notes).toHaveLength(2);
    expect(r.notes[0]).toContain("zz-mid");
    expect(r.notes[1]).toContain("zz-tiny");
  });
});
