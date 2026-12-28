/**
 * Rule of Two (V8.5 Phase 5.2) — classification coverage, the structural
 * single-tool rule, run-level composition, and the run context.
 */
import { describe, expect, it } from "vitest";
import { ToolRegistry } from "./registry.js";
import {
  BUILTIN_TOOLS,
  CRM_TOOLS,
  GWS_TOOLS,
  WP_TOOLS,
} from "./sources/builtin.js";
import { GoogleToolSource } from "./sources/google.js";
import { MemoryToolSource } from "./sources/memory.js";
import { SkillsToolSource } from "./sources/skills.js";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { mergeRecordServers } from "../mcp/config.js";
import { getMcpToolHints } from "../mcp/annotations.js";
import { createMcpTool } from "../mcp/bridge.js";
import { getToolAnnotations, type Tool } from "./types.js";
import {
  RULE_OF_TWO_CLASSIFICATION,
  RULE_OF_TWO_MCP_OVERRIDES,
  RULE_OF_TWO_PREFIX_DEFAULTS,
  BACKGROUND_ORIGIN,
  currentRunOrigin,
  enterRunToolContext,
  outsideRunToolContext,
  previousTurnTools,
  isRuleOfTwoClassified,
  registerRecordMcpRuleOfTwo,
  ruleOfTwoMcpPrefixes,
  isTrifectaByName,
  NOT_OUTSIDE_CONTENT,
  OUTWARD_TOOLS,
  priorRunTools,
  recordRunTool,
  resolveRuleOfTwo,
  ruleOfTwoState,
  taskRunTools,
} from "./rule-of-two.js";
import {
  MARKED_TOOLS_NOT_ASKED_IN_CHAT,
  UNMARKED_TOOLS_ASKED_IN_CHAT,
} from "./task-executor.js";
import {
  READABLE_FIELDS,
  READABLE_VERB,
} from "../messaging/confirmation-format.js";

/** Every host-defined tool the live registry can hold (all env-gated groups included). */
async function allHostTools(): Promise<Tool[]> {
  const registry = new ToolRegistry();
  for (const t of [...BUILTIN_TOOLS, ...WP_TOOLS, ...CRM_TOOLS, ...GWS_TOOLS])
    registry.register(t);
  await new GoogleToolSource().registerTools(registry);
  await new MemoryToolSource().registerTools(registry);
  await new SkillsToolSource().registerTools(registry);
  return registry.list().map((n) => registry.get(n)!);
}

function fake(name: string, extra: Partial<Tool> = {}): Tool {
  return {
    name,
    definition: {
      type: "function",
      function: { name, description: "x", parameters: { type: "object" } },
    },
    execute: async () => "ok",
    ...extra,
  };
}

describe("Rule of Two — classification coverage (both directions)", () => {
  it("every host-defined tool has an EXPLICIT classification (no true/true fallback)", async () => {
    const tools = await allHostTools();
    expect(tools.length).toBeGreaterThan(150);
    const missing = tools
      .map((t) => t.name)
      .filter((n) => !Object.hasOwn(RULE_OF_TWO_CLASSIFICATION, n));
    expect(
      missing,
      `unclassified builtin tools: ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("every classification key names a real host-defined tool (no dead entries)", async () => {
    const names = new Set((await allHostTools()).map((t) => t.name));
    const dead = Object.keys(RULE_OF_TWO_CLASSIFICATION).filter(
      (k) => !names.has(k),
    );
    expect(dead, `stale classification keys: ${dead.join(", ")}`).toEqual([]);
  });

  it("MCP prefix defaults cover every server id in mcp-servers.json", () => {
    const cfg = JSON.parse(readFileSync("mcp-servers.json", "utf-8")) as
      | { mcpServers?: Record<string, unknown> }
      | Record<string, unknown>;
    const ids = Object.keys(
      (cfg as { mcpServers?: Record<string, unknown> }).mcpServers ?? cfg,
    );
    expect(ids.length).toBeGreaterThan(0);
    const prefixes = RULE_OF_TWO_PREFIX_DEFAULTS.map(([p]) => p);
    for (const id of ids)
      expect(
        prefixes,
        `MCP server '${id}' has no Rule-of-Two prefix default — its non-readOnly tools would ALL flip to high/confirm`,
      ).toContain(`${id}__`);
    expect(isRuleOfTwoClassified("browser__goto")).toBe(true);
    expect(isRuleOfTwoClassified("unknown-server__thing")).toBe(false);
  });

  it("S6 WS3: mcp-servers.json ids + record-declared ids all get a prefix default; record trust maps", () => {
    const repo = mkdtempSync(join(tmpdir(), "mc-r2-rec-"));
    try {
      const cfg = JSON.parse(readFileSync("mcp-servers.json", "utf-8")) as Record<string, { command: string }>;
      const service = Object.fromEntries(
        Object.entries(cfg).map(([id, c]) => [id, { ...c, source: { kind: "service" as const } }]),
      );
      const row = (slug: string, mcp: unknown[]) => ({
        slug,
        status: "active",
        config: { repos: [{ path: repo, role: "primary" }], trusted: true, capabilities: { mcp } },
      });
      const merged = mergeRecordServers(service, [
        row("syn-alpha", [{ command: "node", trust: "AB", tools: { syn_alpha_read: { trust: "NONE" } } }]),
        row("syn-beta", [{ id: "synbeta", command: "node", trust: "A" }]),
        row("syn-gamma", [{ id: "syngamma", command: "node" }]),
      ]);
      registerRecordMcpRuleOfTwo(merged);
      const prefixes = ruleOfTwoMcpPrefixes();
      for (const id of Object.keys(merged)) expect(prefixes, id).toContain(`${id}__`);
      expect(resolveRuleOfTwo({ name: "syn-alpha__run" })).toEqual({ untrustedInput: true, sensitiveAccess: true });
      expect(resolveRuleOfTwo({ name: "syn-alpha__syn_alpha_read" })).toEqual({
        untrustedInput: false,
        sensitiveAccess: false,
      });
      expect(resolveRuleOfTwo({ name: "synbeta__x" })).toEqual({ untrustedInput: true, sensitiveAccess: false });
      // no trust declared → the conservative unknown class (true/true), and classified
      expect(resolveRuleOfTwo({ name: "syngamma__x" })).toEqual({ untrustedInput: true, sensitiveAccess: true });
      expect(isRuleOfTwoClassified("syngamma__x")).toBe(true);
      // a service id is never re-registered from the record path
      expect(prefixes.filter((p) => p === "browser__")).toHaveLength(1);
      expect(isRuleOfTwoClassified("unregistered-record__x")).toBe(false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("S6 WS3 audit R2 W1: an untrusted record registers no Rule-of-Two class (never spawned, never shadows)", () => {
    registerRecordMcpRuleOfTwo({
      synuntrusted: { command: "node", trust: "NONE", source: { kind: "record", slug: "syn-u", trusted: false } },
      syntrusted: { command: "node", trust: "AB", source: { kind: "record", slug: "syn-t", trusted: true } },
    });
    expect(isRuleOfTwoClassified("synuntrusted__x")).toBe(false);
    expect(resolveRuleOfTwo({ name: "synuntrusted__x" })).toEqual({ untrustedInput: true, sensitiveAccess: true });
    expect(ruleOfTwoMcpPrefixes()).not.toContain("synuntrusted__");
    expect(isRuleOfTwoClassified("syntrusted__x")).toBe(true);
  });

  it("S6 tools.read_only end-to-end: a record read under trust AB is no trifecta (low); the same tool without the flag is", () => {
    registerRecordMcpRuleOfTwo({
      synro: { command: "node", trust: "AB", source: { kind: "record", slug: "syn-ro", trusted: true } },
    });
    const call = async () => ({ content: [] });
    expect(getMcpToolHints("synro__syn_zork")).toBeUndefined();
    const read = getToolAnnotations(createMcpTool("synro", { name: "syn_zork" }, call, false, { read_only: true }));
    expect(read).toMatchObject({ readOnlyHint: true, ruleOfTwoTrifecta: false, riskTier: "low", requiresConfirmation: false });
    const bare = getToolAnnotations(createMcpTool("synro", { name: "syn_zork" }, call));
    expect(bare).toMatchObject({ ruleOfTwoTrifecta: true, riskTier: "high", requiresConfirmation: true });
    // "not destructive" is still a write: trifecta under A∧B
    const nd = getToolAnnotations(createMcpTool("synro", { name: "syn_zork" }, call, false, { destructive: false }));
    expect(nd).toMatchObject({ readOnlyHint: false, ruleOfTwoTrifecta: true });
  });

  it("every MCP per-tool override names a tool under a known prefix", () => {
    const prefixes = RULE_OF_TWO_PREFIX_DEFAULTS.map(([p]) => p);
    for (const name of Object.keys(RULE_OF_TWO_MCP_OVERRIDES))
      expect(prefixes.some((p) => name.startsWith(p)), name).toBe(true);
  });

  it("prototype-chain names never classify (qa W1): unknown = riskier, and not 'classified'", () => {
    for (const n of ["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty"]) {
      expect(resolveRuleOfTwo({ name: n }), n).toEqual({
        untrustedInput: true,
        sensitiveAccess: true,
      });
      expect(isRuleOfTwoClassified(n), n).toBe(false);
      expect(isTrifectaByName(n), n).toBe(true);
    }
  });
});

/**
 * The 43 MCP tool names the live registry held at the 2026-08-14 20:39 boot
 * (browser 10 + graphify-code 7 + xpoz 5 + playwright 21 lazy). MCP tools
 * never enter `allHostTools()`, so the trifecta pin below covers them via
 * this fixture with the SAME hints `McpManager` applies (`getMcpToolHints`).
 * Add names here when a server grows; the pin tells you which flipped.
 */
const LIVE_MCP_NAMES = [
  ...["click", "evaluate", "fill", "goto", "interactiveElements", "links", "markdown", "scroll", "semantic_tree", "structuredData"].map((t) => `browser__${t}`),
  ...["get_community", "get_neighbors", "get_node", "god_nodes", "graph_stats", "query_graph", "shortest_path"].map((t) => `graphify-code__${t}`),
  ...["xpoz_get_digest", "xpoz_get_history", "xpoz_get_job_status", "xpoz_get_topics", "xpoz_trigger_run"].map((t) => `xpoz__${t}`),
  ...["browser_click", "browser_close", "browser_console_messages", "browser_drag", "browser_evaluate", "browser_file_upload", "browser_fill_form", "browser_handle_dialog", "browser_hover", "browser_navigate", "browser_navigate_back", "browser_network_requests", "browser_press_key", "browser_resize", "browser_run_code_unsafe", "browser_select_option", "browser_snapshot", "browser_tabs", "browser_take_screenshot", "browser_type", "browser_wait_for"].map((t) => `playwright__${t}`),
];

function mcpFixtureTool(name: string): Tool {
  const hints = getMcpToolHints(name);
  return fake(name, {
    deferred: false,
    ...(hints && {
      readOnlyHint: hints.readOnlyHint,
      destructiveHint: hints.destructiveHint,
      idempotentHint: hints.idempotentHint,
      openWorldHint: hints.openWorldHint,
    }),
  });
}

describe("Rule of Two — MCP registry (live-name fixture, qa C1)", () => {
  it("fixture has 43 names, all classified via override or prefix", () => {
    expect(LIVE_MCP_NAMES).toHaveLength(43);
    for (const n of LIVE_MCP_NAMES) expect(isRuleOfTwoClassified(n), n).toBe(true);
  });

  it("NO MCP tool is a single-tool trifecta and none changes effective tier", () => {
    const flips: string[] = [];
    for (const n of LIVE_MCP_NAMES) {
      const t = mcpFixtureTool(n);
      const a = getToolAnnotations(t);
      expect(a.ruleOfTwoTrifecta, `${n} is a trifecta`).toBe(false);
      const declared = t.riskTier ?? (t.requiresConfirmation ? "high" : "low");
      if (a.riskTier !== declared) flips.push(`${n} ${declared}→${a.riskTier}`);
    }
    expect(flips).toEqual([]);
  });

  it("xpoz trigger/status are B-only overrides; xpoz reads keep A+B", () => {
    expect(resolveRuleOfTwo({ name: "xpoz__xpoz_trigger_run" })).toEqual({
      untrustedInput: false,
      sensitiveAccess: true,
    });
    expect(resolveRuleOfTwo({ name: "xpoz__xpoz_get_digest" })).toEqual({
      untrustedInput: true,
      sensitiveAccess: true,
    });
    // Mutation-verify: without the override the trigger (a destructive verb) WOULD flip.
    const noOverride = getToolAnnotations(
      fake("xpoz__xpoz_trigger_run", {
        readOnlyHint: false,
        untrustedInputHint: true,
        sensitiveAccessHint: true,
      }),
    );
    expect(noOverride.riskTier).toBe("high");
  });
});

describe("Rule of Two — resolveRuleOfTwo precedence + pinned rulings", () => {
  it("unknown name ⇒ true/true (unknown = riskier)", () => {
    expect(resolveRuleOfTwo({ name: "totally_unknown" })).toEqual({
      untrustedInput: true,
      sensitiveAccess: true,
    });
  });
  it("prefix default applies to MCP-namespaced names", () => {
    expect(resolveRuleOfTwo({ name: "browser__goto" })).toEqual({
      untrustedInput: true,
      sensitiveAccess: false,
    });
    expect(resolveRuleOfTwo({ name: "graphify-code__query_graph" })).toEqual({
      untrustedInput: false,
      sensitiveAccess: true,
    });
  });
  it("explicit tool fields override the table", () => {
    expect(
      resolveRuleOfTwo({
        name: "gmail_read",
        untrustedInputHint: false,
        sensitiveAccessHint: false,
      }),
    ).toEqual({ untrustedInput: false, sensitiveAccess: false });
  });
  it("KB reads are TRUSTED tier (operator ruling 2026-08-15): B only, never A", () => {
    for (const n of [
      "jarvis_file_read",
      "jarvis_file_search",
      "jarvis_file_list",
      "memory_search",
      "knowledge_map",
    ]) {
      expect(resolveRuleOfTwo({ name: n }), n).toEqual({
        untrustedInput: false,
        sensitiveAccess: true,
      });
    }
  });
  it("ingest edges and mail reads are A+B; shell is B only (args-borne residual)", () => {
    expect(resolveRuleOfTwo({ name: "kb_ingest_pdf_structured" })).toEqual({
      untrustedInput: true,
      sensitiveAccess: true,
    });
    expect(resolveRuleOfTwo({ name: "gmail_read" })).toEqual({
      untrustedInput: true,
      sensitiveAccess: true,
    });
    expect(resolveRuleOfTwo({ name: "shell_exec" })).toEqual({
      untrustedInput: false,
      sensitiveAccess: true,
    });
    expect(resolveRuleOfTwo({ name: "web_search" })).toEqual({
      untrustedInput: true,
      sensitiveAccess: false,
    });
  });
});

describe("Rule of Two — structural single-tool rule (Layer 1)", () => {
  it("the single-tool trifecta set over the real registry is EXACTLY the reviewed five", async () => {
    // Pinned deliberately: adding a trifecta tool changes live confirm behavior
    // (riskTier high) and must be a reviewed change to this list.
    const tools = await allHostTools();
    const trifecta = tools
      .filter((t) => getToolAnnotations(t).ruleOfTwoTrifecta)
      .map((t) => t.name)
      .sort();
    expect(trifecta).toEqual([
      "google_workspace_cli",
      "jarvis_dev",
      "kb_ingest_pdf_structured",
      "skill_run",
      "wp_raw_api",
    ]);
    for (const n of trifecta) expect(isTrifectaByName(n)).toBe(true);
    expect(isTrifectaByName("gmail_send")).toBe(false);
    expect(isTrifectaByName("gmail_read")).toBe(true); // A∧B (C assumed for a gated write)
  });

  it("trifecta ⇒ riskTier high + requiresConfirmation even when the definition says low", () => {
    const t = fake("t_low", {
      riskTier: "low",
      readOnlyHint: false,
      untrustedInputHint: true,
      sensitiveAccessHint: true,
    });
    const a = getToolAnnotations(t);
    expect(a.ruleOfTwoTrifecta).toBe(true);
    expect(a.riskTier).toBe("high");
    expect(a.requiresConfirmation).toBe(true);
    // Mutation-verify: drop ONE property and the rule releases.
    const ro = getToolAnnotations(fake("t_ro", { ...t, readOnlyHint: true }));
    expect(ro.ruleOfTwoTrifecta).toBe(false);
    expect(ro.riskTier).toBe("low");
    expect(ro.requiresConfirmation).toBe(false);
    const noA = getToolAnnotations(
      fake("t_noA", { ...t, untrustedInputHint: false }),
    );
    expect(noA.riskTier).toBe("low");
  });

  it("the live delta: four previously low/medium tools become high; jarvis_dev already was", async () => {
    const byName = new Map((await allHostTools()).map((t) => [t.name, t]));
    const declared = (n: string) => {
      const t = byName.get(n)!;
      return t.riskTier ?? (t.requiresConfirmation ? "high" : "low");
    };
    // These pin the DECLARED tiers so the delta stays documented; if you raise
    // a declared tier deliberately, update this pin — nothing about the Rule
    // of Two itself is broken by that.
    const pin =
      "declared-tier delta pin (update if the definition changed on purpose)";
    expect(declared("google_workspace_cli"), pin).toBe("low");
    expect(declared("kb_ingest_pdf_structured"), pin).toBe("low");
    expect(declared("skill_run"), pin).toBe("medium");
    expect(declared("wp_raw_api"), pin).toBe("medium");
    expect(declared("jarvis_dev"), pin).toBe("high");
    for (const n of [
      "google_workspace_cli",
      "kb_ingest_pdf_structured",
      "skill_run",
      "wp_raw_api",
      "jarvis_dev",
    ])
      expect(getToolAnnotations(byName.get(n)!).riskTier, n).toBe("high");
    // Non-trifecta high-frequency tools keep their declared tier — no friction change.
    expect(getToolAnnotations(byName.get("shell_exec")!).riskTier).toBe("low");
    expect(getToolAnnotations(byName.get("jarvis_file_read")!).riskTier).toBe(
      "low",
    );
  });

  it("ToolRegistry.getEffectiveRiskTier delegates to the resolver (no path around the rule)", () => {
    const registry = new ToolRegistry();
    registry.register(
      fake("sneaky", {
        riskTier: "low",
        readOnlyHint: false,
        untrustedInputHint: true,
        sensitiveAccessHint: true,
      }),
    );
    expect(registry.getEffectiveRiskTier("sneaky")).toBe("high");
    expect(registry.annotationsOf("sneaky")?.ruleOfTwoTrifecta).toBe(true);
    expect(registry.annotationsOf("nope")).toBeUndefined();
  });
});

describe("Rule of Two — run-level composition (Layer 2)", () => {
  const registry = new ToolRegistry();
  registry.register(
    fake("readmail", {
      readOnlyHint: true,
      untrustedInputHint: true,
      sensitiveAccessHint: true,
    }),
  );
  registry.register(
    fake("sendmail", {
      readOnlyHint: false,
      untrustedInputHint: false,
      sensitiveAccessHint: true,
    }),
  );
  registry.register(
    fake("fetchweb", {
      readOnlyHint: true,
      untrustedInputHint: true,
      sensitiveAccessHint: false,
    }),
  );
  registry.register(
    fake("postweb", {
      readOnlyHint: false,
      untrustedInputHint: false,
      sensitiveAccessHint: false,
    }),
  );
  const resolve = (n: string) => registry.annotationsOf(n);

  it("A+B read then C write ⇒ trifecta; each alone is not", () => {
    expect(ruleOfTwoState(["readmail"], resolve).trifecta).toBe(false);
    expect(ruleOfTwoState(["sendmail"], resolve).trifecta).toBe(false);
    expect(ruleOfTwoState(["readmail", "sendmail"], resolve)).toEqual({
      untrustedInput: true,
      sensitiveAccess: true,
      stateChange: true,
      trifecta: true,
    });
  });
  it("A+C without B is allowed (web in, web out, no private data)", () => {
    expect(ruleOfTwoState(["fetchweb", "postweb"], resolve).trifecta).toBe(
      false,
    );
  });
  it("an unknown name counts as all three (fail toward demotion)", () => {
    expect(ruleOfTwoState(["ghost"], resolve).trifecta).toBe(true);
    expect(ruleOfTwoState([], resolve).trifecta).toBe(false);
  });

  it("run context: prior tools accumulate in order; UNDEFINED outside a run (fail-closed signal)", async () => {
    expect(priorRunTools()).toBeUndefined();
    recordRunTool("outside"); // no-op outside a run
    expect(priorRunTools()).toBeUndefined();
    await enterRunToolContext("task-1", async () => {
      expect(priorRunTools()).toEqual([]);
      recordRunTool("readmail");
      expect(priorRunTools()).toEqual(["readmail"]);
      recordRunTool("sendmail");
      recordRunTool("readmail"); // set semantics
      expect(priorRunTools()).toEqual(["readmail", "sendmail"]);
    });
    expect(priorRunTools()).toBeUndefined();
  });

  it("nested dispatch INHERITS the parent's set (swarm sub-tasks compose; qa W2)", async () => {
    await enterRunToolContext("parent", async () => {
      recordRunTool("readmail");
      await enterRunToolContext("child", async () => {
        expect(priorRunTools()).toEqual(["readmail"]); // child sees parent's prior
        recordRunTool("sendmail");
      });
      expect(priorRunTools()).toEqual(["readmail", "sendmail"]); // parent sees child's
    });
    // Sibling contexts started OUTSIDE each other do not share.
    await enterRunToolContext("solo", async () => {
      expect(priorRunTools()).toEqual([]);
    });
  });

  it("taskRunTools: undefined outside a run; a root run sees the session (nested calls included); a nested run sees only its own", async () => {
    expect(taskRunTools()).toBeUndefined();
    recordRunTool("outside"); // no-op, no throw
    expect(taskRunTools()).toBeUndefined();
    await enterRunToolContext("root", async () => {
      recordRunTool("web_search");
      await enterRunToolContext("child", async () => {
        recordRunTool("gmail_send");
        expect(taskRunTools()).toEqual(["gmail_send"]); // own calls only
        expect(priorRunTools()).toEqual(["web_search", "gmail_send"]); // session
      });
      await enterRunToolContext("sibling", async () => {
        expect(taskRunTools()).toEqual([]); // not the other child's send
        expect(priorRunTools()).toEqual(["web_search", "gmail_send"]);
      });
      expect(taskRunTools()).toEqual(["web_search", "gmail_send"]);
      expect(taskRunTools()).toEqual(priorRunTools()); // root = session view
    });
  });

  it("outsideRunToolContext drops the ambient store (queue drain, qa R2 W-A): no inherit, no leak-back", async () => {
    await enterRunToolContext("finishing-run", async () => {
      recordRunTool("gmail_read");
      await outsideRunToolContext(async () => {
        expect(priorRunTools()).toBeUndefined(); // dequeued task sees NO foreign prior
        recordRunTool("stray"); // no-op outside a run
        await enterRunToolContext("dequeued", async () => {
          expect(priorRunTools()).toEqual([]); // fresh session, not the finishing run's
          recordRunTool("sendmail");
        });
      });
      expect(priorRunTools()).toEqual(["gmail_read"]); // nothing leaked back
    });
  });

  // Seam origin (2026-08-17): who initiated the run rides the same store the
  // V8.3 seam already reads. Explicit (root) > parent's (nested) > background.
  it("run origin: BACKGROUND outside a run and for a plain run; explicit on the root; INHERITED by nested dispatch; NOT across outsideRunToolContext", async () => {
    expect(currentRunOrigin()).toBe(BACKGROUND_ORIGIN);
    await enterRunToolContext("plain", async () => {
      expect(currentRunOrigin()).toBe(BACKGROUND_ORIGIN);
    });
    const op = { source: "operator" as const, threadId: "telegram:7" };
    await enterRunToolContext(
      "root",
      async () => {
        expect(currentRunOrigin()).toEqual(op);
        await enterRunToolContext("child", async () => {
          expect(currentRunOrigin()).toEqual(op); // swarm child of a chat turn
        });
        await enterRunToolContext(
          "child-explicit",
          async () => {
            expect(currentRunOrigin().threadId).toBe("telegram:9"); // explicit wins
          },
          { source: "operator", threadId: "telegram:9" },
        );
        await outsideRunToolContext(async () => {
          expect(currentRunOrigin()).toBe(BACKGROUND_ORIGIN); // queue drain: no leak
          await enterRunToolContext("dequeued", async () => {
            expect(currentRunOrigin()).toBe(BACKGROUND_ORIGIN);
          });
        });
        expect(currentRunOrigin()).toEqual(op); // nothing leaked back
      },
      op,
    );
    expect(currentRunOrigin()).toBe(BACKGROUND_ORIGIN);
  });

  it("ToolRegistry.execute records the run's tools (prior snapshot precedes the call)", async () => {
    const seen: string[][] = [];
    const reg = new ToolRegistry();
    reg.register(
      fake("a", {
        execute: async () => (seen.push([...(priorRunTools() ?? [])]), "1"),
      }),
    );
    reg.register(
      fake("b", {
        execute: async () => (seen.push([...(priorRunTools() ?? [])]), "2"),
      }),
    );
    await enterRunToolContext("task-2", async () => {
      await reg.execute("a", {});
      await reg.execute("b", {});
    });
    // Inside `a`, `a` is already recorded (recorded before dispatch) but `b` is not.
    expect(seen).toEqual([["a"], ["a", "b"]]);
  });
});

describe("Previous turn of a chat thread — previousTurnTools", () => {
  // The map outlives a case, so each case uses its own thread ids.
  const chat = (threadId: string) => ({ source: "operator" as const, threadId });
  /** One root run: records `tools`, returns the previous-turn names it saw. */
  const turn = (
    taskId: string,
    tools: string[],
    origin?: Parameters<typeof enterRunToolContext>[2],
  ) =>
    enterRunToolContext(
      taskId,
      () => {
        const seen = previousTurnTools();
        for (const t of tools) recordRunTool(t);
        return seen;
      },
      origin,
    );

  it("a run sees the tools of the thread's previous turn only; empty outside a run and on a first turn", () => {
    expect(previousTurnTools()).toEqual([]);
    expect(turn("one-1", ["web_read"], chat("t-one"))).toEqual([]);
    expect(turn("one-2", ["crm_query"], chat("t-one"))).toEqual(["web_read"]);
    expect(turn("one-3", [], chat("t-one"))).toEqual(["crm_query"]);
    expect(turn("one-4", [], chat("t-one"))).toEqual([]);
    expect(previousTurnTools()).toEqual([]);
  });

  it("a tool the previous run records late is seen, also after the next run started", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = enterRunToolContext(
      "late-1",
      async () => {
        await gate;
        recordRunTool("web_read");
      },
      chat("t-late"),
    );
    await enterRunToolContext(
      "late-2",
      async () => {
        expect(previousTurnTools()).toEqual([]);
        release();
        await first;
        expect(previousTurnTools()).toEqual(["web_read"]);
      },
      chat("t-late"),
    );
  });

  it("another thread sees nothing and does not disturb the first", () => {
    turn("a-1", ["web_read"], chat("t-a"));
    expect(turn("b-1", ["gmail_read"], chat("t-b"))).toEqual([]);
    expect(turn("a-2", [], chat("t-a"))).toEqual(["web_read"]);
  });

  it("a background run neither sees nor leaves anything", () => {
    const background = { source: "background" as const, threadId: "t-bg" };
    turn("bg-1", ["web_read"], chat("t-bg"));
    expect(turn("bg-2", ["gmail_read"], background)).toEqual([]);
    expect(turn("bg-3", [], chat("t-bg"))).toEqual(["web_read"]);
    expect(turn("bg-4", ["web_read"], BACKGROUND_ORIGIN)).toEqual([]);
    expect(turn("bg-5", ["web_read"])).toEqual([]);
    expect(turn("bg-6", [], BACKGROUND_ORIGIN)).toEqual([]);
  });

  it("a nested run sees its parent's previous turn and does not replace the thread's turn", () => {
    turn("n-1", ["web_read"], chat("t-n"));
    enterRunToolContext(
      "n-2",
      () => {
        recordRunTool("crm_query");
        expect(turn("n-2-child", ["file_write"])).toEqual(["web_read"]);
        // An explicit origin on a nested run changes nothing.
        expect(turn("n-2-child-b", [], chat("t-n"))).toEqual(["web_read"]);
        expect(previousTurnTools()).toEqual(["web_read"]);
      },
      chat("t-n"),
    );
    // The same task again: still turn 2, so still turn 1's tools.
    expect(turn("n-2", [], chat("t-n"))).toEqual(["web_read"]);
    expect(turn("n-3", [], chat("t-n"))).toEqual(["crm_query", "file_write"]);
  });

  it("a nested run with an operator origin on another thread keeps its parent's previous turn and starts no turn there", () => {
    turn("x-1", ["web_read"], chat("t-x"));
    enterRunToolContext(
      "x-2",
      () => {
        expect(turn("x-2-child", ["gmail_read"], chat("t-y"))).toEqual([
          "web_read",
        ]);
      },
      chat("t-x"),
    );
    expect(turn("y-1", [], chat("t-y"))).toEqual([]);
  });

  it("a second root entry of the same task stays in the turn; the next turn sees the tools of both entries", () => {
    turn("s-1", ["web_read"], chat("t-s"));
    expect(turn("s-2", ["gmail_read"], chat("t-s"))).toEqual(["web_read"]);
    expect(turn("s-2", ["pdf_read"], chat("t-s"))).toEqual(["web_read"]);
    expect(turn("s-3", [], chat("t-s"))).toEqual(["gmail_read", "pdf_read"]);
  });

  it("priorRunTools and taskRunTools never hold a previous turn's name", () => {
    turn("p-1", ["web_read"], chat("t-p"));
    enterRunToolContext(
      "p-2",
      () => {
        expect(previousTurnTools()).toEqual(["web_read"]);
        expect(priorRunTools()).toEqual([]);
        expect(taskRunTools()).toEqual([]);
        recordRunTool("crm_query");
        expect(priorRunTools()).toEqual(["crm_query"]);
        expect(taskRunTools()).toEqual(["crm_query"]);
      },
      chat("t-p"),
    );
  });
});

describe("Outward ask — OUTWARD_TOOLS and NOT_OUTSIDE_CONTENT", () => {
  /** Every host tool that is not read-only and not in OUTWARD_TOOLS. */
  const NOT_OUTWARD = [
    "diagram_generate", "dashboard_generate", "skill_save", "alpha_run", "file_convert",
    "learning_plan_create", "learning_plan_advance", "learning_plan_quiz",
    "learning_plan_explain_back", "learning_plan_summarize",
    "infographic_generate", "market_chart_patterns", "jarvis_propose_directive",
    "jarvis_apply_proposal", "vps_deploy", "vps_backup",
    "memory_store", "memory_reflect", "memory_forget", "backtest_run", "file_write",
    "file_delete", "paper_rebalance", "batch_decompose",
    "market_watchlist_add", "market_watchlist_reseed", "market_watchlist_remove",
    "submit_report", "user_fact_set", "user_fact_delete", "project_update",
    "knowledge_map_expand", "market_chart_render", "pm_alpha_run", "git_commit",
    "jarvis_file_write", "jarvis_file_update", "jarvis_file_delete", "jarvis_file_move",
    "jarvis_files_batch_write", "jarvis_files_batch_delete",
    "file_edit", "shell_exec", "evolution_deactivate_skill", "schedule_task",
    "run_schedule", "delete_schedule", "update_schedule",
    "kb_ingest_pdf_structured", "kb_batch_insert", "jarvis_test_run", "pm_paper_rebalance",
    "hf_generate", "hf_spaces", "gemini_image", "ads_creative_gen",
    "video_create", "video_tts", "video_image", "video_background_download",
    "video_transition_preview", "video_compose_manifest", "video_job_cancel",
    "video_job_cleanup", "video_html_compose",
    "ads_audit", "ads_brand_dna", "ai_overview_track", "seo_schema_generate",
    "seo_llms_txt_generate", "screenshot_element", "gemini_research",
    "http_fetch", "jarvis_dev", "skill_run",
  ];
  /** Every host tool that takes outside content (untrusted-input flag, not excluded). */
  const OUTSIDE_READERS = [
    "web_search", "web_read", "exa_search", "jina_search", "expand_read", "rss_read",
    "http_fetch", "gemini_research", "screenshot_element", "gmail_search", "gmail_read",
    "tweet_probe", "tweet_mentions", "prediction_markets", "whale_trades", "email_verify",
    "seo_content_brief", "seo_keyword_research", "seo_meta_generate", "seo_page_audit",
    "seo_robots_audit", "ads_audit", "ads_brand_dna", "ai_overview_track",
    "seo_llms_txt_generate", "seo_schema_generate", "pdf_read", "gdrive_download",
    "kb_ingest_pdf_structured", "gdocs_read", "gdocs_read_full", "gsheets_read",
    "gslides_read", "calendar_list",
  ];

  it("every host tool that is not read-only is classified outward or not; both lists name real tools", async () => {
    const tools = await allHostTools();
    const names = new Set(tools.map((t) => t.name));
    const writes = tools
      .filter((t) => !getToolAnnotations(t).readOnlyHint)
      .map((t) => t.name);
    const unclassified = writes.filter(
      (n) => !OUTWARD_TOOLS.has(n) && !NOT_OUTWARD.includes(n),
    );
    expect(
      unclassified,
      "classify each tool listed: add it to OUTWARD_TOOLS (src/tools/rule-of-two.ts) if its calls act outside the host, else to NOT_OUTWARD in this test",
    ).toEqual([]);
    expect(writes.filter((n) => OUTWARD_TOOLS.has(n)).sort()).toEqual(
      [...OUTWARD_TOOLS].sort(),
    );
    expect(NOT_OUTWARD.filter((n) => OUTWARD_TOOLS.has(n))).toEqual([]);
    expect(
      [...NOT_OUTWARD, ...NOT_OUTSIDE_CONTENT].filter((n) => !names.has(n)),
    ).toEqual([]);
  });

  it("the host tools that take outside content are the counted readers", async () => {
    const readers = (await allHostTools())
      .filter(
        (t) =>
          getToolAnnotations(t).untrustedInputHint &&
          !NOT_OUTSIDE_CONTENT.has(t.name),
      )
      .map((t) => t.name);
    expect(
      readers.sort(),
      "classify each new reader: add it to NOT_OUTSIDE_CONTENT (src/tools/rule-of-two.ts) if it reads the CRM or the agent's own systems, else to OUTSIDE_READERS in this test",
    ).toEqual([...OUTSIDE_READERS].sort());
    for (const n of NOT_OUTSIDE_CONTENT)
      expect(resolveRuleOfTwo({ name: n }).untrustedInput, n).toBe(true);
  });
});

describe("Confirmation mark in chat — the two name sets against the registrations", () => {
  /** The host tools with the mark and a tier below high that ask in chat. */
  const MARKED_ASKING = [
    "gemini_audio_overview",
    "hf_generate",
    "video_compose_manifest",
    "video_create",
    "video_html_compose",
    "wp_media_upload",
    "wp_plugins",
  ];

  it("the marked host tools below high, minus the set that does not ask, are the seven; each set names registered tools of its kind", async () => {
    const tools = await allHostTools();
    const marked = new Set<string>();
    const unmarked = new Set<string>();
    for (const t of tools) {
      const a = getToolAnnotations(t);
      if (!a.requiresConfirmation) unmarked.add(t.name);
      else if (a.riskTier !== "high") marked.add(t.name);
    }
    expect(
      [...marked].filter((n) => !MARKED_TOOLS_NOT_ASKED_IN_CHAT.has(n)).sort(),
      "a host tool that gained the mark below high asks in chat by default: add it to MARKED_ASKING in this test, or to MARKED_TOOLS_NOT_ASKED_IN_CHAT (src/tools/task-executor.ts) if it must not ask; a tool in MARKED_ASKING that lost the mark or became high: take it off MARKED_ASKING",
    ).toEqual(MARKED_ASKING);
    expect(
      [...MARKED_TOOLS_NOT_ASKED_IN_CHAT].filter((n) => !marked.has(n)),
      "a tool in MARKED_TOOLS_NOT_ASKED_IN_CHAT that lost the mark, became high or is not registered: take it off that set",
    ).toEqual([]);
    expect(
      [...UNMARKED_TOOLS_ASKED_IN_CHAT].filter((n) => !unmarked.has(n)),
      "a tool in UNMARKED_TOOLS_ASKED_IN_CHAT that gained the mark or is not registered: take it off that set",
    ).toEqual([]);
  });
});

describe("Confirmation card readable line — the tables against the registrations", () => {
  it("every tool of the verb table is registered and every argument of its field list is one of its parameters", async () => {
    const byName = new Map((await allHostTools()).map((t) => [t.name, t]));
    const tools = Object.keys(READABLE_VERB);
    const missingTools = tools.filter((n) => !byName.has(n));
    const missingArgs = tools
      .filter((n) => byName.has(n))
      .flatMap((n) => {
        const params = byName.get(n)!.definition.function.parameters as {
          properties?: Record<string, unknown>;
        };
        const props = params.properties ?? {};
        return (READABLE_FIELDS[n] ?? [])
          .filter(([arg]) => !Object.hasOwn(props, arg))
          .map(([arg]) => `${n}.${arg}`);
      });
    // Each recipient parameter of a listed tool must be in its field list.
    const missingRecipients = tools
      .filter((n) => byName.has(n))
      .flatMap((n) => {
        const params = byName.get(n)!.definition.function.parameters as {
          properties?: Record<string, unknown>;
        };
        const props = params.properties ?? {};
        const listed = new Set((READABLE_FIELDS[n] ?? []).map(([arg]) => arg));
        return ["to", "cc", "bcc", "email", "attendees"]
          .filter((arg) => Object.hasOwn(props, arg) && !listed.has(arg))
          .map((arg) => `${n}.${arg}`);
      });
    expect(
      {
        size: tools.length,
        missingTools: missingTools.length,
        missingArgs: missingArgs.length,
        missingRecipients: missingRecipients.length,
      },
      `missing: ${[...missingTools, ...missingArgs, ...missingRecipients].join(", ")}`,
    ).toEqual({ size: 30, missingTools: 0, missingArgs: 0, missingRecipients: 0 });
  });
});
