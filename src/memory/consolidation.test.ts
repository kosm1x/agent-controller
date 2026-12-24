/**
 * CCP7: Memory consolidation cycle tests.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock getDatabase to return an in-memory SQLite instance
const mockDb = {
  prepare: vi.fn().mockReturnValue({
    all: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue({ cnt: 0 }),
    run: vi.fn().mockReturnValue({ changes: 0 }),
  }),
  exec: vi.fn(),
  transaction: (fn: () => unknown) => fn,
};

vi.mock("../db/index.js", () => ({
  getDatabase: () => mockDb,
  writeWithRetry: (fn: () => unknown) => fn(),
}));

import { runConsolidation } from "./consolidation.js";

beforeEach(() => {
  vi.clearAllMocks();
  // Reset default mock returns
  mockDb.prepare.mockReturnValue({
    all: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue({ cnt: 0 }),
    run: vi.fn().mockReturnValue({ changes: 0 }),
  });
});

describe("runConsolidation", () => {
  it("completes with empty database", async () => {
    const report = await runConsolidation();
    expect(report.duplicatesRemoved).toBe(0);
    expect(report.pruned).toBe(0);
    expect(report.remaining).toBe(0);
    expect(report.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("returns orient counts from database", async () => {
    const allFn = vi.fn();
    const getFn = vi.fn().mockReturnValue({ cnt: 42 });
    const runFn = vi.fn().mockReturnValue({ changes: 0 });
    mockDb.prepare.mockReturnValue({ all: allFn, get: getFn, run: runFn });

    // First call: orient (GROUP BY bank). Dedup is a single windowed DELETE
    // (a .run(), not .all()) since 2026-07-05 — no group-list stub needed.
    allFn.mockReturnValueOnce([
      { bank: "mc-operational", cnt: 30 },
      { bank: "mc-jarvis", cnt: 12 },
    ]);

    const report = await runConsolidation();
    expect(report.orient).toEqual({
      "mc-operational": 30,
      "mc-jarvis": 12,
    });
  });

  it("reports stale candidate count", async () => {
    const allFn = vi.fn().mockReturnValue([]);
    const getFn = vi.fn();
    const runFn = vi.fn().mockReturnValue({ changes: 0 });
    mockDb.prepare.mockReturnValue({ all: allFn, get: getFn, run: runFn });

    // orient
    allFn.mockReturnValueOnce([{ bank: "mc-operational", cnt: 5 }]);
    // stale count
    getFn.mockReturnValueOnce({ cnt: 3 });
    // prune cutoff, one per tier
    for (let i = 0; i < 3; i++) getFn.mockReturnValueOnce({ cutoff: "2026-01-01 00:00:00" });
    // remaining
    getFn.mockReturnValueOnce({ cnt: 2 });

    const report = await runConsolidation();
    expect(report.staleCandidates).toBe(3);
    expect(report.remaining).toBe(2);
  });

  it("never VACUUMs, even when entries were removed", async () => {
    const allFn = vi.fn().mockReturnValue([]);
    const getFn = vi.fn().mockReturnValue({ cnt: 0 });
    const runFn = vi.fn().mockReturnValue({ changes: 0 });
    mockDb.prepare.mockReturnValue({ all: allFn, get: getFn, run: runFn });

    // orient
    allFn.mockReturnValueOnce([]);
    // dedup (first .run since the 2026-07-05 windowed DELETE): 2 removed
    runFn.mockReturnValueOnce({ changes: 2 });

    const report = await runConsolidation();
    expect(report.duplicatesRemoved).toBe(2);
    // A 380 MB VACUUM blocked the event loop 23–26 s (audit 2026-09-22).
    expect(mockDb.exec).not.toHaveBeenCalled();
  });

  it("does not VACUUM when nothing removed", async () => {
    const allFn = vi.fn().mockReturnValue([]);
    const getFn = vi.fn().mockReturnValue({ cnt: 0 });
    const runFn = vi.fn().mockReturnValue({ changes: 0 });
    mockDb.prepare.mockReturnValue({ all: allFn, get: getFn, run: runFn });

    // orient
    allFn.mockReturnValueOnce([]);
    // consolidate
    allFn.mockReturnValueOnce([]);

    await runConsolidation();
    expect(mockDb.exec).not.toHaveBeenCalled();
  });
});
