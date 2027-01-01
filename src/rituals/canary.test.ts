/**
 * Tests for canary — self-monitoring health checks.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";

const { jobs, broadcast } = vi.hoisted(() => ({
  jobs: [] as Array<() => void>,
  broadcast: vi.fn(async (..._args: unknown[]) => ({ sent: 1, failed: 0 })),
}));
vi.mock("../lib/cron.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  scheduleCron: (_name: string, _expr: string, fn: () => void) => {
    jobs.push(fn);
    return { stop: () => {} };
  },
}));
vi.mock("../messaging/index.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRouter: () => ({ broadcastToAll: broadcast }),
}));

import { runCanaryCheck, scheduleCanary, stopCanary } from "./canary.js";
import { initDatabase, closeDatabase, getDatabase } from "../db/index.js";

beforeEach(() => {
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
});

describe("runCanaryCheck", () => {
  it("returns healthy metrics on empty DB", () => {
    const result = runCanaryCheck();
    expect(result.taskSuccessRate).toBe(1);
    expect(result.totalTasks).toBe(0);
    expect(result.alerts).toHaveLength(0);
  });

  it("detects low success rate", () => {
    const db = getDatabase();
    // Insert 10 tasks: 5 completed, 5 failed
    for (let i = 0; i < 10; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`task-${i}`, `Task ${i}`, "test", i < 5 ? "completed" : "failed");
    }

    const result = runCanaryCheck();
    expect(result.taskSuccessRate).toBe(0.5);
    expect(result.totalTasks).toBe(10);
    expect(result.alerts.length).toBeGreaterThan(0);
    expect(result.alerts[0]).toContain("50%");
  });

  it("counts same-day rows: the 24 h window is not 'since UTC midnight' (logic audit F6)", () => {
    const db = getDatabase();
    for (let i = 0; i < 6; i++) {
      // 30 min ago and 20 h ago — both inside 24 h, both would be missed by an
      // ISO-format cutoff on the same calendar day.
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now', ?))",
      ).run(`same-day-${i}`, `T${i}`, "test", "failed", i % 2 ? "-30 minutes" : "-20 hours");
    }
    db.prepare(
      "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now', '-2 days'))",
    ).run("old", "old", "test", "failed");
    const result = runCanaryCheck();
    expect(result.totalTasks).toBe(6);
    expect(result.taskSuccessRate).toBe(0);
  });

  it("does not alert when success rate is above threshold", () => {
    const db = getDatabase();
    for (let i = 0; i < 10; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`task-${i}`, `Task ${i}`, "test", i < 8 ? "completed" : "failed");
    }

    const result = runCanaryCheck();
    expect(result.taskSuccessRate).toBe(0.8);
    expect(result.alerts).toHaveLength(0);
  });

  it("does not alert with fewer than 5 tasks", () => {
    const db = getDatabase();
    // 2 tasks, both failed — but total < 5 so no alert
    for (let i = 0; i < 2; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`task-${i}`, `Task ${i}`, "test", "failed");
    }

    const result = runCanaryCheck();
    expect(result.alerts).toHaveLength(0);
  });

  it("does not count chat tasks with gmail_send in the default allowlist as missed deliveries", () => {
    const db = getDatabase();
    // Simulate 10 chat tasks that completed_with_concerns. Each has gmail_send
    // in its tool allowlist (the chat default) but no user intent to email —
    // and none called gmail_send. The *old* canary flagged all 10 as misses.
    const chatMetadata = JSON.stringify({
      tags: ["messaging", "telegram"],
      tools: ["jarvis_file_read", "web_search", "gmail_send", "memory_store"],
    });
    const chatOutput = JSON.stringify({
      text: "ok",
      toolCalls: ["jarvis_file_read"],
    });
    for (let i = 0; i < 10; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, metadata, output, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
      ).run(
        `chat-${i}`,
        `Chat: Lista mi NorthStar ${i}`,
        "chat",
        "completed_with_concerns",
        chatMetadata,
        chatOutput,
      );
    }

    const result = runCanaryCheck();
    expect(result.deliveryMisses).toBe(0);
    expect(
      result.alerts.some((a) => a.includes("sin constancia de envío de correo")),
    ).toBe(false);
  });

  it("counts a scheduled email task that did not call gmail_send as a miss", () => {
    const db = getDatabase();
    // Needs ≥5 tasks to avoid success-rate guard; pad with 5 successful tasks.
    for (let i = 0; i < 5; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`pad-${i}`, `Padding ${i}`, "pad", "completed");
    }
    // 3 scheduled tasks that should have sent email but didn't — crosses the >2 threshold.
    const scheduledMetadata = JSON.stringify({
      tags: ["scheduled", "schedule:abc-123"],
      tools: ["web_search", "gmail_send"],
    });
    const outputWithoutGmail = JSON.stringify({
      text: "Report body",
      toolCalls: ["web_search"],
    });
    for (let i = 0; i < 3; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, metadata, output, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
      ).run(
        `sched-miss-${i}`,
        `[Scheduled] Reporte Diario ${i}`,
        "scheduled",
        "completed_with_concerns",
        scheduledMetadata,
        outputWithoutGmail,
      );
    }

    const result = runCanaryCheck();
    expect(result.deliveryMisses).toBe(3);
    expect(
      result.alerts.some((a) =>
        a.includes(
          "Al menos 3 tareas fallaron o tuvieron observaciones, sin constancia de envío de correo",
        ),
      ),
    ).toBe(true);
  });

  it("counts a ritual (Morning briefing / Nightly close) that didn't send as a miss, even with empty metadata", () => {
    const db = getDatabase();
    for (let i = 0; i < 5; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`pad-${i}`, `Padding ${i}`, "pad", "completed");
    }
    // Rituals don't populate metadata.tools — title prefix alone qualifies.
    const outputWithoutGmail = JSON.stringify({
      text: "Briefing body",
      toolCalls: ["jarvis_file_read"],
    });
    const ritualTitles = [
      "Morning briefing — 2026-04-21",
      "Nightly close — 2026-04-20",
      "Signal intelligence — 2026-04-21",
    ];
    for (const [i, title] of ritualTitles.entries()) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, output, created_at) VALUES (?, ?, ?, ?, ?, datetime('now'))",
      ).run(
        `ritual-${i}`,
        title,
        "ritual",
        "completed_with_concerns",
        outputWithoutGmail,
      );
    }

    const result = runCanaryCheck();
    expect(result.deliveryMisses).toBe(3);
  });

  it("never counts the chat-only rituals (Market morning scan / Weekly review) as email misses", () => {
    const db = getDatabase();
    const metadata = JSON.stringify({ ritualId: "x", tools: ["project_list", "memory_search"] });
    const output = JSON.stringify({ text: "Reporte", toolCalls: ["project_list"] });
    const statuses = ["completed_with_concerns", "failed"];
    for (const title of ["Market morning scan — 2026-12-28", "Weekly review — 2026-12-27", "Market morning scan", "Weekly review"]) {
      for (const status of statuses) {
        db.prepare(
          "INSERT INTO tasks (task_id, title, description, status, metadata, output, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
        ).run(`${title}-${status}`, title, "ritual", status, metadata, output);
      }
    }
    expect(runCanaryCheck().deliveryMisses).toBe(0);
  });

  it("counts a ritual that FAILED without calling gmail_send (retry-exhausted case)", () => {
    const db = getDatabase();
    for (let i = 0; i < 5; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`pad-${i}`, `Padding ${i}`, "pad", "completed");
    }
    // When a ritual has gmail_send in requiredTools but the retry also misses,
    // the dispatcher downgrades status to `failed`. This is the MOST important
    // state for the canary to catch — it's the "retry already fired, still
    // no email" case the operator actually needs alerting on.
    const outputWithoutGmail = JSON.stringify({
      text: "[error_max_turns] partial response",
      toolCalls: ["jarvis_file_read"],
    });
    for (let i = 0; i < 3; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, output, created_at) VALUES (?, ?, ?, ?, ?, datetime('now'))",
      ).run(
        `failed-${i}`,
        `Morning briefing — 2026-04-2${i}`,
        "ritual",
        "failed",
        outputWithoutGmail,
      );
    }

    const result = runCanaryCheck();
    expect(result.deliveryMisses).toBe(3);
  });

  it("does not flag chat tasks whose description happens to contain the bare word `scheduled`", () => {
    const db = getDatabase();
    // Adversarial: a chat task whose description contains the word "scheduled"
    // in free text, OR whose tags contain a non-exact-match like
    // `"schedule-related"`. The canary's quoted-form `%"scheduled"%` substring
    // MUST NOT match these — only the exact JSON-array token `"scheduled"`.
    const sneakyMetadata = JSON.stringify({
      tags: ["messaging", "telegram", "schedule-followup"],
      tools: ["jarvis_file_read", "gmail_send"],
    });
    const chatOutput = JSON.stringify({
      text: "ok",
      toolCalls: ["jarvis_file_read"],
    });
    for (let i = 0; i < 10; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, metadata, output, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
      ).run(
        `sneaky-${i}`,
        `Chat: I had scheduled a thing for tomorrow ${i}`,
        "this task was scheduled by the user in conversation",
        "completed_with_concerns",
        sneakyMetadata,
        chatOutput,
      );
    }

    const result = runCanaryCheck();
    expect(result.deliveryMisses).toBe(0);
  });

  it("does not count a scheduled task that DID call gmail_send", () => {
    const db = getDatabase();
    for (let i = 0; i < 5; i++) {
      db.prepare(
        "INSERT INTO tasks (task_id, title, description, status, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
      ).run(`pad-${i}`, `Padding ${i}`, "pad", "completed");
    }
    const metadata = JSON.stringify({
      tags: ["scheduled", "schedule:xyz"],
      tools: ["web_search", "gmail_send"],
    });
    const outputWithGmail = JSON.stringify({
      text: "Sent",
      toolCalls: ["web_search", "gmail_send"],
    });
    db.prepare(
      "INSERT INTO tasks (task_id, title, description, status, metadata, output, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
    ).run(
      "sched-ok",
      "[Scheduled] Reporte Diario OK",
      "scheduled",
      "completed_with_concerns",
      metadata,
      outputWithGmail,
    );

    const result = runCanaryCheck();
    expect(result.deliveryMisses).toBe(0);
  });
});

describe("the notice sent to the chat is in Spanish and says what to do", () => {
  const ENGLISH =
    /\b(alert|canary|metrics|tasks?|success|rate|below|above|threshold|delivery|deliveries|misses|scheduled|failed|last|check|the|is|are)\b/i;
  const COMMAND_SHAPE = /`|\/\w|\b[\w-]+\.(service|timer|sh|ts|js|json|env|db)\b|_/;

  function insert(id: string, status: string, metadata: string | null, output: string | null) {
    getDatabase()
      .prepare(
        "INSERT INTO tasks (task_id, title, description, status, metadata, output, created_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))",
      )
      .run(id, id, "x", status, metadata, output);
  }

  /** Runs the real scheduled job and returns every text it sent. */
  function sentTexts(): string[] {
    jobs.length = 0;
    broadcast.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    scheduleCanary();
    try {
      expect(jobs).toHaveLength(1);
      jobs[0]!();
    } finally {
      stopCanary();
    }
    return broadcast.mock.calls.map((c) => c[0] as string);
  }

  function expectPlainSpanish(text: string) {
    expect(text).not.toMatch(ENGLISH);
    expect(text).not.toMatch(COMMAND_SHAPE);
    expect(text).toContain(
      "Esta revisión solo avisa: mira hoy esas tareas y vuelve a pedir lo que haga falta.",
    );
    expect(text.length).toBeLessThan(400);
  }

  it("both lines at once: every number is there, under 400 characters, sent raw", () => {
    const metadata = JSON.stringify({ tags: ["scheduled"], tools: ["gmail_send"] });
    const output = JSON.stringify({ toolCalls: ["web_search"] });
    for (let i = 0; i < 4; i++) insert(`miss-${i}`, "failed", metadata, output);
    for (let i = 0; i < 3; i++) insert(`bad-${i}`, "failed", null, null);
    for (let i = 0; i < 2; i++) insert(`ok-${i}`, "completed", null, null);

    const sent = sentTexts();
    expect(sent).toHaveLength(1);
    expect(broadcast.mock.calls[0]!.slice(1)).toEqual([undefined, { raw: true }]);
    const text = sent[0]!;
    expect(text).toContain("🐦 **REVISIÓN DE JARVIS**");
    expect(text).toContain("Solo 2 de 9 tareas constan completadas: 22%, el mínimo es 70%.");
    expect(text).toContain(
      "Al menos 4 tareas fallaron o tuvieron observaciones, sin constancia de envío de correo, el límite es 2.",
    );
    expect(text).not.toContain("podían mandar"); // matched by title: they may run without the mail tool
    expect(text).toContain("Tareas creadas en 24 horas: 9, terminadas o no, 22% completadas, 4 señaladas por el correo.");
    expectPlainSpanish(text);
  });

  it("the success line alone is a whole notice too", () => {
    for (let i = 0; i < 5; i++) insert(`bad-${i}`, "failed", null, null);
    const sent = sentTexts();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Solo 0 de 5 tareas constan completadas");
    expectPlainSpanish(sent[0]!);
  });

  it("the minimum and the limit in the sentences are the ones in the conditions", () => {
    for (let i = 0; i < 7; i++) insert(`ok-${i}`, "completed", null, null);
    for (let i = 0; i < 3; i++) insert(`bad-${i}`, "failed", null, null);
    expect(sentTexts()).toEqual([]); // exactly 70%

    for (let i = 7; i < 689; i++) insert(`ok-${i}`, "completed", null, null);
    for (let i = 3; i < 301; i++) insert(`run-${i}`, "running", null, null);
    // 689 of 990 = 69.6%: below the minimum, and never printed as 70%.
    const [low] = sentTexts();
    expect(low).toContain("Solo 689 de 990 tareas constan completadas: 69%, el mínimo es 70%.");
    expect(low).toContain("Tareas creadas en 24 horas: 990, terminadas o no, 69% completadas, 0 señaladas por el correo.");
    expect(low!.split("70%")).toHaveLength(2);
  });

  it("two mail tasks without a record of sending are within the limit, three are not; the longest notice stays under 400", () => {
    const metadata = JSON.stringify({ tags: ["scheduled"], tools: ["gmail_send"] });
    const output = JSON.stringify({ toolCalls: ["web_search"] });
    for (let i = 0; i < 8; i++) insert(`ok-${i}`, "completed", null, null);
    for (let i = 0; i < 2; i++) insert(`miss-${i}`, "failed", metadata, output);
    expect(sentTexts()).toEqual([]);
    insert("miss-2", "failed", metadata, output);
    const [three] = sentTexts();
    expect(three).toContain("Al menos 3 tareas fallaron o tuvieron observaciones");
    expect(three).toContain("el límite es 2.");

    for (let i = 8; i < 300; i++) insert(`ok-${i}`, "completed", null, null);
    for (let i = 3; i < 690; i++) insert(`miss-${i}`, "failed", metadata, output);
    const [longest] = sentTexts();
    expect(longest).toContain("Solo 300 de 990 tareas");
    expectPlainSpanish(longest!);
  });

  it("the journal gets its own line, as before", () => {
    for (let i = 0; i < 5; i++) insert(`bad-${i}`, "failed", null, null);
    expect(sentTexts()).toHaveLength(1);
    expect(vi.mocked(console.warn).mock.calls).toEqual([["[canary] 1 alerts triggered"]]);
  });

  it("a healthy day sends nothing", () => {
    expect(sentTexts()).toEqual([]);
  });

  it("the send sites are the ones proven above: a new one must be added here", () => {
    const source = readFileSync(new URL("./canary.ts", import.meta.url), "utf8");
    expect(source.split("alerts.push(").length - 1).toBe(2);
    expect(source.split("broadcastToAll(").length - 1).toBe(1);
  });
});
