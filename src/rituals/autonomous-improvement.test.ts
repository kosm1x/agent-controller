/**
 * Tests for autonomous-improvement ritual.
 *
 * Focus: circuit-breaker that detects self-cancelling fix loops when
 * mission-control:latest image is pruned (2026-05-23 recurrence fix).
 * The pre-existing canCreatePR / env-gate paths are exercised implicitly
 * by setting up baseline mocks; the new behavior is exercised explicitly.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../db/index.js", () => ({
  getDatabase: vi.fn(),
}));

// detectImprovements is async since 2026-10-26 (journalctl via promisified
// execFile, MCEventLoopBlock) — the mock resolves a Promise like the real one.
vi.mock("../intelligence/improvement-detector.js", () => ({
  detectImprovements: vi.fn(async () => [
    {
      type: "scope-miss",
      severity: "high",
      frequency: 5,
      suggestedAction: "Anchor regex for foo",
    },
  ]),
  formatCandidates: vi.fn(() => "candidate text"),
}));

import { createImprovementTask } from "./autonomous-improvement.js";
import { getDatabase } from "../db/index.js";
import { detectImprovements } from "../intelligence/improvement-detector.js";

const mockGetDatabase = vi.mocked(getDatabase);
const mockDetect = vi.mocked(detectImprovements);

/**
 * Build a routed mock DB whose prepare() returns query-specific stubs.
 * canCreatePR uses .get() on a COUNT query; circuit-breaker uses .all()
 * on a nanoclaw-failure query. We route by SQL substring so a single mock
 * serves both code paths cleanly.
 */
function makeRoutedDb(opts: {
  prCount?: number;
  nanoclawRecent?: { status: string; error: string }[];
  throwOnNanoclawQuery?: boolean;
}) {
  const prCount = opts.prCount ?? 0;
  const nanoclawRecent = opts.nanoclawRecent ?? [];

  return {
    prepare: (sql: string) => {
      if (sql.includes("COUNT(*) as cnt")) {
        return { get: () => ({ cnt: prCount }) };
      }
      if (sql.includes("agent_type = 'nanoclaw'")) {
        if (opts.throwOnNanoclawQuery) {
          throw new Error("Simulated DB failure on nanoclaw query");
        }
        return { all: () => nanoclawRecent };
      }
      throw new Error(`Unmocked SQL prefix: ${sql.slice(0, 80)}`);
    },
  };
}

const ORIGINAL_ENV = process.env.AUTONOMOUS_IMPROVEMENT_ENABLED;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.AUTONOMOUS_IMPROVEMENT_ENABLED = "true";
});

afterEach(() => {
  if (ORIGINAL_ENV === undefined) {
    delete process.env.AUTONOMOUS_IMPROVEMENT_ENABLED;
  } else {
    process.env.AUTONOMOUS_IMPROVEMENT_ENABLED = ORIGINAL_ENV;
  }
});

describe("createImprovementTask — circuit-breaker (nanoclaw image-missing)", () => {
  // Fixture below copies the LITERAL production error string. Verified
  // against mc.db 2026-05-23: rows look like
  //   Container exited with code 125: Unable to find image '...' locally\ndocker: Error response from daemon: pull access denied for ...
  // qa-audit R2 — use real data, not synthetic, so a future container.ts
  // rewording breaks this test before it ships.
  const REAL_IMAGE_MISSING_ERROR =
    "Container exited with code 125: Unable to find image 'mission-control:latest' locally\ndocker: Error response from daemon: pull access denied for mission-control, repository does not exist or may require 'docker login'";

  it("opens circuit when last 3 nanoclaw tasks all failed with image-missing (real production wording)", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          { status: "failed", error: REAL_IMAGE_MISSING_ERROR },
          { status: "failed", error: REAL_IMAGE_MISSING_ERROR },
          { status: "failed", error: REAL_IMAGE_MISSING_ERROR },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
  });

  it("opens circuit on 'exited with code 125' without the 'Unable to find image' phrase (defensive matching)", async () => {
    // Match container.ts:221 template `Container exited with code ${code}`
    // even when the docker daemon error text differs (e.g. future locale).
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          {
            status: "failed",
            error: "Container exited with code 125: <unknown>",
          },
          {
            status: "failed",
            error: "Container exited with code 125: <unknown>",
          },
          {
            status: "failed",
            error: "Container exited with code 125: <unknown>",
          },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
  });

  it("opens circuit when last 3 nanoclaw tasks all timed out (substrate class, 2026-05-14 cluster)", async () => {
    // Matches the actual container.ts:161 template
    // `Container timed out after ${timeoutMs}ms`. Without this branch,
    // when timeouts re-surfaced post image-missing fix, the
    // autonomous-improvement loop would have spawned another
    // timeout-investigation task that itself times out — exactly the
    // 3-task self-referential pattern observed on 2026-05-14.
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          { status: "failed", error: "Container timed out after 900000ms" },
          { status: "failed", error: "Container timed out after 900000ms" },
          { status: "failed", error: "Container timed out after 900000ms" },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
  });

  it("opens circuit on mixed substrate failures (image-missing + timeout)", async () => {
    // The breaker should fire when ANY combination of substrate-class
    // failures fills the last 3 — operator shouldn't have to fix all
    // classes simultaneously to clear it.
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          { status: "failed", error: "Container timed out after 900000ms" },
          {
            status: "failed",
            error:
              "Container exited with code 125: Unable to find image 'mission-control:latest' locally",
          },
          { status: "failed", error: "Container timed out after 900000ms" },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
  });

  it("does NOT open on near-miss timeout text — substring must be exact (qa-audit W3)", async () => {
    // Boundary case: future code that emits "Container request timed out
    // after X" or "Inference timed out after Y" must NOT trip the breaker,
    // which is scoped to container-level timeouts only. The exact
    // substring `"Container timed out after"` (the container.ts template)
    // is what we match.
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          { status: "failed", error: "Inference timed out after 30000ms" },
          { status: "failed", error: "IMAP poll timed out after 30000ms" },
          { status: "failed", error: "Container request hung 60000ms" },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    // None of these match the container-template — ritual proceeds normally.
    expect(result).not.toBeNull();
  });

  it("circuit stays closed when one of the recent 3 tasks succeeded", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          { status: "completed", error: "" }, // <-- one success closes the circuit
          {
            status: "failed",
            error: "Unable to find image 'mission-control:latest' locally",
          },
          {
            status: "failed",
            error: "Unable to find image 'mission-control:latest' locally",
          },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).not.toBeNull();
    expect(result?.agentType).toBe("nanoclaw");
    expect(result?.title).toContain("Auto-improvement");
  });

  it("circuit stays closed when fewer than 3 recent nanoclaw tasks exist", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          {
            status: "failed",
            error: "Unable to find image 'mission-control:latest' locally",
          },
          {
            status: "failed",
            error: "Unable to find image 'mission-control:latest' locally",
          },
        ], // only 2 — not enough to trip
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).not.toBeNull();
  });

  it("circuit stays closed when failures are NOT image-missing class", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          {
            status: "failed",
            error: "Planning failed: LLM plan response missing 'goals' array",
          },
          { status: "failed", error: "Container OOMKilled" },
          { status: "failed", error: "Container timed out after 300000ms" },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).not.toBeNull();
  });

  it("fails open (does not block) on DB error during circuit check", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        throwOnNanoclawQuery: true,
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    // Fail-open: a broken query is not itself a reason to halt the ritual.
    expect(result).not.toBeNull();
  });
});

describe("createImprovementTask — pre-existing safety gates still honored", () => {
  it("returns null when AUTONOMOUS_IMPROVEMENT_ENABLED is not 'true'", async () => {
    process.env.AUTONOMOUS_IMPROVEMENT_ENABLED = "false";
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({}) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
  });

  it("returns null when daily PR cap reached", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({ prCount: 5 }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
  });
});

describe("createImprovementTask — async detection", () => {
  it("returns the circuit-open null BEFORE detectImprovements is called", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({
        nanoclawRecent: [
          { status: "failed", error: "Container timed out after 900000ms" },
          { status: "failed", error: "Container timed out after 900000ms" },
          { status: "failed", error: "Container timed out after 900000ms" },
        ],
      }) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result).toBeNull();
    expect(mockDetect).not.toHaveBeenCalled();
  });

  it("returns null when detection resolves no candidates", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({}) as unknown as ReturnType<typeof getDatabase>,
    );
    mockDetect.mockResolvedValueOnce([]);

    const result = await createImprovementTask();
    expect(result).toBeNull();
    expect(mockDetect).toHaveBeenCalledWith(24);
  });

  it("builds the submission from the resolved top candidate", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({}) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result?.title).toBe("🤖 Auto-improvement: Anchor regex for foo");
    expect(result?.description).toContain("candidate text");
  });

  it("the safety rules carry the path list, the protected-file clause and the operator sentence", async () => {
    mockGetDatabase.mockReturnValue(
      makeRoutedDb({}) as unknown as ReturnType<typeof getDatabase>,
    );

    const result = await createImprovementTask();
    expect(result?.description).toContain(
      "\n- Keep changes to files in: src/tools/, src/intel/, src/messaging/scope.ts, src/messaging/prompt-sections.ts, src/video/. Files on the protected list inside these paths are refused by the write tools; to change one, ask the operator.\n- Files on the protected list are changed only by the operator.\n",
    );
  });
});
