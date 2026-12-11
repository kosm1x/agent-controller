/**
 * Skill discovery — detects recurring tool patterns in task outcomes
 * and proposes new skills when a sequence appears 3+ times.
 *
 * Rate-limited: at most one proposal per 24 hours while the process runs (a
 * restart resets it), and a tool set proposed in the last 14 days is not
 * proposed again.
 * A proposal is logged, stored in memory, and written by a background task
 * whose answer is sent to the operator as a message. Nothing is saved here
 * (operator ruling 2026-12-09): the operator saves a skill by naming it in chat.
 */

import { getDatabase } from "../db/index.js";
import { queryOutcomes } from "../db/task-outcomes.js";
import { listSkills } from "../db/skills.js";
import { getMemoryService } from "../memory/index.js";

const MIN_OCCURRENCES = 3;
const MIN_TOOLS_IN_SEQUENCE = 2;
const RATE_LIMIT_MS = 86_400_000; // 24 hours
/** A tool set proposed within this many days is not proposed again. */
const DEDUPE_DAYS = 14;
/** The routine id the proposal task is delivered under. */
const PROPOSAL_RITUAL_ID = "skill-proposal";

let lastProposalTime = 0;

/**
 * Detect recurring tool patterns in recent outcomes.
 * If a new pattern is found, propose it as a skill.
 */
export async function detectRecurringPatterns(): Promise<void> {
  // Rate limit
  if (Date.now() - lastProposalTime < RATE_LIMIT_MS) return;

  try {
    const outcomes = queryOutcomes({ days: 14, limit: 100, success: true });
    if (outcomes.length < MIN_OCCURRENCES) return;

    // Extract tool sequences and count occurrences
    const sequenceCounts = new Map<
      string,
      { count: number; titles: string[] }
    >();

    for (const o of outcomes) {
      try {
        const tools = JSON.parse(o.tools_used) as string[];
        if (tools.length < MIN_TOOLS_IN_SEQUENCE) continue;

        // Normalize: sort tool names to treat A→B same as B→A
        const key = [...tools].sort().join("|");
        const existing = sequenceCounts.get(key) ?? { count: 0, titles: [] };
        existing.count++;
        // Extract title from tags or task_id for naming
        try {
          const tags = JSON.parse(o.tags) as string[];
          const title = tags.find(
            (t) => !["messaging", "telegram", "whatsapp"].includes(t),
          );
          if (title && !existing.titles.includes(title)) {
            existing.titles.push(title);
          }
        } catch {
          // no tags
        }
        sequenceCounts.set(key, existing);
      } catch {
        continue;
      }
    }

    // Find sequences meeting threshold. Switched-off skills count too: one
    // stays off for automatic routines (operator ruling 2026-12-05).
    const existingSkills = listSkills();
    const existingToolSets = new Set(
      existingSkills.map((s) => {
        try {
          return (JSON.parse(s.tools) as string[]).sort().join("|");
        } catch {
          return "";
        }
      }),
    );

    for (const [key, data] of sequenceCounts) {
      if (data.count < MIN_OCCURRENCES) continue;
      if (existingToolSets.has(key)) continue; // Already a skill

      const tools = key.split("|");
      const name = generateSkillName(tools);
      if (proposedRecently(name, tools)) continue;

      await proposeSkill(name, tools, data.count, data.titles);
      lastProposalTime = Date.now();
      return; // One proposal per invocation
    }
  } catch {
    // Non-fatal
  }
}

/** Generate a human-readable name from tool names. */
function generateSkillName(tools: string[]): string {
  const simplified = tools.map((t) => t.replace(/_/g, " ")).slice(0, 3);
  return simplified.join(" + ");
}

/**
 * Whether a proposal task for this tool set was created in the last
 * DEDUPE_DAYS days (same title and the same `Tools:` line).
 */
function proposedRecently(name: string, tools: string[]): boolean {
  const rows = getDatabase()
    .prepare(
      `SELECT description FROM tasks WHERE title = ? AND created_at >= datetime('now', '-${DEDUPE_DAYS} days')`,
    )
    .all(`Auto-skill: ${name}`) as Array<{ description: string | null }>;
  const toolsLine = `Tools: ${tools.join(", ")}`;
  return rows.some((r) => (r.description ?? "").split("\n").includes(toolsLine));
}

/**
 * Propose a skill — log it, store it in memory, and submit a task that writes
 * the proposal; its answer is sent to the operator.
 */
async function proposeSkill(
  name: string,
  tools: string[],
  occurrences: number,
  titles: string[],
): Promise<void> {
  console.log(
    `[skill-discovery] Proposing skill "${name}" (${occurrences} occurrences, tools: ${tools.join(", ")})`,
  );

  try {
    const memory = getMemoryService();
    await memory.retain(
      `Skill proposal: "${name}". Tools: ${tools.join(", ")}. ` +
        `Detected ${occurrences} times in last 14 days. ` +
        `Shown to the operator as a candidate skill; this routine does not save it.`,
      {
        bank: "mc-operational",
        tags: ["skill-proposal"],
        async: true,
      },
    );
  } catch {
    // Best-effort
  }

  // Submit a task that writes the proposal, delivered as a routine
  try {
    const { submitTask } = await import("../dispatch/dispatcher.js");
    const { taskId } = await submitTask({
      title: `Auto-skill: ${name}`,
      interactive: false, // background (W-E): no operator to confirm
      description: `A recurring tool pattern was detected (${occurrences}x in 14 days).
Tools: ${tools.join(", ")}
Related tasks: ${titles.join(", ") || "N/A"}

Instructions:
1. Use skill_list to check whether a skill with the same purpose already exists. Its rows show each skill's name and description, not its tools; its query parameter lists only the skills whose name, description or trigger contains the text you give. To see the tools of a skill that looks similar, use skill_load with its name. (No saved procedure, active or switched off, lists exactly these tools: that was checked before this task was created.)
2. If no similar skill exists, write the proposal as your final answer. It is sent to the operator as one message; keep it under 250 words:
   - name: a short snake_case name for this workflow
   - in one or two lines, what the skill does and the request it would be used for
   - steps: the ordered steps, one line each
   - tools: ${JSON.stringify(tools)}
   - a last line telling the operator that to save it, they tell Jarvis to save the skill with this exact name
3. If a similar skill already exists, write one line as your final answer: the name of that skill and that no new skill is proposed.

Be conservative — only propose genuinely reusable workflows.`,
      // MUST be "fast" (a HOST runner), NOT "auto". The task reads the host
      // mc.db (skill_list/skill_load → getDatabase()), but its DESCRIPTION
      // names the detected coding tool-pattern (e.g. "file edit + git commit +
      // git push"), so "auto" lets the classifier match \bgit\b and route it to
      // the mission-control-only nanoclaw SANDBOX — where skill_list isn't
      // registered and mc.db is a throwaway /tmp copy (0 skills saved
      // 2026-06-28..07-06, all runs failed/no-op, when this task still saved).
      // Explicit "fast" pins it to the in-process host runner. See
      // feedback_skill_discovery_host_tool_misroute.
      agentType: "fast",
      tools: ["skill_list", "skill_load"],
      tags: ["internal", "skill-suggestion"],
      ritualId: PROPOSAL_RITUAL_ID,
    });
    const { getRouter } = await import("../messaging/index.js");
    const router = getRouter();
    if (!router) console.log("[skill-discovery] no router: proposal task not delivered");
    router?.watchRitualTask(taskId, PROPOSAL_RITUAL_ID);
  } catch {
    // Best-effort — skill proposal still logged to Hindsight above
  }
}

/** Reset rate limit (for testing). */
export function resetDiscoveryRateLimit(): void {
  lastProposalTime = 0;
}
