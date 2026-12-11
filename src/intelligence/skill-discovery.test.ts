/**
 * Skill discovery tests.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../db/task-outcomes.js", () => ({
  queryOutcomes: vi.fn().mockReturnValue([]),
}));

vi.mock("../db/skills.js", () => ({
  listSkills: vi.fn().mockReturnValue([]),
}));

vi.mock("../memory/index.js", () => ({
  getMemoryService: () => ({
    backend: "sqlite",
    retain: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: vi.fn().mockResolvedValue({
    taskId: "auto-skill-test",
    agentType: "fast",
    classification: {},
  }),
}));

// The router is a stand-in: only its routine watch is observed.
const router = vi.hoisted(() => ({ watchRitualTask: vi.fn() }));
const routerState = vi.hoisted(() => ({ present: true }));
vi.mock("../messaging/index.js", () => ({
  getRouter: () => (routerState.present ? router : null),
}));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { queryOutcomes, type OutcomeRow } from "../db/task-outcomes.js";
import { listSkills, type SkillRow } from "../db/skills.js";
import { submitTask } from "../dispatch/dispatcher.js";
import {
  detectRecurringPatterns,
  resetDiscoveryRateLimit,
} from "./skill-discovery.js";

describe("skill-discovery", () => {
  let kbDir: string;
  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    rmSync(kbDir, { recursive: true, force: true });
    delete process.env.JARVIS_KB_MIRROR_DIR;
  });
  beforeEach(() => {
    vi.clearAllMocks();
    // restoreAllMocks drops the resolved value; the watch needs the task id.
    vi.mocked(submitTask).mockResolvedValue({
      taskId: "auto-skill-test",
      agentType: "fast",
      classification: {},
    } as Awaited<ReturnType<typeof submitTask>>);
    resetDiscoveryRateLimit();
    routerState.present = true;
    // A real in-memory database for the look-up of earlier proposal tasks.
    kbDir = mkdtempSync(join(tmpdir(), "mc-skill-discovery-test-"));
    process.env.JARVIS_KB_MIRROR_DIR = kbDir;
    initDatabase(":memory:");
  });

  it("should not propose when fewer than 3 outcomes", async () => {
    vi.mocked(queryOutcomes).mockReturnValue([
      {
        id: 1,
        task_id: "t1",
        classified_as: "fast",
        ran_on: "fast",
        tools_used: '["jarvis_file_read","jarvis_file_write"]',
        duration_ms: 2000,
        success: 1,
        feedback_signal: "none",
        tags: "[]",
        model_tier: null,
        concern_reason: null,
        concern_detail: null,
        created_at: "2026-03-16",
      },
    ]);

    await detectRecurringPatterns();
    // No error, no proposal (insufficient data)
    expect(submitTask).not.toHaveBeenCalled();
  });

  it("should detect recurring pattern with 3+ occurrences", async () => {
    const outcome: OutcomeRow = {
      id: 1,
      task_id: "t1",
      classified_as: "fast",
      ran_on: "fast",
      tools_used: '["project_list","jarvis_file_read"]',
      duration_ms: 2000,
      success: 1,
      feedback_signal: "none",
      tags: '["messaging"]',
      model_tier: null,
      concern_reason: null,
      concern_detail: null,
      created_at: "2026-03-16",
    };

    vi.mocked(queryOutcomes).mockReturnValue([
      { ...outcome, id: 1, task_id: "t1" },
      { ...outcome, id: 2, task_id: "t2" },
      { ...outcome, id: 3, task_id: "t3" },
    ]);

    vi.mocked(listSkills).mockReturnValue([]);

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await detectRecurringPatterns();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("[skill-discovery] Proposing skill"),
    );
    consoleSpy.mockRestore();

    // The Auto-skill task MUST go to the fast HOST runner — skill_list reads
    // the host mc.db and is NOT registered in the nanoclaw sandbox, so "auto"
    // (which the coding-signal "git" in the pattern would route to nanoclaw)
    // cannot read the saved skills. Regression guard for
    // feedback_skill_discovery_host_tool_misroute.
    // Operator ruling 2026-12-09 (S1): the task saves nothing (no skill_save);
    // it is delivered as the routine "skill-proposal".
    expect(submitTask).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringContaining("Auto-skill:"),
        agentType: "fast",
        tools: ["skill_list", "skill_load"],
        tags: ["internal", "skill-suggestion"],
        ritualId: "skill-proposal",
        interactive: false, // W-E: background — explicit, not defaulted
      }),
    );
    expect(router.watchRitualTask).toHaveBeenCalledTimes(1);
    expect(router.watchRitualTask).toHaveBeenCalledWith("auto-skill-test", "skill-proposal");

    // Step 1 says what the list can and cannot show, and names skill_load once.
    const description = vi.mocked(submitTask).mock.calls[0][0].description;
    expect(description.split("\n").filter((l) => l.startsWith("1. "))).toEqual([
      "1. Use skill_list to check whether a skill with the same purpose already exists. Its rows show each skill's name and description, not its tools; its query parameter lists only the skills whose name, description or trigger contains the text you give. To see the tools of a skill that looks similar, use skill_load with its name. (No saved procedure, active or switched off, lists exactly these tools: that was checked before this task was created.)",
    ]);
    expect(description.split("skill_load").length - 1).toBe(1);
    expect(description.split("skill_list").length - 1).toBe(1);

    // The whole Instructions block, exactly.
    expect(description.slice(description.indexOf("Instructions:"))).toBe(`Instructions:
1. Use skill_list to check whether a skill with the same purpose already exists. Its rows show each skill's name and description, not its tools; its query parameter lists only the skills whose name, description or trigger contains the text you give. To see the tools of a skill that looks similar, use skill_load with its name. (No saved procedure, active or switched off, lists exactly these tools: that was checked before this task was created.)
2. If no similar skill exists, write the proposal as your final answer. It is sent to the operator as one message; keep it under 250 words:
   - name: a short snake_case name for this workflow
   - in one or two lines, what the skill does and the request it would be used for
   - steps: the ordered steps, one line each
   - tools: ["jarvis_file_read","project_list"]
   - a last line telling the operator that to save it, they tell Jarvis to save the skill with this exact name
3. If a similar skill already exists, write one line as your final answer: the name of that skill and that no new skill is proposed.

Be conservative — only propose genuinely reusable workflows.`);
    expect(description).not.toContain("skill_save");
  });

  it("with no router, the proposal logs one fixed line and nothing throws", async () => {
    threeOutcomes();
    vi.mocked(listSkills).mockReturnValue([]);
    routerState.present = false;
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await expect(detectRecurringPatterns()).resolves.toBeUndefined();
    expect(submitTask).toHaveBeenCalledTimes(1);
    expect(
      consoleSpy.mock.calls.filter(
        (c) => c[0] === "[skill-discovery] no router: proposal task not delivered",
      ),
    ).toHaveLength(1);
    expect(router.watchRitualTask).not.toHaveBeenCalled();
  });

  /** Three successful outcomes with the same two tools. */
  function threeOutcomes(): void {
    const outcome: OutcomeRow = {
      id: 1,
      task_id: "t1",
      classified_as: "fast",
      ran_on: "fast",
      tools_used: '["project_list","jarvis_file_read"]',
      duration_ms: 2000,
      success: 1,
      feedback_signal: "none",
      tags: "[]",
      model_tier: null,
      concern_reason: null,
      concern_detail: null,
      created_at: "2026-03-16",
    };
    vi.mocked(queryOutcomes).mockReturnValue([
      { ...outcome, id: 1 },
      { ...outcome, id: 2 },
      { ...outcome, id: 3 },
    ]);
  }

  // Operator ruling 2026-12-05 (B): a skill the nightly review switched off
  // still blocks a new proposal of its tool set.
  it("a switched-off skill with the same tools blocks the proposal", async () => {
    threeOutcomes();
    const off: SkillRow = {
      id: 1,
      skill_id: "off",
      name: "review",
      description: "test",
      trigger_text: "test",
      steps: "[]",
      tools: '["project_list","jarvis_file_read"]',
      use_count: 5,
      success_count: 0,
      source: "manual",
      active: 0,
      created_at: "",
      updated_at: "",
    };
    vi.mocked(listSkills).mockImplementation((filter?: { active?: boolean }) =>
      filter?.active === undefined ? [off] : filter.active ? [] : [off],
    );
    await detectRecurringPatterns();
    expect(submitTask).not.toHaveBeenCalled();
    expect(router.watchRitualTask).not.toHaveBeenCalled();
  });

  // Operator ruling 2026-12-09 (S1): a tool set proposed in the last 14 days
  // is not proposed again (the earlier proposal tasks are looked up).
  for (const [days, proposed] of [
    [13, false],
    [15, true],
  ] as const) {
    it(`a proposal of the same tool set ${days} days ago ${proposed ? "does not block" : "blocks"} a new one`, async () => {
      threeOutcomes();
      vi.mocked(listSkills).mockReturnValue([]);
      getDatabase()
        .prepare(
          "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, 'completed', datetime('now', ?))",
        )
        .run(
          "earlier",
          "Auto-skill: jarvis file read + project list",
          "A recurring tool pattern was detected (3x in 14 days).\nTools: jarvis_file_read, project_list\nRelated tasks: N/A\n",
          `-${days} days`,
        );
      vi.spyOn(console, "log").mockImplementation(() => {});
      await detectRecurringPatterns();
      expect(vi.mocked(submitTask).mock.calls.length).toBe(proposed ? 1 : 0);
    });
  }

  it("an earlier proposal of another tool set under the same name does not block", async () => {
    threeOutcomes();
    vi.mocked(listSkills).mockReturnValue([]);
    getDatabase()
      .prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, 'completed', datetime('now', '-1 days'))",
      )
      .run(
        "earlier",
        "Auto-skill: jarvis file read + project list",
        "A recurring tool pattern was detected (3x in 14 days).\nTools: jarvis_file_read, project_list, web_search\nRelated tasks: N/A\n",
      );
    vi.spyOn(console, "log").mockImplementation(() => {});
    await detectRecurringPatterns();
    expect(submitTask).toHaveBeenCalledTimes(1);
  });

  it("should not propose if skill already exists with same tools", async () => {
    const outcome: OutcomeRow = {
      id: 1,
      task_id: "t1",
      classified_as: "fast",
      ran_on: "fast",
      tools_used: '["project_list","jarvis_file_read"]',
      duration_ms: 2000,
      success: 1,
      feedback_signal: "none",
      tags: "[]",
      model_tier: null,
      concern_reason: null,
      concern_detail: null,
      created_at: "2026-03-16",
    };

    vi.mocked(queryOutcomes).mockReturnValue([
      { ...outcome, id: 1 },
      { ...outcome, id: 2 },
      { ...outcome, id: 3 },
    ]);

    vi.mocked(listSkills).mockReturnValue([
      {
        id: 1,
        skill_id: "existing",
        name: "review",
        description: "test",
        trigger_text: "test",
        steps: "[]",
        tools: '["project_list","jarvis_file_read"]',
        use_count: 5,
        success_count: 4,
        source: "manual",
        active: 1,
        created_at: "",
        updated_at: "",
      },
    ]);

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await detectRecurringPatterns();

    // Should NOT propose — existing skill covers the same tools
    const proposalCalls = consoleSpy.mock.calls.filter((c) =>
      String(c[0]).includes("Proposing"),
    );
    expect(proposalCalls).toHaveLength(0);
    consoleSpy.mockRestore();
  });

  it("should respect 24h rate limit", async () => {
    const outcome: OutcomeRow = {
      id: 1,
      task_id: "t1",
      classified_as: "fast",
      ran_on: "fast",
      tools_used: '["project_list","jarvis_file_read"]',
      duration_ms: 2000,
      success: 1,
      feedback_signal: "none",
      tags: "[]",
      model_tier: null,
      concern_reason: null,
      concern_detail: null,
      created_at: "2026-03-16",
    };

    vi.mocked(queryOutcomes).mockReturnValue([
      { ...outcome, id: 1 },
      { ...outcome, id: 2 },
      { ...outcome, id: 3 },
    ]);
    vi.mocked(listSkills).mockReturnValue([]);

    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    // First call proposes
    await detectRecurringPatterns();
    const firstCalls = consoleSpy.mock.calls.filter((c) =>
      String(c[0]).includes("Proposing"),
    );
    expect(firstCalls).toHaveLength(1);

    // Second call within 24h — rate limited
    await detectRecurringPatterns();
    const secondCalls = consoleSpy.mock.calls.filter((c) =>
      String(c[0]).includes("Proposing"),
    );
    expect(secondCalls).toHaveLength(1); // Still just the first one

    consoleSpy.mockRestore();
  });
});
