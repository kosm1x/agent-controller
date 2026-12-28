/**
 * Rule of Two — V8.5 Phase 5.2 (2026-08-15).
 *
 * Meta's "Agents Rule of Two" (2025-10): within one agent SESSION hold at most
 * two of —
 *   [A] processes UNTRUSTED input          (`untrustedInputHint`)
 *   [B] touches SENSITIVE systems / data    (`sensitiveAccessHint`)
 *   [C] changes state / communicates out    (`!readOnlyHint`, already declared)
 * All three ⇒ human-in-the-loop, never autonomy. It is a COMPOSITION property:
 * a run that calls `gmail_read` (A+B) and later `gmail_send` (C) is the trifecta
 * even though no single tool holds all three. Two layers therefore:
 *
 *   Layer 1 — per-tool matrix. `getToolAnnotations` resolves A/B via
 *     `resolveRuleOfTwo` and applies the STRUCTURAL rule: a single tool holding
 *     all three is `riskTier:"high"` + `requiresConfirmation` (the resolver
 *     refuses the safe-looking value; there is no code path around it —
 *     `ToolRegistry.getEffectiveRiskTier` delegates here). Seed/promotion/
 *     pipeline cap a trifecta-BACKED V8.3 capability at L1.
 *   Layer 2 — run-level composition. `runToolContext` (AsyncLocalStorage,
 *     entered by the dispatcher around every IN-PROCESS runner execution —
 *     same propagation path `ritualContext` already proves through the SDK
 *     tool bridge; see the BOUNDARY note on `runToolContext` for what it does
 *     not see) accumulates the tool names invoked so far in the run; the V8.3
 *     pipeline evaluates `ruleOfTwoState(prior ∪ this)` and demotes a C
 *     capability to L1 (`autonomy_demoted` reason `rule_of_two`) when A∧B were
 *     already seen, and to L1 (`rule_of_two_no_context`) when the seam ran
 *     outside any run context. Dormant while everything is L1; live at first
 *     promotion.
 *
 * CLASSIFICATION RULES (auditable — the matrix generator prints these):
 *   A = the tool's INHERENT output is free text authored outside the
 *       operator/Jarvis boundary (mail, web, shared workspace docs, inbound
 *       messages, feeds with third-party prose, PDFs). Structured/numeric feeds
 *       (quotes, weather, FX, geocode) are NOT A. Content the LLM chooses to
 *       fetch through an unbounded verb (`shell_exec` + curl) is ARGS-BORNE,
 *       not inherent — named residual, mitigated by the shell scope gate.
 *   B = private operator data (KB, memories, facts, tasks, mail, workspace,
 *       CRM, engine state) or privileged host/system access (FS, shell, git,
 *       VPS, site admin, accounts). "Uses an API key" alone is NOT B.
 *   KB reads are TRUSTED tier (operator ruling 2026-08-15): B only, not A —
 *       untrusted content enters through the INGEST edges, which are A.
 *   Sub-agents / unbounded dispatchers (`skill_run`, `jarvis_dev`,
 *       `google_workspace_cli`, `wp_raw_api`) hold A by construction — their
 *       provenance is unknowable at the tool boundary ⇒ conservative.
 *   Unclassified ⇒ true/true (the file's standing "unknown = riskier" rule).
 *   In a personal agent B is nearly universal, so the rule collapses in
 *   practice to "A and C never share a run without a human gate".
 */

import { AsyncLocalStorage } from "async_hooks";
import { exitExecutionContext } from "../inference/execution-context.js";
import type { Tool, ToolAnnotations } from "./types.js";
import type { McpConfig, TrustClass } from "../mcp/types.js";

export interface RuleOfTwoClass {
  /** [A] inherent output carries third-party-authored free text. */
  readonly untrustedInput: boolean;
  /** [B] private operator data or privileged system access. */
  readonly sensitiveAccess: boolean;
}

const c = (
  untrustedInput: boolean,
  sensitiveAccess: boolean,
): RuleOfTwoClass => ({ untrustedInput, sensitiveAccess });

const A = c(true, false);
const B = c(false, true);
const AB = c(true, true);
const NONE = c(false, false);

/**
 * Explicit classification of every host-defined (builtin) tool by name.
 * `rule-of-two.test.ts` asserts BOTH directions against the real sources:
 * every registered builtin has an entry, and every entry names a real tool.
 * A rename therefore fails CI instead of silently falling to true/true.
 */
export const RULE_OF_TWO_CLASSIFICATION: Readonly<
  Record<string, RuleOfTwoClass>
> = {
  // ---- ads / seo / web analysis (third-party sites in, no private data) ----
  ads_audit: A,
  ads_brand_dna: A,
  ads_creative_gen: NONE,
  // email_verify: SMTP servers answer in free text (reason strings), no private data.
  email_verify: A,
  ai_overview_track: A,
  seo_content_brief: A,
  seo_keyword_research: A,
  seo_meta_generate: A,
  seo_page_audit: A,
  seo_robots_audit: A,
  seo_llms_txt_generate: A,
  seo_schema_generate: A,
  seo_telemetry: B,
  // ---- web / feeds ----
  web_search: A,
  web_read: A,
  http_fetch: A,
  exa_search: A,
  jina_search: A,
  expand_read: A,
  rss_read: A,
  screenshot_element: A,
  gemini_research: A,
  // ---- pure generators / utilities (no provenance, no private data) ----
  chart_generate: NONE,
  diagram_generate: NONE,
  infographic_generate: NONE,
  gemini_image: NONE,
  hf_generate: NONE,
  hf_spaces: NONE,
  humanize_text: NONE,
  currency_convert: NONE,
  geocode_address: NONE,
  weather_forecast: NONE,
  // ---- video pipeline (operator media, no third-party prose) ----
  video_background_download: NONE,
  video_brand_apply: NONE,
  video_compose_manifest: NONE,
  video_create: NONE,
  video_html_compose: NONE,
  video_image: NONE,
  video_job_cancel: NONE,
  video_job_cleanup: NONE,
  video_list_profiles: NONE,
  video_list_voices: NONE,
  video_script: NONE,
  video_status: NONE,
  video_storyboard: NONE,
  video_transition_preview: NONE,
  video_tts: NONE,
  // ---- market / trading (numeric feeds ≠ A; engine state = B) ----
  macro_regime: NONE,
  market_history: NONE,
  market_indicators: NONE,
  market_quote: NONE,
  market_scan: NONE,
  market_signals: NONE,
  sentiment_snapshot: NONE,
  market_calendar: NONE,
  market_chart_patterns: NONE,
  market_chart_render: NONE,
  prediction_markets: A, // market titles are third-party text
  whale_trades: A, // carries market titles
  market_budget_stats: B,
  alert_budget_status: B,
  market_watchlist_add: B,
  market_watchlist_list: B,
  market_watchlist_remove: B,
  market_watchlist_reseed: B,
  alpha_explain: B,
  alpha_latest: B,
  alpha_run: B,
  backtest_explain: B,
  backtest_latest: B,
  backtest_run: B,
  paper_history: B,
  paper_portfolio: B,
  paper_rebalance: B,
  pm_alpha_latest: B,
  pm_alpha_run: B,
  pm_paper_history: B,
  pm_paper_portfolio: B,
  pm_paper_rebalance: B,
  // ---- host FS / code / git / VPS (privileged system access) ----
  shell_exec: B, // args-borne fetches are a named residual (see header)
  file_read: B,
  data_summarize: B, // reads local files under the same read denylist as file_read
  file_write: B,
  file_delete: B,
  file_edit: B,
  file_convert: B,
  code_search: B,
  glob: B,
  grep: B,
  list_dir: B,
  git_status: B,
  git_diff: B,
  git_commit: B,
  git_push: B,
  gh_create_pr: B,
  gh_repo_create: B,
  vps_status: B,
  vps_backup: B,
  vps_deploy: B,
  vps_logs: AB, // journals echo inbound payloads (WA/Telegram text)
  jarvis_dev: AB, // sub-agent with its own tool loop — provenance unknowable
  jarvis_diagnose: AB, // reads logs
  jarvis_test_run: B,
  // ---- KB / memory / facts / projects / tasks (trusted tier, private) ----
  jarvis_file_list: B,
  jarvis_file_read: B,
  jarvis_file_search: B,
  jarvis_file_write: B,
  jarvis_file_update: B,
  jarvis_file_delete: B,
  jarvis_file_move: B,
  jarvis_files_batch_write: B,
  jarvis_files_batch_delete: B,
  jarvis_propose_directive: B,
  jarvis_apply_proposal: B,
  knowledge_map: B,
  knowledge_map_expand: B,
  kb_batch_insert: B, // rows are LLM-supplied args, not fetched
  kb_ingest_pdf_structured: AB, // ingest edge: third-party PDF → trusted store
  pdf_read: AB,
  memory_kg_query: B,
  memory_search: B,
  memory_store: B,
  memory_forget: B,
  memory_inspect: B,
  memory_reflect: B,
  user_fact_set: B,
  user_fact_list: B,
  user_fact_delete: B,
  project_get: B,
  project_list: B,
  project_update: B,
  task_history: B,
  ritual_read: B, // same class as task_history: the agent's own stored output
  batch_decompose: B,
  submit_report: B,
  dashboard_generate: B,
  dashboard_list: B,
  evolution_get_data: B,
  evolution_deactivate_skill: B,
  schedule_task: B,
  list_schedules: B,
  get_schedule: B,
  update_schedule: B,
  // run_schedule: returns the operator's own schedule row (no third-party
  // text); the spawned run is its own root session with its own composition.
  run_schedule: B,
  delete_schedule: B,
  learner_model_status: B,
  learning_plan_create: B,
  learning_plan_advance: B,
  learning_plan_explain_back: B,
  learning_plan_quiz: B,
  learning_plan_status: B,
  learning_plan_summarize: B,
  // ---- skills (stored procedures; skill_run = unbounded ⇒ A by construction) ----
  skill_list: B,
  skill_save: B,
  skill_describe: B,
  skill_load: B,
  skill_run: AB,
  // ---- Google Workspace (shared content is common ⇒ reads are A+B) ----
  gmail_send: B,
  gmail_search: AB,
  gmail_read: AB,
  gdrive_list: AB, // filenames on shared drives are attacker-controllable
  gdrive_download: AB,
  gdrive_create: B,
  gdrive_share: B,
  gdrive_delete: B,
  gdrive_move: B,
  gdrive_upload: B,
  calendar_list: AB, // invites from others carry free text
  calendar_create: B,
  calendar_update: B,
  gdocs_read: AB,
  gdocs_read_full: AB,
  gdocs_write: B,
  gdocs_replace: B,
  gsheets_read: AB,
  gsheets_write: B,
  gslides_read: AB,
  gslides_create: B,
  gtasks_create: B,
  google_workspace_cli: AB, // arbitrary gws verbs incl. reads
  gemini_upload: B,
  gemini_audio_overview: B, // uploaded private documents
  // ---- CRM / intel (ingested inbound content ⇒ A+B) ----
  crm_query: AB,
  intel_query: AB,
  intel_alert_history: AB,
  intel_baseline: B,
  intel_status: B,
  // ---- WordPress (own site admin) ----
  wp_categories: B,
  wp_list_posts: B,
  wp_read_post: B,
  wp_pages: B,
  wp_media_upload: B,
  wp_publish: B,
  wp_delete: B,
  wp_plugins: B,
  wp_settings: B,
  wp_raw_api: AB, // arbitrary REST verbs incl. reading comments
  // ---- X / Twitter ----
  tweet_mentions: AB,
  tweet_probe: A,
  tweet_post: B,
};

/**
 * Tools with the untrusted-input flag whose calls do not make a later
 * outward call ask: the Drive file listing, readers of the CRM and of
 * the agent's own systems, and the dispatchers that reach them. Readers of
 * documents, sheets, slides and the calendar are not here: a shared file or
 * an invitation can hold text written by someone else (ruling 2026-12-28).
 */
export const NOT_OUTSIDE_CONTENT: ReadonlySet<string> = new Set([
  "gdrive_list", "google_workspace_cli",
  "crm_query", "intel_query", "intel_alert_history",
  "vps_logs", "jarvis_diagnose", "jarvis_dev", "skill_run", "wp_raw_api",
]);

/**
 * Tools whose calls act outside the host: they send, publish, share, upload,
 * create, change or delete something there.
 */
export const OUTWARD_TOOLS: ReadonlySet<string> = new Set([
  "gmail_send", "tweet_post", "wp_publish", "wp_media_upload", "wp_delete",
  "wp_settings", "wp_plugins", "wp_raw_api", "gdrive_create", "gdrive_share",
  "gdrive_delete", "gdrive_move", "gdrive_upload", "calendar_create",
  "calendar_update", "gdocs_write", "gdocs_replace", "gsheets_write",
  "gslides_create", "gtasks_create", "google_workspace_cli", "git_push",
  "gh_create_pr", "gh_repo_create", "gemini_upload", "gemini_audio_overview",
]);

/**
 * Per-tool overrides for MCP-namespaced names (`serverId__tool`) that differ
 * from their server's prefix default. Checked BEFORE the prefix table.
 * `rule-of-two.test.ts` pins these against the live MCP name fixture.
 */
export const RULE_OF_TWO_MCP_OVERRIDES: Readonly<Record<string, RuleOfTwoClass>> =
  {
    // Triggers a pipeline run and returns job status — no Reddit prose comes
    // back through THIS tool (the reads do: topics/digest/history stay A+B).
    // Without this it would be the only MCP tool to flip to high/confirm
    // (qa C1 2026-08-15).
    xpoz__xpoz_trigger_run: B,
    xpoz__xpoz_get_job_status: B,
  };

/**
 * Per-source defaults for tools not host-defined, matched by MCP namespace
 * prefix (`serverId__tool`). Anything unmatched falls to true/true — a NEW
 * MCP server's non-readOnly tools are therefore high/confirm until a row is
 * added here (deliberate; the coverage test checks `mcp-servers.json` ids).
 */
export const RULE_OF_TWO_PREFIX_DEFAULTS: ReadonlyArray<
  readonly [prefix: string, cls: RuleOfTwoClass]
> = [
  ["browser__", A],
  ["playwright__", A],
  ["graphify-code__", B],
  ["xpoz__", AB],
];

const UNKNOWN: RuleOfTwoClass = c(true, true);

/**
 * S6 WS3: the record-declared equivalents of the two tables above, filled at
 * boot from each record server's `trust` (prefix `<id>__`) and per-tool
 * `tools.<name>.trust` (override) — no hand edit per project server. A
 * record server with no `trust` registers true/true (unknown = riskier).
 */
const RECORD_MCP_OVERRIDES = new Map<string, RuleOfTwoClass>();
const RECORD_PREFIX_DEFAULTS = new Map<string, RuleOfTwoClass>();
const TRUST_CLASS: Readonly<Record<TrustClass, RuleOfTwoClass>> = { A, B, AB, NONE };

/**
 * Register every TRUSTED record server of a loaded MCP config. Service
 * entries are skipped, and so are untrusted records: they are never spawned,
 * so their class must not shadow another prefix (audit R2 W1).
 */
export function registerRecordMcpRuleOfTwo(config: McpConfig): void {
  for (const [id, server] of Object.entries(config)) {
    if (server.source?.kind !== "record" || server.source.trusted !== true) continue;
    RECORD_PREFIX_DEFAULTS.set(
      `${id}__`,
      server.trust ? TRUST_CLASS[server.trust] : UNKNOWN,
    );
    for (const [tool, flags] of Object.entries(server.toolTrust ?? {})) {
      if (flags.trust) RECORD_MCP_OVERRIDES.set(`${id}__${tool}`, TRUST_CLASS[flags.trust]);
    }
  }
}

/** Every MCP prefix with a default: the static table, then the record-registered ones. */
export function ruleOfTwoMcpPrefixes(): string[] {
  return [...RULE_OF_TWO_PREFIX_DEFAULTS.map(([p]) => p), ...RECORD_PREFIX_DEFAULTS.keys()];
}

function recordPrefixClass(name: string): RuleOfTwoClass | undefined {
  for (const [p, cls] of RECORD_PREFIX_DEFAULTS) if (name.startsWith(p)) return cls;
  return undefined;
}

/** Own-key lookup — prototype-chain names (`constructor`, `toString`, …) must never classify. */
function own(
  table: Readonly<Record<string, RuleOfTwoClass>>,
  name: string,
): RuleOfTwoClass | undefined {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

/**
 * Resolve [A]/[B] for a tool: explicit fields on the tool win, then the
 * name-keyed classification, then the MCP per-tool override, then the MCP
 * prefix default, then true/true.
 */
export function resolveRuleOfTwo(
  tool: Pick<Tool, "name" | "untrustedInputHint" | "sensitiveAccessHint">,
): RuleOfTwoClass {
  const byName =
    own(RULE_OF_TWO_CLASSIFICATION, tool.name) ??
    own(RULE_OF_TWO_MCP_OVERRIDES, tool.name) ??
    RECORD_MCP_OVERRIDES.get(tool.name) ??
    RULE_OF_TWO_PREFIX_DEFAULTS.find(([p]) => tool.name.startsWith(p))?.[1] ??
    recordPrefixClass(tool.name) ??
    UNKNOWN;
  return {
    untrustedInput: tool.untrustedInputHint ?? byName.untrustedInput,
    sensitiveAccess: tool.sensitiveAccessHint ?? byName.sensitiveAccess,
  };
}

/** True when the classification came from an explicit source (not the true/true fallback). */
export function isRuleOfTwoClassified(name: string): boolean {
  return (
    Object.hasOwn(RULE_OF_TWO_CLASSIFICATION, name) ||
    Object.hasOwn(RULE_OF_TWO_MCP_OVERRIDES, name) ||
    RECORD_MCP_OVERRIDES.has(name) ||
    RULE_OF_TWO_PREFIX_DEFAULTS.some(([p]) => name.startsWith(p)) ||
    recordPrefixClass(name) !== undefined
  );
}

/** Static [A]∧[B] by tool name (C is assumed for a gated write — the seed cross-checks it). */
export function isTrifectaByName(name: string): boolean {
  const cls = resolveRuleOfTwo({ name });
  return cls.untrustedInput && cls.sensitiveAccess;
}

/** The three properties + the trifecta verdict over a set of annotations. */
export interface RuleOfTwoState {
  readonly untrustedInput: boolean;
  readonly sensitiveAccess: boolean;
  readonly stateChange: boolean;
  readonly trifecta: boolean;
}

/**
 * Compose the Rule-of-Two state over a run: OR each property across every tool
 * invoked. `resolve` returns the normalized annotations for a name, or
 * `undefined` for an unknown name — which counts as ALL THREE (fail toward
 * demotion; an unknown name at the gate is a wiring bug, and the safe answer
 * to a wiring bug is a human).
 */
export function ruleOfTwoState(
  toolNames: Iterable<string>,
  resolve: (name: string) => ToolAnnotations | undefined,
): RuleOfTwoState {
  let untrustedInput = false;
  let sensitiveAccess = false;
  let stateChange = false;
  for (const name of toolNames) {
    const a = resolve(name);
    if (!a) {
      untrustedInput = sensitiveAccess = stateChange = true;
      break;
    }
    untrustedInput ||= a.untrustedInputHint;
    sensitiveAccess ||= a.sensitiveAccessHint;
    stateChange ||= !a.readOnlyHint;
  }
  return {
    untrustedInput,
    sensitiveAccess,
    stateChange,
    trifecta: untrustedInput && sensitiveAccess && stateChange,
  };
}

// ---------------------------------------------------------------------------
// Layer 2 run context — which tools this run has invoked so far.
// ---------------------------------------------------------------------------

export interface RunToolContext {
  /**
   * Insertion-ordered set of tool names invoked so far in this SESSION — one
   * object shared by a run and every nested dispatch under it, so a child's
   * calls are visible to the parent AND to concurrent siblings (intended:
   * the doctrine is a session property, and a swarm IS one session).
   */
  readonly toolsSoFar: Set<string>;
  /**
   * The tools THIS task called (2026-09-29). A root run's is the session Set
   * itself; a nested run (swarm sub-task) gets its own, so a failed child's
   * record never lists a sibling's calls. Read via `taskRunTools()`.
   */
  readonly ownTools: Set<string>;
  /**
   * The task this run answers (V8.4): NOT shared — each nested dispatch gets
   * its own id even though the tool Set is the session's. Read by the
   * numbers-provenance collector in `ToolRegistry.execute`.
   */
  readonly taskId: string;
  /**
   * Who initiated this run (V8.3 seam label, 2026-08-17). `operator` = the run
   * answers an operator turn on `threadId` (chat submit / user-background
   * spawn); `background` = scheduled, ritual, reaction, proactive, API, A2A.
   * Inherited by nested dispatches (a swarm child of a chat turn is still
   * operator-originated); `BACKGROUND_ORIGIN` outside any run so the seam
   * degrades to its pre-2026-08-17 label.
   */
  readonly origin: RunOrigin;
  /**
   * The run's abort signal (cancelTask aborts it). NOT inherited: a nested
   * dispatch passes its own. Long in-tool work (skill certification) stops
   * on it instead of running to its own deadline after a cancel.
   */
  readonly signal?: AbortSignal;
  /**
   * Live tool sets of the chat thread's turn before this one. Inherited by
   * nested dispatches; absent for a background-origin root run.
   */
  readonly previousTurn?: readonly ReadonlySet<string>[];
}

/** V8.3 seam label for who initiated a run. */
export type RunSource = "operator" | "background";

export interface RunOrigin {
  readonly source: RunSource;
  /** Conversation thread key for `operator`; the literal `"background"` otherwise. */
  readonly threadId: string;
}

export const BACKGROUND_ORIGIN: RunOrigin = Object.freeze({
  source: "background",
  threadId: "background",
});

/**
 * Entered by the dispatcher around `runner.execute()`. Tool calls that reach
 * `ToolRegistry.execute` inside it are recorded; the V8.3 seam reads the
 * prior set.
 *
 * BOUNDARY (qa W2 2026-08-15): the context is IN-PROCESS and follows the
 * async chain. Covered: host runners (fast/heavy-in-process/swarm) and swarm
 * sub-tasks — a nested `submitTask` from inside a run INHERITS the parent's
 * set (same session: ONE Set object, so a child's calls are visible to the
 * parent and to concurrent siblings). The container-queue drain explicitly
 * EXITS the ambient context (`outsideRunToolContext`) so an unrelated
 * dequeued task never inherits a finishing run's set. NOT covered: container
 * workers (`nanoclaw-worker`/`heavy-worker` are separate processes), the
 * reflection runner (`reflection/runner.ts` runs `fastRunner.execute` outside
 * the dispatcher) and the interactive confirm seam (router message handler).
 * Outside a run `priorRunTools()` returns `undefined` — and the pipeline
 * treats an UNKNOWN prior as all three (demote, fail closed), so a boundary
 * the context cannot see is handed to a human, never waved through.
 */
export const runToolContext = new AsyncLocalStorage<RunToolContext>();

export function enterRunToolContext<T>(
  taskId: string,
  fn: () => T,
  origin?: RunOrigin,
  signal?: AbortSignal,
): T {
  const parent = runToolContext.getStore();
  const toolsSoFar = parent ? parent.toolsSoFar : new Set<string>();
  return runToolContext.run(
    {
      toolsSoFar,
      ownTools: parent ? new Set() : toolsSoFar,
      taskId,
      // Explicit (root submission) > parent's (nested dispatch) > background.
      origin: origin ?? parent?.origin ?? BACKGROUND_ORIGIN,
      signal,
      previousTurn: parent
        ? parent.previousTurn
        : enterThreadTurn(taskId, origin, toolsSoFar),
    },
    fn,
  );
}

interface ThreadTurn {
  readonly taskId: string;
  /** One live set per root run of the task (a fallback run enters again). */
  readonly toolSets: Set<string>[];
  readonly previous: readonly ReadonlySet<string>[];
}

/** Current turn of each chat thread. In memory: a service start forgets it. */
const threadTurns = new Map<string, ThreadTurn>();

/**
 * Register a root run's tool set with its chat thread's current turn and
 * return the tool sets of the turn before. A new task id starts a new turn;
 * the same one joins the current turn. Background runs share one literal
 * thread id, so they neither read nor write the map.
 */
function enterThreadTurn(
  taskId: string,
  origin: RunOrigin | undefined,
  toolsSoFar: Set<string>,
): readonly ReadonlySet<string>[] | undefined {
  if (origin?.source !== "operator") return undefined;
  const current = threadTurns.get(origin.threadId);
  if (current?.taskId === taskId) {
    current.toolSets.push(toolsSoFar);
    return current.previous;
  }
  const previous = current?.toolSets ?? [];
  threadTurns.set(origin.threadId, { taskId, toolSets: [toolsSoFar], previous });
  return previous;
}

/**
 * Run `fn` OUTSIDE any run context. For queue drains and other places where
 * work for an UNRELATED task would otherwise inherit the ambient store (qa
 * W-A 2026-08-15: the container-queue drain fires from `releaseContainerSlot`
 * inside the finishing run's frame — without this, the dequeued task got the
 * finishing run's tool set as its prior, and its calls leaked back).
 */
export function outsideRunToolContext<T>(fn: () => T): T {
  // Exit the execution context too (audit 2026-09-30 N1): a task spawned from
  // here must not inherit the finishing run's confirmation facts.
  return runToolContext.exit(() => exitExecutionContext(fn));
}

/**
 * Snapshot of the tools invoked BEFORE the current call. `undefined` outside a
 * run (no context — the pipeline fails closed on it); `[]` inside a run with
 * no prior calls.
 */
export function priorRunTools(): readonly string[] | undefined {
  const store = runToolContext.getStore();
  return store ? Array.from(store.toolsSoFar) : undefined;
}

/**
 * Tools the chat thread's previous turn called, read from its live sets (a
 * tool recorded late counts). `[]` outside a run, in a background run and on
 * a thread's first turn. Never part of `priorRunTools` or `taskRunTools`.
 */
export function previousTurnTools(): readonly string[] {
  const sets = runToolContext.getStore()?.previousTurn ?? [];
  return sets.flatMap((s) => Array.from(s));
}

export function recordRunTool(name: string): void {
  const store = runToolContext.getStore();
  store?.toolsSoFar.add(name);
  store?.ownTools.add(name);
}

/**
 * Tools the current task called, for its failure record: the session Set for
 * a root run (its nested dispatches' calls included), only its own calls for
 * a nested run (swarm sub-task). `undefined` outside a run.
 */
export function taskRunTools(): readonly string[] | undefined {
  const store = runToolContext.getStore();
  return store ? Array.from(store.ownTools) : undefined;
}

/** Task id of the current run; `undefined` outside a run. */
export function currentRunTaskId(): string | undefined {
  return runToolContext.getStore()?.taskId;
}

/** Abort signal of the current run; `undefined` outside a run. */
export function currentRunSignal(): AbortSignal | undefined {
  return runToolContext.getStore()?.signal;
}

/** Origin of the current run; `BACKGROUND_ORIGIN` outside a run. */
export function currentRunOrigin(): RunOrigin {
  return runToolContext.getStore()?.origin ?? BACKGROUND_ORIGIN;
}
