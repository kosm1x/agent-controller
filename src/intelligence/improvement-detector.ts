/**
 * Improvement Detector — v6.0 S5.
 *
 * Reads recurring failed tasks, the service journal (guard, tool-skip and
 * failed-tool lines), tasks that missed their required tools, failed write
 * read-backs, and the titles of recent tasks (to leave out a read-back tool
 * when a task of the last 7 days has the title the routine would give its
 * candidate); returns candidates ranked by frequency × severity. Each call
 * records one `improvement.scanned` trace event of counts.
 *
 * Called by the autonomous improvement ritual.
 */

import { getDatabase } from "../db/index.js";
import { execFile } from "child_process";
import { promisify } from "util";
import { buildChildEnv } from "../mcp/env-deny.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { hasReadback } from "../lib/v8-4/readback.js";
import { toolRegistry } from "../tools/registry.js";

// Async on purpose (2026-10-26): execFileSync blocked the event loop for the
// child's whole run, so a slow `journalctl` read during the autonomous
// improvement ritual froze every other task and could cross the 5 s
// MCEventLoopBlock alert. Promisified children keep stdin open; the site
// closes it right after spawn so a child that reads stdin fails fast instead
// of hanging to the timeout.
const execFileAsync = promisify(execFile);

// `+status` keeps the planner on idx_tasks_created_at instead of walking every
// failed row via idx_tasks_status_started (rationale: CANARY_DELIVERY_MISS_SQL).
export const RECURRING_FAILURES_SQL = `SELECT error, COUNT(*) as cnt FROM tasks
         WHERE +status = 'failed'
           AND error IS NOT NULL
           AND error != 'Service shutdown'
           AND created_at > datetime('now', ? || ' hours')
         GROUP BY error
         HAVING cnt >= 2
         ORDER BY cnt DESC
         LIMIT 5`;

/** Window of the read-back kind; the other inputs use the caller's hours. */
const READBACK_WINDOW_HOURS = 72;

// A read-back gate is a `manual` row whose check_cmd is `readback:` followed
// by JSON naming the tool; json_valid keeps one malformed row from failing
// the whole query.
export const READBACK_FAILURES_SQL = `SELECT json_extract(substr(check_cmd, 10), '$.tool') AS tool,
                COUNT(*) AS cnt FROM task_gates
         WHERE check_kind = 'manual'
           AND check_cmd LIKE 'readback:%'
           AND json_valid(substr(check_cmd, 10))
           AND state = 'failed'
           AND created_at > datetime('now', ? || ' hours')
         GROUP BY 1
         HAVING cnt >= 2
         ORDER BY cnt DESC
         LIMIT 5`;

// The autonomous improvement routine titles its task with this prefix and
// the first ROUTINE_TITLE_ACTION_CHARS characters of the top candidate's
// suggested action. That file imports this one, so the two values are
// repeated here; a test holds them against its title line.
export const ROUTINE_TITLE_PREFIX = "🤖 Auto-improvement: ";
export const ROUTINE_TITLE_ACTION_CHARS = 50;

/** A task of the last 7 days with exactly this title. */
export const RECENTLY_TRIED_SQL = `SELECT 1 FROM tasks
         WHERE created_at > datetime('now', '-7 days')
           AND title = ?
         LIMIT 1`;

export interface ImprovementCandidate {
  type: "scope-miss" | "guard-trigger" | "tool-failure" | "task-failure";
  description: string;
  frequency: number;
  severity: "high" | "medium" | "low";
  suggestedAction: string;
}

/** Appends the guard, tool-skip and failed-tool candidates found in the journal text to `candidates`, in place. */
function addJournalCandidates(
  logs: string,
  hoursBack: number,
  candidates: ImprovementCandidate[],
): void {
  const guardLines = logs
    .split("\n")
    .filter((l) =>
      /hallucination.*detected|Failed-write hallucination|Guard input/i.test(
        l,
      ),
    );

  if (guardLines.length >= 3) {
    candidates.push({
      type: "guard-trigger",
      description: `Hallucination guard fired ${guardLines.length} times in ${hoursBack}h`,
      frequency: guardLines.length,
      severity: guardLines.length >= 10 ? "high" : "medium",
      suggestedAction:
        "Check tool descriptions and scope patterns for ambiguity causing narration instead of tool calls",
    });
  }

  // 3. Tool-skip nudges (LLM responds with text instead of calling tools)
  const nudgeLines = logs
    .split("\n")
    .filter((l) => /tool skip detected|Post-nudge tool skip/i.test(l));

  if (nudgeLines.length >= 3) {
    candidates.push({
      type: "scope-miss",
      description: `Tool-skip nudge fired ${nudgeLines.length} times — LLM not calling expected tools`,
      frequency: nudgeLines.length,
      severity: nudgeLines.length >= 10 ? "high" : "medium",
      suggestedAction:
        "Review scope patterns — tools may not be in scope for the messages that need them",
    });
  }

  // 4. Failed tool calls (tool called but returned error)
  const failedToolLines = logs
    .split("\n")
    .filter((l) => /Failed tool calls \(excluded/i.test(l));

  if (failedToolLines.length >= 3) {
    // Extract tool names
    const toolCounts = new Map<string, number>();
    for (const line of failedToolLines) {
      const match = line.match(/\[([^\]]+)\]/g);
      if (match && match.length >= 2) {
        const tools = match[match.length - 1].slice(1, -1);
        for (const t of tools.split(", ")) {
          // Only a name the registry holds is kept; the line is free text.
          if (!toolRegistry.has(t)) continue;
          toolCounts.set(t, (toolCounts.get(t) ?? 0) + 1);
        }
      }
    }

    for (const [tool, count] of toolCounts) {
      if (count >= 2) {
        candidates.push({
          type: "tool-failure",
          description: `Tool "${tool}" failed ${count} times`,
          frequency: count,
          severity: count >= 5 ? "high" : "medium",
          suggestedAction: `Check ${tool} handler for bugs or missing validation`,
        });
      }
    }
  }
}

/**
 * Scan recent data for improvement candidates.
 * Returns candidates ranked by frequency × severity.
 */
export async function detectImprovements(
  hoursBack: number = 24,
): Promise<ImprovementCandidate[]> {
  const candidates: ImprovementCandidate[] = [];
  let suppressed = 0;
  let unverified = 0;
  const db = getDatabase();

  // 1. Recurring task failures (same error pattern). The stored error is
  // free text from the run, so the candidate carries only its count.
  try {
    const failures = db
      .prepare(RECURRING_FAILURES_SQL)
      .all(`-${hoursBack}`) as Array<{ cnt: number }>;

    for (const f of failures) {
      candidates.push({
        type: "task-failure",
        description: `Recurring task failure: ${f.cnt} failed tasks with one identical error in ${hoursBack}h`,
        frequency: f.cnt,
        severity: f.cnt >= 5 ? "high" : f.cnt >= 3 ? "medium" : "low",
        suggestedAction: "Investigate the recurring task failure",
      });
    }
  } catch {
    /* non-fatal */
  }

  // 2. Hallucination guard triggers
  try {
    const p = execFileAsync(
      "journalctl",
      [
        "-u",
        "mission-control",
        "--since",
        `${hoursBack} hours ago`,
        "--no-pager",
      ],
      { encoding: "utf-8", timeout: 10_000, env: buildChildEnv() },
    );
    p.child.stdin?.end();
    const logs = (await p).stdout;
    addJournalCandidates(logs, hoursBack, candidates);
  } catch {
    /* journalctl may not be available */
  }

  // 5. Required tools not called (task completed but mandatory tools missed)
  try {
    const missed = db
      .prepare(
        // The dispatcher may append ` — runner: <reason>` (free text) —
        // group on the tool list before it.
        `SELECT CASE WHEN instr(error, ' — runner:') > 0
                  THEN substr(error, 1, instr(error, ' — runner:') - 1)
                  ELSE error END AS error,
                COUNT(*) as cnt FROM tasks
         WHERE error LIKE 'Required tools not called:%'
           AND created_at > datetime('now', ? || ' hours')
         GROUP BY 1
         HAVING cnt >= 2
         ORDER BY cnt DESC
         LIMIT 3`,
      )
      .all(`-${hoursBack}`) as Array<{ error: string; cnt: number }>;

    for (const m of missed) {
      candidates.push({
        type: "scope-miss",
        description: m.error.slice(0, 200),
        frequency: m.cnt,
        severity: "medium",
        suggestedAction:
          "Check tool descriptions — LLM may not understand when to call required tools",
      });
    }
  } catch {
    /* non-fatal */
  }

  // 6. Failed write read-backs per tool. The name comes from a stored row and
  // is kept only when a read-back verifier is registered for it. A tool is
  // left out when a task of the last 7 days has the title the routine would
  // give its candidate.
  try {
    const readbacks = db
      .prepare(READBACK_FAILURES_SQL)
      .all(`-${READBACK_WINDOW_HOURS}`) as Array<{
      tool: unknown;
      cnt: number;
    }>;

    for (const r of readbacks) {
      if (typeof r.tool !== "string" || !hasReadback(r.tool)) {
        unverified++;
        continue;
      }
      const suggestedAction = `Check the ${r.tool} write handler and its read-back verifier`;
      const title =
        ROUTINE_TITLE_PREFIX +
        suggestedAction.slice(0, ROUTINE_TITLE_ACTION_CHARS);
      if (db.prepare(RECENTLY_TRIED_SQL).get(title) !== undefined) {
        suppressed++;
        continue;
      }
      candidates.push({
        type: "tool-failure",
        description: `Read-back failed for ${r.tool}: ${r.cnt} times in ${READBACK_WINDOW_HOURS}h`,
        frequency: r.cnt,
        severity: r.cnt >= 5 ? "high" : r.cnt >= 3 ? "medium" : "low",
        suggestedAction,
      });
    }
  } catch {
    // best-effort: a failed read-back or title query stops the read-back kind; candidates already added stay
  }

  // Rank by severity weight × frequency
  const severityWeight = { high: 3, medium: 2, low: 1 };
  const ranked = candidates
    .sort(
      (a, b) =>
        b.frequency * severityWeight[b.severity] -
        a.frequency * severityWeight[a.severity],
    )
    .slice(0, 5);

  // Written also when nothing was found; the writer catches its own errors.
  emitTraceEvent({
    taskId: "improvement-detector",
    name: "improvement.scanned",
    attrs: {
      hours: hoursBack,
      signal_hours: READBACK_WINDOW_HOURS,
      found: candidates.length,
      handed: ranked.length,
      suppressed,
      unverified,
    },
  });
  return ranked;
}

/**
 * Format improvement candidates as text for the LLM prompt.
 */
export function formatCandidates(candidates: ImprovementCandidate[]): string {
  if (candidates.length === 0) return "No improvement candidates detected.";

  const lines = [`## Improvement Candidates (${candidates.length})`];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    lines.push(
      `\n${i + 1}. **[${c.severity.toUpperCase()}]** ${c.type}: ${c.description}`,
      `   Frequency: ${c.frequency}x | Action: ${c.suggestedAction}`,
    );
  }
  return lines.join("\n");
}
