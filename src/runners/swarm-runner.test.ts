/**
 * Tests for swarm runner sibling context injection.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";

// Mock dispatcher before importing swarm-runner (it auto-registers).
// getRunToolCalls added 2026-05-23 (queue #231) for the retry-policy taint check.
vi.mock("../dispatch/dispatcher.js", () => ({
  registerRunner: vi.fn(),
  submitTask: vi.fn(),
  getTask: vi.fn(),
  getRunToolCalls: vi.fn(() => []),
}));

// queue #231: swarm-retry-policy reads tool annotations via toolRegistry to
// veto retries with side-effect taint. Default mock: any name → undefined →
// classifier vetoes (returns null only when the toolCalls array is empty).
vi.mock("../tools/registry.js", () => ({
  toolRegistry: {
    get: (name: string) => {
      // Tests can override by setting `toolAnnotations.set(name, hints)`.
      const ann = toolAnnotations.get(name);
      if (!ann) return undefined;
      return { name, ...ann };
    },
  },
}));

const toolAnnotations = new Map<
  string,
  {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
  }
>();

// queue #231: the swarm-runner records a Prometheus counter on every
// classifier decision. Mock the counter so the assertion targets here are
// the recorded labels, not the prom-client internals.
const recordSwarmSubtaskRetryMock = vi.fn();
vi.mock("../observability/prometheus.js", () => ({
  recordSwarmSubtaskRetry: (input: unknown) =>
    recordSwarmSubtaskRetryMock(input),
}));

vi.mock("../lib/event-bus.js", () => ({
  getEventBus: () => ({
    emitEvent: vi.fn(),
  }),
}));

vi.mock("../prometheus/planner.js", () => ({
  plan: vi.fn(),
}));

vi.mock("../prometheus/reflector.js", () => ({
  reflect: vi.fn(),
}));

// V8.4: parent re-verification seam (real module needs the DB + runs checks).
const v84 = vi.hoisted(() => ({ reverify: vi.fn() }));
// Queue 4s-1: the real appendToDeliverable places the ungated footer.
vi.mock("../lib/v8-4/consumer.js", async () => {
  const actual = await vi.importActual<
    typeof import("../lib/v8-4/consumer.js")
  >("../lib/v8-4/consumer.js");
  return {
    reverifyChildLedger: v84.reverify,
    appendToDeliverable: actual.appendToDeliverable,
    // The real completion check, for the stored-placeholder cases below.
    applyCompletionLedger: actual.applyCompletionLedger,
  };
});

// V9 W1: real prose-spec derivation, spied registration (no DB, no grader).
vi.mock("../lib/v8-4/grade-specs.js", async () => {
  const actual = await vi.importActual<
    typeof import("../lib/v8-4/grade-specs.js")
  >("../lib/v8-4/grade-specs.js");
  return {
    ...actual,
    registerGradeSpecs: vi.fn(() => ({ mode: "off", registered: 0 })),
  };
});

import { registerGradeSpecs } from "../lib/v8-4/grade-specs.js";
const mockRegisterGradeSpecs = vi.mocked(registerGradeSpecs);
import {
  buildSubTaskDescription,
  extractSharedFindings,
  stripSharedFindings,
  FORWARDED_FINDINGS_HEADING,
  SHARED_FINDINGS_HEADING,
  SHARED_FINDINGS_MAX_CHARS,
  SHARED_FINDINGS_TOTAL_MAX_CHARS,
  syncSubTaskStatuses,
  maxParallelWidth,
  swarmRunner,
} from "./swarm-runner.js";
import { plan } from "../prometheus/planner.js";
import { reflect } from "../prometheus/reflector.js";
const mockPlan = vi.mocked(plan);
const mockReflect = vi.mocked(reflect);
import { GoalGraph } from "../prometheus/goal-graph.js";
import {
  isLedgerLine,
  PASSWORD_WITHHELD_PREFIX,
  SWARM_FOOTER_PREFIX,
} from "../lib/v8-4/ledger-lines.js";
import { extractDeliverableText } from "../lib/deliverable.js";
import { GoalStatus } from "../prometheus/types.js";
import { applyCompletionLedger } from "../lib/v8-4/consumer.js";
import { closeDatabase, initDatabase } from "../db/index.js";
import {
  PASSWORD_WITHHELD_LINE,
  PASSWORD_WITHHELD_PLACEHOLDER,
} from "../lib/v8-4/password-gate.js";
import {
  getTask,
  submitTask,
  getRunToolCalls,
} from "../dispatch/dispatcher.js";
const mockGetTask = vi.mocked(getTask);
const mockSubmitTask = vi.mocked(submitTask);
const mockGetRunToolCalls = vi.mocked(getRunToolCalls);

/**
 * swarmRunner.execute in simulated time: the runner sleeps one 3 s poll
 * interval between status checks, so every case used to wait real seconds.
 * The interval itself is unchanged; the timers run under fake time.
 *
 * Under fake time a poll loop that never sees its end state runs to the
 * 10-min / 30-min ceiling in real milliseconds and the case would still pass,
 * so the simulated elapsed time is bounded to one 3 s poll interval (every
 * case here settles in zero or one poll; none is about the ceiling itself).
 */
async function executeWithFakePolls(
  input: Parameters<typeof swarmRunner.execute>[0],
): ReturnType<typeof swarmRunner.execute> {
  vi.useFakeTimers();
  try {
    const startedAt = Date.now();
    const pending = swarmRunner.execute(input);
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(Date.now() - startedAt).toBeLessThanOrEqual(3_000);
    return result;
  } finally {
    vi.useRealTimers();
  }
}

interface Tracker {
  goalId: string;
  taskId: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  output?: string;
  error?: string;
  ungated?: boolean;
}

function makeGraph(): GoalGraph {
  const graph = new GoalGraph();
  graph.addGoal({ id: "g-1", description: "Setup database" });
  graph.addGoal({ id: "g-2", description: "Build API layer" });
  graph.addGoal({
    id: "g-3",
    description: "Write frontend",
    dependsOn: ["g-1"],
  });
  return graph;
}

describe("buildSubTaskDescription — sibling context", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("includes sibling goals with their status", () => {
    const graph = makeGraph();
    const trackers = new Map<string, Tracker>([
      ["g-2", { goalId: "g-2", taskId: "t-2", status: "running" }],
    ]);

    const goal = graph.getGoal("g-1");
    const desc = buildSubTaskDescription(
      goal,
      graph,
      trackers as Map<string, any>,
    );

    expect(desc).toContain("Sibling goals");
    expect(desc).toContain("Build API layer [running]");
    // g-3 depends on g-1, so it's a dependency, not a sibling here
    // But g-3's parentId is null (same as g-1), and g-1 is in g-3's dependsOn
    // When building desc for g-1, g-3 depends on g-1, but from g-1's perspective
    // g-3 is not in g-1.dependsOn. So g-3 IS a sibling of g-1
    expect(desc).toContain("Write frontend [pending]");
  });

  it("includes completed sibling output (truncated)", () => {
    const graph = makeGraph();
    const longOutput = "A".repeat(300);
    const trackers = new Map<string, Tracker>([
      [
        "g-2",
        {
          goalId: "g-2",
          taskId: "t-2",
          status: "completed",
          output: longOutput,
        },
      ],
    ]);

    const goal = graph.getGoal("g-1");
    const desc = buildSubTaskDescription(
      goal,
      graph,
      trackers as Map<string, any>,
    );

    expect(desc).toContain("Result: ");
    // Output should be truncated to 200 chars
    expect(desc).not.toContain("A".repeat(300));
    expect(desc).toContain("A".repeat(200));
  });

  it("does not duplicate dependency goals in sibling section", () => {
    const graph = makeGraph();
    const trackers = new Map<string, Tracker>();

    // g-3 depends on g-1. When building desc for g-3, g-1 should NOT appear
    // in siblings because it's already in dependsOn
    graph.updateStatus("g-1", GoalStatus.COMPLETED);
    const goal = graph.getGoal("g-3");
    const desc = buildSubTaskDescription(
      goal,
      graph,
      trackers as Map<string, any>,
    );

    // g-1 should appear in dependencies section, not siblings
    expect(desc).toContain("Context from completed dependencies");
    expect(desc).toContain("Setup database (completed)");

    // g-2 is a sibling (same parentId, not a dependency of g-3)
    if (desc.includes("Sibling goals")) {
      expect(desc).toContain("Build API layer");
      // g-1 should NOT be in the sibling section
      const siblingSection = desc.split("Sibling goals")[1];
      expect(siblingSection).not.toContain("Setup database");
    }
  });

  it("omits sibling section when no siblings exist", () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-only", description: "Only goal" });
    const trackers = new Map<string, Tracker>();

    const goal = graph.getGoal("g-only");
    const desc = buildSubTaskDescription(
      goal,
      graph,
      trackers as Map<string, any>,
    );

    expect(desc).not.toContain("Sibling goals");
  });

  it("handles empty tracker output without crashing", () => {
    const graph = makeGraph();
    const trackers = new Map<string, Tracker>([
      [
        "g-2",
        {
          goalId: "g-2",
          taskId: "t-2",
          status: "completed",
          output: undefined,
        },
      ],
    ]);

    const goal = graph.getGoal("g-1");
    // Should not throw
    const desc = buildSubTaskDescription(
      goal,
      graph,
      trackers as Map<string, any>,
    );

    expect(desc).toContain("Build API layer [completed]");
    expect(desc).not.toContain("Result:");
  });
});

// The password-withheld line is for the reader of a delivered reply, never
// prompt material: a finished child's line does not reach a sibling's prompt
// (the short slice or the shared-findings section); the placeholder does.
describe("buildSubTaskDescription — the password-withheld line is not sibling context", () => {
  const P = PASSWORD_WITHHELD_PLACEHOLDER;
  const L = PASSWORD_WITHHELD_LINE;
  const describeFor = (output: string) => {
    const graph = makeGraph();
    return buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      new Map<string, Tracker>([
        ["g-2", { goalId: "g-2", taskId: "t-2", status: "completed", output }],
      ]) as Map<string, any>,
    );
  };

  it("the short slice keeps the placeholder and drops the line", () => {
    const desc = describeFor(`${L}\n\nBuzón listo: ${P}`);
    expect(desc).toContain(`Result: \n\nBuzón listo: ${P}`);
    expect(desc).not.toContain(L);
  });

  it("the shared-findings section keeps the placeholder and drops the line", () => {
    const desc = describeFor(
      `# Report\n${SHARED_FINDINGS_HEADING}\n- buzón: ${P}\n\n${L}`,
    );
    expect(desc).toContain(`- buzón: ${P}`);
    expect(desc).not.toContain(L);
  });

  it("a child text without the line is forwarded as before", () => {
    const out = `Buzón listo: ${P}. ${"A".repeat(300)}`;
    expect(describeFor(out)).toContain(`Result: ${out.slice(0, 200)}`);
  });
});

describe("buildSubTaskDescription — ownership + shared findings (memory plan v2.0, Track 3)", () => {
  it("forwards a completed sibling's '## Shared findings' section in full, not the 200-char slice", () => {
    const graph = makeGraph();
    const findings = "- Kustodia: escrow fintech, 1.2% fee\n- Clip: 3.6% + IVA";
    const output = `# Report\n${"intro ".repeat(60)}\n${SHARED_FINDINGS_HEADING}\n${findings}\n## Next steps\n- nothing`;
    const trackers = new Map<string, Tracker>([
      ["g-2", { goalId: "g-2", taskId: "t-2", status: "completed", output }],
    ]);

    const desc = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );

    expect(desc).toContain("## Shared findings from completed siblings");
    expect(desc).toContain("### Build API layer");
    expect(desc).toContain(findings);
    // The section body stops at the next H2
    expect(desc).not.toContain("- nothing");
  });

  it("emits the Coordination contract only when siblings exist", () => {
    const graph = makeGraph();
    const withSiblings = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      new Map(),
    );
    expect(withSiblings).toContain("## Coordination");
    expect(withSiblings).toContain("owned by g-N");
    expect(withSiblings).toContain(`"${SHARED_FINDINGS_HEADING}" section`);
    // W5 fold: concurrent siblings' findings are NOT coming — say so.
    expect(withSiblings).toContain("finished before you started");

    const solo = new GoalGraph();
    solo.addGoal({ id: "g-only", description: "Only goal" });
    const alone = buildSubTaskDescription(
      solo.getGoal("g-only"),
      solo,
      new Map(),
    );
    expect(alone).not.toContain("## Coordination");
    expect(alone).not.toContain("Shared findings");
  });

  it("no shared-findings block when completed siblings did not publish one", () => {
    const graph = makeGraph();
    const trackers = new Map<string, Tracker>([
      [
        "g-2",
        { goalId: "g-2", taskId: "t-2", status: "completed", output: "done" },
      ],
    ]);
    const desc = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );
    expect(desc).not.toContain("Shared findings from completed siblings");
  });

  describe("extractSharedFindings", () => {
    it("returns null without the heading or with an empty section", () => {
      expect(extractSharedFindings("no section here")).toBeNull();
      expect(
        extractSharedFindings(`${SHARED_FINDINGS_HEADING}\n\n`),
      ).toBeNull();
    });

    it("caps the body at SHARED_FINDINGS_MAX_CHARS with an ellipsis", () => {
      const body = "x".repeat(SHARED_FINDINGS_MAX_CHARS + 100);
      const out = extractSharedFindings(`${SHARED_FINDINGS_HEADING}\n${body}`);
      expect(out).toHaveLength(SHARED_FINDINGS_MAX_CHARS + 1);
      expect(out!.endsWith("…")).toBe(true);
    });

    it("reads to the end when no later H2 exists", () => {
      expect(
        extractSharedFindings(`${SHARED_FINDINGS_HEADING}\n- a\n- b`),
      ).toBe("- a\n- b");
    });
  });
});

describe("shared findings — qa-audit R1 folds (C2 strip, C4 parser, W6 cap, fidelity)", () => {
  const H = SHARED_FINDINGS_HEADING;

  it("a completed sibling WITH a section gets the section, not the 200-char slice (plan §3.2 'instead of')", () => {
    const graph = makeGraph();
    const output = `${"intro ".repeat(50)}\n${H}\n- Clip: 3.6% + IVA`;
    const trackers = new Map<string, Tracker>([
      ["g-2", { goalId: "g-2", taskId: "t-2", status: "completed", output }],
    ]);
    const desc = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );
    expect(desc).toContain(FORWARDED_FINDINGS_HEADING.trim());
    expect(desc).toContain("- Clip: 3.6% + IVA");
    expect(desc).not.toContain("Result: ");
  });

  it("aggregate cap bounds the forwarded block across many siblings", () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-0", description: "Receiver" });
    const trackers = new Map<string, Tracker>();
    for (let i = 1; i <= 6; i++) {
      graph.addGoal({ id: `g-${i}`, description: `Sibling ${i}` });
      trackers.set(`g-${i}`, {
        goalId: `g-${i}`,
        taskId: `t-${i}`,
        status: "completed",
        output: `${H}\n${"f".repeat(SHARED_FINDINGS_MAX_CHARS)}`,
      });
    }
    const desc = buildSubTaskDescription(
      graph.getGoal("g-0"),
      graph,
      trackers as Map<string, any>,
    );
    const block = desc
      .split(FORWARDED_FINDINGS_HEADING.trim())[1]
      .split("\n## Coordination")[0];
    expect(block.trim().length).toBe(SHARED_FINDINGS_TOTAL_MAX_CHARS + 1);
    expect(block.endsWith("…\n") || block.endsWith("…")).toBe(true);
  });

  describe("extractSharedFindings — heading LINE, last section, fence-blind (C4)", () => {
    it("ignores a heading inside a fenced code example", () => {
      const out = extractSharedFindings(
        `Example:\n\`\`\`markdown\n${H}\n- PLACEHOLDER\n\`\`\`\n${H}\n- real`,
      );
      expect(out).toBe("- real");
      expect(
        extractSharedFindings(
          `\`\`\`\n${H}\n- only in fence\n\`\`\`\nno section`,
        ),
      ).toBeNull();
    });

    it("ignores a mid-line mention of the heading", () => {
      expect(
        extractSharedFindings(`See the ${H} section below.\n## Next\n- x`),
      ).toBeNull();
    });

    it("is case-insensitive, tolerates a trailing colon, takes the LAST section, stops at the next H2 but not H3", () => {
      const out = extractSharedFindings(
        `## Shared Findings:\n- first\n## Body\ntext\n${H}\n- last\n### detail\n- more\n## Next steps\n- nothing`,
      );
      expect(out).toBe("- last\n### detail\n- more");
    });

    it("does not prefix-match a longer heading", () => {
      expect(extractSharedFindings(`${H} and open questions\n- a`)).toBeNull();
    });

    it("handles CRLF", () => {
      expect(extractSharedFindings(`${H}\r\n- a\r\n- b`)).toBe("- a\n- b");
    });
  });

  describe("stripSharedFindings — the section never reaches the joined final answer (C2)", () => {
    it("removes the section (to the next H2 or the end) and keeps everything else", () => {
      const out = stripSharedFindings(
        `# Report\nbody\n${H}\n- Clip: 3.6%\n### detail\n- x\n## Next steps\n- keep`,
      );
      expect(out).toBe("# Report\nbody\n## Next steps\n- keep");
      expect(stripSharedFindings(`# Report\nbody\n${H}\n- tail`)).toBe(
        "# Report\nbody",
      );
    });

    it("leaves fenced code and mid-line mentions untouched", () => {
      const text = `See ${H} below.\n\`\`\`\n${H}\n- in fence\n\`\`\`\ndone`;
      expect(stripSharedFindings(text)).toBe(text);
    });

    it("is a no-op without a section", () => {
      expect(stripSharedFindings("plain answer")).toBe("plain answer");
    });
  });
});

describe("shared findings — qa-audit R2 folds (JSON tracker output, fence parity, indented code)", () => {
  const H = SHARED_FINDINGS_HEADING;

  it("tracker.output is the JSON-stringified tasks.output blob — the section is found INSIDE it and the Result slice is unwrapped (R2 C4/C3)", () => {
    const graph = makeGraph();
    const blob = JSON.stringify({
      text: `## Hallazgos\nLa cobertura es 92.4% a nivel AGEB.\n\n${H}\n- DENUE 2025 tiene 5,412,891 unidades\n`,
    });
    const trackers = new Map<string, Tracker>([
      [
        "g-2",
        { goalId: "g-2", taskId: "t-2", status: "completed", output: blob },
      ],
    ]);
    const desc = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );
    expect(desc).toContain("- DENUE 2025 tiene 5,412,891 unidades");
    expect(desc).not.toContain('{"text"');
    expect(desc).not.toContain("Result: ");

    // Without a section: the slice is the unwrapped deliverable, never raw JSON
    const plain = JSON.stringify({ text: "## Hallazgos\nCobertura 92.4%." });
    trackers.set("g-2", {
      goalId: "g-2",
      taskId: "t-2",
      status: "completed",
      output: plain,
    });
    const desc2 = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );
    expect(desc2).toContain("Result: ## Hallazgos\nCobertura 92.4%.");
    expect(desc2).not.toContain('{"text"');
  });

  it("the Result slice never carries a sibling's own '## Shared findings' section", () => {
    const graph = makeGraph();
    const blob = JSON.stringify({ text: `Body.\n${H}\n\n` }); // empty section → no forwarding
    const trackers = new Map<string, Tracker>([
      [
        "g-2",
        { goalId: "g-2", taskId: "t-2", status: "completed", output: blob },
      ],
    ]);
    const desc = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );
    expect(desc).toContain("Result: Body.");
    expect(desc.split("## Coordination")[0]).not.toContain(
      `Result: Body.\n${H}`,
    );
  });

  it("a section inside a code block is code: a fence pair around it, or an unclosed fence before it, means no section and nothing stripped (R2 W-c, CommonMark)", () => {
    const paired = `## Analysis\n\`\`\`json\n{"a":1}\n${H}\n- INSIDE 3.6%\n\`\`\`\nend`;
    expect(extractSharedFindings(paired)).toBeNull();
    expect(stripSharedFindings(paired)).toBe(paired);
    const unclosed = `## Analysis\n\`\`\`json\n{"a":1}\n${H}\n- INSIDE 3.6%`;
    expect(extractSharedFindings(unclosed)).toBeNull();
    expect(stripSharedFindings(unclosed)).toBe(unclosed);
    // …and a real section AFTER a closed pair is found and stripped
    const after = `\`\`\`\ncode\n\`\`\`\n${H}\n- real`;
    expect(extractSharedFindings(after)).toBe("- real");
    expect(stripSharedFindings(after)).toBe("\`\`\`\ncode\n\`\`\`");
  });

  it("prose that spells the old placeholder (' CODE0 ') is never rewritten (R4 W5)", () => {
    const prose =
      "| CODE0 | fallo de red |\nEl identificador CODE7 es interno.";
    expect(stripSharedFindings(prose)).toBe(prose);
    const withFence = "```\nx\n```\nluego CODE0 aparte";
    expect(stripSharedFindings(withFence)).toBe(withFence);
    expect(extractSharedFindings(`${H}\n- ver CODE0 en la tabla`)).toBe(
      "- ver CODE0 en la tabla",
    );
  });

  it("a 4-space continuation inside the section body is forwarded verbatim (placeholders restored)", () => {
    const body = "- item\n    detail line";
    expect(extractSharedFindings(`${H}\n${body}`)).toBe(body);
  });

  it("an indented (4-space) code block is not a section; a 1–3-space heading is (R2 W-d)", () => {
    const text = `Template:\n\n    ${H}\n    - PLACEHOLDER\n\n ${H}\n- real`;
    expect(extractSharedFindings(text)).toBe("- real");
    const stripped = stripSharedFindings(text);
    expect(stripped).toContain("    - PLACEHOLDER");
    expect(stripped).not.toContain("- real");
  });

  it("'##Shared findings' (no space) and a blockquoted heading are not headings — documented, not forwarded", () => {
    expect(extractSharedFindings(`##${H.slice(3)}\n- a`)).toBeNull();
    expect(extractSharedFindings(`> ${H}\n- a`)).toBeNull();
  });

  it("the V8.4 ledger strips the whole runner-authored sibling tail of a real description (R2 C3)", async () => {
    const { stripForwardedSiblingFindings } = await vi.importActual<
      typeof import("../lib/v8-4/consumer.js")
    >("../lib/v8-4/consumer.js");
    const graph = makeGraph();
    const trackers = new Map<string, Tracker>([
      [
        "g-2",
        {
          goalId: "g-2",
          taskId: "t-2",
          status: "completed",
          output: JSON.stringify({
            text: `Cobertura 92.4%.\n${H}\n- Clip: 3.6%`,
          }),
        },
      ],
      [
        "g-3",
        {
          goalId: "g-3",
          taskId: "t-3",
          status: "completed",
          output: JSON.stringify({ text: "Kustodia cobra 1.2% por escrow." }),
        },
      ],
    ]);
    const desc = buildSubTaskDescription(
      graph.getGoal("g-1"),
      graph,
      trackers as Map<string, any>,
    );
    expect(desc).toContain("3.6%");
    expect(desc).toContain("1.2%");
    const evidence = stripForwardedSiblingFindings(desc);
    expect(evidence).toBe("Setup database");
  });
});

describe("swarm final answer — '## Shared findings' never reaches the operator (R1 C2 / R2 W-b, at the execute() seam)", () => {
  it("children's sections are forwarded between siblings but stripped from the joined final answer", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Research Clip fees" });
    graph.addGoal({ id: "g-2", description: "Research Kustodia fees" });
    mockPlan.mockResolvedValue({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(
      async () => ({ taskId: `seam-child-${++n}`, agentType: "fast" }) as never,
    );
    mockGetTask.mockImplementation(
      (id: string) =>
        ({
          task_id: id,
          status: "completed",
          output: JSON.stringify({
            text: `Reporte ${id}: comisión 3.6% + IVA.\n\n${SHARED_FINDINGS_HEADING}\n- SECRET-${id}: dato para el hermano`,
          }),
        }) as never,
    );
    mockReflect.mockResolvedValue({
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);

    const result = await executeWithFakePolls({
      taskId: "seam-parent",
      runId: "run-seam",
      title: "Compare fees",
      description: "Compare Clip and Kustodia fees",
    });

    expect(result.success).toBe(true);
    const out = result.output as Record<string, unknown>;
    const delivered = JSON.stringify(out);
    expect(delivered).toContain("comisión 3.6% + IVA");
    expect(delivered).not.toContain("SECRET-");
    expect(delivered).not.toContain(SHARED_FINDINGS_HEADING);
  });

  // Queue 3p readout 2026-10-23: the root's [final-answer] line is the
  // children line, never an adoption count (it always read delimited=0).
  it("the swarm root logs source=swarm-root for its joined final answer, never a delimited count", async () => {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Research Clip fees" });
    graph.addGoal({ id: "g-2", description: "Research Kustodia fees" });
    mockPlan.mockResolvedValue({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(
      async () => ({ taskId: `root-child-${++n}`, agentType: "fast" }) as never,
    );
    mockGetTask.mockImplementation(
      (id: string) =>
        ({
          task_id: id,
          status: "completed",
          output: JSON.stringify({ text: `Reporte ${id}.` }),
        }) as never,
    );
    mockReflect.mockResolvedValue({
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await executeWithFakePolls({
        taskId: "root-parent",
        runId: "run-root",
        title: "Compare fees",
        description: "Compare Clip and Kustodia fees",
      });
      const lines = info.mock.calls
        .map((c) => String(c[0]))
        .filter((l) => l.startsWith("[final-answer]"));
      expect(lines).toEqual([
        "[final-answer] source=swarm-root goals=2 (children, already extracted)",
      ]);
    } finally {
      info.mockRestore();
    }
  });
});

describe("V9 W1 — swarm children get their goal's prose criteria as grade specs", () => {
  it("registers on the CHILD task id with the child's own description; runnable criteria excluded", async () => {
    mockRegisterGradeSpecs.mockClear();
    const graph = new GoalGraph();
    graph.addGoal({
      id: "g-1",
      description: "Research Clip fees",
      completionCriteria: ["fee per transaction quoted", "script exits 0"],
      metadata: { gates: [{ criterion: "script exits 0", check: "node x.js" }] },
    });
    graph.addGoal({ id: "g-2", description: "Research Kustodia fees" });
    mockPlan.mockResolvedValue({
      graph,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    const childByGoal = new Map<string, string>();
    let n = 0;
    mockSubmitTask.mockImplementation(async (sub: { description: string }) => {
      const id = `grade-child-${++n}`;
      childByGoal.set(sub.description, id);
      return { taskId: id, agentType: "fast" } as never;
    });
    mockGetTask.mockImplementation(
      (id: string) =>
        ({ task_id: id, status: "completed", output: JSON.stringify({ text: "ok" }) }) as never,
    );
    mockReflect.mockResolvedValue({
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);

    await executeWithFakePolls({
      taskId: "grade-parent",
      runId: "run-grade",
      title: "Compare fees",
      description: "Compare Clip and Kustodia fees",
    });

    expect(mockRegisterGradeSpecs).toHaveBeenCalledTimes(2);
    const g1 = mockRegisterGradeSpecs.mock.calls.find(
      (c) => (c[1] as unknown[]).length > 0,
    )!;
    expect(g1[1]).toEqual([
      {
        id: "GR-sw.g-1.1",
        criterion: "fee per transaction quoted",
        origin: "prose",
      },
    ]);
    // Same description the child was submitted with ⇒ same task id.
    expect(childByGoal.get(g1[2] as string)).toBe(g1[0]);
    expect(String(g1[2])).toContain("Research Clip fees");
    const g2 = mockRegisterGradeSpecs.mock.calls.find((c) => c !== g1)!;
    expect(g2[1]).toEqual([]);
    expect(g2[0]).not.toBe("grade-parent");
  });
});

describe("syncSubTaskStatuses — Hermes v0.13 zombie/terminal-status audit", () => {
  // Each test seeds the graph + one tracker, mocks getTask to return a
  // specific task.status, calls sync, and asserts the tracker and graph
  // both transitioned (or stayed put) correctly. The 3 new mappings are
  // the focus: completed_with_concerns, needs_context, blocked.

  afterEach(() => {
    vi.clearAllMocks();
  });

  function setup(taskStatus: string, taskOutput?: string, taskError?: string) {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Test goal" });
    graph.updateStatus("g-1", GoalStatus.IN_PROGRESS);

    const trackers = new Map<string, Tracker>();
    trackers.set("g-1", {
      goalId: "g-1",
      taskId: "task-1",
      status: "running",
    });

    const goalTaskMap = new Map<string, string>();
    goalTaskMap.set("g-1", "task-1");

    mockGetTask.mockReturnValue({
      task_id: "task-1",
      status: taskStatus,
      output: taskOutput,
      error: taskError,
    } as any);

    return { graph, trackers, goalTaskMap };
  }

  it("maps task `completed` → tracker.completed + graph.COMPLETED (baseline)", () => {
    const { graph, trackers, goalTaskMap } = setup("completed", "all done");
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    expect(trackers.get("g-1")!.status).toBe("completed");
    expect(trackers.get("g-1")!.output).toBe("all done");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.COMPLETED);
  });

  it("maps task `completed_with_concerns` → tracker.completed + preserves output (audit fix)", () => {
    // Pre-fix bug: this status was ignored. Tracker stayed non-terminal,
    // swarm waited up to 10 min, then `buildExecutionResults` marked the
    // successful sub-task as `ok: false`. Double penalty.
    const { graph, trackers, goalTaskMap } = setup(
      "completed_with_concerns",
      "partial result with note",
    );
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    expect(trackers.get("g-1")!.status).toBe("completed");
    expect(trackers.get("g-1")!.output).toBe("partial result with note");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.COMPLETED);
  });

  it("maps task `needs_context` → tracker.failed (won't auto-resume)", () => {
    const { graph, trackers, goalTaskMap } = setup(
      "needs_context",
      undefined,
      "needs the user",
    );
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    expect(trackers.get("g-1")!.status).toBe("failed");
    expect(trackers.get("g-1")!.error).toBe("needs the user");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.FAILED);
  });

  it("maps task `blocked` → tracker.failed (task-level block ≠ goal-graph BLOCKED)", () => {
    const { graph, trackers, goalTaskMap } = setup(
      "blocked",
      undefined,
      "external dep down",
    );
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    expect(trackers.get("g-1")!.status).toBe("failed");
    expect(trackers.get("g-1")!.error).toBe("external dep down");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.FAILED);
  });

  it("falls back to a sensible error message when task.error is null", () => {
    // Defensive: the dispatcher SHOULD set task.error on needs_context /
    // blocked, but if it ever doesn't, we synthesize a placeholder so the
    // reflector and downstream callers always see a non-empty error.
    const { graph, trackers, goalTaskMap } = setup("needs_context", undefined);
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    expect(trackers.get("g-1")!.error).toMatch(/needs additional user context/);
  });

  it("leaves pre-running statuses unchanged (pending/classifying/queued) — realistic first-poll scenario", () => {
    // Realistic first-poll after submit: tracker is "pending" (line 384
    // of swarm-runner.ts) and the task is still routing — pending, then
    // classifying, then queued. None of these are terminal; the function
    // must leave the tracker alone so `countActive` correctly keeps it
    // counted as active and the swarm waits for the eventual "running".
    // Audit W2/R2 — previous version of this test seeded tracker as
    // "running" which never observes the realistic seed state.
    for (const status of ["pending", "classifying", "queued"]) {
      const { graph, trackers, goalTaskMap } = setup(status);
      // Pre-set tracker to the realistic post-submit seed
      trackers.get("g-1")!.status = "pending";
      syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);
      expect(trackers.get("g-1")!.status).toBe("pending");
      expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.IN_PROGRESS);
    }
  });

  it("advances tracker from pending → running on the first `running` task observation", () => {
    // The transition the prior test couldn't cover: tracker starts
    // "pending" (post-submit), task becomes "running", sync flips tracker
    // to "running". Pins the existing `else if (task.status === "running")`
    // branch.
    const { graph, trackers, goalTaskMap } = setup("running");
    trackers.get("g-1")!.status = "pending";
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);
    expect(trackers.get("g-1")!.status).toBe("running");
  });

  it("does not re-process already-terminal trackers (idempotent)", () => {
    const { graph, trackers, goalTaskMap } = setup("completed", "x");
    // Pre-set tracker to a terminal state — function should skip even if
    // the DB row says otherwise.
    trackers.get("g-1")!.status = "completed";
    trackers.get("g-1")!.output = "PRIOR-VALUE";
    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    // Prior tracker output preserved; the function should not re-read or
    // overwrite a terminal entry. (getTask might not even get called, but
    // we don't assert that — only that the tracker is untouched.)
    expect(trackers.get("g-1")!.output).toBe("PRIOR-VALUE");
  });
});

// ---------------------------------------------------------------------------
// queue #231 — per-sub-task retry policy integration
// Tests the failed-branch wiring of syncSubTaskStatuses. The classifier
// itself is unit-tested in swarm-retry-policy.test.ts; these tests pin
// the swarm-runner-level contract: (a) shadow mode logs the would-decision
// but never respawns, (b) enabled mode respawns and rewires goalTaskMap,
// (c) the side-effect-taint / budget / terminal-class branches are
// surfaced through the recorded counter labels.
// ---------------------------------------------------------------------------

describe("syncSubTaskStatuses — retry-policy integration (queue #231)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    toolAnnotations.clear();
    delete process.env.SWARM_SUBTASK_RETRY_ENABLED;
    recordSwarmSubtaskRetryMock.mockClear();
  });

  function setupFailed(opts: {
    error?: string | null;
    retryCount?: number;
    toolCalls?: string[];
    metadata?: Record<string, unknown>;
  }): {
    graph: GoalGraph;
    trackers: Map<string, Tracker>;
    goalTaskMap: Map<string, string>;
    goalsById: Map<
      string,
      {
        id: string;
        description: string;
        completionCriteria: string[];
        dependsOn: string[];
        metadata?: Record<string, unknown>;
      }
    >;
  } {
    const graph = new GoalGraph();
    graph.addGoal({ id: "g-1", description: "Test goal" });
    graph.updateStatus("g-1", GoalStatus.IN_PROGRESS);

    const trackers = new Map<string, Tracker>();
    trackers.set("g-1", {
      goalId: "g-1",
      taskId: "task-1",
      status: "running",
    });

    const goalTaskMap = new Map<string, string>();
    goalTaskMap.set("g-1", "task-1");

    mockGetTask.mockReturnValue({
      task_id: "task-1",
      status: "failed",
      error: opts.error ?? null,
      retry_count: opts.retryCount ?? 0,
    } as any);
    mockGetRunToolCalls.mockReturnValue(opts.toolCalls ?? []);

    // Match the shape buildSubTaskDescription expects (Goal interface):
    // completionCriteria + dependsOn are required fields, default empty.
    const goalsById = new Map([
      [
        "g-1",
        {
          id: "g-1",
          description: "Test goal",
          completionCriteria: [],
          dependsOn: [],
          ...(opts.metadata && { metadata: opts.metadata }),
        },
      ],
    ]);
    return { graph, trackers, goalTaskMap, goalsById };
  }

  function retryCtx(goalsById: Map<string, any>) {
    return {
      parentTaskId: "parent-1",
      tools: undefined,
      goalsById,
    };
  }

  it("absent retryContext → preserves legacy behavior (mark goal FAILED, no counter)", () => {
    const { graph, trackers, goalTaskMap } = setupFailed({
      error: "Provider 429",
      retryCount: 0,
    });

    syncSubTaskStatuses(goalTaskMap, graph, trackers as Map<string, any>);

    expect(trackers.get("g-1")!.status).toBe("failed");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.FAILED);
    expect(recordSwarmSubtaskRetryMock).not.toHaveBeenCalled();
    expect(mockSubmitTask).not.toHaveBeenCalled();
  });

  it("shadow mode (flag off) on a retryable class → counter shadow_skipped + still marks FAILED", () => {
    // Default state. SWARM_SUBTASK_RETRY_ENABLED unset.
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "Provider 429 rate limit",
      retryCount: 0,
    });

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    expect(recordSwarmSubtaskRetryMock).toHaveBeenCalledTimes(1);
    const labels = recordSwarmSubtaskRetryMock.mock.calls[0][0];
    expect(labels.decision).toBe("shadow_skipped");
    expect(labels.reason).toBe("provider_transient");
    // qa-audit W3 fold: recoveryMode is preserved in shadow rows so the
    // operator can see WHAT mode would have fired. Only collapsed to
    // "none" when the classifier itself said skipped_* (terminal class,
    // budget, taint) — not when the env flag suppressed an otherwise-
    // retryable decision.
    expect(labels.recoveryMode).toBe("plain");
    // No respawn fired
    expect(mockSubmitTask).not.toHaveBeenCalled();
    // Goal still marked failed (shadow mode preserves current behavior)
    expect(trackers.get("g-1")!.status).toBe("failed");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.FAILED);
  });

  it("enabled mode + retryable → respawn fires, tracker reset to pending, NO goal FAILED", () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "Provider 503",
      retryCount: 0,
    });
    mockSubmitTask.mockResolvedValue({
      taskId: "task-2",
      agentType: "fast",
    } as any);

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    // Counter recorded as retried (not shadow_skipped)
    expect(recordSwarmSubtaskRetryMock).toHaveBeenCalledTimes(1);
    expect(recordSwarmSubtaskRetryMock.mock.calls[0][0]).toEqual({
      decision: "retried",
      reason: "provider_transient",
      recoveryMode: "plain",
    });
    // submitTask called with retry_count = 1 (predecessor's + 1)
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const submission = mockSubmitTask.mock.calls[0][0];
    expect(submission.retryCount).toBe(1);
    expect(submission.parentTaskId).toBe("parent-1");
    expect(submission.spawnType).toBe("subtask");
    // Plain re-spawn: description does NOT contain the hallucination addendum
    expect(submission.description).not.toContain("⚠️ IMPORTANT");
    // Tracker reset to pending — NOT marked failed
    expect(trackers.get("g-1")!.status).toBe("pending");
    // Queue 4u: the retry forwards the plan gates; this goal has none →
    // no gates key and counted ungated.
    expect(submission).not.toHaveProperty("gates");
    expect(submission).not.toHaveProperty("gatesSource");
    expect(trackers.get("g-1")!.ungated).toBe(true);
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.IN_PROGRESS);
  });

  it("enabled mode + gated goal → the respawn carries the goal's plan gates and is NOT ungated (queue 4u)", async () => {
    const saved = process.env.SWARM_SUBTASK_RETRY_ENABLED;
    try {
      process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
      const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
        error: "Provider 503",
        retryCount: 0,
        metadata: {
          gates: [{ criterion: "typecheck", check: "npx tsc --noEmit" }],
        },
      });
      mockSubmitTask.mockResolvedValue({
        taskId: "task-2",
        agentType: "fast",
      } as any);

      syncSubTaskStatuses(
        goalTaskMap,
        graph,
        trackers as Map<string, any>,
        retryCtx(goalsById) as any,
      );

      expect(mockSubmitTask).toHaveBeenCalledTimes(1);
      const submission = mockSubmitTask.mock.calls[0][0];
      // Same spec + id prefix the first spawn derives (gateSpecsFromGoal).
      expect(submission.gates).toEqual([
        {
          id: "g-1.1",
          criterion: "typecheck",
          check: "npx tsc --noEmit",
          kind: "shell",
        },
      ]);
      expect(submission.gatesSource).toBe("plan");
      expect(trackers.get("g-1")!.status).toBe("pending");
      expect(trackers.get("g-1")!.ungated).toBe(false);
      // Once the submit resolves, the tracker names the respawn (W1).
      await vi.waitFor(() => expect(goalTaskMap.get("g-1")).toBe("task-2"));
      expect(trackers.get("g-1")!.taskId).toBe("task-2");
    } finally {
      if (saved === undefined) delete process.env.SWARM_SUBTASK_RETRY_ENABLED;
      else process.env.SWARM_SUBTASK_RETRY_ENABLED = saved;
    }
  });

  it("enabled mode + only a refused (literal-sourced) plan gate → spec forwarded with abandonReason, tracker IS ungated (queue 4u)", () => {
    const saved = process.env.SWARM_SUBTASK_RETRY_ENABLED;
    try {
      process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
      const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
        error: "Provider 503",
        retryCount: 0,
        metadata: { gates: [{ criterion: "done", check: "echo ok" }] },
      });
      mockSubmitTask.mockResolvedValue({
        taskId: "task-2",
        agentType: "fast",
      } as any);

      syncSubTaskStatuses(
        goalTaskMap,
        graph,
        trackers as Map<string, any>,
        retryCtx(goalsById) as any,
      );

      const submission = mockSubmitTask.mock.calls[0][0];
      expect(submission.gates).toHaveLength(1);
      expect(submission.gates![0]).toMatchObject({
        id: "g-1.1",
        kind: "manual",
      });
      expect(submission.gates![0].abandonReason).toBeTruthy();
      expect(submission.gatesSource).toBe("plan");
      expect(trackers.get("g-1")!.ungated).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.SWARM_SUBTASK_RETRY_ENABLED;
      else process.env.SWARM_SUBTASK_RETRY_ENABLED = saved;
    }
  });

  it("enabled mode → the respawn registers the goal's prose grade specs on the NEW task id (queue 4u, V9 W1)", async () => {
    const saved = process.env.SWARM_SUBTASK_RETRY_ENABLED;
    try {
      process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
      const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
        error: "Provider 503",
        retryCount: 0,
      });
      goalsById.get("g-1")!.completionCriteria = ["fee per transaction quoted"];
      mockSubmitTask.mockResolvedValue({
        taskId: "task-2",
        agentType: "fast",
      } as any);

      syncSubTaskStatuses(
        goalTaskMap,
        graph,
        trackers as Map<string, any>,
        retryCtx(goalsById) as any,
      );

      await vi.waitFor(() => expect(goalTaskMap.get("g-1")).toBe("task-2"));
      expect(mockRegisterGradeSpecs).toHaveBeenCalledTimes(1);
      const [taskId, specs, description] = mockRegisterGradeSpecs.mock.calls[0];
      expect(taskId).toBe("task-2");
      expect(specs).toEqual([
        {
          id: "GR-sw.g-1.1",
          criterion: "fee per transaction quoted",
          origin: "prose",
        },
      ]);
      expect(description).toBe(mockSubmitTask.mock.calls[0][0].description);
      expect(trackers.get("g-1")!.taskId).toBe("task-2");
    } finally {
      if (saved === undefined) delete process.env.SWARM_SUBTASK_RETRY_ENABLED;
      else process.env.SWARM_SUBTASK_RETRY_ENABLED = saved;
    }
  });

  it("hallucination recovery prepends the sterner addendum to the retry description", async () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "[hallucination guard] LLM narrated tool calls",
      retryCount: 0,
    });
    mockSubmitTask.mockResolvedValue({
      taskId: "task-2",
      agentType: "fast",
    } as any);

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    expect(recordSwarmSubtaskRetryMock.mock.calls[0][0]).toEqual({
      decision: "retried",
      reason: "hallucination",
      recoveryMode: "hallucination",
    });
    const submission = mockSubmitTask.mock.calls[0][0];
    expect(submission.description).toContain("⚠️ IMPORTANT");
    expect(submission.description).toContain("MUST call the tools");
  });

  it("budget cap (retry_count >= 1) → skipped_budget, no respawn even with flag on", () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "Provider 429",
      retryCount: 1, // already at cap
    });

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    expect(recordSwarmSubtaskRetryMock.mock.calls[0][0].decision).toBe(
      "skipped_budget",
    );
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(trackers.get("g-1")!.status).toBe("failed");
    expect(graph.getGoal("g-1")!.status).toBe(GoalStatus.FAILED);
  });

  it("side-effect taint (destructive non-idempotent tool called) → skipped_side_effect, no respawn", () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    toolAnnotations.set("gmail_send", {
      destructiveHint: true,
      idempotentHint: false,
      readOnlyHint: false,
    });
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "Provider 429",
      retryCount: 0,
      toolCalls: ["gmail_send"],
    });

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    expect(recordSwarmSubtaskRetryMock.mock.calls[0][0].decision).toBe(
      "skipped_side_effect",
    );
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(trackers.get("g-1")!.status).toBe("failed");
  });

  it("terminal class (max_rounds) → skipped_terminal, no respawn", () => {
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "true";
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "max_rounds exceeded after 30 turns",
      retryCount: 0,
    });

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    expect(recordSwarmSubtaskRetryMock.mock.calls[0][0]).toEqual({
      decision: "skipped_terminal",
      reason: "max_rounds",
      recoveryMode: "none",
    });
    expect(mockSubmitTask).not.toHaveBeenCalled();
  });

  it("env flag string MUST be literal 'true' — other values stay in shadow", () => {
    // Defensive: env-var parsing should not loosely accept '1' / 'yes' /
    // 'TRUE' (case-insensitive variants). Same pattern as
    // `heavyRunnerContainerized`. Pin this so a future "be lenient" pass
    // doesn't silently widen the gate.
    process.env.SWARM_SUBTASK_RETRY_ENABLED = "1";
    const { graph, trackers, goalTaskMap, goalsById } = setupFailed({
      error: "Provider 429",
      retryCount: 0,
    });

    syncSubTaskStatuses(
      goalTaskMap,
      graph,
      trackers as Map<string, any>,
      retryCtx(goalsById) as any,
    );

    expect(recordSwarmSubtaskRetryMock.mock.calls[0][0].decision).toBe(
      "shadow_skipped",
    );
    expect(mockSubmitTask).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Fixes for task 7466 (2026-07-13): chain demotion + honest walls
// ---------------------------------------------------------------------------

describe("maxParallelWidth", () => {
  it("a strict chain has width 1", () => {
    expect(
      maxParallelWidth([
        { id: "a" },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["b"] },
      ]),
    ).toBe(1);
  });

  it("independent goals count as parallel width", () => {
    expect(maxParallelWidth([{ id: "a" }, { id: "b" }, { id: "c" }])).toBe(3);
  });

  it("a diamond (fan-out after a root) is wider than 1", () => {
    expect(
      maxParallelWidth([
        { id: "root" },
        { id: "l", dependsOn: ["root"] },
        { id: "r", dependsOn: ["root"] },
        { id: "join", dependsOn: ["l", "r"] },
      ]),
    ).toBe(2);
  });

  it("a single goal is width 1", () => {
    expect(maxParallelWidth([{ id: "only" }])).toBe(1);
  });

  it("does not loop forever on a dependency cycle", () => {
    expect(
      maxParallelWidth([
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["a"] },
        { id: "c" },
      ]),
    ).toBe(1); // c resolves; the a/b cycle breaks the walk defensively
  });
});

describe("swarm chain demotion (task 7466)", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  function chainGraph(): GoalGraph {
    const g = new GoalGraph();
    g.addGoal({ id: "g-1", description: "step 1" });
    g.addGoal({ id: "g-2", description: "step 2", dependsOn: ["g-1"] });
    g.addGoal({ id: "g-3", description: "step 3", dependsOn: ["g-2"] });
    return g;
  }

  it("delegates a chain plan to ONE heavy sub-task and mirrors its output", async () => {
    mockPlan.mockResolvedValue({
      graph: chainGraph(),
      usage: {
        promptTokens: 700,
        completionTokens: 70,
        actualModel: "m-plan",
        actualCostUsd: 0.07,
      },
    } as never);
    mockSubmitTask.mockResolvedValue({
      taskId: "demoted-1",
      agentType: "heavy",
    } as never);
    mockGetTask.mockReturnValue({
      task_id: "demoted-1",
      status: "completed",
      output: JSON.stringify({
        content: "the real answer",
        finalAnswer: "the real answer",
      }),
    } as never);

    const result = await executeWithFakePolls({
      taskId: "parent-1",
      runId: "run-1",
      title: "chat chain",
      description: "do a sequential analysis",
    });

    expect(result.success).toBe(true);
    expect(mockSubmitTask).toHaveBeenCalledTimes(1);
    const submission = mockSubmitTask.mock.calls[0][0];
    expect(submission.agentType).toBe("heavy");
    expect(submission.parentTaskId).toBe("parent-1");
    const out = result.output as { content?: string; finalAnswer?: string };
    expect(out.content).toBe("the real answer");
    expect(out.finalAnswer).toBe("the real answer");
    // The parent books its planner spend even when it demotes.
    expect(result.tokenUsage).toEqual({
      promptTokens: 700,
      completionTokens: 70,
      actualModel: "m-plan",
      actualCostUsd: 0.07,
    });
  });

  it("reports the demoted child's failure honestly (task id + status)", async () => {
    mockPlan.mockResolvedValue({
      graph: chainGraph(),
      usage: { promptTokens: 800, completionTokens: 80, actualCostUsd: 0.08 },
    } as never);
    mockSubmitTask.mockResolvedValue({
      taskId: "demoted-2",
      agentType: "heavy",
    } as never);
    mockGetTask.mockReturnValue({
      task_id: "demoted-2",
      status: "failed",
      error: "child exploded",
    } as never);

    const result = await executeWithFakePolls({
      taskId: "parent-2",
      runId: "run-2",
      title: "chat chain",
      description: "do a sequential analysis",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("demoted-2");
    expect(result.error).toContain("failed");
    expect(result.error).toContain("child exploded");
    expect(result.tokenUsage).toEqual({
      promptTokens: 800,
      completionTokens: 80,
      actualCostUsd: 0.08,
    });
  });

  it("treats completed_with_concerns as a demoted-child success (audit W1)", async () => {
    mockPlan.mockResolvedValue({
      graph: chainGraph(),
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    mockSubmitTask.mockResolvedValue({
      taskId: "demoted-3",
      agentType: "heavy",
    } as never);
    mockGetTask.mockReturnValue({
      task_id: "demoted-3",
      status: "completed_with_concerns",
      output: JSON.stringify({ content: "qualified answer" }),
    } as never);

    const result = await executeWithFakePolls({
      taskId: "parent-4",
      runId: "run-4",
      title: "chat chain",
      description: "sequential",
    });

    expect(result.success).toBe(true);
    expect((result.output as { content?: string }).content).toBe(
      "qualified answer",
    );
  });

  it("a completed demoted child with NO output is an honest failure, not an empty deliverable (audit W3)", async () => {
    mockPlan.mockResolvedValue({
      graph: chainGraph(),
      usage: { promptTokens: 900, completionTokens: 90, actualCostUsd: 0.09 },
    } as never);
    mockSubmitTask.mockResolvedValue({
      taskId: "demoted-4",
      agentType: "heavy",
    } as never);
    mockGetTask.mockReturnValue({
      task_id: "demoted-4",
      status: "completed",
      output: null,
    } as never);

    const result = await executeWithFakePolls({
      taskId: "parent-5",
      runId: "run-5",
      title: "chat chain",
      description: "sequential",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("demoted-4");
    expect(result.error).toContain("no output");
    expect(result.tokenUsage).toEqual({
      promptTokens: 900,
      completionTokens: 90,
      actualCostUsd: 0.09,
    });
  });

  it("does NOT demote a parallel plan — fan-out proceeds", async () => {
    const g = new GoalGraph();
    g.addGoal({ id: "p-1", description: "item A" });
    g.addGoal({ id: "p-2", description: "item B" });
    mockPlan.mockResolvedValue({
      graph: g,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    // Make fan-out submissions fail fast so the poll loop terminates quickly
    // (goals go FAILED at submit → allTerminal → break).
    mockSubmitTask.mockRejectedValue(new Error("no capacity"));
    mockReflect.mockResolvedValue({
      result: {
        success: false,
        score: 0,
        learnings: [],
        summary: "nothing ran",
      },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);

    const result = await executeWithFakePolls({
      taskId: "parent-3",
      runId: "run-3",
      title: "true fan-out",
      description: "process items A and B independently",
    });

    expect(result.success).toBe(false);
    // Both parallel goals were submitted through the NORMAL fan-out path
    // (no agentType override), not the demotion path.
    expect(mockSubmitTask).toHaveBeenCalledTimes(2);
    for (const call of mockSubmitTask.mock.calls) {
      expect(call[0].agentType).toBeUndefined();
    }
  }, 15_000);
});

describe("V8.4 ledger: child gates from the plan + parent re-verification", () => {
  const savedMode = process.env.TASK_GATES_MODE;
  afterEach(() => {
    vi.clearAllMocks();
    v84.reverify.mockReset();
    if (savedMode === undefined) delete process.env.TASK_GATES_MODE;
    else process.env.TASK_GATES_MODE = savedMode;
  });

  it("a goal with metadata.gates spawns its child WITH gates (source plan); a bare goal spawns none", async () => {
    const g = new GoalGraph();
    g.addGoal({
      id: "p-1",
      description: "gated item",
      metadata: {
        gates: [{ criterion: "typecheck", check: "npx tsc --noEmit" }],
      },
    });
    g.addGoal({ id: "p-2", description: "plain item" });
    mockPlan.mockResolvedValue({
      graph: g,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    mockSubmitTask.mockRejectedValue(new Error("no capacity"));
    mockReflect.mockResolvedValue({
      result: { success: false, score: 0, learnings: [], summary: "n/a" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    await executeWithFakePolls({
      taskId: "parent-g",
      runId: "run-g",
      title: "fan-out",
      description: "process items",
    });
    expect(mockSubmitTask).toHaveBeenCalledTimes(2);
    const byTitle = new Map(
      mockSubmitTask.mock.calls.map((c) => [c[0].title, c[0]] as const),
    );
    const gated = byTitle.get("[Swarm] gated item")!;
    expect(gated.gates).toEqual([
      {
        id: "p-1.1",
        criterion: "typecheck",
        check: "npx tsc --noEmit",
        kind: "shell",
      },
    ]);
    expect(gated.gatesSource).toBe("plan");
    const plain = byTitle.get("[Swarm] plain item")!;
    expect(plain).not.toHaveProperty("gates");
  }, 15_000);

  async function runFanOut(parentId: string) {
    const g = new GoalGraph();
    g.addGoal({ id: "p-1", description: "item A" });
    g.addGoal({ id: "p-2", description: "item B" });
    mockPlan.mockResolvedValue({
      graph: g,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(
      async () =>
        ({ taskId: `${parentId}-child-${++n}`, agentType: "fast" }) as never,
    );
    mockGetTask.mockImplementation(
      (id: string) =>
        ({
          task_id: id,
          status: "completed",
          output: JSON.stringify({ text: `done ${id}` }),
        }) as never,
    );
    // child-1's ledger fails re-verification; child-2 has no ledger.
    v84.reverify.mockImplementation(async (_parent: string, child: string) =>
      child.endsWith("child-1")
        ? {
            verdict: "failed",
            failed: 1,
            failedRows: [{ gate_id: "p-1.1" }],
            pending: 0,
            abandoned: 0,
          }
        : null,
    );
    mockReflect.mockResolvedValue({
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    const result = await executeWithFakePolls({
      taskId: parentId,
      runId: `run-${parentId}`,
      title: "fan-out",
      description: "process items",
    });
    const goals = (
      result.goalGraph as { goals: Record<string, { status: string }> }
    ).goals;
    return { result, goals };
  }

  it("enforce: a child whose ledger FAILS parent re-verification is demoted to FAILED before reflection", async () => {
    process.env.TASK_GATES_MODE = "enforce";
    const { result, goals } = await runFanOut("parent-e");
    expect(v84.reverify).toHaveBeenCalledTimes(2);
    expect(v84.reverify.mock.calls.map((c) => c[1]).sort()).toEqual([
      "parent-e-child-1",
      "parent-e-child-2",
    ]);
    expect(goals["p-1"]!.status).toBe("failed"); // child-1 (goal p-1) demoted by the parent
    expect(goals["p-2"]!.status).toBe("completed");
    const trace = result.trace as Array<{ taskId: string; status: string }>;
    expect(trace.find((t) => t.taskId === "parent-e-child-1")!.status).toBe(
      "failed",
    );
  }, 30_000);

  it("shadow: the same failing verdict is recorded but nothing is demoted", async () => {
    process.env.TASK_GATES_MODE = "shadow";
    const { goals } = await runFanOut("parent-s");
    expect(v84.reverify).toHaveBeenCalledTimes(2);
    expect(goals["p-1"]!.status).toBe("completed");
    expect(goals["p-2"]!.status).toBe("completed");
  }, 30_000);
});

describe("swarm parent books its planner + reflector spend (cost_ledger)", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  function parallelGraph(): GoalGraph {
    const g = new GoalGraph();
    g.addGoal({ id: "c-1", description: "item A" });
    g.addGoal({ id: "c-2", description: "item B" });
    return g;
  }

  async function runFanOut() {
    // Submissions fail fast so the poll loop ends at once (as in the
    // "does NOT demote a parallel plan" test above).
    mockSubmitTask.mockRejectedValue(new Error("no capacity"));
    return executeWithFakePolls({
      taskId: "cost-parent",
      runId: "run-cost",
      title: "fan-out",
      description: "process items A and B independently",
    });
  }

  it("sums planner + reflector usage into result.tokenUsage", async () => {
    mockPlan.mockResolvedValue({
      graph: parallelGraph(),
      usage: {
        promptTokens: 1000,
        completionTokens: 200,
        cacheReadTokens: 300,
        cacheCreationTokens: 20,
        actualModel: "m-plan",
        actualCostUsd: 0.1,
      },
    } as never);
    mockReflect.mockResolvedValue({
      result: { success: false, score: 0, learnings: [], summary: "x" },
      usage: {
        promptTokens: 500,
        completionTokens: 100,
        cacheReadTokens: 100,
        cacheCreationTokens: 50,
        actualModel: "m-reflect",
        actualCostUsd: 0.05,
      },
    } as never);

    const result = await runFanOut();
    const { actualCostUsd, ...rest } = result.tokenUsage!;
    expect(rest).toEqual({
      promptTokens: 1500,
      completionTokens: 300,
      cacheReadTokens: 400,
      cacheCreationTokens: 70,
      actualModel: "m-reflect",
    });
    expect(actualCostUsd).toBeCloseTo(0.15, 10);
  }, 15_000);

  it("reflection throws → the heuristic return still carries the planner usage alone", async () => {
    mockPlan.mockResolvedValue({
      graph: parallelGraph(),
      usage: {
        promptTokens: 1000,
        completionTokens: 200,
        cacheReadTokens: 300,
        actualModel: "m-plan",
        actualCostUsd: 0.1,
      },
    } as never);
    mockReflect.mockRejectedValue(new Error("reflector down"));

    const result = await runFanOut();
    expect(result.tokenUsage).toEqual({
      promptTokens: 1000,
      completionTokens: 200,
      cacheReadTokens: 300,
      actualModel: "m-plan",
      actualCostUsd: 0.1,
    });
  }, 15_000);

  it("no side defines actualCostUsd → it stays undefined, never 0", async () => {
    mockPlan.mockResolvedValue({
      graph: parallelGraph(),
      usage: { promptTokens: 10, completionTokens: 2 },
    } as never);
    mockReflect.mockResolvedValue({
      result: { success: false, score: 0, learnings: [], summary: "x" },
      usage: { promptTokens: 5, completionTokens: 1 },
    } as never);

    const result = await runFanOut();
    expect(result.tokenUsage).toBeDefined();
    expect(result.tokenUsage!.promptTokens).toBe(15);
    expect(result.tokenUsage!.completionTokens).toBe(3);
    expect(result.tokenUsage!.actualCostUsd).toBeUndefined();
  }, 15_000);

  it("empty plan → the 'no goals' return still carries the planner usage", async () => {
    mockPlan.mockResolvedValue({
      graph: new GoalGraph(),
      usage: { promptTokens: 40, completionTokens: 4, actualCostUsd: 0.004 },
    } as never);

    const result = await executeWithFakePolls({
      taskId: "cost-empty",
      runId: "run-empty",
      title: "trivial",
      description: "nothing to split",
    });
    expect(result.success).toBe(true);
    expect(mockSubmitTask).not.toHaveBeenCalled();
    expect(result.tokenUsage).toEqual({
      promptTokens: 40,
      completionTokens: 4,
      actualCostUsd: 0.004,
    });
  });
});

describe("a swarm run judged unsuccessful carries an error text", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockPlan.mockReset();
    mockReflect.mockReset();
    mockSubmitTask.mockReset();
  });

  const SENTENCE = "Swarm run judged unsuccessful";

  async function runFanOut() {
    const g = new GoalGraph();
    g.addGoal({ id: "e-1", description: "item A" });
    g.addGoal({ id: "e-2", description: "item B" });
    mockPlan.mockResolvedValue({
      graph: g,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    // Submissions fail fast: every child ends failed, none is left running.
    mockSubmitTask.mockRejectedValue(new Error("no capacity"));
    return executeWithFakePolls({
      taskId: "err-parent",
      runId: "run-err",
      title: "fan-out",
      description: "process items A and B independently",
    });
  }

  it("unsuccessful by the reflection result → the fixed sentence", async () => {
    mockReflect.mockResolvedValue({
      result: { success: false, score: 0, learnings: [], summary: "x" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);

    const result = await runFanOut();
    expect(result.success).toBe(false);
    expect(result.error).toBe(SENTENCE);
  }, 15_000);

  it("unsuccessful with a high score → the fixed sentence", async () => {
    mockReflect.mockResolvedValue({
      result: { success: false, score: 0.7, learnings: [], summary: "x" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);

    const result = await runFanOut();
    expect(result.success).toBe(false);
    expect(result.error).toBe(SENTENCE);
  }, 15_000);

  it("reflection throws and the fallback judges it unsuccessful → the fixed sentence", async () => {
    mockReflect.mockRejectedValue(new Error("reflector down"));

    const result = await runFanOut();
    expect(result.success).toBe(false);
    expect(result.error).toBe(SENTENCE);
  }, 15_000);

  it("successful → no error field", async () => {
    mockReflect.mockResolvedValue({
      result: { success: true, score: 1, learnings: [], summary: "x" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);

    const result = await runFanOut();
    expect(result.success).toBe(true);
    expect(result).not.toHaveProperty("error");
  }, 15_000);
});

describe("a swarm whose plan reply did not parse still reports that reply's usage", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockPlan.mockReset();
  });
  const input = {
    taskId: "task-zz-swarm",
    runId: "run-zz-swarm",
    title: "fan-out",
    description: "process items A and B independently",
  };

  it("planning throws with the reply's usage attached → the failure carries it as tokenUsage", async () => {
    const spend = {
      promptTokens: 515,
      completionTokens: 51,
      cacheReadTokens: 5,
      actualModel: "model-zz-swarm",
      actualCostUsd: 0.05,
    };
    mockPlan.mockRejectedValueOnce(
      Object.assign(new Error("LLM returned unparseable JSON"), {
        planningUsage: spend,
      }),
    );

    const result = await swarmRunner.execute(input);

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "Swarm planning failed: LLM returned unparseable JSON",
    );
    expect(result.tokenUsage).toEqual(spend);
  });

  it("planning throws before any reply → no tokenUsage", async () => {
    mockPlan.mockRejectedValueOnce(new Error("provider down"));
    const result = await swarmRunner.execute(input);
    expect(result.success).toBe(false);
    expect(result).not.toHaveProperty("tokenUsage");
  });
});

describe("a swarm that throws after planning still reports the parent's spend so far", () => {
  afterEach(() => {
    vi.clearAllMocks();
    mockPlan.mockReset();
    mockReflect.mockReset();
    mockSubmitTask.mockReset();
  });
  const input = {
    taskId: "task-zz-after",
    runId: "run-zz-after",
    title: "fan-out",
    description: "process items A and B independently",
  };
  const planSpend = {
    promptTokens: 1000,
    completionTokens: 200,
    cacheReadTokens: 300,
    actualModel: "model-zz-plan",
    actualCostUsd: 0.125,
  };

  function parallelGraph(): GoalGraph {
    const g = new GoalGraph();
    g.addGoal({ id: "c-1", description: "item A" });
    g.addGoal({ id: "c-2", description: "item B" });
    return g;
  }

  /** A failed submission whose FAILED mark throws: the throw leaves the goal-submission step. */
  function submissionThrows(g: GoalGraph): void {
    mockSubmitTask.mockRejectedValue(new Error("no capacity"));
    const updateStatus = g.updateStatus.bind(g);
    vi.spyOn(g, "updateStatus").mockImplementation((id, status) => {
      if (status === GoalStatus.FAILED) throw new Error("graph store down zz");
      return updateStatus(id, status);
    });
  }

  it("a throw while submitting goals after a paid plan → a failed result carrying the plan's spend", async () => {
    const g = parallelGraph();
    mockPlan.mockResolvedValueOnce({ graph: g, usage: planSpend } as never);
    submissionThrows(g);

    const result = await executeWithFakePolls(input);

    expect(mockReflect).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toBe("Swarm failed after planning: graph store down zz");
    expect(result.tokenUsage).toEqual(planSpend);
  }, 15_000);

  it("a throw after a paid reflection → plan + reflection", async () => {
    const g = parallelGraph();
    mockPlan.mockResolvedValueOnce({ graph: g, usage: planSpend } as never);
    mockReflect.mockResolvedValueOnce({
      result: { success: false, score: 0, learnings: [], summary: "x" },
      usage: {
        promptTokens: 500,
        completionTokens: 100,
        cacheCreationTokens: 50,
        actualModel: "model-zz-reflect",
        actualCostUsd: 0.25,
      },
    } as never);
    mockSubmitTask.mockRejectedValue(new Error("no capacity"));
    vi.spyOn(g, "toJSON").mockImplementation(() => {
      throw new Error("graph serialise zz");
    });

    const result = await executeWithFakePolls(input);

    expect(mockReflect).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    expect(result.error).toBe("Swarm failed after planning: graph serialise zz");
    expect(result.tokenUsage).toEqual({
      promptTokens: 1500,
      completionTokens: 300,
      cacheReadTokens: 300,
      cacheCreationTokens: 50,
      actualModel: "model-zz-reflect",
      actualCostUsd: 0.375,
    });
  }, 15_000);

  it("a throw after a plan that paid nothing → a failed result with no tokenUsage", async () => {
    const g = parallelGraph();
    mockPlan.mockResolvedValueOnce({
      graph: g,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    submissionThrows(g);

    const result = await executeWithFakePolls(input);

    expect(result.success).toBe(false);
    expect(result.error).toBe("Swarm failed after planning: graph store down zz");
    expect(result).not.toHaveProperty("tokenUsage");
  }, 15_000);

  it("a throw before planning (the depth read fails) → execute rejects with that same error, nothing planned", async () => {
    const readFailure = new Error("task store down zz");
    mockGetTask.mockImplementationOnce(() => {
      throw readFailure;
    });

    await expect(
      swarmRunner.execute({ ...input, parentTaskId: "task-zz-parent" }),
    ).rejects.toBe(readFailure);
    expect(mockPlan).not.toHaveBeenCalled();
  });
});

describe("queue 4s-1 (c): ungated swarm children are visible at completion", () => {
  afterEach(() => {
    vi.clearAllMocks();
    v84.reverify.mockReset();
    vi.restoreAllMocks();
  });

  const GATE = { criterion: "typecheck", check: "npx tsc --noEmit" };
  // Literal-sourced checks: gateSpecsFromGoal refuses both (abandonReason).
  const REFUSED = [
    { criterion: "doc ok", check: "echo 'verify via gdocs_read'" },
    { criterion: "done", check: "true" },
  ];

  async function runSwarm(
    parentId: string,
    gated: Array<boolean | "refused" | "mixed">,
    childOutput: (id: string) => string | null = (id) =>
      JSON.stringify({ text: `done ${id}` }),
    failSubmitFor: string[] = [],
  ) {
    const g = new GoalGraph();
    gated.forEach((withGate, i) =>
      g.addGoal({
        id: `g-${i + 1}`,
        description: `item ${i + 1}`,
        ...(withGate === true && { metadata: { gates: [GATE] } }),
        ...(withGate === "refused" && { metadata: { gates: REFUSED } }),
        ...(withGate === "mixed" && {
          metadata: { gates: [GATE, REFUSED[0]] },
        }),
      }),
    );
    mockPlan.mockResolvedValue({
      graph: g,
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(async (sub) => {
      if (failSubmitFor.includes(sub.title)) throw new Error("no capacity");
      return { taskId: `${parentId}-child-${++n}`, agentType: "fast" } as never;
    });
    mockGetTask.mockImplementation(
      (id: string) =>
        ({
          task_id: id,
          status: "completed",
          output: childOutput(id),
        }) as never,
    );
    v84.reverify.mockResolvedValue(null);
    mockReflect.mockResolvedValue({
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    const logSpy = vi.spyOn(console, "log");
    const result = await executeWithFakePolls({
      taskId: parentId,
      runId: `run-${parentId}`,
      title: "fan-out",
      description: "process items",
    });
    const completeLine = logSpy.mock.calls
      .map((c) => String(c[0]))
      .find((l) => l.startsWith(`[swarm] Task ${parentId}: complete`));
    const output = result.output as {
      content: string;
      text?: string;
      finalAnswer: string | null;
      score: number;
      ungatedChildren: string[];
      selfScoreVerified: boolean;
    };
    return { result, output, completeLine };
  }

  it("children without gate specs: footer on the operator-facing finalAnswer, names the goal ids, selfScoreVerified=false, log carries ungated=N", async () => {
    const { result, output, completeLine } = await runSwarm("parent-u", [
      false,
      true,
      false,
    ]);
    const footer =
      "[swarm] sin verificar: 2 de 3 hijos sin compuerta (g-1, g-3); autoevaluación no verificada";
    expect(output.finalAnswer).not.toBeNull();
    expect(output.finalAnswer!.endsWith(`\n\n${footer}`)).toBe(true);
    expect(extractDeliverableText(output)).toBe(output.finalAnswer);
    expect(output.content).toBe("ok"); // not duplicated on the meta-summary
    expect(isLedgerLine(footer)).toBe(true);
    expect(output.ungatedChildren).toEqual(["g-1", "g-3"]);
    expect(output.selfScoreVerified).toBe(false);
    expect(completeLine).toContain(", ungated=2");
    // Visibility only: the verdict fields are untouched.
    expect(result.success).toBe(true);
    expect(result.status).toBeUndefined();
    expect(result.concerns).toBeUndefined();
    expect(output.score).toBe(0.9);
    // S2: the structured trace carries the per-child flag.
    const trace = result.trace as Array<{ goalId: string; ungated: boolean }>;
    expect(trace.map((t) => [t.goalId, t.ungated])).toEqual([
      ["g-1", true],
      ["g-2", false],
      ["g-3", true],
    ]);
  }, 30_000);

  it("a child whose planner gates were ALL refused (abandonReason) counts as ungated (W1)", async () => {
    const { output } = await runSwarm("parent-r", [true, "refused"]);
    const submitted = mockSubmitTask.mock.calls.find(
      (c) => c[0].title === "[Swarm] item 2",
    )![0];
    // The refused specs are still passed to the child's ledger, unchanged.
    expect(submitted.gates).toHaveLength(2);
    expect(submitted.gates!.every((s) => s.abandonReason)).toBe(true);
    expect(output.finalAnswer).toContain(
      "[swarm] sin verificar: 1 de 2 hijos sin compuerta (g-2); autoevaluación no verificada",
    );
    expect(output.ungatedChildren).toEqual(["g-2"]);
    expect(output.selfScoreVerified).toBe(false);
  }, 30_000);

  it("one runnable + one refused spec counts as gated: no footer, selfScoreVerified=true (R2)", async () => {
    // Two goals: a single-goal plan is chain-demoted to one heavy child and
    // never reaches fan-out. g-2 is plainly gated, so g-1 decides the footer.
    const { output } = await runSwarm("parent-m", ["mixed", true]);
    const submitted = mockSubmitTask.mock.calls.find(
      (c) => c[0].title === "[Swarm] item 1",
    )![0];
    expect(submitted.gates!.map((s) => Boolean(s.abandonReason))).toEqual([
      false,
      true,
    ]);
    expect(output.ungatedChildren).toEqual([]);
    expect(output.finalAnswer).not.toContain("[swarm]");
    expect(output.content).toBe("ok");
    expect(output.selfScoreVerified).toBe(true);
  }, 30_000);

  it("n counts submitted children only: a child whose submit threw is excluded (W4)", async () => {
    const { output } = await runSwarm(
      "parent-f",
      [false, true, false],
      undefined,
      ["[Swarm] item 3"],
    );
    expect(output.finalAnswer).toContain(
      "[swarm] sin verificar: 1 de 2 hijos sin compuerta (g-1); autoevaluación no verificada",
    );
    expect(output.ungatedChildren).toEqual(["g-1"]);
  }, 30_000);

  it("ungated children that produced nothing: the footer still reaches the deliverable", async () => {
    const { output } = await runSwarm("parent-w", [false, false], () => null);
    const footer =
      "[swarm] sin verificar: 2 de 2 hijos sin compuerta (g-1, g-2); autoevaluación no verificada";
    expect(output.finalAnswer).toBeNull();
    expect(output.content).toBe(`ok\n\n${footer}`);
    expect(extractDeliverableText(output)).toBe(`ok\n\n${footer}`);
    expect(output.selfScoreVerified).toBe(false);
  }, 30_000);

  it("every child gated: no footer, ungatedChildren empty, selfScoreVerified=true", async () => {
    const { output, completeLine } = await runSwarm("parent-v", [true, true]);
    expect(output.content).toBe("ok");
    expect(output.finalAnswer).not.toContain("[swarm]");
    expect(output.ungatedChildren).toEqual([]);
    expect(output.selfScoreVerified).toBe(true);
    expect(completeLine).toContain(", ungated=0");
  }, 30_000);
});

// A durable store keeps only the placeholder, so a parent built from its
// children's STORED output can deliver it with no value its own check
// withholds: the parent's completion check adds the line, once.
describe("swarm parent built from stored child output: a placeholder comes with the line", () => {
  const P = PASSWORD_WITHHELD_PLACEHOLDER;
  const L = PASSWORD_WITHHELD_LINE;
  const lines = (s: string) => s.split(L).length - 1;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(async () => {
    // A knowledge-base write through upsertFile fires a fire-and-forget
    // import("./jarvis-index.js") that arms a 5 s index timer: settle pending
    // imports under real time, so no such timer lands in the next case's
    // simulated polls.
    await vi.dynamicImportSettled();
    closeDatabase();
    vi.clearAllMocks();
    v84.reverify.mockReset();
    vi.restoreAllMocks();
  });

  /** The parent's result as the dispatcher hands it to its completion check
   *  (the database opens after the run: the swarm's polls run in fake time). */
  const checked = (taskId: string, result: Awaited<ReturnType<typeof swarmRunner.execute>>) => {
    initDatabase(":memory:");
    return applyCompletionLedger({
      taskId,
      runId: `run-${taskId}`,
      agentType: "swarm",
      tags: [],
      taskDescription: "process items",
      result,
      taskStatus: "completed",
    });
  };

  async function fanOut(parentId: string, childText: (id: string) => string) {
    const g = new GoalGraph();
    g.addGoal({ id: "g-1", description: "item 1" });
    g.addGoal({ id: "g-2", description: "item 2" });
    mockPlan.mockResolvedValue({ graph: g, usage: { promptTokens: 0, completionTokens: 0 } } as never);
    let n = 0;
    mockSubmitTask.mockImplementation(
      async () => ({ taskId: `${parentId}-child-${++n}`, agentType: "fast" }) as never,
    );
    mockGetTask.mockImplementation(
      (id: string) =>
        ({ task_id: id, status: "completed", output: JSON.stringify({ text: childText(id) }) }) as never,
    );
    v84.reverify.mockResolvedValue(null);
    mockReflect.mockResolvedValue({
      result: { success: true, score: 0.9, learnings: [], summary: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    } as never);
    return executeWithFakePolls({
      taskId: parentId,
      runId: `run-${parentId}`,
      title: "fan-out",
      description: "process items",
    });
  }

  it("fan-out: a child's stored placeholder reaches the joined answer and the parent's check adds the line once", async () => {
    const result = await fanOut("parent-p", (id) =>
      id.endsWith("-1") ? `Buzón listo, clave: ${P}` : "Segundo buzón listo.",
    );
    const joined = extractDeliverableText(result.output)!;
    expect(joined).toContain(P);
    expect(lines(joined)).toBe(0);
    const out = await checked("parent-p", result);
    const delivered = extractDeliverableText(out.output)!;
    expect(delivered).toBe(`${joined}\n\n${L}`);
    expect(lines(delivered)).toBe(1);
  }, 30_000);

  it("fan-out: two children whose stored text each carries the line give the parent's answer the line once, at its end", async () => {
    const result = await fanOut("parent-w", (id) => `Buzón ${id} listo, clave: ${P}\n\n${L}`);
    const joined = extractDeliverableText(result.output)!;
    expect(joined.split(P).length - 1).toBe(2);
    expect(lines(joined)).toBe(0);
    const out = await checked("parent-w", result);
    const delivered = extractDeliverableText(out.output)!;
    expect(delivered).toBe(`${joined}\n\n${L}`);
    expect(lines(delivered)).toBe(1);
  }, 30_000);

  it("fan-out: one child with the line and one without give the line once, at the end", async () => {
    const result = await fanOut("parent-x", (id) =>
      id.endsWith("-1") ? `Buzón listo, clave: ${P}\n\n${L}` : "Segundo buzón listo.",
    );
    const joined = extractDeliverableText(result.output)!;
    expect(lines(joined)).toBe(0);
    const out = await checked("parent-x", result);
    const delivered = extractDeliverableText(out.output)!;
    expect(delivered).toBe(`${joined}\n\n${L}`);
    expect(lines(delivered)).toBe(1);
  }, 30_000);

  it("fan-out: a child whose text carries the line twice gives the parent's answer the line once, at the end", async () => {
    const result = await fanOut("parent-y", (id) =>
      id.endsWith("-1") ? `Buzón listo, clave: ${P}\n\n${L}\n\n${L}` : "Segundo buzón listo.",
    );
    const joined = extractDeliverableText(result.output)!;
    expect(lines(joined)).toBe(0);
    const out = await checked("parent-y", result);
    const delivered = extractDeliverableText(out.output)!;
    expect(delivered).toBe(`${joined}\n\n${L}`);
    expect(lines(delivered)).toBe(1);
  }, 30_000);

  it("fan-out: a child that quotes only the start of the line keeps its text byte for byte", async () => {
    const quoted = `Buzón listo.\n${PASSWORD_WITHHELD_PREFIX} el envío del informe.`;
    const result = await fanOut("parent-z", (id) => (id.endsWith("-1") ? quoted : "Segundo buzón listo."));
    const joined = extractDeliverableText(result.output)!;
    expect(joined.slice(0, joined.indexOf(SWARM_FOOTER_PREFIX))).toBe(
      `${quoted}\n\nSegundo buzón listo.\n\n`,
    );
  }, 30_000);

  it("fan-out with no placeholder: the parent's output passes its check unchanged", async () => {
    const result = await fanOut("parent-q", (id) => `Buzón ${id} listo.`);
    // The children's texts are joined byte for byte, up to the swarm footer.
    const joined = extractDeliverableText(result.output)!;
    expect(joined.slice(0, joined.indexOf(SWARM_FOOTER_PREFIX))).toBe(
      "Buzón parent-q-child-1 listo.\n\nBuzón parent-q-child-2 listo.\n\n",
    );
    const before = result.output as Record<string, unknown>;
    const out = await checked("parent-q", result);
    expect(out.output).toEqual({ ...before, numbers_audit: expect.anything() });
  }, 30_000);

  async function demoted(parentId: string, childOutput: Record<string, unknown>) {
    const g = new GoalGraph();
    g.addGoal({ id: "g-1", description: "step 1" });
    g.addGoal({ id: "g-2", description: "step 2", dependsOn: ["g-1"] });
    mockPlan.mockResolvedValue({ graph: g, usage: { promptTokens: 0, completionTokens: 0 } } as never);
    mockSubmitTask.mockResolvedValue({ taskId: `${parentId}-heavy`, agentType: "heavy" } as never);
    mockGetTask.mockReturnValue({
      task_id: `${parentId}-heavy`,
      status: "completed",
      output: JSON.stringify(childOutput),
    } as never);
    return executeWithFakePolls({
      taskId: parentId,
      runId: `run-${parentId}`,
      title: "chain",
      description: "do a sequential analysis",
    });
  }

  it("demoted chain: the mirrored stored output's placeholder gets the line once at the parent", async () => {
    const result = await demoted("parent-d", {
      content: "resumen",
      finalAnswer: `Paso 2 listo, clave: ${P}`,
    });
    expect((result.output as { finalAnswer: string }).finalAnswer).toBe(`Paso 2 listo, clave: ${P}`);
    const out = await checked("parent-d", result);
    expect(out.output).toEqual({
      content: "resumen",
      finalAnswer: `Paso 2 listo, clave: ${P}\n\n${L}`,
      numbers_audit: expect.anything(),
    });
  }, 30_000);

  it("demoted chain: a mirrored output that already carries the line keeps it once", async () => {
    const result = await demoted("parent-f", {
      content: "resumen",
      finalAnswer: `Paso 2 listo, clave: ${P}\n\n${L}`,
    });
    const out = await checked("parent-f", result);
    expect(out.output).toEqual({
      content: "resumen",
      finalAnswer: `Paso 2 listo, clave: ${P}\n\n${L}`,
      numbers_audit: expect.anything(),
    });
  }, 30_000);

  it("demoted chain with no placeholder: unchanged", async () => {
    const result = await demoted("parent-e", { content: "resumen", finalAnswer: "Paso 2 listo." });
    const out = await checked("parent-e", result);
    expect(out.output).toEqual({
      content: "resumen",
      finalAnswer: "Paso 2 listo.",
      numbers_audit: expect.anything(),
    });
  }, 30_000);
});
