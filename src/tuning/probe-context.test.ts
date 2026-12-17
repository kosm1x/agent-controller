import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  HISTORY_EXCHANGES,
  OLDER_REPLY_CHARS,
  PROBE_CONTEXT_GAPS,
  buildProbeContext,
  buildProbeSystem,
  channelTagOf,
  leavesCaseOut,
  makeProbeContext,
  memoProbeContext,
  probeContextWord,
  resolveCaseSource,
  type ProbeCaseInput,
  type ProbeContext,
  type ProbeContextDeps,
  type ProbeDb,
} from "./probe-context.js";
import type { TestCase } from "./types.js";

const PH = "[zz-erased]";
const CUT = "2026-01-10 12:00:00";
const MSG = "please gather the zz widget figures for the zz report";
const THREAD = "telegram:zz-chat-1";

let raw: Database.Database;

beforeEach(() => {
  raw = new Database(":memory:");
  raw.exec(`
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY, task_id TEXT UNIQUE NOT NULL, title TEXT NOT NULL,
      metadata TEXT, created_at TEXT NOT NULL
    );
    CREATE TABLE scope_telemetry (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, message TEXT NOT NULL,
      tools_in_scope TEXT DEFAULT '[]', created_at TEXT NOT NULL DEFAULT '2026-01-10 12:00:05'
    );
    CREATE TABLE conversations (
      id INTEGER PRIMARY KEY, bank TEXT NOT NULL DEFAULT 'mc-jarvis', tags TEXT DEFAULT '[]',
      content TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
});

afterEach(() => {
  raw.close();
});

function addTask(
  taskId: string,
  meta: Record<string, unknown> | null,
  opts: { title?: string; createdAt?: string } = {},
): void {
  raw
    .prepare(
      "INSERT INTO tasks (task_id, title, metadata, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(
      taskId,
      opts.title ?? "zz task title",
      meta === null ? null : JSON.stringify(meta),
      opts.createdAt ?? CUT,
    );
}

function addTelemetry(
  taskId: string | null,
  message: string,
  tools: string[] = [],
): void {
  raw
    .prepare(
      "INSERT INTO scope_telemetry (task_id, message, tools_in_scope) VALUES (?, ?, ?)",
    )
    .run(taskId, message, JSON.stringify(tools));
}

function addExchange(
  tags: string[] | string,
  user: string,
  reply: string,
  createdAt: string,
  bank = "mc-jarvis",
): void {
  raw
    .prepare(
      "INSERT INTO conversations (bank, tags, content, created_at) VALUES (?, ?, ?, ?)",
    )
    .run(
      bank,
      typeof tags === "string" ? tags : JSON.stringify(tags),
      `User: ${user}\nJarvis: ${reply}`,
      createdAt,
    );
}

/** A handle that refuses every statement that is not a read, and records each one. */
function readOnly(db: Database.Database, seen: string[]): ProbeDb {
  return {
    prepare(sql: string) {
      seen.push(sql);
      if (!/^\s*SELECT\b/i.test(sql)) throw new Error("zz: not a read");
      return db.prepare(sql);
    },
  };
}

const DESCRIPTIONS: Record<string, string> = {
  zz_tool_a: "zz tool a description",
  zz_tool_b: "zz tool b description",
  zz_read: "zz read description",
};

interface Calls {
  persona: string[][];
  kbSingle: Array<[string[], string]>;
  kbSplit: Array<[string[], string]>;
}

function makeDeps(
  overrides: Partial<ProbeContextDeps> = {},
): { deps: ProbeContextDeps; calls: Calls; seen: string[] } {
  const seen: string[] = [];
  const calls: Calls = { persona: [], kbSingle: [], kbSplit: [] };
  const deps: ProbeContextDeps = {
    db: readOnly(raw, seen),
    registered: new Set(["zz_tool_a", "zz_tool_b", "zz_read"]),
    buildPersona: (tools) => {
      calls.persona.push([...tools]);
      return {
        stable: `PERSONA-STABLE ${tools.map((t) => DESCRIPTIONS[t] ?? t).join(" | ")}`,
        variable: "PERSONA-VARIABLE",
      };
    },
    statusSuffix: " +SUFFIX",
    isReadOnlyTool: (t) => t === "zz_read",
    kbSingle: (tools, message) => {
      calls.kbSingle.push([[...tools], message]);
      return "KB-SINGLE";
    },
    kbSplit: (tools, message) => {
      calls.kbSplit.push([[...tools], message]);
      return { stable: "KB-STABLE", variable: "KB-VARIABLE" };
    },
    placeholder: PH,
    isPoisoned: (text) => text.includes("zz-poison"),
    scrub: (text) => text.replaceAll("zz-secret-value", "[SECRET_ZZ]"),
    ...overrides,
  };
  return { deps, calls, seen };
}

const mined = (over: Partial<ProbeCaseInput> = {}): ProbeCaseInput => ({
  caseId: "mined-positive-zz1",
  sourceGroup: "mined",
  message: MSG,
  sourceTaskId: "task-zz-1",
  ...over,
});

/** The miner's message hash, to show two fixture messages collide. */
function minerHash(msg: string): string {
  let hash = 0;
  for (let i = 0; i < msg.length; i++) {
    hash = ((hash << 5) - hash + msg.charCodeAt(i)) | 0;
  }
  return Math.abs(hash).toString(36);
}

/** `count` thread exchanges, one minute apart from 10:01. */
function addMinuteExchanges(count: number): void {
  for (let n = 1; n <= count; n++) {
    const mm = String(n).padStart(2, "0");
    addExchange(["telegram"], `zz q${n}`, `zz a${n}`, `2026-01-10 10:${mm}:00`);
  }
}

describe("resolveCaseSource", () => {
  it("takes the task id from an automatic rated case id", () => {
    const { deps } = makeDeps();
    expect(
      resolveCaseSource(
        {
          caseId: "flywheel-auto-task-zz-1",
          sourceGroup: "flywheel",
          message: MSG,
          minedFrom: "flywheel:excelente:task-zz-1",
        },
        deps,
      ),
    ).toEqual({ taskId: "task-zz-1" });
    expect(
      resolveCaseSource(
        { caseId: "flywheel-auto-task-zz-1", sourceGroup: "flywheel", message: MSG },
        deps,
      ),
    ).toEqual({ taskId: "task-zz-1" });
  });

  it("takes the task id from the origin of a hand-made rated case", () => {
    const { deps } = makeDeps();
    expect(
      resolveCaseSource(
        {
          caseId: "flywheel-zz-pin",
          sourceGroup: "flywheel",
          message: MSG,
          minedFrom: "flywheel:task:task-zz-2",
        },
        deps,
      ),
    ).toEqual({ taskId: "task-zz-2" });
    // A hand-typed pin whose id merely looks automatic has no source.
    expect(
      resolveCaseSource(
        {
          caseId: "flywheel-auto-zz",
          sourceGroup: "flywheel",
          message: MSG,
          minedFrom: "flywheel:manual",
        },
        deps,
      ),
    ).toEqual({ reason: "no_source" });
  });

  it("uses a mined case's stored source task without a query", () => {
    const { deps, seen } = makeDeps();
    expect(resolveCaseSource(mined(), deps)).toEqual({ taskId: "task-zz-1" });
    expect(seen).toEqual([]);
  });

  it("resolves an older mined row with exactly one matching task", () => {
    addTelemetry("task-zz-1", `  ${MSG}\n`);
    addTelemetry("task-zz-1", MSG);
    addTelemetry("task-zz-9", "an unrelated zz message about other things");
    const { deps } = makeDeps();
    expect(resolveCaseSource(mined({ sourceTaskId: null }), deps)).toEqual({
      taskId: "task-zz-1",
    });
  });

  it("answers source_gone when no telemetry row matches", () => {
    addTelemetry("task-zz-9", "an unrelated zz message about other things");
    const { deps } = makeDeps();
    expect(resolveCaseSource(mined({ sourceTaskId: null }), deps)).toEqual({
      reason: "source_gone",
    });
  });

  it("answers ambiguous when two tasks carry the same message", () => {
    addTelemetry("task-zz-1", MSG);
    addTelemetry("task-zz-2", MSG);
    const { deps } = makeDeps();
    expect(resolveCaseSource(mined({ sourceTaskId: null }), deps)).toEqual({
      reason: "ambiguous",
    });
  });

  it("counts a matching row without a task as another task", () => {
    addTelemetry("task-zz-1", MSG);
    addTelemetry(null, MSG);
    const { deps } = makeDeps();
    expect(resolveCaseSource(mined({ sourceTaskId: null }), deps)).toEqual({
      reason: "ambiguous",
    });
  });

  it("does not match a message with the same hash but other text", () => {
    const caseMsg = "please list zz Aa items for today";
    const stored = "please list zz BB items for today";
    expect(minerHash(caseMsg)).toBe(minerHash(stored));
    addTelemetry("task-zz-1", stored);
    const { deps } = makeDeps();
    expect(
      resolveCaseSource(mined({ sourceTaskId: null, message: caseMsg }), deps),
    ).toEqual({ reason: "source_gone" });
  });

  it("gives a seed case no source", () => {
    const { deps } = makeDeps();
    expect(
      resolveCaseSource({ caseId: "seed-zz", sourceGroup: "seed", message: MSG }, deps),
    ).toEqual({ reason: "no_source" });
    expect(resolveCaseSource({ caseId: "seed-zz", message: MSG }, deps)).toEqual({
      reason: "no_source",
    });
  });
});

describe("channelTagOf", () => {
  it("cuts a plain thread key at the first colon and keeps a mail key whole", () => {
    expect(channelTagOf("telegram:zz-chat-1")).toBe("telegram");
    expect(channelTagOf("whatsapp")).toBe("whatsapp");
    expect(channelTagOf("email:zz-box:zz-sender")).toBe("email:zz-box:zz-sender");
    expect(channelTagOf("email")).toBe("email");
  });
});

describe("buildProbeContext", () => {
  it("offers the task row's tool list", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a", "zz_tool_b"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG, ["zz_read"]);
    const { deps, calls } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.tools).toEqual(["zz_tool_a", "zz_tool_b"]);
    expect(ctx.sourceTaskId).toBe("task-zz-1");
    expect(calls.persona).toEqual([["zz_tool_a", "zz_tool_b"]]);
  });

  it("falls back to the telemetry row's tool list", () => {
    addTask("task-zz-1", { threadId: THREAD });
    addTelemetry("task-zz-1", MSG, ["zz_tool_b"]);
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok && ctx.tools).toEqual(["zz_tool_b"]);
  });

  it("drops and counts names that are not registered", () => {
    addTask("task-zz-1", {
      tools: ["zz_tool_a", "zz_gone_1", "zz_tool_a", "zz_gone_2"],
      threadId: THREAD,
    });
    addTelemetry("task-zz-1", MSG);
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.tools).toEqual(["zz_tool_a"]);
    expect(ctx.counts.toolsOffered).toBe(1);
    expect(ctx.counts.toolsNotRegistered).toBe(2);
  });

  it("answers no_tools when no registered name is left", () => {
    addTask("task-zz-1", { tools: ["zz_gone_1"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG, ["zz_gone_2"]);
    const { deps, calls } = makeDeps();
    expect(buildProbeContext(mined(), deps)).toEqual({ ok: false, reason: "no_tools", leaveOut: false });
    expect(calls.persona).toEqual([]);
  });

  it("replays only the thread's exchanges stored before the source request", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    addExchange(["telegram"], "zz first question", "zz first answer", "2026-01-10 11:00:00");
    addExchange(["whatsapp"], "zz other channel", "zz other answer", "2026-01-10 11:10:00");
    addExchange(["telegram"], "zz second question", "zz second answer", "2026-01-10 11:20:00");
    addExchange(["telegram"], "zz other bank", "zz other bank answer", "2026-01-10 11:30:00", "mc-system");
    addExchange(["telegram"], "zz same second", "zz same second answer", CUT);
    addExchange(["telegram"], MSG, "zz the source reply", "2026-01-10 12:00:09");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history).toEqual([
      { role: "user", content: "zz first question" },
      { role: "assistant", content: "zz first answer" },
      { role: "user", content: "zz second question" },
      { role: "assistant", content: "zz second answer" },
    ]);
    expect(ctx.counts.historyTurns).toBe(4);
  });

  it("keeps the newest exchanges up to the cap, oldest first", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    addMinuteExchanges(HISTORY_EXCHANGES + 3);
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    const users = ctx.history.filter((t) => t.role === "user").map((t) => t.content);
    expect(users).toEqual(
      Array.from({ length: HISTORY_EXCHANGES }, (_, i) => `zz q${i + 4}`),
    );
  });

  it("cuts an older reply and keeps the newest one whole", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    const long = "z".repeat(OLDER_REPLY_CHARS + 2000);
    addExchange(["telegram"], "zz older", long, "2026-01-10 11:00:00");
    addExchange(["telegram"], "zz newest", long, "2026-01-10 11:30:00");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    const replies = ctx.history.filter((t) => t.role === "assistant");
    expect(replies.map((t) => t.content.length)).toEqual([
      OLDER_REPLY_CHARS,
      long.length,
    ]);
  });

  it("drops a poisoned reply, scrubs the replayed text and counts the turns left", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    addExchange(["telegram"], "zz use zz-secret-value", "zz-poison reply", "2026-01-10 11:00:00");
    addExchange(["telegram"], "zz next", "zz fine reply", "2026-01-10 11:10:00");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history).toEqual([
      { role: "user", content: "zz use [SECRET_ZZ]" },
      { role: "user", content: "zz next" },
      { role: "assistant", content: "zz fine reply" },
    ]);
    expect(ctx.counts.historyTurns).toBe(3);
  });

  it("treats placeholder characters in the message, telemetry and an exchange as text", () => {
    const message = `please gather the ${PH} figures for the zz report`;
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", message);
    addExchange(["telegram"], `zz about ${PH}`, "zz answer", "2026-01-10 11:00:00");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined({ message }), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history.map((t) => t.content)).toEqual([`zz about ${PH}`, "zz answer"]);
  });

  it("answers erased when the task metadata holds the placeholder", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD, ritualId: PH });
    addTelemetry("task-zz-1", MSG);
    const { deps } = makeDeps();
    expect(buildProbeContext(mined(), deps)).toEqual({ ok: false, reason: "erased", leaveOut: true });
  });

  it("answers erased when the task title holds the placeholder", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD }, { title: `Chat: ${PH}` });
    addTelemetry("task-zz-1", MSG);
    const { deps } = makeDeps();
    expect(buildProbeContext(mined(), deps)).toEqual({ ok: false, reason: "erased", leaveOut: true });
  });

  it("reads the title's placeholder as text when the case message holds it too", () => {
    const message = `please gather the ${PH} figures for the zz report`;
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD }, { title: `Chat: ${message}` });
    addTelemetry("task-zz-1", message);
    const { deps } = makeDeps();
    expect(buildProbeContext(mined({ message }), deps).ok).toBe(true);
  });

  it("replays the remaining exchanges when an earlier request's exchange is gone", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    addExchange(["telegram"], "zz kept question", "zz kept answer", "2026-01-10 11:00:00");
    addTask("task-zz-0", { threadId: THREAD }, { title: `Chat: ${PH}`, createdAt: "2026-01-10 11:30:00" });
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history).toEqual([
      { role: "user", content: "zz kept question" },
      { role: "assistant", content: "zz kept answer" },
    ]);
  });

  it("answers source_gone when the stored message differs from the case's", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", "please gather the zz widget figures for another report");
    const { deps } = makeDeps();
    expect(buildProbeContext(mined(), deps)).toEqual({ ok: false, reason: "source_gone", leaveOut: false });
  });

  it("answers source_gone when the source task row is missing", () => {
    addTelemetry("task-zz-1", MSG, ["zz_tool_a"]);
    const { deps } = makeDeps();
    expect(buildProbeContext(mined(), deps)).toEqual({ ok: false, reason: "source_gone", leaveOut: false });
  });

  it("passes on a source resolution failure", () => {
    const { deps } = makeDeps();
    expect(
      buildProbeContext({ caseId: "seed-zz", sourceGroup: "seed", message: MSG }, deps),
    ).toEqual({ ok: false, reason: "no_source", leaveOut: false });
  });

  it("reads a mail thread by its whole key and names the mail gap", () => {
    const mail = "email:zz-box:zz-sender";
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: mail });
    addTelemetry("task-zz-1", MSG);
    addExchange([mail], "zz mail question", "zz mail answer", "2026-01-10 11:00:00");
    addExchange(["email"], "zz bare tag", "zz bare answer", "2026-01-10 11:05:00");
    addExchange(["email:zz-box:zz-other"], "zz other sender", "zz other answer", "2026-01-10 11:10:00");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history.map((t) => t.content)).toEqual([
      "zz mail question",
      "zz mail answer",
    ]);
    expect(ctx.gaps).toEqual([...PROBE_CONTEXT_GAPS, "org_persona"]);
  });

  it("reads a bare mail thread key as a mail thread", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: "email" });
    addTelemetry("task-zz-1", MSG);
    addExchange(["email"], "zz bare mail question", "zz bare mail answer", "2026-01-10 11:00:00");
    addExchange(["telegram"], "zz chat question", "zz chat answer", "2026-01-10 11:05:00");
    addExchange(["email:zz-box"], "zz boxed question", "zz boxed answer", "2026-01-10 11:10:00");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history.map((t) => t.content)).toEqual([
      "zz bare mail question",
      "zz bare mail answer",
    ]);
    expect(ctx.gaps).toContain("org_persona");
  });

  it("reads a plain thread by its channel tag and names the fixed gaps only", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: "telegram:zz-chat-1" });
    addTelemetry("task-zz-1", MSG);
    addExchange(["telegram"], "zz tag question", "zz tag answer", "2026-01-10 11:00:00");
    addExchange(["telegram:zz-chat-1"], "zz key question", "zz key answer", "2026-01-10 11:05:00");
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.history.map((t) => t.content)).toEqual(["zz tag question", "zz tag answer"]);
    expect(ctx.gaps).toEqual([...PROBE_CONTEXT_GAPS]);
    expect(ctx.gaps).toContain("essentials");
  });

  it("splits the system prompt like the fast runner for a mixed tool set", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a", "zz_read"], threadId: THREAD });
    addTelemetry("task-zz-1", ` ${MSG} `);
    const { deps, calls } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.system).toEqual({
      stable: [
        "PERSONA-STABLE zz tool a description | zz read description +SUFFIX",
        "KB-STABLE",
      ].join("\n\n"),
      variable: ["PERSONA-VARIABLE", "KB-VARIABLE"],
    });
    expect(ctx.counts.systemChars).toBe(
      ctx.system.stable.length + "PERSONA-VARIABLE".length + "KB-VARIABLE".length,
    );
    expect(calls.kbSplit).toEqual([[["zz_tool_a", "zz_read"], MSG]]);
    expect(calls.kbSingle).toEqual([]);
  });

  it("leaves out empty variable pieces", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    const { deps } = makeDeps({
      buildPersona: () => ({ stable: "PERSONA-STABLE", variable: "" }),
      kbSplit: () => ({ stable: null, variable: "KB-VARIABLE" }),
    });
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok && ctx.system).toEqual({
      stable: "PERSONA-STABLE +SUFFIX",
      variable: ["KB-VARIABLE"],
    });
  });

  it("puts the single knowledge-base block in the stable text for a read-only tool set", () => {
    addTask("task-zz-1", { tools: ["zz_read"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    const { deps, calls } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(ctx.system).toEqual({
      stable: ["PERSONA-STABLE zz read description +SUFFIX", "KB-SINGLE"].join("\n\n"),
      variable: [],
    });
    expect(ctx.counts.systemChars).toBe(ctx.system.stable.length);
    expect(calls.kbSingle).toEqual([[["zz_read"], MSG]]);
    expect(calls.kbSplit).toEqual([]);
  });

  it("builds with reads only and changes no row", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    addExchange(["telegram"], "zz q", "zz a", "2026-01-10 11:00:00");
    const snapshot = (): string =>
      JSON.stringify(
        ["tasks", "scope_telemetry", "conversations"].map((t) =>
          raw.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all(),
        ),
      );
    const before = snapshot();
    const { deps, calls, seen } = makeDeps();
    const ctx = buildProbeContext(mined({ sourceTaskId: null }), deps);
    expect(ctx.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    for (const sql of seen) expect(sql).toMatch(/^\s*SELECT\b/i);
    expect(calls.persona).toEqual([["zz_tool_a"]]);
    expect(snapshot()).toBe(before);
  });

  it("keeps case text out of every field but system and history", () => {
    const tokHist = "zzcanaryhist";
    const tokMsg = "zzcanarymsg";
    const tokDesc = "zzcanarydesc";
    const tokVar = "zzcanaryvar";
    const message = `please gather the ${tokMsg} figures for the zz report`;
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", message);
    addExchange(["telegram"], `zz ${tokHist} question`, "zz answer", "2026-01-10 11:00:00");
    const { deps } = makeDeps({
      buildPersona: (tools) => ({
        stable: `PERSONA ${tools.map((t) => `${t}: ${tokDesc}`).join(" ")}`,
        variable: `PERSONA-VARIABLE ${tokVar}`,
      }),
      kbSplit: (_tools, msg) => ({ stable: null, variable: `KB for ${msg}` }),
    });
    const ctx = buildProbeContext(mined({ message }), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    const { system, history, ...rest } = ctx;
    const restText = JSON.stringify(rest);
    for (const tok of [tokHist, tokMsg, tokDesc, tokVar]) {
      expect(restText).not.toContain(tok);
    }
    expect(system.stable).toContain(tokDesc);
    for (const tok of [tokVar, tokMsg]) {
      expect(system.stable).not.toContain(tok);
      expect(system.variable.join("\n")).toContain(tok);
    }
    expect(JSON.stringify(history)).toContain(tokHist);

    // A failing read surfaces the store's error, which holds no case text.
    raw.prepare("UPDATE conversations SET tags = 'zz not json'").run();
    let thrown: unknown;
    try {
      buildProbeContext(mined({ message }), deps);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    for (const tok of [tokHist, tokMsg, tokDesc, tokVar]) {
      expect(String((thrown as Error).message)).not.toContain(tok);
    }
  });
});

describe("buildProbeSystem", () => {
  it("gives the system text buildProbeContext returns for the same tools and message", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a", "zz_read"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    const { deps } = makeDeps();
    const ctx = buildProbeContext(mined(), deps);
    expect(ctx.ok).toBe(true);
    if (!ctx.ok) return;
    expect(buildProbeSystem(["zz_tool_a", "zz_read"], MSG, deps)).toEqual(ctx.system);
    expect(buildProbeSystem(["zz_read"], MSG, deps)).toEqual({
      stable: ["PERSONA-STABLE zz read description +SUFFIX", "KB-SINGLE"].join("\n\n"),
      variable: [],
    });
  });
});

describe("makeProbeContext", () => {
  const loaded = (over: Partial<TestCase>): TestCase => ({
    case_id: "mined-positive-zz1",
    category: "tool_selection",
    input: { message: MSG },
    expected: { tools: ["zz_tool_a"] },
    weight: 1,
    source: "mined",
    active: true,
    ...over,
  });

  it("maps a loaded case's id, group, message and origin into the module's input", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    const { deps } = makeDeps();
    const pc = makeProbeContext(deps);
    // the stored source task of a mined row
    const minedCtx = pc.forCase(
      loaded({ sourceGroup: "mined", minedFrom: "zz-origin", sourceTaskId: "task-zz-1" }),
    );
    expect(minedCtx).toEqual(buildProbeContext(mined(), deps));
    expect(minedCtx.ok && minedCtx.sourceTaskId).toBe("task-zz-1");
    // the origin of a hand-made rated row
    const handCtx = pc.forCase(
      loaded({
        case_id: "flywheel-zz-pin",
        sourceGroup: "flywheel",
        minedFrom: "flywheel:task:task-zz-1",
        sourceTaskId: null,
      }),
    );
    expect(handCtx.ok && handCtx.sourceTaskId).toBe("task-zz-1");
    // the case id of an automatic rated row
    const autoCtx = pc.forCase(
      loaded({ case_id: "flywheel-auto-task-zz-1", sourceGroup: "flywheel", minedFrom: null }),
    );
    expect(autoCtx.ok && autoCtx.sourceTaskId).toBe("task-zz-1");
    // the message: another text is not the source request
    expect(
      pc.forCase(
        loaded({
          input: { message: "zz another request" },
          sourceGroup: "mined",
          sourceTaskId: "task-zz-1",
        }),
      ),
    ).toEqual({ ok: false, reason: "source_gone", leaveOut: false });
    // a seed case has no source
    expect(pc.forCase(loaded({ case_id: "seed-zz" }))).toEqual({
      ok: false,
      reason: "no_source",
      leaveOut: false,
    });
  });

  it("systemFor is the system builder over the same deps", () => {
    const { deps, calls } = makeDeps();
    const pc = makeProbeContext(deps);
    expect(pc.systemFor(["zz_tool_a"], MSG)).toEqual(
      buildProbeSystem(["zz_tool_a"], MSG, deps),
    );
    expect(calls.kbSplit[0]).toEqual([["zz_tool_a"], MSG]);
  });

  it("systemFor builds from the trimmed message, as a request's system text is", () => {
    const { deps, calls } = makeDeps();
    const pc = makeProbeContext(deps);
    expect(pc.systemFor(["zz_tool_a"], `  ${MSG}\n`)).toEqual(
      buildProbeSystem(["zz_tool_a"], MSG, deps),
    );
    expect(calls.kbSplit[0]).toEqual([["zz_tool_a"], MSG]);
  });
});

describe("probeContextWord", () => {
  const okCtx = (over: Partial<Extract<ProbeContext, { ok: true }>> = {}): ProbeContext => ({
    ok: true,
    system: { stable: "zz stable", variable: ["zz variable"] },
    history: [
      { role: "user", content: "zz q1" },
      { role: "assistant", content: "zz a1" },
      { role: "user", content: "zz q2" },
      { role: "assistant", content: "zz a2" },
    ],
    tools: ["zz_tool_a", "zz_tool_b"],
    requestTools: ["zz_tool_a", "zz_tool_b"],
    sourceTaskId: "task-zz-1",
    gaps: [],
    counts: { historyTurns: 4, systemChars: 9, toolsOffered: 2, toolsNotRegistered: 0 },
    ...over,
  });

  it("a request's context: 'request:' + 64 hex, equal for equal input", () => {
    const w = probeContextWord(okCtx());
    expect(w).toMatch(/^request:[0-9a-f]{64}$/);
    expect(probeContextWord(okCtx())).toBe(w);
    // the system text, the source id, the gaps and the counts are not part of it
    expect(
      probeContextWord(
        okCtx({
          system: { stable: "zz other", variable: [] },
          sourceTaskId: "task-zz-2",
          gaps: ["org_persona"],
          counts: { historyTurns: 0, systemChars: 0, toolsOffered: 0, toolsNotRegistered: 1 },
        }),
      ),
    ).toBe(w);
  });

  it("is the stored request's, not the registry's: equal when only the registry differs", () => {
    // the same stored request; one offered tool is no longer registered
    const today = okCtx({ tools: ["zz_tool_a"], counts: { historyTurns: 4, systemChars: 9, toolsOffered: 1, toolsNotRegistered: 1 } });
    expect(probeContextWord(today)).toBe(probeContextWord(okCtx()));
    // over the real builder: the same rows, a registry without zz_tool_b
    addTask("task-zz-1", { tools: ["zz_tool_a", "zz_tool_b"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    addExchange(["telegram"], "zz q", "zz a", "2026-01-10 11:00:00");
    const full = buildProbeContext(mined(), makeDeps().deps);
    const cut = buildProbeContext(mined(), makeDeps({ registered: new Set(["zz_tool_a", "zz_read"]) }).deps);
    expect(full.ok && cut.ok).toBe(true);
    expect(cut.ok && cut.tools).toEqual(["zz_tool_a"]);
    expect(cut.ok && cut.requestTools).toEqual(["zz_tool_a", "zz_tool_b"]);
    expect(full.ok && full.requestTools).toEqual(["zz_tool_a", "zz_tool_b"]);
    expect(probeContextWord(cut)).toBe(probeContextWord(full));
  });

  it("changes when one history turn, the turn order or one stored tool changes", () => {
    const base = okCtx();
    const w = probeContextWord(base);
    const history = (base as Extract<ProbeContext, { ok: true }>).history;
    const variants: ProbeContext[] = [
      okCtx({ history: history.map((t, i) => (i === 2 ? { ...t, content: "zz q2 changed" } : t)) }),
      okCtx({ history: history.map((t, i) => (i === 1 ? { ...t, role: "user" as const } : t)) }),
      okCtx({ history: [history[2], history[3], history[0], history[1]] }),
      okCtx({ history: history.slice(2) }),
      okCtx({ requestTools: ["zz_tool_a", "zz_read"] }),
      okCtx({ requestTools: ["zz_tool_b", "zz_tool_a"] }),
      okCtx({ requestTools: ["zz_tool_a"] }),
    ];
    const words = variants.map(probeContextWord);
    for (const v of words) expect(v).not.toBe(w);
    expect(new Set(words).size).toBe(words.length);
  });

  it("fixed words for the answers without request context: 'erased' when left out, else 'message'", () => {
    for (const reason of ["no_source", "source_gone", "ambiguous", "no_tools"] as const) {
      expect(probeContextWord({ ok: false, reason, leaveOut: false })).toBe("message");
    }
    expect(probeContextWord({ ok: false, reason: "erased", leaveOut: true })).toBe("erased");
  });
});

describe("memoProbeContext", () => {
  const tc = (caseId: string): TestCase => ({
    case_id: caseId,
    category: "tool_selection",
    input: { message: `zz message of ${caseId}` },
    expected: { tools: ["zz_tool_a"] },
    weight: 1,
    source: "mined",
    active: true,
  });

  it("calls the inner forCase once per case id and never mixes two cases", () => {
    const asked: string[] = [];
    const answers: Record<string, ProbeContext> = {
      "task-zz-1": { ok: false, reason: "source_gone", leaveOut: false },
      "task-zz-2": { ok: false, reason: "erased", leaveOut: true },
    };
    const memo = memoProbeContext({
      forCase: (c) => {
        asked.push(c.case_id);
        return answers[c.case_id];
      },
      systemFor: () => ({ stable: "zz", variable: [] }),
    });
    for (let n = 0; n < 3; n++) {
      expect(memo.forCase(tc("task-zz-1"))).toBe(answers["task-zz-1"]);
      expect(memo.forCase(tc("task-zz-2"))).toBe(answers["task-zz-2"]);
    }
    expect(asked).toEqual(["task-zz-1", "task-zz-2"]);
    // the same case with another text keeps its first answer (one snapshot per process)
    expect(memo.forCase({ ...tc("task-zz-1"), input: { message: "zz other" } })).toBe(answers["task-zz-1"]);
    expect(asked).toEqual(["task-zz-1", "task-zz-2"]);
  });

  it("over the real context: each case gets its own answer; systemFor passes through every call", () => {
    addTask("task-zz-1", { tools: ["zz_tool_a"], threadId: THREAD });
    addTelemetry("task-zz-1", MSG);
    const { deps, calls } = makeDeps();
    const memo = memoProbeContext(makeProbeContext(deps));
    const a = tc("mined-zz-a");
    const withSource = { ...a, input: { message: MSG }, sourceGroup: "mined" as const, sourceTaskId: "task-zz-1" };
    const seed = tc("seed-zz");
    const first = memo.forCase(withSource);
    expect(first.ok).toBe(true);
    expect(memo.forCase(seed)).toEqual({ ok: false, reason: "no_source", leaveOut: false });
    expect(memo.forCase(withSource)).toBe(first);
    expect(memo.systemFor(["zz_tool_a"], MSG)).toEqual(buildProbeSystem(["zz_tool_a"], MSG, deps));
    const before = calls.kbSplit.length;
    memo.systemFor(["zz_tool_a"], MSG);
    expect(calls.kbSplit.length).toBe(before + 1);
  });
});

describe("leavesCaseOut", () => {
  it("only an erased source leaves a case out", () => {
    expect(leavesCaseOut("erased")).toBe(true);
    for (const reason of ["no_source", "source_gone", "ambiguous", "no_tools"] as const) {
      expect(leavesCaseOut(reason)).toBe(false);
    }
  });
});
