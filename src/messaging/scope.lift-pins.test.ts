/**
 * Pins for scopeToolsForMessage: every block of the function runs, and the
 * order in which groups join the active set and tools join the list is fixed.
 * The active set is the caller's preClassifiedGroups object (mutated in
 * place), so its insertion order is observable here.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  scopeToolsForMessage,
  DEFAULT_SCOPE_PATTERNS,
  CORE_TOOLS,
  MISC_TOOLS,
  SPECIALTY_TOOLS,
  RESEARCH_TOOLS,
  INTEL_TOOLS,
  VIDEO_TOOLS,
  SOCIAL_TOOLS,
  SCHEDULE_TOOLS,
  GOOGLE_TOOLS,
  BROWSER_TOOLS,
  BROWSER_EXTRA_TOOLS,
  CODING_TOOLS,
  CRM_TOOLS_SCOPE,
  WORDPRESS_TOOLS,
  UTILITY_TOOLS,
  SEO_TOOLS,
  ADS_TOOLS,
  FINANCE_TOOLS,
  KB_INGEST_TOOLS,
  ALPHA_TOOLS,
  BACKTEST_TOOLS,
  PAPER_TOOLS,
  MARKET_RITUAL_TOOLS,
  PM_ALPHA_TOOLS,
  PM_PAPER_TOOLS,
  GRAPH_TOOLS,
  XPOZ_TOOLS,
  DIAGRAM_TOOLS,
  CHART_TOOLS,
  TEACHING_TOOLS,
  SKILL_DISPATCH_TOOLS,
} from "./scope.js";
import type { ScopeOptions } from "./scope.js";

const ALL_ON: ScopeOptions = {
  hasGoogle: true,
  hasWordpress: true,
  hasMemory: true,
  hasCrm: true,
};
const ALL_OFF: ScopeOptions = {
  hasGoogle: false,
  hasWordpress: false,
  hasMemory: false,
  hasCrm: false,
};

/** Every group the tool-list chain reads, in the chain's order. */
const CHAIN_GROUPS = [
  "specialty",
  "research",
  "intel",
  "video",
  "social",
  "schedule",
  "google",
  "browser",
  "coding",
  "projects",
  "crm",
  "wordpress",
  "utility",
  "seo",
  "ads",
  "finance",
  "kb_ingest",
  "alpha",
  "backtest",
  "paper",
  "market_ritual",
  "pm_alpha",
  "pm_paper",
  "graph",
  "xpoz",
  "diagram",
  "chart",
  "teaching",
  "skills",
];

/** The groups the meta rule adds, in the rule's order. */
const META_GROUPS = [
  "northstar_read",
  "northstar_write",
  "northstar_journal",
  "jarvis_write",
  "destructive",
  "specialty",
  "research",
  "intel",
  "video",
  "schedule",
  "google",
  "browser",
  "coding",
  "wordpress",
  "crm",
  "social",
  "utility",
  "seo",
  "ads",
  "projects",
];

/** The expected tool list for the given active groups, built in chain order. */
function expectedTools(groups: ReadonlySet<string>, o: ScopeOptions): string[] {
  const t: string[] = [...CORE_TOOLS, ...MISC_TOOLS];
  const on = (g: string) => groups.has(g);
  if (on("specialty"))
    t.push(...SPECIALTY_TOOLS, "humanize_text", "dashboard_generate", "dashboard_list", "http_fetch", "pdf_read");
  if (on("research")) t.push(...RESEARCH_TOOLS, "pdf_read", "http_fetch");
  if (on("intel")) t.push(...INTEL_TOOLS);
  if (on("video")) t.push(...VIDEO_TOOLS);
  if (on("social")) t.push(...SOCIAL_TOOLS);
  if (on("schedule")) t.push(...SCHEDULE_TOOLS);
  if (on("google") && o.hasGoogle) t.push(...GOOGLE_TOOLS, "pdf_read", "gemini_upload", "gemini_research");
  if (on("browser")) t.push(...BROWSER_TOOLS, ...BROWSER_EXTRA_TOOLS);
  if (on("coding")) t.push(...CODING_TOOLS);
  if (on("crm") && o.hasCrm) t.push(...CRM_TOOLS_SCOPE);
  if (on("wordpress") && o.hasWordpress) t.push(...WORDPRESS_TOOLS, "humanize_text");
  if (on("utility")) t.push(...UTILITY_TOOLS);
  if (on("seo")) t.push(...SEO_TOOLS);
  if (on("ads")) t.push(...ADS_TOOLS);
  if (on("finance")) t.push(...FINANCE_TOOLS);
  if (on("kb_ingest")) t.push(...KB_INGEST_TOOLS);
  if (on("alpha")) t.push(...ALPHA_TOOLS);
  if (on("backtest")) t.push(...BACKTEST_TOOLS);
  if (on("paper")) t.push(...PAPER_TOOLS);
  if (on("market_ritual")) t.push(...MARKET_RITUAL_TOOLS);
  if (on("pm_alpha")) t.push(...PM_ALPHA_TOOLS);
  if (on("pm_paper")) t.push(...PM_PAPER_TOOLS);
  if (on("graph")) t.push(...GRAPH_TOOLS);
  if (on("xpoz")) t.push(...XPOZ_TOOLS);
  if (on("diagram")) t.push(...DIAGRAM_TOOLS);
  if (on("chart")) t.push(...CHART_TOOLS);
  if (on("teaching")) t.push(...TEACHING_TOOLS);
  if (on("skills")) t.push(...SKILL_DISPATCH_TOOLS);
  if (o.hasMemory) t.push("memory_store", "memory_reflect");
  return [...new Set(t)];
}

// The X-account lookup reads X_* variables: clear them so no configured
// handle is found, except where a test sets one.
const SAVED: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of Object.keys(process.env))
    if (k.startsWith("X_")) {
      SAVED[k] = process.env[k];
      delete process.env[k];
    }
});
afterEach(() => {
  for (const k of Object.keys(process.env))
    if (k.startsWith("X_")) delete process.env[k];
  for (const [k, v] of Object.entries(SAVED))
    if (v !== undefined) process.env[k] = v;
});

describe("scopeToolsForMessage tool-list order", () => {
  it("every chain group active: the list follows the chain order exactly", () => {
    const groups = new Set(CHAIN_GROUPS);
    const tools = scopeToolsForMessage("hola", [], DEFAULT_SCOPE_PATTERNS, ALL_ON, groups);
    expect(tools).toEqual(expectedTools(new Set(CHAIN_GROUPS), ALL_ON));
  });

  it("every chain group active, every option off: the gated groups add nothing", () => {
    const groups = new Set(CHAIN_GROUPS);
    const tools = scopeToolsForMessage("hola", [], DEFAULT_SCOPE_PATTERNS, ALL_OFF, groups);
    expect(tools).toEqual(expectedTools(new Set(CHAIN_GROUPS), ALL_OFF));
    expect(tools).not.toContain("gmail_send");
  });

  it.each([
    ["crm on, wordpress off", { ...ALL_OFF, hasCrm: true }],
    ["wordpress on, crm off", { ...ALL_OFF, hasWordpress: true }],
  ] as const)(
    "crm and wordpress active, %s: each group follows its own option",
    (_label, opts) => {
      const groups = new Set(["crm", "wordpress"]);
      const tools = scopeToolsForMessage("hola", [], DEFAULT_SCOPE_PATTERNS, opts, groups);
      expect(tools).toEqual(expectedTools(new Set(["crm", "wordpress"]), opts));
      expect(tools.includes(CRM_TOOLS_SCOPE[0])).toBe(opts.hasCrm);
      expect(tools.includes(WORDPRESS_TOOLS[0])).toBe(opts.hasWordpress);
    },
  );

  it("meta adds its groups before any tool is listed, in the rule's order", () => {
    const groups = new Set(["meta"]);
    const tools = scopeToolsForMessage("hola", [], DEFAULT_SCOPE_PATTERNS, ALL_ON, groups);
    expect([...groups]).toEqual(["meta", ...META_GROUPS]);
    expect(tools).toEqual(expectedTools(new Set(META_GROUPS), ALL_ON));
  });
});

describe("scopeToolsForMessage classifier-path additions order", () => {
  it("domain additions come before coding, and coding blocks the KB-write addition", () => {
    const groups = new Set(["intel"]);
    scopeToolsForMessage(
      "Abre https://docs.google.com/document/d/abc, corre el sql de seo para mis tareas y guarda mi progreso",
      [],
      DEFAULT_SCOPE_PATTERNS,
      ALL_ON,
      groups,
    );
    expect([...groups]).toEqual(["intel", "google", "seo", "northstar_read", "coding"]);
  });

  it("the KB-write addition comes after the domain additions", () => {
    const groups = new Set(["intel"]);
    scopeToolsForMessage("guarda mi progreso de seo", [], DEFAULT_SCOPE_PATTERNS, ALL_ON, groups);
    expect([...groups]).toEqual(["intel", "seo", "jarvis_write"]);
  });

  it("the KB-write addition comes before the groups the prior-turn merge adds", () => {
    const groups = new Set(["intel"]);
    scopeToolsForMessage(
      "guarda mi progreso",
      ["dime el clima de mañana"],
      DEFAULT_SCOPE_PATTERNS,
      ALL_ON,
      groups,
    );
    expect([...groups]).toEqual(["intel", "jarvis_write", "utility"]);
  });

  it("a google noun in a prior turn adds google right after the classifier's groups, before the merge's groups", () => {
    const groups = new Set(["intel"]);
    scopeToolsForMessage(
      "límpialo",
      ["pasa mis tareas al gdoc"],
      DEFAULT_SCOPE_PATTERNS,
      ALL_ON,
      groups,
    );
    expect([...groups]).toEqual(["intel", "google", "northstar_read"]);
  });

  it("a named X account adds social on the classifier path and lists the X tools", () => {
    process.env.X_AUTH_TOKEN__iooking4ward = "a";
    process.env.X_CT0__iooking4ward = "b";
    const groups = new Set(["intel"]);
    const tools = scopeToolsForMessage("Verifica @iooking4ward", [], DEFAULT_SCOPE_PATTERNS, ALL_ON, groups);
    expect([...groups]).toEqual(["intel", "social"]);
    expect(tools).toEqual(expectedTools(new Set(["intel", "social"]), ALL_ON));
  });
});

describe("scopeToolsForMessage regex-fallback path", () => {
  it("the current message alone activates its groups", () => {
    const tools = scopeToolsForMessage("Busca en mi gmail los correos de ayer", [], DEFAULT_SCOPE_PATTERNS, ALL_ON);
    expect(tools).toContain("gmail_send");
  });

  it("a short follow-up inherits the prior turn's groups", () => {
    const tools = scopeToolsForMessage(
      "y los de hoy?",
      ["Busca en mi gmail los correos de ayer"],
      DEFAULT_SCOPE_PATTERNS,
      ALL_ON,
    );
    expect(tools).toContain("gmail_send");
  });

  it("an acknowledgment does not inherit", () => {
    const tools = scopeToolsForMessage(
      "gracias",
      ["Busca en mi gmail los correos de ayer"],
      DEFAULT_SCOPE_PATTERNS,
      ALL_ON,
    );
    expect(tools).not.toContain("gmail_send");
  });
});
