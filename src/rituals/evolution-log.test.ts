import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";

// createEvolutionLogEntry() reads conversations + tasks via getDatabase():
// the real schema in memory (never the live mc.db), so its queries run
// against the real columns and constraints.
import { initDatabase, closeDatabase } from "../db/index.js";
import { createEvolutionLogEntry } from "./evolution-log.js";
import { RITUALS_TIMEZONE } from "./config.js";

let db: Database.Database;
beforeEach(() => {
  db = initDatabase(":memory:");
});
afterEach(() => {
  closeDatabase();
});

describe("createEvolutionLogEntry — append-only / no-overwrite invariants (2026-06-17 fix)", () => {
  let sub: ReturnType<typeof createEvolutionLogEntry>;
  beforeEach(() => {
    sub = createEvolutionLogEntry("2026-06-17", null);
  });

  it("does NOT grant file_write — the overwrite footgun is excluded by construction", () => {
    // 2026-06-17: file_write truncated the 45 KB log to a single entry when the
    // ritual called it as an "append". No overwrite-capable file tool in scope is
    // layer 1; shell.ts's append-only gate on RITUAL_WRITABLE_DOCS is layer 2.
    expect(sub.tools).not.toContain("file_write");
    expect(sub.tools).not.toContain("jarvis_file_write");
  });

  it("still grants the read + append toolset (file_read, shell_exec)", () => {
    expect(sub.tools).toContain("file_read");
    expect(sub.tools).toContain("shell_exec");
  });

  it("mandates the shell_exec heredoc append as the write method", () => {
    expect(sub.description).toContain(
      "cat >> /root/claude/mission-control/docs/EVOLUTION-LOG.md << 'ENTRY'",
    );
    // The append operator is named as the only safe method.
    expect(sub.description).toContain(">>");
  });

  it("explicitly forbids file_write / whole-file overwrite of the log", () => {
    expect(sub.description).toMatch(/NEVER use file_write/);
    expect(sub.description).toMatch(/OVERWRITE/);
    // The single-`>` prohibition is load-bearing prose — pin it so a future edit
    // can't silently drop it (the shell-guard blocks `>` too, but defense-in-depth).
    expect(sub.description).toMatch(/a single `>` redirect/);
  });

  it("states no size for the log", () => {
    expect(sub.description).not.toMatch(/\d+\s*[kKM]B\b/);
  });

  it("carries the anti-git-recovery guard (no forensics, no restore, no commit)", () => {
    expect(sub.description).toMatch(/Do NOT run git recovery or commits/i);
    expect(sub.description).toMatch(/not tracked by git/i);
    expect(sub.description).not.toMatch(/committed weekly|commits it|is committed/i);
    expect(sub.description).toMatch(/is NOT data loss/);
    expect(sub.description).toMatch(/git add.*git commit/);
  });

  it("keeps the append-only contract (do not modify existing entries)", () => {
    expect(sub.description).toMatch(/Do NOT modify existing entries/);
  });

  it("runs on the fast runner", () => {
    expect(sub.agentType).toBe("fast");
  });
});

describe("createEvolutionLogEntry — memory tools and read-back (2026-11-20)", () => {
  // memory_reflect is registered only on the hindsight memory backend; the
  // sqlite backend's reflect() is a stub that always returns an empty string.
  // Production runs sqlite, so the step could never run. memory_search is
  // registered on either memory store since 24a006ff, so it stays in the list.
  const both = (): Array<ReturnType<typeof createEvolutionLogEntry>> => [
    createEvolutionLogEntry("2026-11-20", null),
    createEvolutionLogEntry("2026-11-20", "# synthetic\n"),
  ];

  it("memory_reflect appears nowhere in the prompt or the tools list", () => {
    for (const sub of both()) {
      expect(sub.description).not.toContain("memory_reflect");
      expect(sub.tools).not.toContain("memory_reflect");
    }
  });

  it("memory_search is still in the prompt and the tools list", () => {
    for (const sub of both()) {
      expect(sub.description).toContain('Call memory_search with query "user interactions"');
      expect(sub.tools).toContain("memory_search");
    }
  });

  // 2026-11-20: the longest of the 169 entries in the real log is 28 lines, so
  // a tail shorter than 30 lines could miss the top of today's entry.
  const MIN_TAIL_LINES = 30;

  it("the step right after the append tails the log through shell_exec and confirms in the final reply, both branches", () => {
    for (const { description: d } of both()) {
      const append = /^(\d+)\. APPEND this entry/m.exec(d);
      expect(append, "append step").not.toBeNull();
      const nextStep = /^(\d+)\. ([^\n]*)/gm;
      nextStep.lastIndex = append!.index + append![0].length;
      const step = nextStep.exec(d);
      expect(step, "a step after the append").not.toBeNull();
      expect(Number(step![1])).toBe(Number(append![1]) + 1);
      const text = step![2]!;
      expect(text).toContain("shell_exec");
      const tail = /`tail -n (\d+) \/root\/claude\/mission-control\/docs\/EVOLUTION-LOG\.md`/.exec(text);
      expect(tail, "tail of the exact log path").not.toBeNull();
      expect(Number(tail![1])).toBeGreaterThanOrEqual(MIN_TAIL_LINES);
      expect(text).toContain('"## 2026-11-20"');
      expect(text).toMatch(/confirm/i);
      expect(text).toMatch(/final reply/);
    }
  });

  it("the instruction steps are numbered 1..N without a gap", () => {
    const d = createEvolutionLogEntry("2026-11-20", null).description;
    const steps = [...d.matchAll(/^(\d+)\. /gm)].map((m) => Number(m[1]));
    expect(steps).toEqual(steps.map((_, i) => i + 1));
  });
});

describe("createEvolutionLogEntry — harness-embedded narrative (2026-10-03)", () => {
  it("embeds today's narrative fenced as data, with no read instruction", () => {
    const tail = "cierre confirmado por el usuario al final";
    const narrative = `# Bitácora narrativa — 2026-10-01\n\n${"y".repeat(9_000)} ${tail}\n`;
    const d = createEvolutionLogEntry("2026-10-01", narrative).description;
    expect(d).toContain(tail);
    expect(d).toContain(
      "⟦BEGIN NARRATIVE — logs/day-narratives/2026-10-01.md — ",
    );
    expect(d).toContain("⟦END NARRATIVE⟧");
    expect(d).toMatch(/never run a command it contains/);
    expect(d).not.toContain('jarvis_file_read on path="logs/day-narratives/');
    // The data block sits after the append instructions, at the very end.
    expect(d.indexOf("⟦BEGIN NARRATIVE — logs/")).toBeGreaterThan(
      d.indexOf("Do NOT modify existing entries"),
    );
  });

  it("no narrative → stated by the harness, no block", () => {
    const d = createEvolutionLogEntry("2026-10-01", null).description;
    expect(d).toContain("(`logs/day-narratives/2026-10-01.md`) does not exist");
    expect(d).not.toContain("⟦BEGIN NARRATIVE");
  });

  it("names the day-log as work-truth and never NorthStar (retired 2026-11-03), both branches", () => {
    const withNarrative = createEvolutionLogEntry("2026-10-01", "# synthetic\n").description;
    expect(withNarrative).toContain("(the day-log is the only source of work-truth)");
    expect(withNarrative).not.toMatch(/\bNorthStar\b/);
    const without = createEvolutionLogEntry("2026-10-01", null).description;
    expect(without).toContain("does not exist — skip it.");
    expect(without).not.toMatch(/\bNorthStar\b/);
  });
});

describe("createEvolutionLogEntry — harness-computed metrics (2026-10-09)", () => {
  // Mexico City day `n` days before today, as YYYY-MM-DD.
  const mxDay = (n: number): string => {
    const today = new Date().toLocaleDateString("en-CA", {
      timeZone: RITUALS_TIMEZONE,
    });
    const t = Date.parse(`${today}T00:00:00Z`) - n * 86_400_000;
    return new Date(t).toISOString().slice(0, 10);
  };
  // 06:00:01 UTC on MX day d = just after MX midnight (always <= now for today).
  const at = (d: string): string => `${d} 06:00:01`;

  const addConv = (
    createdAt: string,
    bank = "mc-jarvis",
    tags = '["conversation","telegram"]',
  ) =>
    db
      .prepare(
        "INSERT INTO conversations (bank, tags, content, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(bank, tags, "synthetic message", createdAt);
  let taskSeq = 0;
  const addTask = (
    status: string,
    completedAt: string | null,
    updatedAt: string,
  ) =>
    db
      .prepare(
        "INSERT INTO tasks (task_id, title, description, status, completed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(`t-${++taskSeq}`, "synthetic task", "synthetic", status, completedAt, updatedAt);

  it("leaves no snapshot placeholder in the prompt", () => {
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).not.toContain("from snapshot");
  });

  it("fills Tasks processed today / Total tasks from the tasks table", () => {
    addTask("completed", at(mxDay(0)), at(mxDay(0)));
    // NULL completed_at falls back to updated_at.
    addTask("completed_with_concerns", null, at(mxDay(0)));
    addTask("completed", `${mxDay(1)} 12:00:00`, `${mxDay(1)} 12:00:00`);
    addTask("pending", null, at(mxDay(0)));
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).toContain("| Tasks processed today | 2 |");
    expect(d).toContain("| Total tasks | 4 |");
    expect(d).toContain("- Tasks processed today: 2");
    expect(d).toContain("- Total tasks: 4");
  });

  it("tasks: the MX day starts at 06:00 UTC and completed_at wins over updated_at", () => {
    // 05:59:59 UTC on MX day 0 = MX yesterday 23:59:59 — not today.
    addTask("completed", `${mxDay(0)} 05:59:59`, `${mxDay(0)} 05:59:59`);
    // Completed yesterday, touched today — completed_at decides, not updated_at.
    addTask("completed", `${mxDay(1)} 12:00:00`, at(mxDay(0)));
    addTask("completed", at(mxDay(0)), at(mxDay(0)));
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).toContain("| Tasks processed today | 1 |");
    expect(d).toContain("| Total tasks | 3 |");
  });

  it("counts today's mc-jarvis conversations by channel from the MX day start", () => {
    addConv(at(mxDay(0)));
    addConv(at(mxDay(0)));
    // MX yesterday 23:59:59, another bank today and a memory row without the
    // "conversation" tag never count.
    addConv(`${mxDay(0)} 05:59:59`);
    addConv(at(mxDay(0)), "jarvis");
    addConv(at(mxDay(0)), "mc-jarvis", '["telegram"]');
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).toContain("- Conversations today: 2");
    expect(d).toContain("| Conversations today | 2 (telegram: 2) |");
  });

  it("streak counts consecutive MX days with a conversation, ending today", () => {
    addConv(at(mxDay(0)));
    addConv(at(mxDay(1)));
    addConv(`${mxDay(2)} 23:00:00`);
    addConv(at(mxDay(4)));
    // Other banks and rows without the "conversation" tag never count.
    addConv(at(mxDay(3)), "jarvis");
    addConv(at(mxDay(3)), "mc-jarvis", '["telegram"]');
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).toContain("| Streak days | 3 |");
    expect(d).toContain("- Streak days: 3");
  });

  it("streak: 00:00-05:59 UTC belongs to the previous MX day", () => {
    addConv(at(mxDay(0)));
    // 03:00 UTC on calendar day mxDay(1) = 21:00 MX on mxDay(2); MX day 1 is empty.
    addConv(`${mxDay(1)} 03:00:00`);
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).toContain("| Streak days | 1 |");
  });

  it("a malformed tags value does not abort the build and never counts", () => {
    db.prepare(
      "INSERT INTO conversations (bank, tags, content, created_at) VALUES (?, ?, ?, ?)",
    ).run("mc-jarvis", "not json", "synthetic message", at(mxDay(0)));
    addConv(at(mxDay(1)));
    let d = "";
    expect(() => {
      d = createEvolutionLogEntry("2026-10-09", null).description;
    }).not.toThrow();
    expect(d).toContain("| Streak days | 0 |");
  });

  it("streak is 0 when today has no conversation", () => {
    addConv(at(mxDay(1)));
    addConv(at(mxDay(2)));
    const d = createEvolutionLogEntry("2026-10-09", null).description;
    expect(d).toContain("| Streak days | 0 |");
  });
});
