import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
} from "vitest";
import {
  runEvaluation,
  summarizeReachability,
  defaultInferFunction,
  type InferFunction,
} from "./eval-runner.js";
import { initDatabase, closeDatabase, getDatabase } from "../db/index.js";
import { ensureTuningTables, insertTestCase } from "./schema.js";
import { toolRegistry } from "../tools/registry.js";
import { flattenMessagesForSdk } from "../inference/claude-sdk.js";
import { turnTagNote } from "../lib/turn-text.js";
import type { TestCase, CaseScore, SandboxConfig } from "./types.js";
import type { ProbeContext } from "./probe-context.js";
import type { ChatMessage, ToolDefinition } from "../inference/adapter.js";

// Only `infer` is replaced (defaultInferFunction's link to the adapter);
// every other adapter export stays real.
const { adapterInfer } = vi.hoisted(() => ({ adapterInfer: vi.fn() }));
vi.mock("../inference/adapter.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../inference/adapter.js")>()),
  infer: adapterInfer,
}));

/** An injected run time, the tag of a case's last earlier operator turn (ten minutes before) and the message that explains it. */
const RUN_AT = Date.UTC(2026, 11, 24, 12);
const TAG_ONE = "[2026-12-24 05:50] ";
const TAG_LINE = {
  role: "system",
  content: turnTagNote([
    { role: "user", content: "", exchangeAt: RUN_AT },
    { role: "user", content: "" },
  ]),
  cacheable: false,
};

/** A case's message at RUN_AT: the time line, the text. */
const currentTurn = (message: string) => `[Hoy: 2026-12-24 (jueves), 06:00 CDMX]\n\n${message}`;

// Synthetic stand-ins for registered tools. web_search + user_fact_set are
// core-scope (always offered); wp_publish is registered but scoped out of a
// message with no WordPress keyword. "zz_never_registered" is never registered.
beforeAll(() => {
  for (const name of ["web_search", "user_fact_set", "wp_publish"]) {
    toolRegistry.register({
      name,
      definition: {
        type: "function",
        function: {
          name,
          description: "t",
          parameters: { type: "object", properties: {} },
        },
      },
      execute: async () => "",
    } as never);
  }
});

// Use in-memory database for tests
beforeEach(() => {
  initDatabase(":memory:");
  ensureTuningTables();
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

function makeScopeCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    case_id: "sc-test-01",
    category: "scope_accuracy",
    input: { message: "Revisa el código del proyecto" },
    expected: { scope_groups: ["coding"] },
    weight: 1.0,
    source: "manual",
    active: true,
    ...overrides,
  };
}

function makeClassificationCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    case_id: "cl-test-01",
    category: "classification",
    input: { message: "Busca el clima" },
    expected: { agent_type: "fast" },
    weight: 1.0,
    source: "manual",
    active: true,
    ...overrides,
  };
}

function makeToolSelectionCase(overrides: Partial<TestCase> = {}): TestCase {
  return {
    case_id: "ts-test-01",
    category: "tool_selection",
    input: { message: "Busca cuánto cuesta un vuelo" },
    expected: { tools: ["web_search"] },
    weight: 1.0,
    source: "manual",
    active: true,
    ...overrides,
  };
}

describe("runEvaluation", () => {
  it("evaluates scope_accuracy cases without LLM calls", async () => {
    insertTestCase(makeScopeCase());

    const result = await runEvaluation({}, { category: "scope_accuracy" });

    expect(result.perCase).toHaveLength(1);
    expect(result.perCase[0].category).toBe("scope_accuracy");
    expect(result.perCase[0].score).toBe(1.0); // "código" matches coding
    expect(result.totalTokens).toBe(0);
    expect(result.subscores.scopeAccuracy).toBe(100);
  });

  it("evaluates classification cases without LLM calls", async () => {
    insertTestCase(makeClassificationCase());

    const result = await runEvaluation({}, { category: "classification" });

    expect(result.perCase).toHaveLength(1);
    expect(result.perCase[0].score).toBe(1.0); // short message → fast
    expect(result.subscores.classification).toBe(100);
  });

  it("evaluates tool_selection cases with mock inference", async () => {
    insertTestCase(makeToolSelectionCase());

    const mockInfer: InferFunction = async () => ({
      toolsCalled: ["web_search"],
      tokensUsed: 150,
    });

    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );

    expect(result.perCase).toHaveLength(1);
    expect(result.perCase[0].score).toBe(1.0);
    expect(result.totalTokens).toBe(150);
  });

  it("returns 0 composite for empty test suite", async () => {
    const result = await runEvaluation();
    expect(result.compositeScore).toBe(0);
    expect(result.perCase).toHaveLength(0);
  });

  it("computes composite score across mixed categories", async () => {
    insertTestCase(makeScopeCase());
    insertTestCase(makeClassificationCase());
    insertTestCase(makeToolSelectionCase());

    const mockInfer: InferFunction = async () => ({
      toolsCalled: ["web_search"],
      tokensUsed: 100,
    });

    const result = await runEvaluation({}, undefined, mockInfer);

    expect(result.perCase).toHaveLength(3);
    // All pass → composite should be 100
    expect(result.compositeScore).toBe(100);
  });

  it("filters by caseIds", async () => {
    insertTestCase(makeScopeCase({ case_id: "sc-a" }));
    insertTestCase(makeScopeCase({ case_id: "sc-b" }));

    const result = await runEvaluation({}, { caseIds: ["sc-a"] });

    expect(result.perCase).toHaveLength(1);
    expect(result.perCase[0].caseId).toBe("sc-a");
  });

  it("handles scope pattern overrides in sandbox", async () => {
    // Test case expects "coding" group for "Kubernetes pods". (Was "Docker
    // containers" until 2026-09-18, when bare `docker` joined the coding
    // regex — the fixture must be a word the default patterns truly miss.)
    insertTestCase(
      makeScopeCase({
        case_id: "sc-kubernetes",
        input: { message: "Lista los pods de Kubernetes" },
        expected: { scope_groups: ["coding"] },
      }),
    );

    // Default patterns don't include "kubernetes" → should fail
    const resultDefault = await runEvaluation(
      {},
      { category: "scope_accuracy" },
    );
    expect(resultDefault.perCase[0].score).toBe(0); // "kubernetes" not in coding regex

    // Override with pattern that includes kubernetes → should pass
    const resultOverride = await runEvaluation(
      {
        scopePatternOverrides: [
          { pattern: /\b(kubernetes|code|archivos?)/i, group: "coding" },
        ],
      },
      { category: "scope_accuracy" },
    );
    expect(resultOverride.perCase[0].score).toBe(1.0);
  });

  it("records error as 0 score when case evaluation throws", async () => {
    insertTestCase(makeToolSelectionCase());

    const failingInfer: InferFunction = async () => {
      throw new Error("API unavailable");
    };

    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      failingInfer,
    );

    expect(result.perCase).toHaveLength(1);
    expect(result.perCase[0].score).toBe(0);
    expect(result.perCase[0].details.error).toContain("API unavailable");
  });

  it("scores only offered expected tools and splits unreachable into notRegistered / scopedOut (2026-10-04)", async () => {
    insertTestCase(
      makeToolSelectionCase({
        expected: { tools: ["web_search", "wp_publish", "zz_never_registered"] },
      }),
    );
    const mockInfer: InferFunction = async () => ({
      toolsCalled: ["web_search"],
      tokensUsed: 10,
    });

    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );

    expect(result.perCase).toHaveLength(1);
    const d = result.perCase[0].details;
    expect(result.perCase[0].score).toBe(1);
    expect(result.perCase[0].excluded).toBeUndefined();
    expect(d.offered).toEqual(["web_search"]);
    expect(d.notRegistered).toEqual(["zz_never_registered"]);
    expect(d.scopedOut).toEqual(["wp_publish"]);
    expect(d.maxPoints).toBe(1);
    expect(result.reachability).toEqual({
      casesExcluded: 0,
      excludedCases: [],
      slotsOffered: 1,
      slotsNotRegistered: 1,
      slotsScopedOut: 1,
    });
  });

  it("excludes a case with none of its expected tools offered — no call, not averaged, counted", async () => {
    insertTestCase(
      makeToolSelectionCase({
        case_id: "ts-unreachable",
        expected: { tools: ["wp_publish", "zz_never_registered"] },
      }),
    );
    insertTestCase(
      makeToolSelectionCase({
        case_id: "ts-reachable",
        expected: { tools: ["web_search"] },
      }),
    );
    const mockInfer = vi.fn<InferFunction>(async () => ({
      toolsCalled: [],
      tokensUsed: 5,
    }));

    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );

    // One probe only: the reachable case. It missed → subscore 0, and the
    // excluded case did NOT enter the average as a 0 or a 1.
    expect(mockInfer).toHaveBeenCalledTimes(1);
    expect(result.perCase.map((c) => c.caseId)).toEqual(["ts-reachable"]);
    expect(result.subscores.toolSelection).toBe(0);
    expect(result.estimatedCostUsd).toBeCloseTo(0.03);
    expect(result.reachability.casesExcluded).toBe(1);
    const ex = result.reachability.excludedCases[0];
    expect(ex.caseId).toBe("ts-unreachable");
    expect(ex.excluded).toBe(true);
    expect(ex.details.notRegistered).toEqual(["zz_never_registered"]);
    expect(ex.details.scopedOut).toEqual(["wp_publish"]);
    expect(ex.details.tokensUsed).toBe(0);
    expect(result.reachability.slotsOffered).toBe(1);
    expect(result.reachability.slotsNotRegistered).toBe(1);
    expect(result.reachability.slotsScopedOut).toBe(1);
  });

  it("an all-excluded tool_selection population scores 0 and says so in reachability", async () => {
    insertTestCase(
      makeToolSelectionCase({ expected: { tools: ["zz_never_registered"] } }),
    );
    const mockInfer = vi.fn<InferFunction>();
    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );
    expect(mockInfer).not.toHaveBeenCalled();
    expect(result.perCase).toHaveLength(0);
    expect(result.reachability.casesExcluded).toBe(1);
  });

  it("multi-tool case scores any-hit through the runner", async () => {
    insertTestCase(
      makeToolSelectionCase({
        expected: { tools: ["web_search", "user_fact_set"] },
      }),
    );
    const mockInfer: InferFunction = async () => ({
      toolsCalled: ["user_fact_set"],
      tokensUsed: 1,
    });
    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );
    expect(result.perCase[0].score).toBe(1);
    expect(result.perCase[0].details.proportionalScore).toBe(0.5);
  });

  it("sends no system message by default; probeSystemPrompt adds one built from the offered tools", async () => {
    insertTestCase(makeToolSelectionCase());
    const seen: Array<{ role: string; content: unknown }[]> = [];
    const mockInfer: InferFunction = async (messages) => {
      seen.push(messages.map((m) => ({ role: m.role, content: m.content })));
      return { toolsCalled: ["web_search"], tokensUsed: 1 };
    };

    await runEvaluation({}, { category: "tool_selection" }, mockInfer);
    expect(seen[0].map((m) => m.role)).toEqual(["user"]);

    const builder = vi.fn((tools: string[]) => `SYS ${tools.length}`);
    await runEvaluation(
      { probeSystemPrompt: builder },
      { category: "tool_selection" },
      mockInfer,
    );
    expect(seen[1].map((m) => m.role)).toEqual(["system", "user"]);
    const offered = builder.mock.calls[0][0];
    expect(offered).toContain("web_search");
    expect(offered).not.toContain("wp_publish");
    expect(seen[1][0].content).toBe(`SYS ${offered.length}`);
  });
});

describe("per-case output carries no message text (--percase-out)", () => {
  it("scored and excluded case details hold tool names and scores, never the case message", async () => {
    const msg = "Mensaje sintetico unico zq9 para la prueba de salida";
    insertTestCase(
      makeToolSelectionCase({ case_id: "ts-a", input: { message: msg } }),
    );
    insertTestCase(
      makeToolSelectionCase({
        case_id: "ts-b",
        input: { message: msg },
        expected: { tools: ["zz_never_registered"] },
      }),
    );
    const result = await runEvaluation({}, undefined, async () => ({
      toolsCalled: ["web_search"],
      tokensUsed: 1,
    }));
    const out = JSON.stringify([
      ...result.perCase,
      ...result.reachability.excludedCases,
    ]);
    expect(result.perCase).toHaveLength(1);
    expect(result.reachability.excludedCases).toHaveLength(1);
    expect(out).not.toContain("zq9");
  });
});

describe("population needs no inference (eval-gate pre-spend check, R2-N1)", () => {
  it("a mock pass yields the same probed/excluded ids as a run whose probes throw", async () => {
    insertTestCase(makeToolSelectionCase({ case_id: "ts-a" }));
    insertTestCase(
      makeToolSelectionCase({
        case_id: "ts-b",
        expected: { tools: ["zz_never_registered"] },
      }),
    );
    const ids = (r: Awaited<ReturnType<typeof runEvaluation>>) => ({
      probed: r.perCase.filter((c) => c.category === "tool_selection").map((c) => c.caseId),
      excluded: r.reachability.excludedCases.map((c) => c.caseId),
    });
    const free = await runEvaluation({}, undefined, async () => ({
      toolsCalled: [],
      tokensUsed: 0,
    }));
    const outage = await runEvaluation({}, undefined, async () => {
      throw new Error("synthetic outage");
    });
    expect(ids(free)).toEqual({ probed: ["ts-a"], excluded: ["ts-b"] });
    expect(ids(outage)).toEqual(ids(free));
    // the errored probe is recorded with details.error (counted by the gate)
    expect(outage.perCase[0]!.details.error).toBeDefined();
  });
});

describe("summarizeReachability", () => {
  it("sums offered / notRegistered / scopedOut over scored and excluded tool_selection cases only", () => {
    const ts = (id: string, d: Record<string, unknown>, excluded = false) =>
      ({
        caseId: id,
        category: "tool_selection",
        score: 0,
        details: d,
        ...(excluded ? { excluded: true } : {}),
      }) as CaseScore;
    const scope = {
      caseId: "sc",
      category: "scope_accuracy",
      score: 1,
      details: { offered: ["x"] },
    } as CaseScore;
    const ex = ts("b", { offered: [], notRegistered: ["n"], scopedOut: ["s", "t"] }, true);
    const r = summarizeReachability(
      [ts("a", { offered: ["o1", "o2"], notRegistered: [], scopedOut: ["s"] }), scope],
      [ex],
    );
    expect(r).toEqual({
      casesExcluded: 1,
      excludedCases: [ex],
      slotsOffered: 2,
      slotsNotRegistered: 1,
      slotsScopedOut: 3,
    });
  });
});


describe("multi-round probe (scoring v3)", () => {
  const [A, B] = ["web_search", "user_fact_set"];

  it("an expected tool called in round 2 scores 1 with hitRound 2", async () => {
    insertTestCase(makeToolSelectionCase({ expected: { tools: [B] } }));
    const seenRounds: Array<number | undefined> = [];
    const mockInfer: InferFunction = async (_m, _t, opts) => {
      seenRounds.push(opts?.probeRounds);
      return { toolsCalled: [A, B], callRounds: [1, 2], tokensUsed: 1 };
    };
    const result = await runEvaluation(
      { probeRounds: 3 },
      { category: "tool_selection" },
      mockInfer,
    );
    const d = result.perCase[0].details;
    expect(seenRounds).toEqual([3]);
    expect(result.perCase[0].score).toBe(1);
    expect(d.rounds).toBe(3);
    expect(d.hitRound).toBe(2);
    expect(d.calledByRound).toEqual([[A], [B], []]);
    expect(d.sourceGroup).toBe("seed");
  });

  it("a forbidden tool called in round 2 is a violation", async () => {
    insertTestCase(
      makeToolSelectionCase({ expected: { tools: [A], not_tools: [B] } }),
    );
    const mockInfer: InferFunction = async () => ({
      toolsCalled: [A, B],
      callRounds: [1, 2],
      tokensUsed: 1,
    });
    const result = await runEvaluation(
      { probeRounds: 3 },
      { category: "tool_selection" },
      mockInfer,
    );
    expect(result.perCase[0].details.violations).toEqual([B]);
    expect(result.perCase[0].score).toBe(0);
    expect(result.perCase[0].details.hitRound).toBe(1);
  });

  it("probeRounds absent = 1 round: same score as the single-round probe", async () => {
    insertTestCase(makeToolSelectionCase());
    const seenRounds: Array<number | undefined> = [];
    const mockInfer: InferFunction = async (_m, _t, opts) => {
      seenRounds.push(opts?.probeRounds);
      return { toolsCalled: [A], tokensUsed: 1 };
    };
    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );
    const d = result.perCase[0].details;
    expect(seenRounds).toEqual([1]);
    expect(result.perCase[0].score).toBe(1);
    expect(d.rounds).toBe(1);
    expect(d.hitRound).toBe(1);
    expect(d.calledByRound).toEqual([[A]]);
  });

  it("hitRound is clamped to the configured rounds like calledByRound", async () => {
    insertTestCase(makeToolSelectionCase());
    const mockInfer: InferFunction = async () => ({
      toolsCalled: [A],
      callRounds: [5],
      tokensUsed: 1,
    });
    const result = await runEvaluation(
      { probeRounds: 3 },
      { category: "tool_selection" },
      mockInfer,
    );
    const d = result.perCase[0].details;
    expect(d.hitRound).toBe(3);
    expect(d.calledByRound).toEqual([[], [], [A]]);
  });

  it("a miss records hitRound null", async () => {
    insertTestCase(makeToolSelectionCase({ expected: { tools: [B] } }));
    const mockInfer: InferFunction = async () => ({
      toolsCalled: [A],
      callRounds: [1],
      tokensUsed: 1,
    });
    const result = await runEvaluation(
      { probeRounds: 3 },
      { category: "tool_selection" },
      mockInfer,
    );
    expect(result.perCase[0].score).toBe(0);
    expect(result.perCase[0].details.hitRound).toBeNull();
  });

  it("tags each case with its source group (seed / mined / flywheel)", async () => {
    const { getDatabase } = await import("../db/index.js");
    insertTestCase(makeToolSelectionCase({ case_id: "ts-seed-01" }));
    const ins = getDatabase().prepare(
      "INSERT INTO mined_test_cases (case_id, category, input, expected, weight, source, active) VALUES (?, 'tool_selection', ?, ?, 1.0, ?, 1)",
    );
    const input = JSON.stringify({ message: "Busca cuánto cuesta un vuelo" });
    const expected = JSON.stringify({ tools: [A] });
    ins.run("ts-mined-01", input, expected, "mined");
    ins.run("ts-fly-01", input, expected, "flywheel");
    const mockInfer: InferFunction = async () => ({
      toolsCalled: [A],
      tokensUsed: 1,
    });
    const result = await runEvaluation(
      {},
      { category: "tool_selection" },
      mockInfer,
    );
    const byId = Object.fromEntries(
      result.perCase.map((c) => [c.caseId, c.details.sourceGroup]),
    );
    expect(byId).toEqual({
      "ts-seed-01": "seed",
      "ts-mined-01": "mined",
      "ts-fly-01": "flywheel",
    });
  });
});

describe("defaultInferFunction (gate -> infer link)", () => {
  const messages = [{ role: "user" as const, content: "synthetic request" }];
  beforeEach(() => adapterInfer.mockReset());

  it("forwards probeRounds to infer and maps probe_call_rounds into callRounds", async () => {
    adapterInfer.mockResolvedValueOnce({
      content: "",
      tool_calls: [
        { id: "1", type: "function", function: { name: "tool_a", arguments: "{}" } },
        { id: "2", type: "function", function: { name: "tool_b", arguments: "{}" } },
      ],
      probe_call_rounds: [1, 2],
      usage: { prompt_tokens: 3, completion_tokens: 4 },
    });
    const out = await defaultInferFunction(messages, [], { probeRounds: 3 });
    expect(adapterInfer).toHaveBeenCalledTimes(1);
    expect(adapterInfer.mock.calls[0][0].probeRounds).toBe(3);
    expect(out).toEqual({
      toolsCalled: ["tool_a", "tool_b"],
      callRounds: [1, 2],
      tokensUsed: 7,
    });
  });

  it("omitting the option forwards undefined and yields no callRounds (single round)", async () => {
    adapterInfer.mockResolvedValueOnce({
      content: "",
      tool_calls: [
        { id: "1", type: "function", function: { name: "tool_a", arguments: "{}" } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
    const out = await defaultInferFunction(messages, []);
    expect(adapterInfer).toHaveBeenCalledTimes(1);
    expect(adapterInfer.mock.calls[0][0].probeRounds).toBeUndefined();
    expect(out.callRounds).toBeUndefined();
    expect(out.toolsCalled).toEqual(["tool_a"]);
  });
});

describe("scope_prompt: scope cases replayed through the LLM classifier (queue 3j)", () => {
  // The REAL classifyScopeGroups, its `infer` = the mocked adapter above.
  // Sonnet path forced: the Jev vendor path must never run in a test.
  beforeEach(() => {
    vi.stubEnv("SCOPE_CLASSIFIER_PROVIDER", "sonnet");
    adapterInfer.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  const reply = (content: string) =>
    adapterInfer.mockResolvedValue({ content, usage: { prompt_tokens: 1, completion_tokens: 1 } });

  async function classifier() {
    return (await import("../messaging/scope-classifier.js")).classifyScopeGroups;
  }

  function seedThree() {
    insertTestCase(makeScopeCase({ case_id: "sc-p-exact", input: { message: "Revisa el código" }, expected: { scope_groups: ["coding"] } }));
    insertTestCase(makeScopeCase({ case_id: "sc-p-partial", input: { message: "Revisa el código y el correo" }, expected: { scope_groups: ["coding", "google"] } }));
    insertTestCase(makeScopeCase({ case_id: "sc-p-wrong", input: { message: "Publica el post" }, expected: { scope_groups: ["wordpress"], not_scope_groups: ["coding"] } }));
  }

  it("scores the classifier's groups against the labels: correct 1, partial 0.5, incorrect 0", async () => {
    seedThree();
    reply('["coding"]');
    const result = await runEvaluation(
      { scopePromptClassifier: await classifier() },
      { category: "scope_accuracy" },
    );
    const prompt = result.perCase.filter((c) => c.category === "scope_prompt");
    expect(prompt.map((c) => [c.caseId, c.score])).toEqual([
      ["sc-p-exact", 1],
      ["sc-p-partial", 0.5],
      ["sc-p-wrong", 0],
    ]);
    expect(prompt[1].details).toMatchObject({
      expectedGroups: ["coding", "google"],
      activeGroups: ["coding"],
      hits: ["coding"],
      misses: ["google"],
      sourceGroup: "seed",
    });
    expect(prompt[2].details).toMatchObject({ misses: ["wordpress"], violations: ["coding"] });
    // queue 4e: every row carries the group names the gate lists
    expect(prompt.map((c) => [c.details.expected_groups, c.details.answered_groups])).toEqual([
      [["coding"], ["coding"]],
      [["coding", "google"], ["coding"]],
      [["wordpress"], ["coding"]],
    ]);
    expect(prompt.every((c) => c.details.error === undefined)).toBe(true);
    // the answering classifier is recorded (Sonnet path: Jev is off here)
    expect(prompt.map((c) => c.details.provider)).toEqual(["sonnet", "sonnet", "sonnet"]);
    // the regex rows are still scored beside them
    expect(result.perCase.filter((c) => c.category === "scope_accuracy")).toHaveLength(3);
    // one classifier call per case, with the LIVE prompt
    expect(adapterInfer).toHaveBeenCalledTimes(3);
    const { classifierSystemPrompt } = await import("../messaging/scope-classifier.js");
    const sent = adapterInfer.mock.calls[0][0].messages;
    expect(sent[0]).toEqual({ role: "system", content: classifierSystemPrompt() });
    expect(sent[1].content).toContain("User message:\nRevisa el código");
  });

  it("the category is in the aggregate (own subscore, 0.15 of the scope weight) and the cost", async () => {
    seedThree();
    reply('["coding"]');
    const r = await runEvaluation(
      { scopePromptClassifier: await classifier() },
      { category: "scope_accuracy" },
    );
    expect(r.subscores.scopePrompt).toBeCloseTo(50, 10);
    expect(r.compositeScore).toBeCloseTo(
      r.subscores.scopeAccuracy * 0.15 + 50 * 0.15,
      10,
    );
    expect(r.estimatedCostUsd).toBeCloseTo(3 * 0.03, 10);
  });

  it("the category is in the population digest", async () => {
    seedThree();
    reply('["coding"]');
    const { populationIds, populationDigests, caseIdDigest } = await import("./gate.js");
    const r = await runEvaluation(
      { scopePromptClassifier: await classifier() },
      { category: "scope_accuracy" },
    );
    const ids = populationIds(r);
    expect(ids.scopePromptIds).toEqual(["sc-p-exact", "sc-p-partial", "sc-p-wrong"]);
    const d = populationDigests(ids.probedIds, ids.excludedIds, ids.scopePromptIds);
    expect(d.scopePromptCaseIds).toEqual(
      ["sc-p-exact", "sc-p-partial", "sc-p-wrong"].map(caseIdDigest).sort(),
    );
  });

  it("an inference error scores the case 0 with an error reason, never a throw", async () => {
    insertTestCase(makeScopeCase({ case_id: "sc-p-neg", input: { message: "hola" }, expected: { not_scope_groups: ["coding"] } }));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    adapterInfer.mockRejectedValue(new Error("synthetic outage"));
    const r = await runEvaluation(
      { scopePromptClassifier: await classifier() },
      { category: "scope_accuracy" },
    );
    const row = r.perCase.find((c) => c.category === "scope_prompt")!;
    expect(row.score).toBe(0);
    expect(row.details.error).toMatch(/^classifier returned null/);
    expect(row.details.provider).toBe("none");
    expect([row.details.expected_groups, row.details.answered_groups]).toEqual([[], []]);
    // the regex row is unaffected (forbidden-only case, no coding keyword)
    expect(r.perCase.find((c) => c.category === "scope_accuracy")!.score).toBe(1);

    // an unparseable reply is a null answer too
    reply("no idea");
    const r2 = await runEvaluation(
      { scopePromptClassifier: await classifier() },
      { category: "scope_accuracy" },
    );
    expect(r2.perCase.find((c) => c.category === "scope_prompt")!.details.error).toMatch(/^classifier returned null/);

    // a classifier that throws is recorded, not propagated
    const r3 = await runEvaluation(
      { scopePromptClassifier: async () => { throw new Error("boom"); } },
      { category: "scope_accuracy" },
    );
    const row3 = r3.perCase.find((c) => c.category === "scope_prompt")!;
    expect([row3.score, row3.details.error, row3.details.provider]).toEqual([0, "Error: boom", "none"]);
    expect(row3.details.answered_groups).toEqual([]);
  });

  it("queue 4e: an errored row with labels keeps expected_groups and answers nothing (null and throw)", async () => {
    insertTestCase(makeScopeCase({ case_id: "sc-p-err", expected: { scope_groups: ["coding"] } }));
    const { scopePromptRowLines } = await import("./gate.js");
    for (const scopePromptClassifier of [
      async () => null,
      async () => {
        throw new Error("boom");
      },
    ]) {
      const r = await runEvaluation({ scopePromptClassifier }, { category: "scope_accuracy" });
      const row = r.perCase.find((c) => c.category === "scope_prompt")!;
      expect(row.details.error).toBeDefined();
      expect([row.details.expected_groups, row.details.answered_groups]).toEqual([["coding"], []]);
      expect(scopePromptRowLines(r.perCase)).toEqual([
        "    sc-p-err  errored  expected=coding  answered=-  provider=none",
      ]);
    }
  });

  it("mirrors the router's inputs: normalized message, recentContext = last turn + raw message, wholeTurns", async () => {
    insertTestCase(
      makeScopeCase({
        case_id: "sc-p-hist",
        input: {
          message: "y ahora el otro",
          conversationHistory: [
            { role: "user", content: "primer turno sintetico" },
            { role: "assistant", content: "respuesta sintetica" },
          ],
        },
        expected: { scope_groups: ["coding"] },
      }),
    );
    const seen: unknown[][] = [];
    const r = await runEvaluation(
      { scopePromptClassifier: async (...args) => { seen.push(args); return new Set(["coding"]); } },
      { category: "scope_accuracy" },
    );
    expect(typeof seen[0][3]).toBe("function"); // the provider callback
    expect(seen.map((args) => args.slice(0, 3))).toEqual([
      [
        "y ahora el otro",
        "assistant: respuesta sintetica\nuser: y ahora el otro",
        ["respuesta sintetica", "y ahora el otro"],
      ],
    ]);
    expect(r.perCase.find((c) => c.category === "scope_prompt")!.score).toBe(1);
  });

  it("classifyScopeGroups reports sonnet / none, and a throwing callback never changes the answer", async () => {
    const classify = await classifier();
    reply('["coding"]');
    const told: string[] = [];
    expect(await classify("Revisa el código", undefined, undefined, (p) => told.push(p))).toEqual(new Set(["coding"]));
    const thrower = () => {
      throw new Error("observer bug");
    };
    expect(await classify("Revisa el código", undefined, undefined, thrower)).toEqual(new Set(["coding"]));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    adapterInfer.mockRejectedValue(new Error("synthetic outage"));
    expect(await classify("Revisa el código", undefined, undefined, (p) => told.push(p))).toBeNull();
    expect(told).toEqual(["sonnet", "none"]);
  });

  it("records the provider the classifier reports, 'unreported' when it reports none", async () => {
    insertTestCase(makeScopeCase({ case_id: "sc-p-prov" }));
    const jev = await runEvaluation(
      { scopePromptClassifier: async (_m, _c, _w, onAnswer) => { onAnswer?.("jev"); return new Set(["coding"]); } },
      { category: "scope_accuracy" },
    );
    expect(jev.perCase.find((c) => c.category === "scope_prompt")!.details.provider).toBe("jev");
    const silent = await runEvaluation(
      { scopePromptClassifier: async () => new Set(["coding"]) },
      { category: "scope_accuracy" },
    );
    expect(silent.perCase.find((c) => c.category === "scope_prompt")!.details.provider).toBe("unreported");
  });

  it("absent scopePromptClassifier: no scope_prompt rows, no call, composite unchanged (overnight loop / DRY)", async () => {
    seedThree();
    const r = await runEvaluation({}, { category: "scope_accuracy" });
    expect(r.perCase.every((c) => c.category === "scope_accuracy")).toBe(true);
    expect(r.subscores).not.toHaveProperty("scopePrompt");
    expect(r.compositeScore).toBeCloseTo(r.subscores.scopeAccuracy * 0.3, 10);
    expect(adapterInfer).not.toHaveBeenCalled();
  });

  it("scope_prompt rows carry no message text (--percase-out)", async () => {
    const msg = "Mensaje sintetico unico qx7 sobre el código";
    insertTestCase(makeScopeCase({ case_id: "sc-p-msg", input: { message: msg } }));
    reply('["coding"]');
    const r = await runEvaluation(
      { scopePromptClassifier: await classifier() },
      { category: "scope_accuracy" },
    );
    const rows = r.perCase.filter((c) => c.category === "scope_prompt");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("qx7");
  });
});

describe("probe with the source request's context (sandbox.probeContext)", () => {
  const MSG = "Busca cuánto cuesta un vuelo";
  const EMPTY_SCHEMA = { type: "object", properties: {} };

  beforeAll(() => {
    for (const [name, description] of [
      ["zz_deferred_a", "zz deferred a first line\nzz deferred a zzcanarydefer"],
      ["zz_deferred_b", "zz deferred b own line"],
      // a core-scope name, so message scoping offers a deferred tool
      ["skill_describe", "zz core deferred first\nzz core deferred second"],
    ]) {
      toolRegistry.register({
        name,
        deferred: true,
        definition: {
          type: "function",
          function: {
            name,
            description,
            parameters: {
              type: "object",
              properties: { q: { type: "string", description: "zz q" } },
            },
          },
        },
        execute: async () => "",
      } as never);
    }
  });

  function insertMined(
    caseId: string,
    source: "mined" | "flywheel",
    tools: string[],
    input: Record<string, unknown> = { message: MSG },
  ): void {
    getDatabase()
      .prepare(
        `INSERT INTO mined_test_cases
           (case_id, category, input, expected, weight, source, active, mined_from, source_task_id)
         VALUES (?, 'tool_selection', ?, ?, 1.0, ?, 1, ?, ?)`,
      )
      .run(
        caseId,
        JSON.stringify(input),
        JSON.stringify({ tools }),
        source,
        "zz-origin",
        "task-zz-canary",
      );
  }

  const okCtx = (tools: string[]): ProbeContext => ({
    ok: true,
    system: {
      stable: "CTX-STABLE zzcanarysys",
      variable: ["CTX-VAR-1 zzcanaryvar", "CTX-VAR-2"],
    },
    history: [
      { role: "user", content: "zz earlier zzcanaryhist" },
      { role: "assistant", content: "zz earlier reply" },
    ],
    tools,
    requestTools: [...tools, "zz_gone_tool"],
    sourceTaskId: "task-zz-canary",
    gaps: [],
    counts: { historyTurns: 2, systemChars: 0, toolsOffered: tools.length, toolsNotRegistered: 1 },
  });

  function standIn(ctxFor: (tc: TestCase) => ProbeContext) {
    const calls = {
      forCase: [] as string[],
      systemFor: [] as Array<[string[], string]>,
    };
    const probeContext: NonNullable<SandboxConfig["probeContext"]> = {
      forCase: (tc) => {
        calls.forCase.push(tc.case_id);
        return ctxFor(tc);
      },
      systemFor: (names, message) => {
        calls.systemFor.push([[...names], message]);
        return { stable: "SEED-STABLE zzcanaryseed", variable: ["SEED-VAR zzcanaryseedvar"] };
      },
    };
    return { probeContext, calls };
  }

  function recorder(called: string[]) {
    const sent: Array<{ messages: ChatMessage[]; tools: ToolDefinition[] }> = [];
    const fn = vi.fn<InferFunction>(async (messages, tools) => {
      sent.push({ messages, tools });
      return { toolsCalled: called, tokensUsed: 3 };
    });
    return { sent, fn };
  }

  const CTX_MESSAGES = [
    { role: "system", content: "CTX-STABLE zzcanarysys" },
    { role: "system", content: "CTX-VAR-1 zzcanaryvar", cacheable: false },
    { role: "system", content: "CTX-VAR-2", cacheable: false },
    TAG_LINE,
    { role: "user", content: `${TAG_ONE}zz earlier zzcanaryhist` },
    { role: "assistant", content: "zz earlier reply" },
    { role: "user", content: currentTurn(MSG) },
  ];

  it("mined, context ok: source system text, history in order, then the case message; the source's tools; no scoping", async () => {
    insertMined("ts-mined-zz", "mined", ["wp_publish"], {
      message: MSG,
      conversationHistory: [{ role: "user", content: "zz own history" }],
    });
    const { probeContext, calls } = standIn(() => okCtx(["wp_publish", "web_search"]));
    const { sent, fn } = recorder(["wp_publish"]);
    const probeSystemPrompt = vi.fn(() => "zz bare system");
    let scopingReads = 0;
    const sandbox: SandboxConfig = {
      probeContext,
      probeSystemPrompt,
      get scopePatternOverrides() {
        scopingReads++;
        return undefined;
      },
    };

    const r = await runEvaluation(sandbox, { category: "tool_selection" }, fn, RUN_AT);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(sent[0].messages).toEqual(CTX_MESSAGES);
    expect(sent[0].tools.map((t) => t.function.name)).toEqual(["wp_publish", "web_search"]);
    expect(scopingReads).toBe(0);
    expect(probeSystemPrompt).not.toHaveBeenCalled();
    expect(calls).toEqual({ forCase: ["ts-mined-zz"], systemFor: [] });
    expect(r.perCase[0].score).toBe(1);
    expect(r.perCase[0].details).toMatchObject({
      sourceGroup: "mined",
      context: "v1",
      contextFrom: "request",
      historyTurns: 2,
      systemChars: "CTX-STABLE zzcanarysys".length + "CTX-VAR-1 zzcanaryvar".length + "CTX-VAR-2".length,
      toolsOffered: 2,
      toolsDeferred: 0,
      toolsNotRegistered: 1,
    });
  });

  it("rated, context ok: probed the same way", async () => {
    insertMined("flywheel-auto-task-zz-canary", "flywheel", ["web_search"]);
    const { probeContext, calls } = standIn(() => okCtx(["web_search"]));
    const { sent, fn } = recorder(["web_search"]);

    const r = await runEvaluation({ probeContext }, { category: "tool_selection" }, fn, RUN_AT);

    expect(sent[0].messages).toEqual(CTX_MESSAGES);
    expect(sent[0].tools.map((t) => t.function.name)).toEqual(["web_search"]);
    expect(calls.forCase).toEqual(["flywheel-auto-task-zz-canary"]);
    expect(r.perCase[0].details).toMatchObject({
      sourceGroup: "flywheel",
      context: "v1",
      contextFrom: "request",
      toolsOffered: 1,
      toolsNotRegistered: 1,
    });
  });

  for (const [group, caseId, reason] of [
    ["mined", "ts-mined-nosource-zz", "source_gone"],
    ["flywheel", "flywheel-zz-ambiguous", "ambiguous"],
  ] as const) {
    it(`${group}, no request context (${reason}): probed from its message like a seed`, async () => {
      insertMined(caseId, group, ["web_search"], {
        message: MSG,
        conversationHistory: [
          { role: "user", content: "zz own earlier" },
          { role: "assistant", content: "zz own reply" },
        ],
      });
      const { probeContext, calls } = standIn(() => ({ ok: false, reason, leaveOut: false }));
      const { sent, fn } = recorder(["web_search"]);
      let scopingReads = 0;
      const sandbox: SandboxConfig = {
        probeContext,
        get scopePatternOverrides() {
          scopingReads++;
          return undefined;
        },
      };

      const r = await runEvaluation(sandbox, { category: "tool_selection" }, fn, RUN_AT);

      expect(fn).toHaveBeenCalledTimes(1);
      expect(scopingReads).toBeGreaterThan(0);
      const offered = sent[0].tools.map((t) => t.function.name);
      expect([...offered].sort()).toEqual(["skill_describe", "user_fact_set", "web_search"]);
      expect(calls).toEqual({ forCase: [caseId], systemFor: [[offered, MSG]] });
      expect(sent[0].messages).toEqual([
        { role: "system", content: "SEED-STABLE zzcanaryseed" },
        { role: "system", content: "SEED-VAR zzcanaryseedvar", cacheable: false },
        TAG_LINE,
        { role: "user", content: `${TAG_ONE}zz own earlier` },
        { role: "assistant", content: "zz own reply" },
        { role: "user", content: currentTurn(MSG) },
      ]);
      expect(r.perCase[0].score).toBe(1);
      const d = r.perCase[0].details;
      expect(d).toMatchObject({
        sourceGroup: group,
        context: "v1",
        contextFrom: "message",
        noRequestContext: reason,
        historyTurns: 2,
        toolsOffered: 3,
        toolsDeferred: 1,
      });
      expect(d).not.toHaveProperty("notReproducible");
      expect(d).not.toHaveProperty("toolsNotRegistered");
    });
  }

  it("a request context with no tools is recorded as an errored case, no call", async () => {
    insertMined("ts-mined-notools-zz", "mined", ["web_search"]);
    const { probeContext } = standIn(() => okCtx([]));
    const { fn } = recorder(["web_search"]);

    const r = await runEvaluation({ probeContext }, { category: "tool_selection" }, fn);

    expect(fn).not.toHaveBeenCalled();
    expect(r.perCase).toHaveLength(1);
    expect(r.perCase[0]).toMatchObject({ caseId: "ts-mined-notools-zz", score: 0 });
    expect(r.perCase[0].details.error).toContain("probe context without tools");
  });

  it("not reproducible: excluded with the reason, no inference call", async () => {
    insertMined("ts-mined-gone", "mined", ["web_search"]);
    const { probeContext } = standIn(() => ({ ok: false, reason: "erased", leaveOut: true }));
    const { fn } = recorder(["web_search"]);

    const r = await runEvaluation({ probeContext }, { category: "tool_selection" }, fn);

    expect(fn).not.toHaveBeenCalled();
    expect(r.perCase).toEqual([]);
    expect(r.totalTokens).toBe(0);
    expect(r.reachability.casesExcluded).toBe(1);
    expect(r.reachability.excludedCases[0]).toEqual({
      caseId: "ts-mined-gone",
      category: "tool_selection",
      score: 0,
      weight: 1,
      excluded: true,
      details: {
        notReproducible: "erased",
        tokensUsed: 0,
        sourceGroup: "mined",
        context: "v1",
        notRegistered: [],
        scopedOut: [],
        offered: [],
      },
    });
  });

  it("an expected tool absent from the source's tools: excluded by the offered rule, no call", async () => {
    insertMined("ts-mined-absent", "mined", ["wp_publish"]);
    const { probeContext } = standIn(() => okCtx(["web_search"]));
    const { fn } = recorder([]);

    const r = await runEvaluation({ probeContext }, { category: "tool_selection" }, fn);

    expect(fn).not.toHaveBeenCalled();
    const ex = r.reachability.excludedCases[0];
    expect(ex.excluded).toBe(true);
    expect(ex.details).toMatchObject({ scopedOut: ["wp_publish"], tokensUsed: 0, context: "v1" });
    expect(ex.details.notReproducible).toBeUndefined();
  });

  it("the offered rule is judged on the definitions sent: an unregistered tool in the source's list offers nothing", async () => {
    insertMined("ts-mined-unreg", "mined", ["zz_never_registered"]);
    const { probeContext } = standIn(() => okCtx(["web_search", "zz_never_registered"]));
    const { fn } = recorder([]);

    const r = await runEvaluation({ probeContext }, { category: "tool_selection" }, fn);

    expect(fn).not.toHaveBeenCalled();
    expect(r.perCase).toEqual([]);
    const ex = r.reachability.excludedCases[0];
    expect(ex.excluded).toBe(true);
    expect(ex.details).toMatchObject({
      notRegistered: ["zz_never_registered"],
      scopedOut: [],
      tokensUsed: 0,
      contextFrom: "request",
    });
  });

  it("a mixed case is probed with its registered expected tool only", async () => {
    insertMined("ts-mined-mixed", "mined", ["web_search", "zz_never_registered"]);
    const { probeContext } = standIn(() => okCtx(["web_search", "zz_never_registered"]));
    const { sent, fn } = recorder(["web_search"]);

    const r = await runEvaluation({ probeContext }, { category: "tool_selection" }, fn);

    expect(fn).toHaveBeenCalledTimes(1);
    expect(sent[0].tools.map((t) => t.function.name)).toEqual(["web_search"]);
    expect(r.perCase[0].score).toBe(1);
    expect(r.perCase[0].details).toMatchObject({
      offered: ["web_search"],
      notRegistered: ["zz_never_registered"],
      scopedOut: [],
      toolsOffered: 1,
    });
  });

  it("seed: scoping as before, systemFor gets the offered names, own history kept", async () => {
    insertTestCase(
      makeToolSelectionCase({
        input: {
          message: MSG,
          conversationHistory: [
            { role: "user", content: "zz seed earlier" },
            { role: "assistant", content: "zz seed reply" },
          ],
        },
      }),
    );
    const { probeContext, calls } = standIn(() => okCtx(["web_search"]));
    const { sent, fn } = recorder(["web_search"]);
    const probeSystemPrompt = vi.fn(() => "zz bare system");

    const r = await runEvaluation(
      { probeContext, probeSystemPrompt },
      { category: "tool_selection" },
      fn,
      RUN_AT,
    );

    const offered = sent[0].tools.map((t) => t.function.name);
    expect(offered).toContain("web_search");
    expect(offered).not.toContain("wp_publish");
    expect(calls).toEqual({ forCase: [], systemFor: [[offered, MSG]] });
    expect(probeSystemPrompt).not.toHaveBeenCalled();
    expect(sent[0].messages).toEqual([
      { role: "system", content: "SEED-STABLE zzcanaryseed" },
      { role: "system", content: "SEED-VAR zzcanaryseedvar", cacheable: false },
      TAG_LINE,
      { role: "user", content: `${TAG_ONE}zz seed earlier` },
      { role: "assistant", content: "zz seed reply" },
      { role: "user", content: currentTurn(MSG) },
    ]);
    expect(r.perCase[0].details).toMatchObject({
      sourceGroup: "seed",
      context: "v1",
      contextFrom: "message",
      historyTurns: 2,
    });
    expect(r.perCase[0].details).not.toHaveProperty("toolsNotRegistered");
    expect(r.perCase[0].details).not.toHaveProperty("noRequestContext");
  });

  it("a deferred tool arrives minimal (first line of the override when there is one), a non-deferred one whole", async () => {
    insertMined("ts-mined-defer", "mined", ["web_search"]);
    const { probeContext } = standIn(() =>
      okCtx(["web_search", "zz_deferred_a", "zz_deferred_b"]),
    );
    const { sent, fn } = recorder(["web_search"]);

    const r = await runEvaluation(
      {
        probeContext,
        toolDescriptionOverrides: new Map([
          ["zz_deferred_b", "zz override b first\nzz override b zzcanaryover"],
        ]),
      },
      { category: "tool_selection" },
      fn,
    );

    expect(sent[0].tools).toEqual([
      toolRegistry.get("web_search")!.definition,
      {
        type: "function",
        function: { name: "zz_deferred_a", description: "zz deferred a first line", parameters: EMPTY_SCHEMA },
      },
      {
        type: "function",
        function: { name: "zz_deferred_b", description: "zz override b first", parameters: EMPTY_SCHEMA },
      },
    ]);
    expect(r.perCase[0].details).toMatchObject({ toolsOffered: 3, toolsDeferred: 2 });
  });

  it("details hold numbers only: no system, history, description text or task id in any CaseScore", async () => {
    insertMined("ts-mined-canary", "mined", ["web_search"]);
    insertMined("ts-mined-canary-gone", "mined", ["web_search"]);
    insertMined("ts-mined-canary-erased", "mined", ["web_search"]);
    insertTestCase(makeToolSelectionCase({ case_id: "ts-seed-canary" }));
    const { probeContext } = standIn((tc) =>
      tc.case_id === "ts-mined-canary-gone"
        ? { ok: false, reason: "source_gone", leaveOut: false }
        : tc.case_id === "ts-mined-canary-erased"
          ? { ok: false, reason: "erased", leaveOut: true }
          : okCtx(["web_search", "zz_deferred_a", "zz_deferred_b"]),
    );
    const { sent, fn } = recorder(["web_search"]);

    const r = await runEvaluation(
      {
        probeContext,
        toolDescriptionOverrides: new Map([
          ["zz_deferred_b", "zz override b first\nzz override b zzcanaryover"],
        ]),
      },
      { category: "tool_selection" },
      fn,
    );

    expect(r.perCase.map((c) => c.caseId).sort()).toEqual([
      "ts-mined-canary",
      "ts-mined-canary-gone",
      "ts-seed-canary",
    ]);
    expect(r.reachability.excludedCases.map((c) => c.caseId)).toEqual(["ts-mined-canary-erased"]);
    const out = JSON.stringify([...r.perCase, ...r.reachability.excludedCases]);
    const tokens = [
      "zzcanarysys",
      "zzcanaryvar",
      "zzcanaryhist",
      "zzcanaryseed",
      "zzcanaryseedvar",
      "task-zz-canary",
      "CTX-VAR-2",
      "zz earlier reply",
    ];
    for (const tok of tokens) expect(out).not.toContain(tok);
    // the tokens were really in play: the probes carried them
    const sentText = JSON.stringify(sent.map((s) => s.messages));
    for (const tok of tokens.filter((t) => t !== "task-zz-canary")) {
      expect(sentText).toContain(tok);
    }
    // descriptions: the probe got the deferred ones minimal, the registry holds the rest
    expect(toolRegistry.get("zz_deferred_a")!.definition.function.description).toContain("zzcanarydefer");
    expect(out).not.toContain("zzcanarydefer");
    expect(out).not.toContain("zzcanaryover");
    for (const c of r.perCase) {
      for (const k of ["historyTurns", "systemChars", "toolsOffered", "toolsDeferred"]) {
        expect(typeof c.details[k]).toBe("number");
      }
    }
  });

  const conversationHistory = [
    { role: "user" as const, content: "zz first ask" },
    { role: "assistant" as const, content: "zz first reply" },
    { role: "user" as const, content: "zz second ask" },
    { role: "assistant" as const, content: "zz second reply" },
  ];

  it("the prompt text of a stored history names, dates and explains its operator turns, identical on every call with the same run time", async () => {
    insertTestCase(makeToolSelectionCase({ input: { message: MSG, conversationHistory } }));
    const { probeContext } = standIn(() => okCtx(["web_search"]));
    const { sent, fn } = recorder(["web_search"]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const sandbox of [{ probeContext }, {}]) {
        sent.length = 0;
        for (const now of [RUN_AT, RUN_AT + 86_400_000]) {
          vi.setSystemTime(now);
          await runEvaluation(sandbox, { category: "tool_selection" }, fn, RUN_AT);
        }
        expect(sent).toHaveLength(2);
        expect(JSON.stringify(sent[1]!.messages)).toBe(JSON.stringify(sent[0]!.messages));
        const { userPrompt } = flattenMessagesForSdk(sent[0]!.messages);
        expect(userPrompt.endsWith(
          [
            TAG_LINE.content,
            "[2026-12-24 05:40] Usuario: zz first ask",
            "[previous assistant response]\nzz first reply",
            "[2026-12-24 05:50] Usuario: zz second ask",
            "[previous assistant response]\nzz second reply",
            currentTurn(MSG),
          ].join("\n\n"),
        )).toBe(true);
        expect(userPrompt.split(TAG_LINE.content)).toHaveLength(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("without a run time given, every case counts from the one moment the run started", async () => {
    for (const case_id of ["ts-clock-01", "ts-clock-02", "ts-clock-03"]) {
      insertTestCase(makeToolSelectionCase({ case_id, input: { message: MSG, conversationHistory } }));
    }
    const { sent, fn } = recorder(["web_search"]);
    vi.useFakeTimers({ toFake: ["Date"], now: RUN_AT });
    try {
      // An hour goes by during each case's inference call.
      await runEvaluation({}, { category: "tool_selection" }, async (...args) => {
        vi.setSystemTime(Date.now() + 3_600_000);
        return fn(...args);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(sent).toHaveLength(3);
    for (const { messages } of sent) {
      expect(messages[1]!.content).toBe("[2026-12-24 05:40] zz first ask");
    }
  });

  it("the three earlier exchanges of a case lie 30, 20 and 10 minutes before the run", async () => {
    const third = [
      { role: "user" as const, content: "zz third ask" },
      { role: "assistant" as const, content: "zz third reply" },
    ];
    insertTestCase(
      makeToolSelectionCase({ input: { message: MSG, conversationHistory: [...conversationHistory, ...third] } }),
    );
    const { sent, fn } = recorder(["web_search"]);
    await runEvaluation({}, { category: "tool_selection" }, fn, RUN_AT);
    const asks = sent[0]!.messages.filter((m) => m.role === "user").slice(0, -1);
    expect(asks.map((m) => m.content)).toEqual([
      "[2026-12-24 05:30] zz first ask",
      "[2026-12-24 05:40] zz second ask",
      "[2026-12-24 05:50] zz third ask",
    ]);
  });

  it("the current message of a case with earlier turns names no silence", async () => {
    insertTestCase(makeToolSelectionCase({ input: { message: MSG, conversationHistory } }));
    const { sent, fn } = recorder(["web_search"]);
    await runEvaluation({}, { category: "tool_selection" }, fn, RUN_AT);
    expect(sent[0]!.messages.at(-1)!.content).toBe(currentTurn(MSG));
    expect(JSON.stringify(sent[0]!.messages)).not.toContain("Intercambio anterior");
  });

  it("a case without earlier turns gets no explaining line, and the time line alone before its message", async () => {
    insertTestCase(makeToolSelectionCase({ input: { message: MSG } }));
    insertMined("ts-mined-first-turn", "mined", ["web_search"]);
    const { probeContext } = standIn(() => ({ ...okCtx(["web_search"]), history: [] }) as ProbeContext);
    const { sent, fn } = recorder(["web_search"]);
    for (const sandbox of [{ probeContext }, {}]) {
      await runEvaluation(sandbox, { category: "tool_selection" }, fn, RUN_AT);
    }
    expect(sent).toHaveLength(4);
    expect(JSON.stringify(sent.map((s) => s.messages))).not.toContain("HH:MM");
    for (const { messages } of sent) {
      expect(messages.at(-1)!.content).toBe(`[Hoy: 2026-12-24 (jueves), 06:00 CDMX]\n\n${MSG}`);
    }
  });

  it("field unset: a mined case gets the bare probe: its history, its message, its tools", async () => {
    insertMined("ts-mined-bare", "mined", ["web_search"], {
      message: MSG,
      conversationHistory: [{ role: "user", content: "zz own history" }],
    });
    const { sent, fn } = recorder(["web_search"]);

    const r = await runEvaluation({}, { category: "tool_selection" }, fn, RUN_AT);

    expect(sent[0].messages).toEqual([
      TAG_LINE,
      { role: "user", content: `${TAG_ONE}zz own history` },
      { role: "user", content: currentTurn(MSG) },
    ]);
    const names = sent[0].tools.map((t) => t.function.name);
    expect([...names].sort()).toEqual(["skill_describe", "user_fact_set", "web_search"]);
    // the deferred tool in scope goes out whole, as the registry holds it
    expect(toolRegistry.get("skill_describe")!.deferred).toBe(true);
    for (const def of sent[0].tools) {
      expect(def).toBe(toolRegistry.get(def.function.name)!.definition);
    }
    const d = r.perCase[0].details;
    for (const k of ["context", "contextFrom", "noRequestContext", "historyTurns", "systemChars", "toolsOffered", "toolsDeferred", "toolsNotRegistered"]) {
      expect(d).not.toHaveProperty(k);
    }
  });
});
