/**
 * Pins for `classify` in classifier.ts: which rule group answers first, the
 * full result each group returns, and the order of the score-path reasons.
 * Inputs match two rule groups at once so the earlier group must still win.
 *
 * Mocks: the outcome store (no database); environment switches are stubbed
 * per case.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type {
  RunnerStats,
  KeywordOutcomeRow,
  FeedbackStats,
} from "../db/task-outcomes.js";

const outcomes = vi.hoisted(() => ({
  stats: [] as RunnerStats[],
  keywords: [] as KeywordOutcomeRow[],
  feedback: [] as FeedbackStats[],
}));
const statsSpy = vi.hoisted(() => vi.fn());

vi.mock("../db/task-outcomes.js", () => ({
  queryRunnerStats: (...args: unknown[]) => {
    statsSpy(...args);
    return outcomes.stats;
  },
  queryOutcomesByKeywords: () => outcomes.keywords,
  queryFeedbackQuality: () => outcomes.feedback,
}));

import { classify } from "./classifier.js";

const LOW_FAST: RunnerStats = {
  ran_on: "fast",
  total: 20,
  successes: 8,
  avg_duration_ms: 5000,
  success_rate: 0.4,
  avg_cost_usd: 0.01,
};

const CODING = {
  agentType: "nanoclaw",
  score: 4,
  reason: "coding task → nanoclaw (containerized sandbox)",
  explicit: false,
  modelTier: "capable",
};

const ISOLATION = {
  title: "Run in container",
  description:
    "Execute this task in a sandbox environment with proper isolation",
};
const ISOLATION_REASON =
  "isolation keyword (\\bcontainer\\b, +2); isolation keyword (\\bsandbox\\b, +2)";

const msg = (title: string, detectionText?: string) => ({
  title,
  description: "zz persona filler",
  tags: ["messaging"],
  ...(detectionText !== undefined ? { detectionText } : {}),
});

const words = (n: number) => Array.from({ length: n }, () => "lorem").join(" ");

beforeEach(() => {
  outcomes.stats = [];
  outcomes.keywords = [];
  outcomes.feedback = [];
  statsSpy.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("classify — explicit override before the coding rule", () => {
  it("a valid explicit type wins over coding text", () => {
    expect(
      classify({
        title: "Refactor the parser module",
        description: "",
        agentType: "heavy",
      }),
    ).toEqual({
      agentType: "heavy",
      score: -1,
      reason: "Explicit override: heavy",
      explicit: true,
      modelTier: "standard",
    });
  });

  it("auto and an unknown type fall through to the coding rule", () => {
    for (const agentType of ["auto", "zz-bogus"]) {
      expect(
        classify({
          title: "Refactor the parser module",
          description: "",
          agentType,
        }),
      ).toEqual(CODING);
    }
  });
});

describe("classify — coding rule before the messaging rules", () => {
  it("a messaging chat that is coding AND fan-out goes to the sandbox", () => {
    expect(
      classify(
        msg("Chat: refactor the parser and write a summary for each module"),
      ),
    ).toEqual(CODING);
  });

  it("the messaging kill switch skips the coding rule for chats only", () => {
    vi.stubEnv("MESSAGING_HEAVY_ESCALATION", "false");
    expect(
      classify(
        msg("Chat: refactor the parser and write a summary for each module"),
      ),
    ).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "standard",
    });
    expect(
      classify({ title: "Refactor the parser module", description: "" }),
    ).toEqual(CODING);
  });

  it("a chat detects coding on the full message, not the title", () => {
    expect(classify(msg("Chat: hola", "Chat: refactor the parser module"))).toEqual(
      CODING,
    );
    expect(classify(msg("Chat: refactor the parser module", "Chat: hola"))).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "flash",
    });
  });

  it("a non-chat task detects coding on title and description", () => {
    expect(
      classify({ title: "Weekly chores", description: "fix the login bug" }),
    ).toEqual(CODING);
  });

  it("host-only tools skip the coding rule (score path or chat path)", () => {
    expect(
      classify({
        title: "Refactor the parser module",
        description: "",
        tools: ["gdocs_read"],
      }),
    ).toEqual({
      agentType: "fast",
      score: 0,
      reason: "simple task (score 0)",
      explicit: false,
      modelTier: "flash",
    });
    expect(
      classify({
        ...msg("Chat: refactor the parser module"),
        tools: ["gdocs_read"],
      }),
    ).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "flash",
    });
  });
});

describe("classify — messaging rules in order", () => {
  const FANOUT = "Chat: redacta un resumen para cada cliente";
  const ASK_SWARM = "Chat: lanza un swarm sobre el mercado de cafe";
  const ASK_SWARM_HEAVY =
    "Chat: lanza un swarm para revisar la arquitectura del sitio";
  const FANOUT_HEAVY = "Chat: redacta una estrategia para cada cliente";
  const HEAVY = "Chat: analiza el mercado y recomienda una estrategia de precios";
  const RELAY = "Chat: Cual es la estrategia de draft con 10 jugadores?";

  const swarm = (reason: string) => ({
    agentType: "swarm",
    score: 9,
    reason,
    explicit: false,
    modelTier: "capable",
  });
  const heavy = (reason: string) => ({
    agentType: "heavy",
    score: 6,
    reason,
    explicit: false,
    modelTier: "capable",
  });

  it("fan-out and explicit swarm requests go to swarm, fan-out reason first", () => {
    expect(classify(msg(FANOUT))).toEqual(
      swarm("messaging fan-out → swarm (parallel per-item)"),
    );
    expect(classify(msg(FANOUT_HEAVY))).toEqual(
      swarm("messaging fan-out → swarm (parallel per-item)"),
    );
    expect(classify(msg(ASK_SWARM))).toEqual(
      swarm("messaging: explicit swarm request"),
    );
    expect(classify(msg(ASK_SWARM_HEAVY))).toEqual(
      swarm("messaging: explicit swarm request"),
    );
  });

  it("with swarm disabled the same chats go to heavy with their own reason", () => {
    vi.stubEnv("MESSAGING_SWARM_ESCALATION", "false");
    expect(classify(msg(FANOUT))).toEqual(
      heavy("messaging fan-out → heavy (swarm disabled)"),
    );
    expect(classify(msg(FANOUT_HEAVY))).toEqual(
      heavy("messaging fan-out → heavy (swarm disabled)"),
    );
    expect(classify(msg(ASK_SWARM))).toEqual(
      heavy("messaging: explicit swarm request → heavy (swarm disabled)"),
    );
    expect(classify(msg(ASK_SWARM_HEAVY))).toEqual(
      heavy("messaging task: challenging reasoning → heavy"),
    );
  });

  it("challenging reasoning goes to heavy; a relay stays fast with its reason", () => {
    expect(classify(msg(HEAVY))).toEqual(
      heavy("messaging task: challenging reasoning → heavy"),
    );
    expect(classify(msg(RELAY))).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast (strategy relay/readback)",
      explicit: false,
      modelTier: "capable",
    });
  });

  it("the messaging kill switch keeps every chat on fast with the plain reason", () => {
    vi.stubEnv("MESSAGING_HEAVY_ESCALATION", "false");
    expect(classify(msg(FANOUT))).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "standard",
    });
    expect(classify(msg(RELAY))).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "capable",
    });
  });

  it("rules and tier read the full message, not the title", () => {
    expect(classify(msg("Chat: hola", FANOUT))).toEqual(
      swarm("messaging fan-out → swarm (parallel per-item)"),
    );
    expect(
      classify(
        msg(
          "Chat: hola",
          "Chat: quick research on the weather for tomorrow morning",
        ),
      ),
    ).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "capable",
    });
    expect(classify(msg("Chat: hola"))).toEqual({
      agentType: "fast",
      score: 0,
      reason: "messaging task → fast",
      explicit: false,
      modelTier: "flash",
    });
  });
});

describe("classify — the outcome store is read on the score path only", () => {
  it("override, coding and messaging answers never read outcomes", () => {
    outcomes.stats = [LOW_FAST];
    classify({ title: "Refactor", description: "", agentType: "heavy" });
    classify({ title: "Refactor the parser module", description: "" });
    classify(msg("Chat: hola"));
    classify(msg("Chat: redacta un resumen para cada cliente"));
    expect(statsSpy).not.toHaveBeenCalled();
    classify({ title: "Notes", description: "lorem" });
    expect(statsSpy).toHaveBeenCalledTimes(1);
  });
});

describe("classify — score path", () => {
  it("isolation keywords score into the sandbox, standard tier", () => {
    expect(classify(ISOLATION)).toEqual({
      agentType: "nanoclaw",
      score: 4,
      reason: ISOLATION_REASON,
      explicit: false,
      modelTier: "standard",
    });
  });

  it("host-only tools or a foreign repo keep a sandbox score on heavy", () => {
    const expected = {
      agentType: "heavy",
      score: 4,
      reason: ISOLATION_REASON,
      explicit: false,
      modelTier: "capable",
    };
    expect(classify({ ...ISOLATION, tools: ["gdocs_read"] })).toEqual(expected);
    expect(
      classify({
        ...ISOLATION,
        description: `${ISOLATION.description} for /root/claude/zz-widget`,
      }),
    ).toEqual(expected);
  });

  it("reasons keep their order: keywords, tag, priority, outcomes", () => {
    outcomes.stats = [LOW_FAST];
    expect(
      classify({ ...ISOLATION, tags: ["Research"], priority: "critical" }),
    ).toEqual({
      agentType: "swarm",
      score: 9,
      reason: [
        ISOLATION_REASON,
        "tag: complex/research (+2)",
        "priority: critical (+1)",
        "fast success 40% → try heavier (+2)",
      ].join("; "),
      explicit: false,
      modelTier: "capable",
    });
  });

  it("a swarm/parallel tag adds +3", () => {
    expect(
      classify({ title: "Notes", description: "lorem", tags: ["swarm"] }),
    ).toEqual({
      agentType: "nanoclaw",
      score: 3,
      reason: "tag: swarm/parallel (+3)",
      explicit: false,
      modelTier: "standard",
    });
  });

  it("challenging reasoning bumps fast to heavy before the tier reason", () => {
    expect(
      classify({
        title: "Pricing",
        description: "Compare the pricing options for the top 5 stores",
      }),
    ).toEqual({
      agentType: "heavy",
      score: 0,
      reason:
        "challenging reasoning → heavy; high-stakes data prompt → tier=capable",
      explicit: false,
      modelTier: "capable",
    });
  });

  it("word count sets score and tier separately", () => {
    expect(classify({ title: "Notes", description: words(59) })).toEqual({
      agentType: "fast",
      score: 1,
      reason: "moderate description (60 words, +1)",
      explicit: false,
      modelTier: "flash",
    });
    expect(classify({ title: "Notes", description: words(100) })).toEqual({
      agentType: "fast",
      score: 2,
      reason: "medium description (101 words, +2)",
      explicit: false,
      modelTier: "standard",
    });
  });
});
