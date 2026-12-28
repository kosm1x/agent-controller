/**
 * Tool registry tests — findClosest() for tool call repair.
 */

import { describe, it, expect, vi } from "vitest";
import client from "prom-client";
import { ToolRegistry } from "./registry.js";
import {
  resolveRenderedPlaceholders,
  resolveSecretRefs,
  scrubJsonText,
  scrubSecrets,
} from "../lib/secret-refs.js";
import { getToolAnnotations } from "./types.js";
import type { Tool } from "./types.js";
import {
  BUILTIN_TOOLS,
  CRM_TOOLS,
  GWS_TOOLS,
  WP_TOOLS,
} from "./sources/builtin.js";
// Tools registered by GoogleToolSource — these live in builtin/*.ts but get
// registered through a separate ToolSource (gated on Google OAuth env vars).
import {
  gmailSendTool,
  gmailSearchTool,
  gmailReadTool,
} from "./builtin/google-gmail.js";
import {
  gdriveListTool,
  gdriveCreateTool,
  gdriveShareTool,
  gdriveDeleteTool,
  gdriveMoveTool,
  gdriveUploadTool,
  gdriveDownloadTool,
} from "./builtin/google-drive.js";
import {
  calendarListTool,
  calendarCreateTool,
  calendarUpdateTool,
} from "./builtin/google-calendar.js";
import {
  gsheetsReadTool,
  gsheetsWriteTool,
  gdocsReadTool,
  gdocsReadFullTool,
  gdocsWriteTool,
  gdocsReplaceTool,
  gslidesReadTool,
  gslidesCreateTool,
  gtasksCreateTool,
} from "./builtin/google-docs.js";
// Tools registered by MemoryToolSource (store and reflect only in its "all" mode).
import {
  memorySearchTool,
  memoryStoreTool,
  memoryReflectTool,
  memoryKgQueryTool,
} from "./builtin/memory.js";
// Tools registered by SkillsToolSource.
import { skillSaveTool, skillListTool } from "./builtin/skills.js";
import { skillDescribeTool } from "./builtin/skill-describe.js";
import { skillLoadTool } from "./builtin/skill-load.js";
import { skillRunTool } from "./builtin/skill-run.js";
// The four replaced functions (resolveRenderedPlaceholders, resolveSecretRefs,
// scrubSecrets, scrubJsonText) are pass-through spies over the real ones, so a test can force a secret-ref
// refusal or give a scrub a synthetic replacement.
vi.mock("../lib/secret-refs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/secret-refs.js")>();
  return {
    ...actual,
    resolveRenderedPlaceholders: vi.fn(actual.resolveRenderedPlaceholders),
    resolveSecretRefs: vi.fn(actual.resolveSecretRefs),
    scrubSecrets: vi.fn(actual.scrubSecrets),
    scrubJsonText: vi.fn(actual.scrubJsonText),
  };
});
// The trace emitter is a spy that writes nothing, so a test reads the rows a
// call would write; every other export of the module is the real one.
vi.mock("../observability/task-trace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability/task-trace.js")>();
  return { ...actual, emitTraceEvent: vi.fn() };
});
// The recorder of credential destinations is a spy that stores nothing.
vi.mock("../lib/secret-ref-hosts.js", () => ({ noteSecretRefUse: vi.fn() }));
import { noteSecretRefUse } from "../lib/secret-ref-hosts.js";
import { emitTraceEvent, type TraceEvent } from "../observability/task-trace.js";
import { toolMetrics as pf8Metrics } from "../observability/tool-metrics.js";
import { enterRunToolContext as inRun, currentRunTaskId as pf8RunTaskId } from "./rule-of-two.js";
import { shouldRecordGatedExecution } from "../lib/v8-3/gated-execution.js";
import { TaskExecutionContext, runWithExecutionContext } from "../inference/execution-context.js";
import { withAttributedTask as attributedTo } from "../projects/capabilities.js";
import { traceToolCompleted } from "../lib/secret-ref-trace.js";
// Chat scope universe — for the deferred-tool reachability invariant.
import { getAllAvailableTools } from "../messaging/scope.js";
import { CLASSIFIER_SYSTEM_PROMPT } from "../messaging/scope-classifier.js";
import { conditionMatches } from "../messaging/kb-injection.js";

function makeTool(name: string, opts?: { deferred?: boolean }): Tool {
  return {
    name,
    deferred: opts?.deferred,
    definition: {
      type: "function" as const,
      function: {
        name,
        description: `Tool ${name}`,
        parameters: {
          type: "object",
          properties: { input: { type: "string" } },
        },
      },
    },
    execute: async () => "ok",
  };
}

describe("ToolRegistry.findClosest", () => {
  it("should return null when no tools registered", () => {
    const reg = new ToolRegistry();
    expect(reg.findClosest("shell_exec")).toBeNull();
  });

  it("should exact-match after normalization (lowercase + hyphen→underscore)", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("shell_exec"));

    expect(reg.findClosest("Shell_Exec")).toBe("shell_exec");
    expect(reg.findClosest("shell-exec")).toBe("shell_exec");
    expect(reg.findClosest("SHELL_EXEC")).toBe("shell_exec");
    expect(reg.findClosest("shell exec")).toBe("shell_exec");
  });

  it("should fuzzy-match within 30% edit distance", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("file_read"));
    reg.register(makeTool("file_write"));
    reg.register(makeTool("shell_exec"));

    // "file_reed" → 1 edit from "file_read" (9 chars, 30% = 2.7)
    expect(reg.findClosest("file_reed")).toBe("file_read");

    // "shell_exce" → 2 edits from "shell_exec" (10 chars, 30% = 3)
    expect(reg.findClosest("shell_exce")).toBe("shell_exec");
  });

  it("should reject matches beyond 30% edit distance", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("shell_exec"));

    // "xyz" is too far from "shell_exec"
    expect(reg.findClosest("xyz")).toBeNull();

    // "completely_different" is too far
    expect(reg.findClosest("completely_different")).toBeNull();
  });

  it("should return best match among multiple candidates", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("file_read"));
    reg.register(makeTool("file_write"));

    // "file_reab" is 1 edit from file_read, 3 from file_write
    expect(reg.findClosest("file_reab")).toBe("file_read");
  });
});

// ---------------------------------------------------------------------------
// Deferred tool expansion (v6.4 OH2)
// ---------------------------------------------------------------------------

describe("deferred tool expansion", () => {
  it("getDefinitions excludes deferred tools when excludeDeferred=true", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("web_search"));
    reg.register(makeTool("gmail_send", { deferred: true }));
    reg.register(makeTool("gmail_read", { deferred: true }));

    const all = reg.getDefinitions();
    expect(all).toHaveLength(3);

    const nonDeferred = reg.getDefinitions(undefined, true);
    expect(nonDeferred).toHaveLength(1);
    expect(nonDeferred[0].function.name).toBe("web_search");
  });

  it("getDefinitions with name filter + excludeDeferred", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("web_search"));
    reg.register(makeTool("gmail_send", { deferred: true }));

    const filtered = reg.getDefinitions(["web_search", "gmail_send"], true);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].function.name).toBe("web_search");
  });

  it("getDeferredCatalog returns text catalog for deferred tools only", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("web_search"));
    reg.register(makeTool("gmail_send", { deferred: true }));
    reg.register(makeTool("gmail_read", { deferred: true }));

    const catalog = reg.getDeferredCatalog();
    expect(catalog).not.toBeNull();
    expect(catalog).toContain("[DEFERRED TOOLS]");
    expect(catalog).toContain("gmail_send");
    expect(catalog).toContain("gmail_read");
    expect(catalog).not.toContain("web_search");
  });

  it("getDeferredCatalog returns null when no deferred tools", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("web_search"));

    expect(reg.getDeferredCatalog()).toBeNull();
  });

  it("getDeferredCatalog respects name filter", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("gmail_send", { deferred: true }));
    reg.register(makeTool("gmail_read", { deferred: true }));

    const catalog = reg.getDeferredCatalog(["gmail_send"]);
    expect(catalog).toContain("gmail_send");
    expect(catalog).not.toContain("gmail_read");
  });

  it("get() returns deferred tool with deferred flag for expansion check", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("gmail_send", { deferred: true }));

    const tool = reg.get("gmail_send");
    expect(tool).toBeDefined();
    expect(tool!.deferred).toBe(true);
    expect(tool!.definition.function.parameters).toBeDefined();
  });

  it("get() returns non-deferred tool without deferred flag", () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("web_search"));

    const tool = reg.get("web_search");
    expect(tool).toBeDefined();
    expect(tool!.deferred).toBeUndefined();
  });

  it("execute() works on deferred tools (expansion unlocks execution)", async () => {
    const reg = new ToolRegistry();
    reg.register(makeTool("gmail_send", { deferred: true }));

    // Deferred tools can still be executed via registry — the deferral
    // only affects schema inclusion, not executability
    await expect(reg.execute("gmail_send", { input: "test" })).resolves.toBe(
      "ok",
    );
  });
});

// ---------------------------------------------------------------------------
// v7.6 Spine 4 — MCP annotation coverage push.
//
// Asserts every production tool has all 4 hints set EXPLICITLY (no relying
// on the conservative defaults from getToolAnnotations). Until this lands,
// audit-claim metrics segmenting by destructive-vs-readonly are muted by
// the unannotated population's collapse to "destructiveHint=true /
// readOnlyHint=false".
//
// Sources covered: builtin, WP, CRM, GWS. The MCP source registers
// upstream-defined schemas at runtime (xpoz/browser/etc.) — those are out
// of scope for this file because their hints come from the upstream
// definition, not our codebase.
// ---------------------------------------------------------------------------

// Every tool a real production deployment could register, across all
// ToolSources we own. (MCP source registers upstream-defined schemas at
// runtime — out of scope.)
const ALL_TOOLS: Tool[] = [
  // BuiltinToolSource family
  ...BUILTIN_TOOLS,
  ...CRM_TOOLS,
  ...GWS_TOOLS,
  ...WP_TOOLS,
  // GoogleToolSource — gated on GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN
  gmailSendTool,
  gmailSearchTool,
  gmailReadTool,
  gdriveListTool,
  gdriveCreateTool,
  gdriveShareTool,
  gdriveDeleteTool,
  gdriveMoveTool,
  gdriveUploadTool,
  gdriveDownloadTool,
  calendarListTool,
  calendarCreateTool,
  calendarUpdateTool,
  gsheetsReadTool,
  gsheetsWriteTool,
  gdocsReadTool,
  gdocsReadFullTool,
  gdocsWriteTool,
  gdocsReplaceTool,
  gslidesReadTool,
  gslidesCreateTool,
  gtasksCreateTool,
  // MemoryToolSource — store and reflect only in its "all" mode
  memorySearchTool,
  memoryStoreTool,
  memoryReflectTool,
  memoryKgQueryTool,
  // SkillsToolSource — always available
  skillSaveTool,
  skillListTool,
  // v7.7 Spine 3 Phase 4 B2: dispatch surface (L1/L2/execute trio)
  skillDescribeTool,
  skillLoadTool,
  skillRunTool,
];

describe("MCP annotation coverage (v7.6 Spine 4)", () => {
  it("every production tool has all 4 MCP hints explicitly set (no defaults)", () => {
    const missing: string[] = [];
    for (const tool of ALL_TOOLS) {
      const fields: Array<keyof Tool> = [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ];
      const absent = fields.filter((f) => tool[f] === undefined);
      if (absent.length > 0) {
        missing.push(`${tool.name}: missing [${absent.join(", ")}]`);
      }
    }
    if (missing.length > 0) {
      throw new Error(
        `Tools missing MCP annotations:\n  ${missing.join("\n  ")}`,
      );
    }
  });

  it("readOnlyHint=true implies destructiveHint=false (logical invariant)", () => {
    for (const tool of ALL_TOOLS) {
      if (tool.readOnlyHint === true) {
        expect(
          tool.destructiveHint,
          `${tool.name} is readOnly but destructiveHint is not false`,
        ).toBe(false);
      }
    }
  });

  it("requiresConfirmation=true implies readOnlyHint!=true (logical invariant)", () => {
    for (const tool of ALL_TOOLS) {
      if (tool.requiresConfirmation === true) {
        expect(
          tool.readOnlyHint,
          `${tool.name} requiresConfirmation but is marked readOnly`,
        ).not.toBe(true);
      }
    }
  });

  it("riskTier='high' implies destructiveHint=true (logical invariant)", () => {
    for (const tool of ALL_TOOLS) {
      if (tool.riskTier === "high") {
        expect(
          tool.destructiveHint,
          `${tool.name} has riskTier=high but destructiveHint is not true`,
        ).toBe(true);
      }
    }
  });

  it("getToolAnnotations returns no defaults for any production tool", () => {
    // Defensive cross-check: if any field falls back to the default branch
    // in getToolAnnotations (e.g., openWorldHint defaulting to true via ??),
    // it means the source tool didn't set that field. The above test catches
    // this directly; this is the consumer-side mirror.
    const defaultFallbacks: string[] = [];
    for (const tool of ALL_TOOLS) {
      const a = getToolAnnotations(tool);
      if (a.readOnlyHint && tool.readOnlyHint === undefined) {
        defaultFallbacks.push(`${tool.name}: readOnly fell back to default`);
      }
      // Same for destructive — check that the source field is set, not
      // that it matches the default value.
      const fields = [
        "readOnlyHint",
        "destructiveHint",
        "idempotentHint",
        "openWorldHint",
      ] as const;
      for (const f of fields) {
        if (tool[f] === undefined) {
          defaultFallbacks.push(`${tool.name}: ${f} relied on default`);
        }
      }
    }
    if (defaultFallbacks.length > 0) {
      throw new Error(
        `Tools relying on getToolAnnotations defaults:\n  ${defaultFallbacks.slice(0, 10).join("\n  ")}`,
      );
    }
  });

  it("coverage statistic — production tool count must be exactly tracked", () => {
    // Round-1 audit W3 fix (Spine 4): pin exact count. Loose `>= 180` allowed
    // up to 6 tools to silently regress out of the registry. If a new tool is
    // added or removed, this test trips and the maintainer must update the
    // expected count intentionally — same forcing-function as the syntactic
    // regex-source guards used in earlier spines.
    // 2026-05-15: 186 → 188 (queue #17 — batch_write + batch_delete added).
    // 2026-05-19: 188 → 189 (v7.7 Spine 1 Phase 2a — submit_report added).
    // 2026-05-19: 189 → 192 (v7.7 Spine 3 Phase 4 B2 — skill_describe +
    //                        skill_load + skill_run added per spec §7 L1/L2/exec).
    // 2026-06-23: 192 → 194 (X backend-router — tweet_post + tweet_probe added,
    //                        native replacement for ad-hoc Playwright X scripts).
    // 2026-06-23: 194 → 195 (X read path — tweet_mentions added).
    // 2026-07-05: 195 → 194 (efficiency-audit Phase 1 — jarvis_init one-shot removed).
    // 2026-07-05: 194 → 191 (hardening sweep — SOCIAL_PUBLISH stub removed: 3 tools).
    // 2026-08-23: 191 → 192 (usability Phase 3.1 — data_summarize core tool).
    // 2026-09-11: 192 → 193 (email_verify — TS closed-box SMTP mailbox verifier).
    // 2026-09-29: 193 → 194 (run_schedule — run an existing schedule now).
    // 2026-10-06: 194 → 193 (northstar_sync retired with the COMMIT app).
    // 2026-10-15: 193 → 194 (expand_read — Expand fetch + Highlights with citation links).
    // 2026-10-22: 194 → 195 (jina_search — Jina search with optional page text, queue 4ah).
    // 2026-11-11: 195 → 196 (ritual_read — full text of past rituals / scheduled reports).
    // 2026-12-21: 196 → 198 (get_schedule + update_schedule — show one schedule in full, edit it in place).
    expect(ALL_TOOLS.length).toBe(198);
  });

  // ──────────────────────────────────────────────────────────────────
  // Sprint 1 R-2 — Tool description length guardrail
  // ──────────────────────────────────────────────────────────────────
  //
  // Smaller tool descriptions = smaller prompts on every fast turn = faster
  // TTFT. T-02 baseline showed mean 50.7 tools loaded per fast task; if mean
  // description is 1500 chars (~375 tokens), catalog is ~19K tokens/task.
  // The guardrail forces any tool above DESC_THRESHOLD to be either trimmed
  // OR explicitly exempted with a reason — same forcing-function as the
  // count invariant above. Bulk trimming of currently-exempted tools is
  // queued for Sprint 2 (see TOOL_DESC_EXCEPTIONS entries below).
  //
  // Threshold of 1500 chars is the current conservative bar — high enough
  // that none of today's truly-load-bearing tool descriptions need surgery.
  // Sprint 2 can lower it once exceptions are trimmed.

  const DESC_THRESHOLD = 1500;
  // Sprint 2 target: lower DESC_THRESHOLD to 1200 once the exception list is
  // trimmed. The current 1500 produces a manageable list (16 outliers); 1200
  // would surface 11 additional tools that are reasonable trim candidates.

  // Exceptions: tool names that legitimately exceed DESC_THRESHOLD. Each
  // entry has a `maxLen` (per-tool ceiling) AND `reason`. The per-tool
  // ceiling closes a one-sided guardrail: without it, an already-exempted
  // tool could grow without bound (audit W1). `maxLen` is the current
  // length + a small slack; growth past it requires either a deliberate
  // raise or a trim — same forcing function as the exact-count test above.
  const TOOL_DESC_EXCEPTIONS: Record<
    string,
    { maxLen: number; reason: string }
  > = {
    // 15 outliers as of 2026-05-23 (Sprint 1 R-2 ship). Each retains its
    // detailed description because it encodes load-bearing routing/safety
    // semantics the LLM consults turn-by-turn (permanent-vs-transient error
    // policy, safety aborts, parent-FK resolution, batch caps, idempotency,
    // confirmation flows, etc.).
    //
    // Sprint 2 first targets the >2500-char outliers — halving those three
    // alone trims ~5400 chars from the catalog. maxLen = current_len plus a small
    // slack (lets minor edits pass without re-tripping the test).
    video_html_compose: {
      maxLen: 5350,
      reason: "HTML/CSS composition rules + render policy",
    },
    infographic_generate: {
      maxLen: 2601,
      reason: "chart taxonomy + spec validation + format constraints",
    },
    google_workspace_cli: {
      maxLen: 2644,
      reason: "dispatch routing across Google Workspace APIs",
    },
    submit_report: {
      maxLen: 2350,
      reason: "quality-gate ritual instructions for report drafts",
    },
    wp_publish: {
      maxLen: 2350,
      reason: "WordPress publish policy + idempotency rules",
    },
    hf_generate: {
      maxLen: 2067,
      reason: "HuggingFace task taxonomy + model selection guidance",
    },
    user_fact_set: {
      maxLen: 1977,
      reason: "fact-persistence policy + conflict-resolution rules",
    },
    gdrive_download: {
      maxLen: 1900,
      reason: "binary-vs-export disambiguation + size limits",
    },
    skill_run: {
      maxLen: 1795,
      reason: "skill invocation contract + arg-validation rules",
    },
    jarvis_file_write: {
      // 2026-09-01: +63 for the standing-orders refusal line (directives/ is
      // refused here — use jarvis_propose_directive). Eval gate PASS 64.38.
      maxLen: 2413,
      reason:
        "KB write policy + tag conventions + path rules + provenance rule (usability Phase 3.2)",
    },
    gsheets_write: {
      maxLen: 1950,
      reason:
        "2D-array contract + dedup + append/overwrite modes + provenance rule (usability Phase 3.2)",
    },
    jarvis_file_read: {
      maxLen: 1950,
      reason: "KB read modes (by path vs by tags) + result shape",
    },
    jarvis_files_batch_write: {
      maxLen: 1668,
      reason: "batch write contract + cap + partial-error policy",
    },
    jarvis_files_batch_delete: {
      // 2026-09-01: +48 — directives/ dropped from the precious list and named
      // as refused outright (STANDING_ORDERS_PROTECTED).
      maxLen: 1746,
      reason: "batch delete contract + confirmation + precious-path scan",
    },
    gemini_research: {
      maxLen: 1597,
      reason: "Gemini Q&A research mode + document reference shape",
    },
    run_schedule: {
      maxLen: 1550,
      reason: "run-now contract + refusal cases + extra-run-not-re-send rule",
    },
  };

  it("every production tool has description ≤ DESC_THRESHOLD chars OR is documented in TOOL_DESC_EXCEPTIONS", () => {
    const violations: Array<{ name: string; len: number }> = [];
    for (const tool of ALL_TOOLS) {
      const desc = tool.definition.function.description ?? "";
      const name = tool.definition.function.name;
      if (desc.length > DESC_THRESHOLD && !(name in TOOL_DESC_EXCEPTIONS)) {
        violations.push({ name, len: desc.length });
      }
    }
    if (violations.length > 0) {
      throw new Error(
        `${violations.length} tool description(s) exceed ${DESC_THRESHOLD} chars without exception:\n  ` +
          violations
            .sort((a, b) => b.len - a.len)
            .map((v) => `${v.name} (${v.len} chars)`)
            .join("\n  ") +
          `\n\nEither trim the description, or add an entry to TOOL_DESC_EXCEPTIONS with { maxLen, reason }.`,
      );
    }
  });

  it("documented exceptions are still valid (each references a tool in ALL_TOOLS)", () => {
    const allToolNames = new Set(
      ALL_TOOLS.map((t) => t.definition.function.name),
    );
    const stale = Object.keys(TOOL_DESC_EXCEPTIONS).filter(
      (n) => !allToolNames.has(n),
    );
    if (stale.length > 0) {
      throw new Error(
        `Stale entries in TOOL_DESC_EXCEPTIONS (no matching tool):\n  ` +
          stale.join("\n  ") +
          `\n\nRemove these entries from the exception list.`,
      );
    }
  });

  it("exempted tools must actually exceed DESC_THRESHOLD (no stale 'safety net' entries)", () => {
    // Catches the dual case: a tool was exempted, later trimmed below
    // threshold, but the exception was forgotten. Forces clean-up.
    const tooSmall: Array<{ name: string; len: number }> = [];
    for (const tool of ALL_TOOLS) {
      const name = tool.definition.function.name;
      if (name in TOOL_DESC_EXCEPTIONS) {
        const desc = tool.definition.function.description ?? "";
        if (desc.length <= DESC_THRESHOLD) {
          tooSmall.push({ name, len: desc.length });
        }
      }
    }
    if (tooSmall.length > 0) {
      throw new Error(
        `Exempted tools no longer exceed ${DESC_THRESHOLD} chars (exception is stale):\n  ` +
          tooSmall.map((v) => `${v.name} (${v.len} chars)`).join("\n  ") +
          `\n\nRemove these tools from TOOL_DESC_EXCEPTIONS.`,
      );
    }
  });

  it("exempted tools must not exceed their per-entry maxLen (drift cap — audit W1)", () => {
    // Closes the one-sided guardrail: without this, an already-exempted
    // tool's description could grow without bound while the other three
    // tests still pass. Per-entry maxLen forces a deliberate raise (and
    // implicit re-review) any time a long description gets longer.
    const overgrown: Array<{ name: string; len: number; maxLen: number }> = [];
    for (const tool of ALL_TOOLS) {
      const name = tool.definition.function.name;
      const entry = TOOL_DESC_EXCEPTIONS[name];
      if (entry) {
        const desc = tool.definition.function.description ?? "";
        if (desc.length > entry.maxLen) {
          overgrown.push({ name, len: desc.length, maxLen: entry.maxLen });
        }
      }
    }
    if (overgrown.length > 0) {
      throw new Error(
        `Exempted tool description(s) grew past their per-entry maxLen:\n  ` +
          overgrown
            .map((v) => `${v.name}: ${v.len} chars (cap ${v.maxLen})`)
            .join("\n  ") +
          `\n\nEither trim back below maxLen, or deliberately raise maxLen in TOOL_DESC_EXCEPTIONS.`,
      );
    }
  });

  // ──────────────────────────────────────────────────────────────────
  // 2026-07-05 efficiency audit — registry hygiene (Phase 0.8)
  // ──────────────────────────────────────────────────────────────────

  it("every tool's registry key matches its LLM-visible definition name", () => {
    // Every tool declares its name TWICE: `name` (registry key) and
    // `definition.function.name` (what the LLM sees and calls) — hand-synced
    // across all 195 tools with nothing guarding equality until now. A drift
    // registers the tool under one name while the LLM calls another, landing
    // in "Unknown tool" (or a fuzzy findClosest recovery to a DIFFERENT tool).
    const mismatched: string[] = [];
    for (const tool of ALL_TOOLS) {
      if (tool.name !== tool.definition.function.name) {
        mismatched.push(
          `${tool.name} (registry) ≠ ${tool.definition.function.name} (definition)`,
        );
      }
    }
    if (mismatched.length > 0) {
      throw new Error(`Tool name drift:\n  ${mismatched.join("\n  ")}`);
    }
  });

  it("every deferred tool is reachable through the chat scope universe", () => {
    // A `deferred: true` tool only surfaces when a scope group activates it.
    // If it's absent from getAllAvailableTools (all env flags on), no chat
    // message can EVER load it — the known "tool doesn't exist at runtime"
    // bug class. Ritual/runner-only tools that are deliberately not
    // chat-reachable belong in the exceptions list below WITH a reason.
    const CHAT_UNREACHABLE_EXCEPTIONS: Record<string, string> = {
      // Ritual-only: the evolution ritual passes these in its explicit tools
      // list (rituals/evolution.ts) with skipDeferral — never meant for chat.
      evolution_get_data: "evolution ritual explicit tools list",
      evolution_deactivate_skill: "evolution ritual explicit tools list",
      // Hindsight-gated (MemoryToolSource) + consumed by the V8.2
      // reconciliation tool list, not chat scope. Hindsight is demoted
      // (HINDSIGHT_ENABLED=false), so there is no live path regardless.
      memory_kg_query: "V8.2 reconciliation list; Hindsight-gated source",
      // V8.3 gated-capability backing tool (lib/v8-3/seed.ts), dormant by
      // design behind V83_ENABLED.
      skill_run: "V8.3 gated capability backing; dormant by design",
      // skill_describe and skill_load are in CORE_TOOLS, so they need no
      // entry in this list.
    };
    const universe = getAllAvailableTools({
      hasGoogle: true,
      hasWordpress: true,
      hasMemory: true,
      hasCrm: true,
    });
    const unreachable: string[] = [];
    for (const tool of ALL_TOOLS) {
      if (!tool.deferred) continue;
      if (CHAT_UNREACHABLE_EXCEPTIONS[tool.name]) continue;
      if (!universe.has(tool.name)) unreachable.push(tool.name);
    }
    if (unreachable.length > 0) {
      throw new Error(
        `Deferred tool(s) missing from the chat scope universe (unreachable from chat):\n  ` +
          unreachable.join("\n  ") +
          `\n\nAdd them to a scope group in src/messaging/scope.ts, or list them in CHAT_UNREACHABLE_EXCEPTIONS with a reason.`,
      );
    }
  });
});

describe("evidence corpus typing (usability Phase 3 — R1 C4, R2 C-1/C-4, R3 C-4/C-5/C-6 pins)", () => {
  async function setup() {
    const { enterRunToolContext } = await import("./rule-of-two.js");
    const { _resetToolEvidence, takeToolEvidence } = await import(
      "../lib/v8-4/numbers.js"
    );
    _resetToolEvidence();
    const reg = new ToolRegistry();
    return { reg, enterRunToolContext, takeToolEvidence };
  }

  it("evidence is an ALLOW-LIST by what the tool does: shell_exec (readOnlyHint:false) counts, humanize_text (readOnlyHint:true) does not, errors never", async () => {
    const { reg, enterRunToolContext, takeToolEvidence } = await setup();
    const add = (name: string, ro: boolean, out: string) => {
      const t = makeTool(name);
      (t as { readOnlyHint?: boolean }).readOnlyHint = ro;
      t.execute = async () => out;
      reg.register(t);
    };
    add("shell_exec", false, '{"stdout":"94 filas procesadas\\n","exit_code":0}');
    add("humanize_text", true, '{"result":"Procesamos 94 filas de ventas."}');
    add("memory_search", true, "recuerdo: 9400000 de ingresos");
    add("market_watchlist_add", false, "added 777777 rows");
    add("web_read", false, "Error: connection refused to 10.0.94.0 after 9400000 ms");
    add("file_read", true, '{"error": "ENOENT 9400000"}');
    await enterRunToolContext("t-ev", async () => {
      for (const n of ["shell_exec", "humanize_text", "memory_search", "market_watchlist_add", "web_read", "file_read"])
        await reg.execute(n, {});
    });
    expect(takeToolEvidence("t-ev")).toEqual(['{"stdout":"94 filas procesadas\\n","exit_code":0}']);
  });

  it("a read of an artifact THIS run wrote — by path, parent dir, stem, or created id — is not evidence; a rejected write registers nothing", async () => {
    const { reg, enterRunToolContext, takeToolEvidence } = await setup();
    const add = (name: string, out: (a: Record<string, unknown>) => string) => {
      const t = makeTool(name);
      (t as { readOnlyHint?: boolean }).readOnlyHint = false;
      t.execute = async (a) => out(a);
      reg.register(t);
    };
    add("jarvis_file_write", (a) => (a.path === "rejected/x.md" ? '{"error":"Escritura rechazada"}' : '{"success":true}'));
    add("jarvis_file_read", () => "Ventas: $9,400,000");
    add("grep", () => "proyectos/notas.md: $9,400,000");
    add("shell_exec", (a) => (String(a.command).includes("notas") ? "$9,400,000" : "independent 123456"));
    add("gslides_create", () => '{"presentation_id":"PRES12345678","url":"x"}');
    add("gslides_read", () => "slide says 7,700,000");
    await enterRunToolContext("t-lau", async () => {
      await reg.execute("jarvis_file_write", { path: "proyectos/notas.md", title: "N", content: "Ventas: $9,400,000" });
      await reg.execute("jarvis_file_read", { path: "proyectos/notas.md" });
      await reg.execute("grep", { pattern: "Ventas", path: "proyectos" });
      await reg.execute("shell_exec", { command: "cat $(find . -name 'notas*')" });
      await reg.execute("shell_exec", { command: "wc -l ventas.csv" });
      await reg.execute("gslides_create", { title: "Deck" });
      await reg.execute("gslides_read", { presentation_id: "PRES12345678" });
      await reg.execute("jarvis_file_write", { path: "rejected/x.md", title: "R", content: "x" });
      await reg.execute("jarvis_file_read", { path: "rejected/x.md" });
    });
    expect(takeToolEvidence("t-lau")).toEqual(["independent 123456", "Ventas: $9,400,000"]);
  });

  it("mailbox tool results (show / set-password / create, with and without `| head -12`) register through the real execute: seen and proven for the run", async () => {
    const { reg, enterRunToolContext, takeToolEvidence } = await setup();
    const mp = await import("../lib/v8-4/mailbox-passwords.js");
    const { passwordFingerprint } = await import("../lib/v8-4/password-gate.js");
    mp._resetMailboxPasswords();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const box = "box@example.test";
    // The tool's output: its lead lines, then print_verified_block.
    const lead: Record<string, string[]> = {
      show: [],
      "set-password": [`password rotated for ${box}`],
      create: [`created ${box}`, "credential file: /tmp/example-cred", "webmail: added to the webmail list"],
    };
    const block = (pw: string) => [
      "verified: IMAP login OK",
      `password: ${pw}`,
      "the password contains no look-alike characters (no l, I, 1, O, 0); copy and paste it rather than typing where possible",
      `login: ${box}`,
      "incoming: IMAP mail.example.test port 993 SSL/TLS",
      "outgoing: SMTP mail.example.test port 465 SSL/TLS",
      "ports 587 and 143 are not served by this server",
      "This is the ONLY valid password for this mailbox; every password shown earlier is dead.",
      "Tell the user exactly this value; do not run set-password again unless the user asks for a new password.",
    ];
    const pwOf = (command: string) =>
      `FakeTestPassWord${command.includes("head") ? "H" : "N"}${command.split(" ")[1].replace("-", "").slice(0, 4)}2345`;
    const t = makeTool("shell_exec");
    (t as { readOnlyHint?: boolean }).readOnlyHint = false;
    t.execute = async (a) => {
      const command = String(a.command);
      const sub = command.split(" ")[1].split(" ")[0];
      let lines = [...lead[sub], ...block(pwOf(command))];
      if (command.includes("| head -12")) lines = lines.slice(0, 12);
      return JSON.stringify({ stdout: lines.join("\n") + "\n", exit_code: 0 });
    };
    reg.register(t);
    const w = makeTool("file_write");
    w.execute = async () => '{"success":true}';
    reg.register(w);
    const commands = [
      "stalwart-inbox show box",
      "stalwart-inbox set-password box",
      "stalwart-inbox create box",
      "stalwart-inbox show box | head -12",
      "stalwart-inbox set-password box | head -12",
      "stalwart-inbox create box | head -12",
    ];
    expect(new Set(commands.map(pwOf)).size).toBe(commands.length);
    await enterRunToolContext("t-mail", async () => {
      for (const command of commands) await reg.execute("shell_exec", { command });
    });
    const proven = new Set(mp.provenPasswords("t-mail"));
    for (const command of commands) {
      const fp = passwordFingerprint(pwOf(command));
      expect(mp.isSeenPassword(fp)).toBe(true);
      expect(proven.has(fp)).toBe(true);
    }
    expect(takeToolEvidence("t-mail")).toHaveLength(commands.length);
    expect(mp.provenPasswords("t-mail").size).toBe(0); // freed with the evidence

    // A run that wrote a file first, and a command that targets it: no
    // figure evidence, but the login result still registers.
    const late = "stalwart-inbox set-password box | tee /tmp/box-notes.txt";
    await enterRunToolContext("t-mail-w", async () => {
      await reg.execute("file_write", { path: "/tmp/box-notes.txt", content: "x" });
      await reg.execute("shell_exec", { command: late });
    });
    expect(mp.provenPasswords("t-mail-w").has(passwordFingerprint(pwOf(late)))).toBe(true);
    expect(takeToolEvidence("t-mail-w")).toEqual([]);
    vi.restoreAllMocks();
  });
});

describe("writeTargetKeys — every row pinned (R4 audit W4-1)", () => {
  it("maps each write/create tool to its artifact key(s); short plain words are not keys", async () => {
    const { writeTargetKeys } = await import("./registry.js");
    const rows: Array<[string, Record<string, unknown>, string[]]> = [
      ["jarvis_file_write", { path: "p/a.md" }, ["p/a.md"]],
      ["jarvis_file_update", { path: "p/a.md" }, ["p/a.md"]],
      ["file_write", { path: "/tmp/x.csv" }, ["/tmp/x.csv"]],
      ["file_edit", { path: "/tmp/x.csv" }, ["/tmp/x.csv"]],
      ["jarvis_file_move", { old_path: "p/a.md", new_path: "q/b.md" }, ["p/a.md", "q/b.md"]],
      ["jarvis_files_batch_write", { files: [{ path: "p/a.md" }, { path: "p/b.md" }] }, ["p/a.md", "p/b.md"]],
      ["kb_batch_insert", { entries: [{ path: "kb/x.md" }] }, ["kb/x.md"]],
      ["kb_ingest_pdf_structured", { namespace: "plan-2027", pdf_path: "/tmp/amn.pdf" }, ["plan-2027", "/tmp/amn.pdf"]],
      ["gdocs_write", { document_id: "DOC12345678" }, ["DOC12345678"]],
      ["gdocs_replace", { document_id: "DOC12345678" }, ["DOC12345678"]],
      ["gsheets_write", { spreadsheet_id: "SHEET1234567" }, ["SHEET1234567"]],
      ["gdrive_upload", { file_id: "FILE12345678", name: "data" }, ["FILE12345678"]],
      ["file_convert", { input_path: "/tmp/in.md", output_path: "/tmp/out.pdf" }, ["/tmp/out.pdf"]],
      ["gdrive_upload", { name: "data" }, []], // a short plain word never poisons reads (W-4)
      ["jarvis_file_write", { path: "data" }, []], // neither does a short non-path key
      ["web_read", { url: "https://x" }, []],
    ];
    for (const [name, args, want] of rows) {
      expect(writeTargetKeys(name, args), name).toEqual(want);
    }
  });

  it("grep/glob/list_dir with NO path (cwd default) are not evidence once this run wrote something (R4 W4-2)", async () => {
    const { enterRunToolContext } = await import("./rule-of-two.js");
    const { _resetToolEvidence, takeToolEvidence } = await import("../lib/v8-4/numbers.js");
    _resetToolEvidence();
    const reg = new ToolRegistry();
    const w = makeTool("jarvis_file_write");
    w.execute = async () => '{"success":true}';
    const g = makeTool("grep");
    g.execute = async () => "proyectos/notas.md:3: 4820 unidades";
    reg.register(w);
    reg.register(g);
    await enterRunToolContext("t-grep", async () => {
      await reg.execute("grep", { pattern: "x" }); // before any write: evidence
      await reg.execute("jarvis_file_write", { path: "proyectos/notas.md", title: "n", content: "4820 unidades" });
      await reg.execute("grep", { pattern: "unidades" }); // defaulted path after a write: not evidence
      await reg.execute("grep", { pattern: "unidades", path: "/var/log" }); // explicit unrelated path: evidence
    });
    expect(takeToolEvidence("t-grep")).toHaveLength(2);
  });
});

describe("retired COMMIT sync stays retired (2026-10-06 regression lock)", () => {
  // Matched case-insensitively. The second entry stays banned although its
  // domain is still the live Supabase/pgvector host used by
  // non-model-visible code: a tool that must name the host narrows this entry.
  const RETIRED = ["northstar_sync", "mycommit", "COMMIT_ID"];
  const REGISTERED = ALL_TOOLS;

  it("no registered tool is named northstar_sync, nor in the scope universe", () => {
    expect(REGISTERED.map((t) => t.name)).not.toContain("northstar_sync");
    for (const hasGoogle of [true, false])
      expect(
        getAllAvailableTools({
          hasGoogle,
          hasWordpress: true,
          hasMemory: true,
          hasCrm: true,
        }).has("northstar_sync"),
      ).toBe(false);
  });

  it("no tool name, description, parameter or trigger phrase mentions the retired sync", () => {
    const hits: string[] = [];
    for (const t of REGISTERED) {
      const text = [
        t.name,
        t.definition.function.description ?? "",
        JSON.stringify(t.definition.function.parameters ?? {}),
        ...(t.triggerPhrases ?? []),
      ]
        .join("\n")
        .toLowerCase();
      for (const word of RETIRED)
        if (text.includes(word.toLowerCase())) hits.push(`${t.name}: ${word}`);
    }
    expect(hits).toEqual([]);
  });

  it("a stray call to the retired name is a clean refusal, never a fuzzy repair", async () => {
    const reg = new ToolRegistry();
    for (const t of REGISTERED) reg.register(t);
    expect(reg.findClosest("northstar_sync")).toBeNull();
    const out = await reg.execute("northstar_sync", {});
    expect(JSON.parse(out)).toEqual({ error: "Unknown tool: northstar_sync" });
  });

  it("the scope classifier system prompt does not mention the retired sync", () => {
    const prompt = CLASSIFIER_SYSTEM_PROMPT.toLowerCase();
    for (const word of RETIRED)
      expect(prompt).not.toContain(word.toLowerCase());
  });

  it("no KB-injection condition group lists a retired name", () => {
    // CONDITION_TOOL_GROUPS is module-private; probe it through conditionMatches
    // with a condition naming every current keyword plus the one the retired
    // entry used (`northstar`).
    const everyKeyword =
      "crm google wordpress coding browser schedule reporting research teaching social northstar commit";
    expect(conditionMatches(everyKeyword, ["web_search"])).toBe(true); // probe reaches the groups
    const retiredNames = RETIRED.flatMap((w) => [w, w.toLowerCase()]);
    for (const name of retiredNames)
      expect(conditionMatches(everyKeyword, [name])).toBe(false);
  });
});

describe("write-class outcome (queue 2026-10-08 late item 10)", () => {
  async function setup() {
    const { enterRunToolContext } = await import("./rule-of-two.js");
    const { _resetToolEvidence, takeWriteOutcome } = await import(
      "../lib/v8-4/numbers.js"
    );
    _resetToolEvidence();
    const reg = new ToolRegistry();
    const add = (name: string, exec: (a: Record<string, unknown>) => string) => {
      const t = makeTool(name);
      t.execute = async (a) => exec(a);
      reg.register(t);
    };
    return { reg, add, enterRunToolContext, takeWriteOutcome };
  }

  it("isWriteClassTool = every writeTargetKeys name + every CREATE name; shell_exec and reads are not write-class", async () => {
    const { isWriteClassTool, writeTargetKeys } = await import("./registry.js");
    const writes = [
      "jarvis_file_write", "jarvis_file_update", "file_write", "file_edit",
      "jarvis_file_move", "jarvis_files_batch_write", "kb_batch_insert",
      "kb_ingest_pdf_structured", "gdocs_write", "gdocs_replace",
      "gsheets_write", "gdrive_upload", "file_convert",
    ];
    const creates = [
      "gslides_create", "gdrive_create", "gtasks_create", "wp_publish",
      "wp_create_page", "memory_store",
    ];
    for (const n of [...writes, ...creates]) expect(isWriteClassTool(n), n).toBe(true);
    // One source: every write name resolves keys through the same table.
    for (const n of writes)
      expect(writeTargetKeys(n, { path: "p/a.md", old_path: "p/a.md", files: [{ path: "p/a.md" }], entries: [{ path: "p/a.md" }], namespace: "plan-2027", document_id: "DOC12345678", spreadsheet_id: "SHEET1234567", file_id: "FILE12345678", output_path: "/tmp/o.pdf" }).length, n).toBeGreaterThan(0);
    for (const n of ["shell_exec", "web_read", "jarvis_file_read", "file_read", "gslides_read", "constructor", "toString"])
      expect(isWriteClassTool(n), n).toBe(false);
  });

  it("records ok on a successful write; ok:false + a 300-char error digest on an {error} result and on an Error: string", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    add("file_write", () => '{"success":true}');
    add("file_edit", () => JSON.stringify({ error: `old_string not found ${"x".repeat(400)}` }));
    add("gdocs_write", () => "Error: document not found");
    await enterRunToolContext("t-w1", () => reg.execute("file_write", { path: "/tmp/a.md" }));
    expect(takeWriteOutcome("t-w1")).toEqual({ tool: "file_write", ok: true });
    await enterRunToolContext("t-w2", () => reg.execute("file_edit", { path: "/tmp/a.md" }));
    const w2 = takeWriteOutcome("t-w2");
    expect(w2).toMatchObject({ tool: "file_edit", ok: false });
    expect(w2!.error!.startsWith("old_string not found x")).toBe(true); // W2: the field, not the braces
    expect(w2!.error!).toHaveLength(300);
    await enterRunToolContext("t-w3", () => reg.execute("gdocs_write", { document_id: "DOC12345678" }));
    expect(takeWriteOutcome("t-w3")).toEqual({ tool: "gdocs_write", ok: false, error: "Error: document not found" });
  });

  it("a THROWN write is recorded ok:false with its message and still rethrows", async () => {
    const { reg, enterRunToolContext, takeWriteOutcome } = await setup();
    const t = makeTool("file_edit");
    t.execute = async () => {
      throw new Error("EACCES: permission denied");
    };
    reg.register(t);
    await expect(
      enterRunToolContext("t-w4", () => reg.execute("file_edit", { path: "/tmp/a.md" })),
    ).rejects.toThrow("EACCES");
    expect(takeWriteOutcome("t-w4")).toEqual({ tool: "file_edit", ok: false, error: "EACCES: permission denied" });
  });

  it("last wins (failed then ok = ok; ok then failed = failed); reads never overwrite it; nothing is recorded outside a run", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    add("file_edit", (a) => (a.path === "/tmp/bad.md" ? '{"error":"nope"}' : '{"success":true}'));
    add("web_read", () => '{"error":"timeout"}');
    await enterRunToolContext("t-w5", async () => {
      await reg.execute("file_edit", { path: "/tmp/bad.md" });
      await reg.execute("file_edit", { path: "/tmp/ok.md" });
      await reg.execute("web_read", { url: "https://x" });
    });
    expect(takeWriteOutcome("t-w5")).toEqual({ tool: "file_edit", ok: true });
    await enterRunToolContext("t-w6", async () => {
      await reg.execute("file_edit", { path: "/tmp/ok.md" });
      await reg.execute("file_edit", { path: "/tmp/bad.md" });
    });
    expect(takeWriteOutcome("t-w6")).toEqual({ tool: "file_edit", ok: false, error: "nope" });
    await reg.execute("file_edit", { path: "/tmp/bad.md" }); // no run context
    const { currentRunTaskId } = await import("./rule-of-two.js");
    expect(currentRunTaskId()).toBeUndefined();
    for (const id of ["t-w5", "t-w6", "", "undefined"]) expect(takeWriteOutcome(id)).toBeUndefined();
  });

  it("W1: an Unknown-tool refusal records ok:false for a write-class name, nothing for a read", async () => {
    const { reg, enterRunToolContext, takeWriteOutcome } = await setup();
    await enterRunToolContext("t-r1", async () => {
      await reg.execute("file_edit", { path: "/tmp/a.md" });
    });
    expect(takeWriteOutcome("t-r1")).toEqual({ tool: "file_edit", ok: false, error: "Unknown tool: file_edit" });
    await enterRunToolContext("t-r2", () => reg.execute("web_read", { url: "https://x" }));
    expect(takeWriteOutcome("t-r2")).toBeUndefined();
  });

  it("W1: a rendered-placeholder refusal records ok:false for a write-class name, nothing for a non-write", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    let ran = 0;
    add("gdocs_write", () => (ran++, '{"success":true}'));
    add("shell_exec", () => (ran++, "ok"));
    const out = await enterRunToolContext("t-r3", () =>
      reg.execute("gdocs_write", { document_id: "DOC12345678", content: "key [oculto · x]" }),
    );
    expect(out).toContain('"error"');
    const w = takeWriteOutcome("t-r3");
    expect(w).toMatchObject({ tool: "gdocs_write", ok: false });
    expect(w!.error!.startsWith("No ejecuté gdocs_write")).toBe(true);
    await enterRunToolContext("t-r4", () => reg.execute("shell_exec", { command: "echo [oculto · x]" }));
    expect(takeWriteOutcome("t-r4")).toBeUndefined();
    expect(ran).toBe(0);
  });

  it("W1: a secret-ref refusal records ok:false for a write-class name (forced), nothing for http_fetch (real path)", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    let ran = 0;
    add("file_edit", () => (ran++, '{"success":true}'));
    add("http_fetch", () => (ran++, "ok"));
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({
      error: JSON.stringify({ error: "no stored secret SECRET_NOPE" }),
      reason: "unknown_name",
    });
    await enterRunToolContext("t-r5", () => reg.execute("file_edit", { path: "/tmp/a.md" }));
    expect(takeWriteOutcome("t-r5")).toEqual({ tool: "file_edit", ok: false, error: "no stored secret SECRET_NOPE" });
    const out = await enterRunToolContext("t-r6", () =>
      reg.execute("http_fetch", { url: "https://x/{{SECRET_NOPE_ITEM10}}" }),
    );
    expect(out).toContain('"error"');
    expect(takeWriteOutcome("t-r6")).toBeUndefined();
    expect(ran).toBe(0);
  });

  // A failure that also carries its full summary, with `error` as the first
  // key: the error-result check flags it, so its targets are not run writes.
  it("an {error, summary} result is a failed write with the error line, and its targets are not run writes", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { hasRunWrites } = await import("../lib/v8-4/numbers.js");
    const line = "ingest incomplete: 1 of 2 chunks written, 1 failed, 0 rejected as noise";
    add("kb_ingest_pdf_structured", () =>
      JSON.stringify({ error: line, summary: "kb_ingest_pdf_structured: /tmp/amn.pdf\n  Inserted: 1 | Rejected (noise): 0 | Failed: 1" }),
    );
    await enterRunToolContext("t-k1", () =>
      reg.execute("kb_ingest_pdf_structured", { namespace: "plan-2027", pdf_path: "/tmp/amn.pdf" }),
    );
    expect(hasRunWrites("t-k1")).toBe(false);
    expect(takeWriteOutcome("t-k1")).toEqual({ tool: "kb_ingest_pdf_structured", ok: false, error: line });
  });

  // The batch write reports a partial failure as {success:false, total, ok,
  // errors, results:[{path, status, error?}]}: that is a failed write, with a
  // short text built from the envelope's own fields, never its raw JSON.
  const PARTIAL_BATCH = JSON.stringify({
    success: false,
    total: 3,
    ok: 1,
    errors: 2,
    results: [
      { path: "notes/a.md", status: "ok" },
      { path: "notes/b.md", status: "error", error: "path must end with .md" },
      { path: "notes/c.md", status: "rejected", error: "unverified figure" },
    ],
  });
  const BATCH_FILES = { files: [{ path: "notes/a.md" }, { path: "notes/b.md" }, { path: "notes/c.md" }] };

  it("a write that reports success:false is a failed write; the text is the envelope's error, its counts, or a plain sentence", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const shapes: Record<string, string> = {
      batch: PARTIAL_BATCH,
      error: JSON.stringify({ success: false, error: "quota" }),
      emptyError: JSON.stringify({ success: false, error: "", total: 2, errors: 1, results: [] }),
      counts: JSON.stringify({ success: false, total: 2, ok: 1, errors: 1, results: [{ path: "notes/b.md", status: "error" }] }),
      plain: JSON.stringify({ success: false }),
    };
    add("jarvis_files_batch_write", (a) => shapes[a.shape as string]!);
    const outcome = async (shape: string) => {
      const out = await enterRunToolContext(`t-s-${shape}`, () =>
        reg.execute("jarvis_files_batch_write", { ...BATCH_FILES, shape }),
      );
      expect(out).toBe(shapes[shape]); // the model receives the tool's own result
      return takeWriteOutcome(`t-s-${shape}`);
    };
    const failed = (error: string) => ({ tool: "jarvis_files_batch_write", ok: false, error });
    expect(await outcome("batch")).toEqual(failed("2 of 3 items failed: path must end with .md"));
    expect(await outcome("error")).toEqual(failed("quota"));
    expect(await outcome("emptyError")).toEqual(failed("1 of 2 items failed"));
    expect(await outcome("counts")).toEqual(failed("1 of 2 items failed"));
    expect(await outcome("plain")).toEqual(failed("the tool reported success: false"));
  });

  it("no success field, success true, a non-JSON or array result and the string \"false\" stay ok; an empty {error} as the first key stays failed", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const shapes: Record<string, string> = {
      noField: JSON.stringify({ path: "/tmp/a.md", bytes_written: 3 }),
      ok: JSON.stringify({ success: true, total: 1, ok: 1, errors: 0, results: [] }),
      text: "written 2 files",
      array: JSON.stringify([{ success: false }]),
      stringFalse: JSON.stringify({ success: "false" }),
      emptyError: JSON.stringify({ error: "" }),
    };
    add("file_write", (a) => shapes[a.shape as string]!);
    const outcome = async (shape: string) => {
      await enterRunToolContext(`t-n-${shape}`, () => reg.execute("file_write", { path: "/tmp/a.md", shape }));
      return takeWriteOutcome(`t-n-${shape}`);
    };
    for (const shape of ["noField", "ok", "text", "array", "stringFalse"])
      expect(await outcome(shape), shape).toEqual({ tool: "file_write", ok: true });
    expect(await outcome("emptyError")).toEqual({ tool: "file_write", ok: false, error: "" });
  });

  it("a success:false batch still counts its paths as run writes and still counts as a returned call in the metrics", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { hasRunWrites, peekToolEvidence } = await import("../lib/v8-4/numbers.js");
    const { toolMetrics } = await import("../observability/tool-metrics.js");
    add("jarvis_files_batch_write", () => PARTIAL_BATCH);
    add("jarvis_file_read", (a) => `file ${String(a.path)}: 41 rows`);
    const before = toolMetrics.getStats("jarvis_files_batch_write");
    await enterRunToolContext("t-p1", async () => {
      await reg.execute("jarvis_files_batch_write", BATCH_FILES);
      await reg.execute("jarvis_file_read", { path: "notes/a.md" }); // its own write: not evidence
      await reg.execute("jarvis_file_read", { path: "other/z.md" }); // an unrelated read: evidence
    });
    expect(hasRunWrites("t-p1")).toBe(true);
    expect(peekToolEvidence("t-p1")).toEqual(["file other/z.md: 41 rows"]);
    const after = toolMetrics.getStats("jarvis_files_batch_write")!;
    expect(after.successes - (before?.successes ?? 0)).toBe(1);
    expect(after.failures - (before?.failures ?? 0)).toBe(0);
    expect(takeWriteOutcome("t-p1")).toMatchObject({ tool: "jarvis_files_batch_write", ok: false });
  });

  it("a non-write evidence tool may carry success:false as data: still evidence, no write outcome", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { peekToolEvidence } = await import("../lib/v8-4/numbers.js");
    const data = JSON.stringify({ success: false, retries: 0, count: 7 });
    add("srv__read", () => data);
    await enterRunToolContext("t-p2", () => reg.execute("srv__read", { id: "x" }));
    expect(peekToolEvidence("t-p2")).toEqual([data]);
    expect(takeWriteOutcome("t-p2")).toBeUndefined();
  });

  // gsheets_write is write-class by its target-key row, wp_create_page by the
  // create-tool name pattern: neither is the batch write.
  it("a success:false result from any write-class tool, not only the batch write, is a failed write with its error", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { isWriteClassTool } = await import("./registry.js");
    const result = JSON.stringify({ success: false, error: "x" });
    add("gsheets_write", () => result);
    add("wp_create_page", () => result);
    expect(isWriteClassTool("gsheets_write")).toBe(true);
    expect(isWriteClassTool("wp_create_page")).toBe(true);
    await enterRunToolContext("t-o1", () => reg.execute("gsheets_write", { spreadsheet_id: "SHEET1234567" }));
    expect(takeWriteOutcome("t-o1")).toEqual({ tool: "gsheets_write", ok: false, error: "x" });
    await enterRunToolContext("t-o2", () => reg.execute("wp_create_page", { title: "t" }));
    expect(takeWriteOutcome("t-o2")).toEqual({ tool: "wp_create_page", ok: false, error: "x" });
  });

  it("success of 0 or null is not success:false: the write stays ok", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const shapes: Record<string, string> = {
      zero: JSON.stringify({ success: 0 }),
      null: JSON.stringify({ success: null }),
    };
    add("file_write", (a) => shapes[a.shape as string]!);
    for (const shape of ["zero", "null"]) {
      await enterRunToolContext(`t-z-${shape}`, () => reg.execute("file_write", { path: "/tmp/a.md", shape }));
      expect(takeWriteOutcome(`t-z-${shape}`), shape).toEqual({ tool: "file_write", ok: true });
    }
  });

  it("counts that are not numbers give the plain sentence; null items and an object error give the counts text alone", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const shapes: Record<string, string> = {
      textCounts: JSON.stringify({ success: false, errors: "2", total: "3" }),
      odd: JSON.stringify({ success: false, errors: 1, total: 2, results: [null, { path: "notes/b.md", error: { code: 5 } }] }),
    };
    add("jarvis_files_batch_write", (a) => shapes[a.shape as string]!);
    const outcome = async (shape: string) => {
      await enterRunToolContext(`t-c-${shape}`, () =>
        reg.execute("jarvis_files_batch_write", { ...BATCH_FILES, shape }),
      );
      return takeWriteOutcome(`t-c-${shape}`);
    };
    expect(await outcome("textCounts")).toEqual({ tool: "jarvis_files_batch_write", ok: false, error: "the tool reported success: false" });
    expect(await outcome("odd")).toEqual({ tool: "jarvis_files_batch_write", ok: false, error: "1 of 2 items failed" });
  });

  // A top-level `error` that is not the first key still fails the write when
  // it is a non-empty string or a non-null object.
  it("an error field after other keys fails the write: text is the string, the object's message, or the error value's JSON, capped", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const shapes: Record<string, string> = {
      message: JSON.stringify({ ref: "r1", http_status: 403, error: { code: "c1", message: "not allowed" } }),
      noMessage: JSON.stringify({ ref: "r1", http_status: 500, error: { code: "c2", data: { status: 500 } } }),
      emptyMessage: JSON.stringify({ ref: "r1", error: { code: "c3", message: "" } }),
      string: JSON.stringify({ ref: "r1", http_status: 502, error: "bad gateway" }),
      long: JSON.stringify({ ref: "r1", error: `gateway ${"y".repeat(400)}` }),
      spaces: JSON.stringify({ ref: "r1", http_status: 500, error: "   " }),
      numberMessage: JSON.stringify({ ref: "r1", error: { message: 5 } }),
    };
    add("gdocs_write", (a) => shapes[a.shape as string]!);
    const outcome = async (shape: string) => {
      const out = await enterRunToolContext(`t-f-${shape}`, () =>
        reg.execute("gdocs_write", { document_id: "DOC12345678", shape }),
      );
      expect(out).toBe(shapes[shape]); // the model receives the tool's own result
      return takeWriteOutcome(`t-f-${shape}`);
    };
    const failed = (error: string) => ({ tool: "gdocs_write", ok: false, error });
    expect(await outcome("message")).toEqual(failed("not allowed"));
    expect(await outcome("noMessage")).toEqual(failed('{"code":"c2","data":{"status":500}}'));
    expect(await outcome("emptyMessage")).toEqual(failed('{"code":"c3","message":""}'));
    expect(await outcome("string")).toEqual(failed("bad gateway"));
    const long = await outcome("long");
    expect(long).toMatchObject({ tool: "gdocs_write", ok: false });
    expect(long!.error!.startsWith("gateway yyy")).toBe(true);
    expect(long!.error!).toHaveLength(300);
    expect(await outcome("spaces")).toEqual(failed("   "));
    expect(await outcome("numberMessage")).toEqual(failed('{"message":5}'));
  });

  it("an object error as the first key records the raw result text", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const result = JSON.stringify({ error: { message: "m" }, x: 1 });
    add("gdocs_write", () => result);
    await enterRunToolContext("t-of1", () => reg.execute("gdocs_write", { document_id: "DOC12345678" }));
    expect(takeWriteOutcome("t-of1")).toEqual({ tool: "gdocs_write", ok: false, error: '{"error":{"message":"m"},"x":1}' });
  });

  it("an empty, null, number, boolean or array error, a nested error, registry_error, an errors count, an array result and plain text stay ok", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const shapes: Record<string, string> = {
      empty: JSON.stringify({ ref: "r1", http_status: 500, error: "" }),
      null: JSON.stringify({ ref: "r1", http_status: 500, error: null }),
      none: JSON.stringify({ written: true, document_id: "DOC12345678" }),
      number: JSON.stringify({ ref: "r1", error: 5 }),
      boolean: JSON.stringify({ ref: "r1", error: true }),
      list: JSON.stringify({ ref: "r1", error: ["x"] }),
      nested: JSON.stringify({ result: { error: "x" } }),
      registryError: JSON.stringify({ path: "/tmp/a.md", bytes_written: 3, registry_error: "db locked" }),
      errorsCount: JSON.stringify({ total: 3, ok: 1, errors: 2 }),
      array: JSON.stringify([{ ref: "r1", error: "x" }]),
      text: "written; error: none",
    };
    add("gdocs_write", (a) => shapes[a.shape as string]!);
    for (const shape of Object.keys(shapes)) {
      await enterRunToolContext(`t-k-${shape}`, () =>
        reg.execute("gdocs_write", { document_id: "DOC12345678", shape }),
      );
      expect(takeWriteOutcome(`t-k-${shape}`), shape).toEqual({ tool: "gdocs_write", ok: true });
    }
  });

  it("a result with both success:false and an error object keeps the success:false text", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    add("gdocs_write", () => JSON.stringify({ success: false, error: { message: "m1" } }));
    await enterRunToolContext("t-b1", () => reg.execute("gdocs_write", { document_id: "DOC12345678" }));
    expect(takeWriteOutcome("t-b1")).toEqual({ tool: "gdocs_write", ok: false, error: "the tool reported success: false" });
  });

  it("an empty-object error field after other keys fails the write with the text {}", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    add("gdocs_write", () => JSON.stringify({ ref: "r1", http_status: 500, error: {} }));
    await enterRunToolContext("t-e1", () => reg.execute("gdocs_write", { document_id: "DOC12345678" }));
    expect(takeWriteOutcome("t-e1")).toEqual({ tool: "gdocs_write", ok: false, error: "{}" });
  });

  it("a write failed by a later error field still records its target as a run write; a non-write tool with that result records no outcome and stays evidence", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { hasRunWrites, peekToolEvidence } = await import("../lib/v8-4/numbers.js");
    const result = JSON.stringify({ ref: "r1", http_status: 403, error: { message: "not allowed" } });
    add("gdocs_write", () => result);
    add("srv__read", () => result);
    await enterRunToolContext("t-g1", () => reg.execute("gdocs_write", { document_id: "DOC12345678" }));
    expect(hasRunWrites("t-g1")).toBe(true);
    expect(takeWriteOutcome("t-g1")).toEqual({ tool: "gdocs_write", ok: false, error: "not allowed" });
    await enterRunToolContext("t-g2", () => reg.execute("srv__read", { id: "x" }));
    expect(peekToolEvidence("t-g2")).toEqual([result]);
    expect(takeWriteOutcome("t-g2")).toBeUndefined();
  });

  it("the call's target keys reach the store: another write tool on the same target repairs a failure, another tool on another target leaves it kept", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { takeHiddenWriteFailures } = await import("../lib/v8-4/numbers.js");
    add("file_edit", () => '{"error":"old text not found"}');
    add("file_write", () => '{"success":true}');
    add("wp_create_post", () => '{"error":"rejected"}');
    add("jarvis_file_write", () => '{"success":true}');
    await enterRunToolContext("t-h1", async () => {
      await reg.execute("file_edit", { path: "/tmp/p.md" });
      await reg.execute("file_write", { path: "/tmp/p.md" });
    });
    expect(takeHiddenWriteFailures("t-h1")).toBeUndefined();
    expect(takeWriteOutcome("t-h1")).toEqual({ tool: "file_write", ok: true });
    await enterRunToolContext("t-h2", async () => {
      await reg.execute("wp_create_post", { title: "t" });
      await reg.execute("jarvis_file_write", { path: "notes/a.md" });
    });
    expect(takeHiddenWriteFailures("t-h2")).toEqual({ tool: "wp_create_post", count: 1 });
    expect(takeWriteOutcome("t-h2")).toEqual({ tool: "jarvis_file_write", ok: true });
  });

  it("a thrown write and an unknown write tool carry their target keys too: a later write of another tool on the same target repairs them", async () => {
    const { reg, add, enterRunToolContext } = await setup();
    const { takeHiddenWriteFailures } = await import("../lib/v8-4/numbers.js");
    const t = makeTool("file_edit");
    t.execute = async () => {
      throw new Error("EACCES: permission denied");
    };
    reg.register(t);
    add("file_write", () => '{"success":true}');
    await enterRunToolContext("t-h3", async () => {
      await expect(reg.execute("file_edit", { path: "/tmp/p.md" })).rejects.toThrow("EACCES");
      await reg.execute("file_write", { path: "/tmp/p.md" });
    });
    expect(takeHiddenWriteFailures("t-h3")).toBeUndefined();
    await enterRunToolContext("t-h4", async () => {
      await reg.execute("gdocs_write", { document_id: "DOC12345678" }); // not registered here
      await reg.execute("file_write", { path: "/tmp/p.md" });
    });
    expect(takeHiddenWriteFailures("t-h4")).toEqual({ tool: "gdocs_write", count: 1 });
    await enterRunToolContext("t-h5", async () => {
      await reg.execute("file_convert", { output_path: "/tmp/p.md" }); // not registered here
      await reg.execute("file_write", { path: "/tmp/p.md" });
    });
    expect(takeHiddenWriteFailures("t-h5")).toBeUndefined();
  });

  it("a rendered-placeholder refusal carries its target keys: another tool's later success on the same document repairs it", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { takeHiddenWriteFailures } = await import("../lib/v8-4/numbers.js");
    let ran = 0;
    add("gdocs_write", () => (ran++, '{"success":true}'));
    add("gdocs_replace", () => '{"success":true}');
    await enterRunToolContext("t-h6", async () => {
      await reg.execute("gdocs_write", { document_id: "DOC12345678", content: "key [oculto · x]" });
      await reg.execute("gdocs_replace", { document_id: "DOC12345678" });
    });
    expect(ran).toBe(0);
    expect(takeHiddenWriteFailures("t-h6")).toBeUndefined();
    expect(takeWriteOutcome("t-h6")).toEqual({ tool: "gdocs_replace", ok: true });
  });

  it("a secret-ref refusal carries its target keys: another tool's later success on the same path repairs it", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const { takeHiddenWriteFailures } = await import("../lib/v8-4/numbers.js");
    let ran = 0;
    add("file_edit", () => (ran++, '{"success":true}'));
    add("file_write", () => '{"success":true}');
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({
      error: JSON.stringify({ error: "no stored secret SECRET_NOPE" }),
      reason: "unknown_name",
    });
    await enterRunToolContext("t-h7", async () => {
      await reg.execute("file_edit", { path: "/tmp/p.md" });
      await reg.execute("file_write", { path: "/tmp/p.md" });
    });
    expect(ran).toBe(0);
    expect(takeHiddenWriteFailures("t-h7")).toBeUndefined();
    expect(takeWriteOutcome("t-h7")).toEqual({ tool: "file_write", ok: true });
  });

  /** A file_edit stand-in that throws `thrown()`; the rejection is settled before the record is read. */
  async function throwingEdit(taskId: string, thrown: () => unknown) {
    const { reg, enterRunToolContext, takeWriteOutcome } = await setup();
    const t = makeTool("file_edit");
    t.execute = async () => {
      throw thrown();
    };
    reg.register(t);
    const call = enterRunToolContext(taskId, () =>
      reg.execute("file_edit", { path: "/tmp/a.md" }),
    );
    await call.catch(() => undefined);
    return { call, outcome: takeWriteOutcome(taskId) };
  }

  /** Runs `fn` with the scrub replaced by `impl`, then puts the real scrub back. */
  async function withScrub<T>(impl: (s: string) => string, fn: () => Promise<T>): Promise<T> {
    const actual = await vi.importActual<typeof import("../lib/secret-refs.js")>(
      "../lib/secret-refs.js",
    );
    vi.mocked(scrubSecrets).mockImplementation(impl);
    try {
      return await fn();
    } finally {
      vi.mocked(scrubSecrets).mockImplementation(actual.scrubSecrets);
    }
  }

  it("a thrown value that is not an Error is recorded through the scrub, and that same value is rethrown", async () => {
    const thrown = ["write refused for synthvalue42"];
    const { call, outcome } = await withScrub(
      (s) => s.split("synthvalue42").join("[hidden]"),
      () => throwingEdit("t-x1", () => thrown),
    );
    expect(outcome).toEqual({ tool: "file_edit", ok: false, error: "write refused for [hidden]" });
    await expect(call).rejects.toBe(thrown);
  });

  it("a thrown value whose text form throws, or whose scrub throws, is still recorded with a fixed sentence and rethrown as it is", async () => {
    const unreadable: unknown = Object.create(null); // String() throws on it
    const first = await throwingEdit("t-x2", () => unreadable);
    expect(first.outcome).toEqual({
      tool: "file_edit",
      ok: false,
      error: "(unreadable error)",
    });
    await expect(first.call).rejects.toBe(unreadable);
    const thrown = ["write refused"];
    const second = await withScrub(
      () => {
        throw new Error("scrub unavailable");
      },
      () => throwingEdit("t-x3", () => thrown),
    );
    expect(second.outcome).toEqual({
      tool: "file_edit",
      ok: false,
      error: "tool failed without a readable error message",
    });
    await expect(second.call).rejects.toBe(thrown);
  });

  it("a thrown value with an empty text form is recorded with errMsg's sentence, not an empty text", async () => {
    const thrown: unknown[] = [];
    const { call, outcome } = await throwingEdit("t-x4", () => thrown);
    expect(outcome).toEqual({
      tool: "file_edit",
      ok: false,
      error: "unknown error (no message given)",
    });
    await expect(call).rejects.toBe(thrown);
  });

  // A synthetic stored value inside a JSON error text: the stand-in scrub
  // matches the value as written, which the JSON text holds escaped, so only
  // a scrub of the decoded text replaces it.
  const SYNTH = 'synth"value42';
  const hideSynth = (s: string) => s.split(SYNTH).join("[hidden]");
  const settled = (p: Promise<unknown>) =>
    p.then(
      (v) => ({ resolved: v }),
      (e: unknown) => ({ rejected: e }),
    );

  it("a stored value inside a JSON error text of a thrown Error is recorded scrubbed, and that Error is rethrown", async () => {
    const thrown = new Error(JSON.stringify({ error: `write refused for ${SYNTH}` }));
    const { call, outcome } = await withScrub(hideSynth, () =>
      throwingEdit("t-sd-a", () => thrown),
    );
    const s = await settled(call);
    expect({ outcome, rethrownSame: "rejected" in s && s.rejected === thrown }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "write refused for [hidden]" },
      rethrownSame: true,
    });
  });

  it("a stored value inside a JSON error text of a thrown string is recorded scrubbed, and that string is rethrown", async () => {
    const thrown = JSON.stringify({ error: `write refused for ${SYNTH}` });
    const { call, outcome } = await withScrub(hideSynth, () =>
      throwingEdit("t-sd-b", () => thrown),
    );
    expect({ outcome, s: await settled(call) }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "write refused for [hidden]" },
      s: { rejected: thrown },
    });
  });

  it("a stored value inside a JSON refusal text is recorded scrubbed, and the refusal is returned unchanged", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    let ran = 0;
    add("file_edit", () => (ran++, '{"success":true}'));
    const refusal = JSON.stringify({ error: `no stored secret ${SYNTH}` });
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({ error: refusal, reason: "unknown_name" });
    const s = await withScrub(hideSynth, () =>
      settled(enterRunToolContext("t-sd-c", () => reg.execute("file_edit", { path: "/tmp/a.md" }))),
    );
    expect({ s, ran, outcome: takeWriteOutcome("t-sd-c") }).toEqual({
      s: { resolved: refusal },
      ran: 0,
      outcome: { tool: "file_edit", ok: false, error: "no stored secret [hidden]" },
    });
  });

  it("a stored value inside a JSON error result is recorded scrubbed, and the result is returned unchanged", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    const result = JSON.stringify({ error: `write refused for ${SYNTH}` });
    add("gdocs_write", () => result);
    const s = await withScrub(hideSynth, () =>
      settled(enterRunToolContext("t-sd-d", () => reg.execute("gdocs_write", { document_id: "DOC12345678" }))),
    );
    expect({ s, outcome: takeWriteOutcome("t-sd-d") }).toEqual({
      s: { resolved: result },
      outcome: { tool: "gdocs_write", ok: false, error: "write refused for [hidden]" },
    });
  });

  it("a refusal whose recorded text cannot be scrubbed is recorded with the fixed sentence, and the refusal is still returned", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    let ran = 0;
    add("file_edit", () => (ran++, '{"success":true}'));
    const refusal = JSON.stringify({ error: `no stored secret ${SYNTH}` });
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({ error: refusal, reason: "unknown_name" });
    const s = await withScrub(
      () => {
        throw new Error("scrub unavailable");
      },
      () => settled(enterRunToolContext("t-sd-e", () => reg.execute("file_edit", { path: "/tmp/a.md" }))),
    );
    expect({ s, ran, outcome: takeWriteOutcome("t-sd-e") }).toEqual({
      s: { resolved: refusal },
      ran: 0,
      outcome: { tool: "file_edit", ok: false, error: "tool failed without a readable error message" },
    });
  });

  it("a stored value inside a JSON error text without a string error field is recorded scrubbed, and that Error is rethrown", async () => {
    const actual = await vi.importActual<typeof import("../lib/secret-refs.js")>("../lib/secret-refs.js");
    const thrown = new Error(JSON.stringify({ error: { message: `write refused for ${SYNTH}` } }));
    vi.mocked(scrubJsonText).mockImplementation((t) =>
      JSON.stringify(JSON.parse(t), (_k, v: unknown) => (typeof v === "string" ? hideSynth(v) : v)),
    );
    try {
      const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-sd-f", () => thrown));
      const s = await settled(call);
      expect({ outcome, rethrownSame: "rejected" in s && s.rejected === thrown }).toEqual({
        outcome: { tool: "file_edit", ok: false, error: JSON.stringify({ error: { message: "write refused for [hidden]" } }) },
        rethrownSame: true,
      });
    } finally {
      vi.mocked(scrubJsonText).mockImplementation(actual.scrubJsonText);
    }
  });

  it("a stored value inside a refusal text that is not JSON is recorded scrubbed, and the refusal is returned unchanged", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    add("file_edit", () => '{"success":true}');
    const refusal = `no stored secret ${SYNTH}`;
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({ error: refusal, reason: "unknown_name" });
    const s = await withScrub(hideSynth, () =>
      settled(enterRunToolContext("t-sd-g", () => reg.execute("file_edit", { path: "/tmp/a.md" }))),
    );
    expect({ s, outcome: takeWriteOutcome("t-sd-g") }).toEqual({
      s: { resolved: refusal },
      outcome: { tool: "file_edit", ok: false, error: "no stored secret [hidden]" },
    });
  });

  it("a refusal text that is not JSON and cannot be scrubbed is recorded with the fixed sentence, and the refusal is still returned", async () => {
    const { reg, add, enterRunToolContext, takeWriteOutcome } = await setup();
    add("file_edit", () => '{"success":true}');
    const refusal = `no stored secret ${SYNTH}`;
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({ error: refusal, reason: "unknown_name" });
    const s = await withScrub(
      () => {
        throw new Error("scrub unavailable");
      },
      () => settled(enterRunToolContext("t-sd-h", () => reg.execute("file_edit", { path: "/tmp/a.md" }))),
    );
    expect({ s, outcome: takeWriteOutcome("t-sd-h") }).toEqual({
      s: { resolved: refusal },
      outcome: { tool: "file_edit", ok: false, error: "tool failed without a readable error message" },
    });
  });

  it("an Error whose message is a number or a plain object is rethrown as that same Error, its message now that value's text form, and recorded with that text", async () => {
    const rows: Array<[unknown, string]> = [[42, "42"], [{ code: 7 }, "[object Object]"]];
    const got: unknown[] = [];
    for (const [i, [value]] of rows.entries()) {
      const thrown = new Error("write refused");
      (thrown as { message: unknown }).message = value;
      const { call, outcome } = await withScrub(hideSynth, () => throwingEdit(`t-ns-a${i}`, () => thrown));
      const s = await settled(call);
      got.push({ outcome, rethrownSame: "rejected" in s && s.rejected === thrown, message: thrown.message });
    }
    expect(got).toEqual(
      rows.map(([, text]) => ({
        outcome: { tool: "file_edit", ok: false, error: text },
        rethrownSame: true,
        message: text,
      })),
    );
  });

  it("an Error whose message is undefined is rethrown as that same Error with that message, and recorded with the fixed sentence", async () => {
    const thrown = new Error("write refused");
    (thrown as { message: unknown }).message = undefined;
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-ns-u", () => thrown));
    const s = await settled(call);
    expect({ outcome, rethrownSame: "rejected" in s && s.rejected === thrown, message: thrown.message }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "tool failed without a readable error message" },
      rethrownSame: true,
      message: undefined,
    });
  });

  it("a stored value in the message of an Error whose stack is null is scrubbed on the record and on the rethrown Error, and the stack stays null", async () => {
    const thrown = new Error(`write refused for ${SYNTH}`);
    (thrown as { stack: unknown }).stack = null;
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-ns-b", () => thrown));
    const s = await settled(call);
    expect({
      outcome,
      rethrownSame: "rejected" in s && s.rejected === thrown,
      message: thrown.message,
      stack: (thrown as { stack: unknown }).stack,
    }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "write refused for [hidden]" },
      rethrownSame: true,
      message: "write refused for [hidden]",
      stack: null,
    });
  });

  it("a frozen Error whose message is an object with a stored value in its text form is replaced by an Error carrying that text scrubbed, and recorded with it", async () => {
    const thrown = new Error("write refused");
    (thrown as { message: unknown }).message = { toString: () => `detail ${SYNTH}` };
    Object.freeze(thrown);
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-ns-c", () => thrown));
    const s = await settled(call);
    const r = "rejected" in s ? s.rejected : undefined;
    expect({
      outcome,
      replaced: r instanceof Error && r !== thrown,
      name: (r as Error | undefined)?.name,
      message: (r as Error | undefined)?.message,
      stackHolds: String((r as Error | undefined)?.stack).includes(SYNTH),
    }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "detail [hidden]" },
      replaced: true,
      name: "Error",
      message: "detail [hidden]",
      stackHolds: false,
    });
  });

  it("an Error whose message is an object with a stored value in its text form is rethrown as that same Error with that text scrubbed, the value nowhere on it", async () => {
    const thrown = new Error(`write refused for ${SYNTH}`);
    (thrown as { message: unknown }).message = { toString: () => `detail ${SYNTH}` };
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-ns-d", () => thrown));
    const s = await settled(call);
    expect({
      outcome,
      rethrownSame: "rejected" in s && s.rejected === thrown,
      message: thrown.message,
      holds: [String(thrown.stack), String(thrown)].some((t) => t.includes(SYNTH)),
    }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "detail [hidden]" },
      rethrownSame: true,
      message: "detail [hidden]",
      holds: false,
    });
  });

  it("an Error whose stack is an object with a stored value in its text form is rethrown as that same Error, its stack now that text scrubbed", async () => {
    const thrown = new Error("write refused");
    (thrown as { stack: unknown }).stack = { toString: () => `detail ${SYNTH}` };
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-ns-e", () => thrown));
    const s = await settled(call);
    expect({
      outcome,
      rethrownSame: "rejected" in s && s.rejected === thrown,
      message: thrown.message,
      stack: (thrown as { stack: unknown }).stack,
    }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "write refused" },
      rethrownSame: true,
      message: "write refused",
      stack: "detail [hidden]",
    });
  });

  /** What left the registry for `thrown`, and the record, with the stand-in scrub. */
  async function unreadableOutcome(taskId: string, thrown: Error) {
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit(taskId, () => thrown));
    const s = await settled(call);
    const r = "rejected" in s ? s.rejected : undefined;
    let shown: string;
    try {
      shown = [String((r as Error | undefined)?.stack), String(r)].join("\n");
    } catch {
      shown = "unreadable";
    }
    return {
      outcome,
      plainError: r instanceof Error && r !== thrown && Object.getPrototypeOf(r) === Error.prototype,
      message: (r as Error | undefined)?.message,
      holds: shown.includes(SYNTH) || shown === "unreadable",
    };
  }
  const unreadable = {
    outcome: { tool: "file_edit", ok: false, error: "tool failed without a readable error message" },
    plainError: true,
    message: "tool failed without a readable error message",
    holds: false,
  };

  it("an Error whose stack was never read and whose message's text form throws is replaced by a plain Error with the fixed sentence, and recorded with it", async () => {
    const thrown = new Error("write refused");
    (thrown as { message: unknown }).message = {
      toString: () => {
        throw new Error(`detail ${SYNTH}`);
      },
    };
    expect(await unreadableOutcome("t-ur-w", thrown)).toEqual(unreadable);
  });

  it("an Error whose message or stack getter throws is replaced by a plain Error with the fixed sentence, and recorded with it", async () => {
    const got: unknown[] = [];
    for (const [i, key] of (["message", "stack"] as const).entries()) {
      const thrown = new Error("write refused");
      Object.defineProperty(thrown, key, {
        get() {
          throw new Error(`detail ${SYNTH}`);
        },
      });
      got.push(await unreadableOutcome(`t-ur-g${i}`, thrown));
    }
    expect(got).toEqual([unreadable, unreadable]);
  });

  it("a frozen Error whose name getter throws is replaced by an Error with the scrubbed message and the default name, and recorded", async () => {
    const thrown = new Error(`write refused for ${SYNTH}`);
    void thrown.stack; // formatted now, while the name can still be read
    Object.defineProperty(thrown, "name", {
      get() {
        throw new Error("name unavailable");
      },
    });
    Object.freeze(thrown);
    const { call, outcome } = await withScrub(hideSynth, () => throwingEdit("t-ur-n", () => thrown));
    const s = await settled(call);
    const r = "rejected" in s ? s.rejected : undefined;
    expect({
      outcome,
      replaced: r instanceof Error && r !== thrown,
      name: (r as Error | undefined)?.name,
      message: (r as Error | undefined)?.message,
    }).toEqual({
      outcome: { tool: "file_edit", ok: false, error: "write refused for [hidden]" },
      replaced: true,
      name: "Error",
      message: "write refused for [hidden]",
    });
  });
});

describe("tool execution outcome counter", () => {
  /** mc_tool_executions_total by outcome, read from the default registry. */
  function counts(): Record<string, number> {
    const metric = client.register.getSingleMetric("mc_tool_executions_total") as unknown as {
      hashMap: Record<string, { value: number; labels: { outcome: string } }>;
    };
    const out: Record<string, number> = { ok: 0, error: 0, thrown: 0 };
    for (const e of Object.values(metric.hashMap)) out[e.labels.outcome] = e.value;
    return out;
  }
  async function delta(name: string, execute: Tool["execute"]): Promise<Record<string, number>> {
    const reg = new ToolRegistry();
    const t = makeTool(name);
    t.execute = execute;
    reg.register(t);
    const before = counts();
    await reg.execute(name, {});
    const after = counts();
    return Object.fromEntries(Object.keys(after).map((k) => [k, after[k] - before[k]]));
  }

  it("a text result counts ok, and so does a non-string result", async () => {
    expect(await delta("zz_text", async () => "all fine")).toEqual({ ok: 1, error: 0, thrown: 0 });
    expect(await delta("zz_object", async () => ({ rows: 2 }) as unknown as string)).toEqual({ ok: 1, error: 0, thrown: 0 });
  });

  it("a returned error counts error: an {error} JSON result and an Error: text", async () => {
    expect(await delta("zz_json_error", async () => '{"error":"nope"}')).toEqual({ ok: 0, error: 1, thrown: 0 });
    expect(await delta("zz_text_error", async () => "Error: nope")).toEqual({ ok: 0, error: 1, thrown: 0 });
  });

  it("a thrown error counts thrown, and the call still rejects", async () => {
    const reg = new ToolRegistry();
    const t = makeTool("zz_throws");
    t.execute = async () => {
      throw new Error("zz failure");
    };
    reg.register(t);
    const before = counts();
    await expect(reg.execute("zz_throws", {})).rejects.toThrow("zz failure");
    const after = counts();
    expect({ ok: after.ok - before.ok, error: after.error - before.error, thrown: after.thrown - before.thrown }).toEqual({
      ok: 0,
      error: 0,
      thrown: 1,
    });
  });
});

describe("tool.completed trace row (PF8)", () => {
  const ADVANCE_MS = 1234;

  /** The rows the calls in `fn` emitted, every name, in order. */
  async function rowsOf(fn: () => Promise<unknown>): Promise<TraceEvent[]> {
    vi.mocked(emitTraceEvent).mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await fn();
    } finally {
      vi.useRealTimers();
    }
    return vi.mocked(emitTraceEvent).mock.calls.map(([ev]) => ev);
  }
  const completed = (rows: TraceEvent[]) => rows.filter((r) => r.name === "tool.completed");

  /** A registry holding one tool that takes ADVANCE_MS on the fake clock, then runs `body`. */
  function registryWith(name: string, body: (a: Record<string, unknown>) => unknown): ToolRegistry {
    const reg = new ToolRegistry();
    const t = makeTool(name);
    t.execute = async (a) => {
      vi.advanceTimersByTime(ADVANCE_MS);
      return body(a) as string;
    };
    reg.register(t);
    return reg;
  }

  it("a: inside a run, one row with the bare name, the elapsed time the metrics got, ok and the result's length", async () => {
    const result = "four score and seven";
    const reg = registryWith("zz_pf8_ok", () => result);
    const rows = await rowsOf(() => inRun("t-pf8-a", () => reg.execute("zz_pf8_ok", {})));
    expect(rows).toEqual([
      {
        taskId: "t-pf8-a",
        name: "tool.completed",
        tool: "zz_pf8_ok",
        latencyMs: ADVANCE_MS,
        attrs: { outcome: "ok", result_chars: result.length },
      },
    ]);
    expect(pf8Metrics.getStats("zz_pf8_ok")?.avgLatencyMs).toBe(ADVANCE_MS);
  });

  it("b: a result the registry classifies as an error gets outcome error", async () => {
    const result = '{"error":"nope"}';
    const reg = registryWith("zz_pf8_err", () => result);
    const rows = await rowsOf(() => inRun("t-pf8-b", () => reg.execute("zz_pf8_err", {})));
    expect(completed(rows)).toEqual([
      {
        taskId: "t-pf8-b",
        name: "tool.completed",
        tool: "zz_pf8_err",
        latencyMs: ADVANCE_MS,
        attrs: { outcome: "error", result_chars: result.length },
      },
    ]);
  });

  it("c: a throwing tool gets exactly one thrown row without a size or the error text, and the caller still sees that failure", async () => {
    const failure = new Error("PF8_ERROR_SENTINEL_c3");
    const reg = registryWith("zz_pf8_throw", () => {
      throw failure;
    });
    let call: Promise<string> | undefined;
    const rows = await rowsOf(async () => {
      call = inRun("t-pf8-c", () => reg.execute("zz_pf8_throw", {}));
      await call.catch(() => undefined);
    });
    await expect(call).rejects.toBe(failure);
    const got = completed(rows);
    expect(got).toEqual([
      { taskId: "t-pf8-c", name: "tool.completed", tool: "zz_pf8_throw", latencyMs: ADVANCE_MS, attrs: { outcome: "thrown" } },
    ]);
    expect(Object.keys(got[0].attrs!)).toEqual(["outcome"]);
    expect(JSON.stringify(got)).not.toContain("PF8_ERROR_SENTINEL_c3");
    expect(pf8Metrics.getStats("zz_pf8_throw")?.avgLatencyMs).toBe(ADVANCE_MS);
  });

  it("d: no row outside a run, none for an unknown tool, and no tool.completed row for a secret-reference refusal", async () => {
    let ran = 0;
    const reg = registryWith("zz_pf8_d", () => (ran++, "ok"));
    expect(await rowsOf(() => reg.execute("zz_pf8_d", {}))).toEqual([]);
    expect(ran).toBe(1);
    expect(await rowsOf(() => inRun("t-pf8-d1", () => reg.execute("zz_pf8_missing", {})))).toEqual([]);
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({
      error: JSON.stringify({ error: "no stored secret SECRET_PF8_NOPE" }),
      reason: "unknown_name",
    });
    const refused = await rowsOf(() => inRun("t-pf8-d2", () => reg.execute("zz_pf8_d", {})));
    expect(refused.map((r) => r.name)).toEqual(["tool.secret_ref_refused"]);
    expect(ran).toBe(1);
  });

  it("e: a non-string result gets a row without the result_chars key", async () => {
    const reg = registryWith("zz_pf8_obj", () => ({ rows: 2 }));
    const got = completed(await rowsOf(() => inRun("t-pf8-e", () => reg.execute("zz_pf8_obj", {}))));
    expect(got).toHaveLength(1);
    expect(got[0].attrs).toEqual({ outcome: "ok" });
    expect(Object.keys(got[0].attrs!)).toEqual(["outcome"]);
  });

  it("f: the serialized row holds neither an argument value nor the result text", async () => {
    const reg = registryWith("zz_pf8_f", () => "PF8_RESULT_SENTINEL_f2");
    const rows = await rowsOf(() =>
      inRun("t-pf8-f", () => reg.execute("zz_pf8_f", { input: "PF8_ARG_SENTINEL_f1" })),
    );
    const text = JSON.stringify(completed(rows));
    expect(completed(rows)).toHaveLength(1);
    expect(text).not.toContain("PF8_ARG_SENTINEL_f1");
    expect(text).not.toContain("PF8_RESULT_SENTINEL_f2");
  });

  it("g: the caller gets the identical result with the row in place", async () => {
    const obj = { rows: 2 };
    const reg = registryWith("zz_pf8_g", () => obj);
    let out: unknown;
    const rows = await rowsOf(async () => {
      out = await inRun("t-pf8-g", () => reg.execute("zz_pf8_g", {}));
    });
    expect(completed(rows)).toHaveLength(1);
    expect(out).toBe(obj);
  });

  it("h: a call through the gated-recorder branch of execute gets exactly one row", async () => {
    const prev = [process.env.V83_ENABLED, process.env.V83_GATED_CAPABILITIES];
    process.env.V83_ENABLED = "true";
    process.env.V83_GATED_CAPABILITIES = "gmail_send";
    try {
      expect(shouldRecordGatedExecution("gmail_send")).toBe(true);
      let ran = 0;
      const reg = registryWith("gmail_send", () => (ran++, "sent"));
      let out: unknown;
      const rows = await rowsOf(async () => {
        out = await inRun("t-pf8-h", () => reg.execute("gmail_send", { to: "a@b.c" }));
      });
      expect({ out, ran, rows: completed(rows) }).toEqual({
        out: "sent",
        ran: 1,
        rows: [
          {
            taskId: "t-pf8-h",
            name: "tool.completed",
            tool: "gmail_send",
            latencyMs: ADVANCE_MS,
            attrs: { outcome: "ok", result_chars: 4 },
          },
        ],
      });
    } finally {
      for (const [key, value] of [["V83_ENABLED", prev[0]], ["V83_GATED_CAPABILITIES", prev[1]]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("i: inside an execution context with no run-tool context, one row keyed to the context's task id", async () => {
    const reg = registryWith("zz_pf8_i", () => "done");
    let runTaskId: string | undefined = "unset";
    const rows = await rowsOf(() =>
      runWithExecutionContext(new TaskExecutionContext("t-pf8-i"), () => {
        runTaskId = pf8RunTaskId();
        return reg.execute("zz_pf8_i", {});
      }),
    );
    expect(runTaskId).toBeUndefined();
    expect(completed(rows)).toEqual([
      {
        taskId: "t-pf8-i",
        name: "tool.completed",
        tool: "zz_pf8_i",
        latencyMs: ADVANCE_MS,
        attrs: { outcome: "ok", result_chars: 4 },
      },
    ]);
  });

  it("j: a step after the tool returned that throws leaves exactly one row, thrown like the call itself", async () => {
    // A write tool's object result is read as text for the write outcome; an
    // object without a prototype has no text form, so that read throws.
    const reg = registryWith("file_write", () => Object.create(null) as object);
    let call: Promise<string> | undefined;
    const rows = await rowsOf(async () => {
      call = inRun("t-pf8-j", () => reg.execute("file_write", { path: "notes/pf8.md" }));
      await call.catch(() => undefined);
    });
    await expect(call).rejects.toThrow(TypeError);
    expect(completed(rows)).toEqual([
      { taskId: "t-pf8-j", name: "tool.completed", tool: "file_write", latencyMs: ADVANCE_MS, attrs: { outcome: "thrown" } },
    ]);
  });

  it("k: the row holds the tool's own time, not the time the registry's later steps take", async () => {
    const reg = registryWith("zz_pf8_k", () => "done");
    // The metrics step runs after the tool returned; here it takes 5 s.
    const record = vi.spyOn(pf8Metrics, "record").mockImplementation(() => {
      vi.advanceTimersByTime(5_000);
    });
    let took = 0;
    try {
      const rows = await rowsOf(async () => {
        const start = Date.now();
        await inRun("t-pf8-k", () => reg.execute("zz_pf8_k", {}));
        took = Date.now() - start;
      });
      expect(record).toHaveBeenCalledTimes(1);
      expect(took).toBe(ADVANCE_MS + 5_000);
      expect(completed(rows).map((r) => r.latencyMs)).toEqual([ADVANCE_MS]);
    } finally {
      record.mockRestore();
    }
  });

  it("l: outside both contexts, a call attributed to a task gets one row keyed to that task, for a success and for a returned error", async () => {
    const error = '{"error":"nope"}';
    const reg = registryWith("zz_pf8_l", (a) => (a.fail ? error : "done"));
    let runTaskId: string | undefined = "unset";
    const rows = await rowsOf(() =>
      attributedTo("t-pf8-l", async () => {
        runTaskId = pf8RunTaskId();
        await reg.execute("zz_pf8_l", {});
        await reg.execute("zz_pf8_l", { fail: true });
      }),
    );
    expect(runTaskId).toBeUndefined();
    const row = { taskId: "t-pf8-l", name: "tool.completed", tool: "zz_pf8_l", latencyMs: ADVANCE_MS };
    expect(rows).toEqual([
      { ...row, attrs: { outcome: "ok", result_chars: 4 } },
      { ...row, attrs: { outcome: "error", result_chars: error.length } },
    ]);
  });

  it("m: an attributed call that throws gets one thrown row keyed to that task, and the caller still sees the failure", async () => {
    const failure = new Error("zz failure");
    const reg = registryWith("zz_pf8_m", () => {
      throw failure;
    });
    let call: Promise<string> | undefined;
    const rows = await rowsOf(async () => {
      call = attributedTo("t-pf8-m", () => reg.execute("zz_pf8_m", {}));
      await call.catch(() => undefined);
    });
    await expect(call).rejects.toBe(failure);
    expect(rows).toEqual([
      { taskId: "t-pf8-m", name: "tool.completed", tool: "zz_pf8_m", latencyMs: ADVANCE_MS, attrs: { outcome: "thrown" } },
    ]);
  });

  it("n: no row for a call attributed to no task, and none for an attributed secret-reference refusal", async () => {
    let ran = 0;
    const reg = registryWith("zz_pf8_n", () => (ran++, "ok"));
    expect(await rowsOf(() => attributedTo(null, () => reg.execute("zz_pf8_n", {})))).toEqual([]);
    expect(ran).toBe(1);
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({
      error: JSON.stringify({ error: "no stored secret SECRET_PF8_NOPE" }),
      reason: "unknown_name",
    });
    expect(await rowsOf(() => attributedTo("t-pf8-n", () => reg.execute("zz_pf8_n", {})))).toEqual([]);
    expect(ran).toBe(1);
  });

  it("o: the run's or execution context's task id wins over an attribution to another task", async () => {
    const reg = registryWith("zz_pf8_o", () => "done");
    const rows = await rowsOf(() =>
      attributedTo("t-pf8-o-attributed", async () => {
        await inRun("t-pf8-o-run", () => reg.execute("zz_pf8_o", {}));
        await runWithExecutionContext(new TaskExecutionContext("t-pf8-o-exec"), () => reg.execute("zz_pf8_o", {}));
      }),
    );
    expect(completed(rows).map((r) => r.taskId)).toEqual(["t-pf8-o-run", "t-pf8-o-exec"]);
  });

  it("p: a call whose later step throws after the tool returned is counted once by each counter, as a failure", async () => {
    // The object result of case j: reading it as text for the write outcome throws.
    const reg = registryWith("file_edit", () => Object.create(null) as object);
    const record = vi.spyOn(pf8Metrics, "record");
    const outcomes = async (): Promise<Record<string, number>> => {
      const { values } = await client.register.getSingleMetric("mc_tool_executions_total")!.get();
      return Object.fromEntries(values.map((v) => [String(v.labels.outcome), v.value]));
    };
    try {
      const before = await outcomes();
      await rowsOf(async () => {
        const call = inRun("t-pf8-p", () => reg.execute("file_edit", { path: "notes/pf8.md" }));
        await expect(call).rejects.toThrow(TypeError);
      });
      const after = await outcomes();
      expect({
        recorded: record.mock.calls,
        ok: after.ok - before.ok,
        error: after.error - before.error,
        thrown: after.thrown - before.thrown,
      }).toEqual({ recorded: [["file_edit", ADVANCE_MS, false]], ok: 0, error: 0, thrown: 1 });
    } finally {
      record.mockRestore();
    }
  });

  it("q: inside a run, an attribution to no task leaves the row keyed to the run's task", async () => {
    const reg = registryWith("zz_pf8_q", () => "done");
    const rows = await rowsOf(() => inRun("t-pf8-q", () => attributedTo(null, () => reg.execute("zz_pf8_q", {}))));
    expect(completed(rows).map((r) => r.taskId)).toEqual(["t-pf8-q"]);
  });

  it("r: outside both contexts, an empty task id hint writes no row, and a named one does", async () => {
    expect(await rowsOf(async () => traceToolCompleted("zz_pf8_r", 1, "ok", 4, ""))).toEqual([]);
    const named = await rowsOf(async () => traceToolCompleted("zz_pf8_r", 1, "ok", 4, "t-pf8-r"));
    expect(named.map((r) => r.taskId)).toEqual(["t-pf8-r"]);
  });

  it("s: the credential recorder gets the arguments before substitution, before the tool runs", async () => {
    const args = { url: "https://api.example.test/", key: "{{SECRET_ALPHA}}" };
    vi.mocked(noteSecretRefUse).mockClear();
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({ args: { ...args, key: "made-up value" } });
    let notedBefore = 0;
    const reg = registryWith("http_fetch", () => {
      notedBefore = vi.mocked(noteSecretRefUse).mock.calls.length;
      return "done";
    });
    await rowsOf(async () => {
      expect(await reg.execute("http_fetch", args)).toBe("done");
    });
    expect(vi.mocked(noteSecretRefUse).mock.calls).toEqual([["http_fetch", args, undefined]]);
    expect(notedBefore).toBe(1);
  });

  it("u: a call outside both contexts hands the credential recorder the task it is attributed to", async () => {
    vi.mocked(noteSecretRefUse).mockClear();
    const reg = registryWith("http_fetch", () => "done");
    const args = { url: "https://api.example.test/" };
    await rowsOf(() => attributedTo("t-pf8-u", () => reg.execute("http_fetch", args)));
    expect(vi.mocked(noteSecretRefUse).mock.calls).toEqual([["http_fetch", args, "t-pf8-u"]]);
  });

  it("v: the credential recorder gets the arguments as sent, not with a stored value put back", async () => {
    const args = { url: "https://api.example.test/", body: "as sent" };
    vi.mocked(noteSecretRefUse).mockClear();
    vi.mocked(resolveRenderedPlaceholders).mockReturnValueOnce({ args: { ...args, body: "made-up value" } });
    const ran: unknown[] = [];
    const reg = registryWith("http_fetch", (a) => (ran.push(a), "done"));
    await rowsOf(() => reg.execute("http_fetch", args));
    expect(ran).toEqual([{ ...args, body: "made-up value" }]);
    expect(vi.mocked(noteSecretRefUse).mock.calls).toEqual([["http_fetch", args, undefined]]);
  });

  it("t: the credential recorder is not called when the reference is refused", async () => {
    vi.mocked(noteSecretRefUse).mockClear();
    vi.mocked(resolveSecretRefs).mockReturnValueOnce({ error: '{"error":"refused"}', reason: "unknown_name" });
    const reg = registryWith("http_fetch", () => "done");
    expect(await reg.execute("http_fetch", { url: "https://api.example.test/" })).toContain("refused");
    expect(noteSecretRefUse).not.toHaveBeenCalled();
  });
});
