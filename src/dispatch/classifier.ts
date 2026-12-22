/**
 * 4-way heuristic task classifier.
 *
 * Scores a task description and metadata to determine the optimal runner type.
 * Explicit agent_type override always wins.
 *
 * Score ranges:
 *   0-2  → fast       (single-step, well-defined)
 *   3-5  → nanoclaw   (needs isolation or extended tools)
 *   6-8  → heavy      (multi-step, planning required)
 *   9+   → swarm      (large scope, parallelizable)
 */

import type { AgentType } from "../runners/types.js";
import {
  queryRunnerStats,
  queryOutcomesByKeywords,
  queryFeedbackQuality,
} from "../db/task-outcomes.js";
import { extractKeywords } from "./keywords.js";

/**
 * Patterns that signal a high-stakes data prompt — i.e. one where the model
 * MUST hit the live DENUE analyzer / DB rather than fabricate from training
 * data + web search. A match tiers the prompt up to "capable" (the
 * model-tier choice in this file); the fast runner's
 * guard system message keys on its own DENUE-mention check, not on this list.
 *
 * Keep this list small and additive only — each pattern broadens the scope
 * of "must hit the API" prompts sent to the capable tier.
 */
export const HIGH_STAKES_DATA_PATTERNS_EXPORTED: readonly RegExp[] = [
  /\bdenue\b/i, // any DENUE Analyzer mention tiers the prompt up to capable
  /\bsite[- ]selection\b/i,
  /\bgreenfield\b/i,
  /\bscoring\b/i,
  /\bscorer\b/i,
  /\branking de\b/i, // ES: "ranking de farmacias"
  /\btop \d+/i,
  /\bmás densidad de\b/i, // ES: "más densidad de [grupo]"
  /\bmayor (densidad|porcentaje|proporción|concentración) de\b/i,
  /\bmejores (ubicaciones|locales)\b/i,
  /\boportunidades?\b/i,
  /\bdónde (abrir|poner)\b/i,
  /\bqué (ageb|municipio|colonia|manzana|bloque)\b/i,
];

export type ModelTier = "flash" | "standard" | "capable";

export interface ClassificationInput {
  title: string;
  description: string;
  tags?: string[];
  priority?: string;
  agentType?: string;
  /**
   * Pre-lowercased slugs/names of registered NON-mission-control projects.
   * The dispatcher resolves these from the `projects` table so a coding task
   * that NAMES a sibling project (without a literal `/root/claude/<repo>` path)
   * still routes to a host runner instead of the mission-control-only nanoclaw
   * sandbox. Optional + defaults to none, so callers/tests that omit it keep the
   * prior behavior. See `referencesForeignProject`.
   */
  foreignProjectNames?: string[];
  /**
   * Full, UNTRUNCATED text to run runner-detection against for messaging tasks.
   * Chat `title`s are truncated to 60 chars for display (router.ts), and a
   * mid-word cut can forge a spurious coding signal (e.g. "precio"→"pr" matching
   * \bPR\b) that misroutes a plain question into the nanoclaw sandbox. When set,
   * the messaging branch detects on this instead of `title`. Falls back to
   * `title` when absent, so non-messaging callers/tests are unaffected. See
   * feedback_truncated_title_pr_misroute.
   */
  detectionText?: string;
  /**
   * Tools the submitter wants the task to run with (swarm children inherit
   * the root's list; rituals pass a curated set). The nanoclaw sandbox
   * registers a fixed, small tool set — a task that needs anything outside
   * it (Google Workspace, KB, mail, web…) cannot run there and stays on a
   * host runner. See `hostOnlyTools`.
   */
  tools?: string[];
}

export interface ClassificationResult {
  agentType: AgentType;
  score: number;
  reason: string;
  explicit: boolean;
  /** Recommended model tier based on task complexity. */
  modelTier: ModelTier;
}

const VALID_AGENT_TYPES = new Set<AgentType>([
  "fast",
  "nanoclaw",
  "heavy",
  "swarm",
  "a2a",
]);

// Patterns and their score contributions
const MULTI_STEP_PATTERNS = [
  /\barchitect\b/i,
  /\bredesign\b/i,
  /\bmigration\b/i,
  /\brefactor\s+(?:the\s+)?entire\b/i,
  /\banalyze\s+and\s+(?:fix|improve|refactor)\b/i,
  /\bplan\s+and\s+(?:execute|implement)\b/i,
];

const PARALLEL_PATTERNS = [
  /\bmultiple\s+(?:files|modules|services|components)\b/i,
  /\bacross\s+(?:all|multiple|every)\s+\w+/i,
  /\bfull\s+audit\b/i,
  /\beach\s+(?:module|service|component)\s+independently\b/i,
  /\bin\s+parallel\b/i,
];

const ISOLATION_PATTERNS = [
  /\bcontainer\b/i,
  /\bisolated?\b/i,
  /\bsandbox\b/i,
  /\bpersistent\s+session\b/i,
];

/**
 * Compute model tier for messaging tasks.
 * Title is "Chat: <user message (60 chars)>" — more reliable than description
 * (inflated with persona + context memories).
 */
const CAPABLE_MSG_PATTERNS = [
  /\b(architect|redesign|review|design|audit|anali[zs]|investigar?|research)\b/i,
  /\b(compara|evalúa|estrateg\w*|strateg\w*|roadmap|hoja de ruta|planifica)\b/i,
];

function computeMessagingTier(title: string, _description: string): ModelTier {
  const text = title.replace(/^Chat:\s*/, "");
  const wordCount = text.split(/\s+/).length;

  // Research/architecture signals in the user message → capable
  // Only check title (user text), not description (inflated system prompt)
  if (CAPABLE_MSG_PATTERNS.some((p) => p.test(text))) return "capable";

  // Very short messages → flash (greetings, confirmations, single-word)
  if (wordCount <= 5) return "flash";

  return "standard";
}

/**
 * Runner routing for coding vs challenging-reasoning tasks (2026-06-19).
 *
 * Two orthogonal axes drive non-fast routing, detected from the user's own words:
 *   1. CODING tasks (write/modify/ship code) → `nanoclaw` — the SAME Prometheus
 *      plan-execute-reflect loop as heavy, but **containerized** (sandboxed),
 *      with the repo mounted + coding tools. INVARIANT: every coding task runs
 *      sandboxed, so the coding check takes precedence over everything else.
 *   2. CHALLENGING non-coding requests (architecture, deep research/analysis,
 *      strategy, multi-option evaluation) → `heavy` — in-process PER reasoning;
 *      hard, but no sandbox needed.
 *   Everything else → `fast`.
 *
 * For messaging the detection text is the TITLE (the clean user message; the
 * description is persona/memory-inflated and false-positives). Bilingual EN/ES.
 *
 * History: task 6511 (a chat coding task) landed on `fast` — under-provisioned
 * AND un-sandboxed. First fix escalated build/ship chats to heavy; this revision
 * routes ALL coding to the nanoclaw sandbox and reserves heavy for hard
 * non-coding reasoning. Kill switch (messaging only):
 * MESSAGING_HEAVY_ESCALATION=false → messaging reverts to fast-for-all.
 */

// Plan→ship lifecycle markers — a "plan ... and execute/commit" chat is a code
// change even with no code noun (task 6511).
const PLAN_PATTERNS: readonly RegExp[] = [
  /\bplan\s+(and|para|to|y)\b/i, // "plan and execute", "plan para el cambio"
  /\bhaz\s+un\s+plan\b/i, // ES imperative "haz un plan ..."
];
// Ship/lifecycle verbs. A LONE "commit and push" operates on the HOST working
// tree (which nanoclaw mounts read-only), so ship verbs only mark coding via the
// plan→ship co-occurrence below — never on their own.
const MSG_SHIP_PATTERNS: readonly RegExp[] = [
  /\bexecute\b|\bej[eé]c[uú]ta/i, // execute / ejecuta / ejécuta / ejecútalo
  /\bcommit(?:s|ted|ting|ea|eo|ear)?\b/i, // NOT ES "comité"/"comitiva"/"commitment"
  /\bpush\b/i,
  /\bdeploy\b|\bdespliega/i,
  /\bship[- ]?it\b/i,
];

// "codebase"/"código" unambiguously name source code — a strong noun; on its own
// it makes `isCodingTask` true. But it is verb-BLIND: a task that only READS /
// EXTRACTS / EXPLAINS / TRANSLATES code from an EXTERNAL website cannot run in
// the mission-control-only nanoclaw sandbox (see `referencesExternalWebTarget`).
// Kept as its OWN const so that guard can exclude it
// from the "is there an authoring signal?" check. (Misroute 2026-06-26: "Extrae
// el código y traduce al español lo que se visualiza" → nanoclaw → 0 output.)
const CODE_NOUN_STRONG = /\b(codebase|c[oó]digo)\b/i;

// Any single strong signal means "this is code-authoring work".
const STRONG_CODING_PATTERNS: readonly RegExp[] = [
  /\b(refactor|refactoriza|debug|depura|hotfix)\b/i,
  /\bship[- ]?it\b/i,
  // git is unambiguous; "merge" only with a code context (NOT "merge the cells")
  /\bgit\b|\bpull request\b|\bmerge\s+(branch|conflict|request|main|master|rama)\b/i,
  // "PR" (pull-request abbreviation) is matched CASE-SENSITIVELY on its own —
  // NOT folded into the /i pattern above. With /i, a 60-char-truncated Spanish
  // word ("precio"→"pr", "propuesta"→"pr", "primero"→"pr") false-matches \bPR\b
  // and misroutes a plain chat to the mission-control-only nanoclaw sandbox,
  // which then fails it (UUUU investment-thesis question → "[Task failed]",
  // 2026-07-06). Real pull requests are written "PR"; lowercase "pr" is never a
  // coding signal. See feedback_truncated_title_pr_misroute.
  /\bPR\b/,
  // A LONE "repo"/"repositorio" is NOT here: in chat, "guarda esto en el repo"
  // means save to the KB/project store (host-only jarvis_file_write), not
  // authoring code — forcing it to nanoclaw (no KB tools) silently evaporated the
  // save (task 6548, 2026-06-20). "repo" stays in CODING_NOUN, so a verb×noun
  // pairing ("fix the repo", "edit the repo config") still routes coding correctly.
  CODE_NOUN_STRONG,
];
// A source-file path/name → almost certainly code work regardless of the verb
// ("tighten the regex in scope.ts", "edit users.sql"). Robust against the
// verb/noun lists missing a synonym.
const FILENAME_PATTERN =
  /[\w./-]+\.(ts|tsx|js|jsx|mjs|cjs|py|sql|json|ya?ml|sh)\b/i;
// Coding verb + code-noun co-occurrence: "fix the login flow" / "rename the
// function" / "bump the dependency" → code; "write an email" / "build a
// strategy" → not. Lists are broad — incremental edits use many verbs/nouns.
const CODING_VERB =
  /\b(implement|implementa|code|codifica|programa|write|escribe|edit|edita|add|a[ñn]ade|agrega|create|crea|build|construye|fix|arregla|corrige|develop|desarrolla|update|actualiza|rename|renombra|modify|modifica|change|cambia|remove|elimina|quita|delete|borra|bump|tighten|ajusta|wire|optimi[sz]e|optimiza|configure|configura|port|migrate|migra|rewrite|reescribe|extend|extiende|parse|parsea|handle|maneja|patch|parchea)\b/i;
// NOTE: "repo"/"repositorio" is deliberately NOT a coding noun. In chat it is
// ambiguous between a git repository and the KB/project store, so a verb×repo
// pairing ("agrega esto al repo", "add this to the repo") is just as likely a
// host-only KB save as code work — routing it to the nanoclaw sandbox (which
// can't reach the KB) silently loses the save (task 6548, 2026-06-20). Genuine
// code work carries a more specific noun (function/file/bug/test/branch/…) or a
// strong signal (git/refactor/filename). "branch"/"rama" stay — they're code-only.
const CODING_NOUN =
  /\b(function|funci[oó]n|method|m[eé]todo|class|clase|file|archivo|script|module|m[oó]dulo|component|componente|endpoint|api|route|ruta|tests?|prueba|bug|branch|rama|migration|migraci[oó]n|schema|esquema|feature|funcionalidad|patch|parche|dependenc\w*|service|servicio|flow|flujo|column|columna|field|campo|hook|handler|query|consulta|validation|validaci[oó]n|regex|import|config|configuraci[oó]n|table|tabla|interface|interfaz|enum|constant\w*|constante|variable|helper|util\w*|hash|webhook|linter|pipeline|vulnerabilit\w*)\b/i;

/**
 * Every tool the nanoclaw sandbox registers — MUST mirror the
 * `toolRegistry.register(...)` block in src/runners/nanoclaw-worker.ts.
 * Allow-by-membership: a tool not in this set is host-only, and a task that
 * asks for one cannot be routed to the sandbox (2026-09-03, swarm task
 * c5e6b0f9: three children whose whole toolset was Google Workspace + KB were
 * auto-routed "coding task → nanoclaw", burned 64 tool calls each hunting for
 * gdocs_read, and the swarm ended 0/4). Same class as the KB-save and
 * foreign-repo guards above: the sandbox cannot reach it, so a host runner.
 */
const SANDBOX_TOOL_NAMES: ReadonlySet<string> = new Set([
  "shell_exec",
  "file_read",
  "file_write",
  "file_edit",
  "grep",
  "glob",
  "list_dir",
  "code_search",
  "jarvis_dev",
  "jarvis_diagnose",
  "jarvis_test_run",
]);

/** The requested tools the nanoclaw sandbox does not have (empty ⇒ sandbox-capable). */
export function hostOnlyTools(tools: readonly string[] | undefined): string[] {
  return (tools ?? []).filter((t) => !SANDBOX_TOOL_NAMES.has(t));
}

/** True when the user's text is a coding task (→ sandboxed nanoclaw). */
export function isCodingTask(text: string): boolean {
  const t = text.replace(/^Chat:\s*/, "");
  return (
    STRONG_CODING_PATTERNS.some((p) => p.test(t)) ||
    FILENAME_PATTERN.test(t) ||
    (CODING_VERB.test(t) && CODING_NOUN.test(t)) ||
    (PLAN_PATTERNS.some((p) => p.test(t)) &&
      MSG_SHIP_PATTERNS.some((p) => p.test(t)))
  );
}

// A coding task that names a sibling repo under /root/claude — anything other than
// the mission-control checkout — cannot run in the nanoclaw sandbox. That container
// only mounts /root/claude/mission-control (read-only) and clones IT to /workspace,
// so git/file ops on e.g. /root/claude/example-project hit a path that isn't
// in the container: they fail outright ("Read-only file system") or, worse, "succeed"
// against the throwaway clone without ever landing on the host. Such tasks must stay
// on a HOST runner (fast/heavy/swarm), where the repo physically exists and
// shell_exec / git_* are allowlisted for it. (Williams Journal publish regression,
// 2026-06-20 — the W25 commit was routed to nanoclaw and silently never landed.)
// The leading [a-z0-9] guard makes a bare "/root/claude/..." ellipsis NOT match.
// The lookahead only exempts `mission-control` followed by `/`, whitespace, or EOL,
// so the P1 linked worktree `/root/claude/mission-control-jarvis` reads as foreign —
// the SAFE direction (it just loses the sandbox and runs on a host runner that can
// still reach it), overlapping with `referencesJarvisSelfDev` below.
const FOREIGN_REPO_PATH =
  /\/root\/claude\/(?!mission-control(?:[/\s]|$))[a-z0-9][a-z0-9._-]*/i;

/**
 * True when the text references a `/root/claude/<repo>` path that is NOT the
 * mission-control checkout — i.e. a repo the nanoclaw sandbox cannot reach.
 */
export function targetsForeignRepo(text: string): boolean {
  return FOREIGN_REPO_PATH.test(text);
}

/**
 * True when the text mentions a registered NON-mission-control project by slug
 * or name. Operators reference a sibling repo by name far more often than by
 * literal path — "termina la landing de <project>", not
 * "/root/claude/<project>-landing" — so `targetsForeignRepo` (path-only) misses
 * them and the coding task wrongly routes to the mission-control-only nanoclaw
 * sandbox, where the agent confabulates edits to mc's OWN source (2026-06-24
 * landing incident). This catches the named case; the runner-side
 * sandbox-scope guard catches the rest. `names` are pre-lowercased slugs/names
 * of non-mc projects (length-gated ≥4 by the resolver) — matched on a
 * non-alphanumeric word boundary so "example" does not match inside
 * "examplexyz".
 */
export function referencesForeignProject(
  text: string,
  names: readonly string[] | undefined,
): boolean {
  if (!names || names.length === 0) return false;
  const t = text.toLowerCase();
  return names.some((raw) => {
    const name = raw.trim().toLowerCase();
    if (name.length < 4) return false;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, "i").test(t);
  });
}

// Jarvis SELF-DEV surfaces are HOST-only. Since the P1 worktree split
// (2026-07-12), Jarvis's mission-control git work happens ONLY in the linked
// worktree /root/claude/mission-control-jarvis via jarvis_dev — which fails
// loud inside the nanoclaw container (ro mount, no worktree). His KB tree
// (/root/claude/jarvis-kb) isn't mounted in the sandbox at all, and JME is
// his self-authored subsystem worked exclusively through that flow. A
// self-dev chat routed to nanoclaw grinds ~10 min until the no-op/scope
// fallback rescues it to fast (tasks 7529 + 7532, 2026-07-14 — two 10-min
// detours in one afternoon). Word-bounded, durable markers only; extend the
// alternation when Jarvis picks up a new self-dev project.
const JARVIS_SELF_DEV =
  /\bmission-control-jarvis\b|\bjarvis[-_]kb\b|\bjarvis\/(feat|fix|chore|docs|test)\//i;
const JARVIS_SELF_DEV_PROJECTS = /\bjme\b|\bjarvis_dev\b/i;

/**
 * True when a coding-shaped task is about Jarvis's OWN development flow —
 * his worktree, KB docs, jarvis/* branches, jarvis_dev, or a self-authored
 * subsystem (JME). Those tasks need HOST tools (jarvis_dev bootstraps the
 * linked worktree; jarvis_file_* read the host DB; jarvis-kb lives on the
 * host FS), so they are excluded from the nanoclaw gate exactly like
 * `targetsForeignRepo` / `referencesForeignProject`.
 */
export function referencesJarvisSelfDev(text: string): boolean {
  return JARVIS_SELF_DEV.test(text) || JARVIS_SELF_DEV_PROJECTS.test(text);
}

// An EXTERNAL / out-of-sandbox web target. Two families: a URL/web-domain, and
// rendered-content phrasing ("lo que se visualiza", "del sitio", "de la página").
// The nanoclaw sandbox mounts ONLY mission-control, so a coding task whose subject
// is code FROM an external website has nothing to author there.
const WEB_URL_OR_DOMAIN =
  /\bhttps?:\/\/\S+|\bwww\.\S+|\b[a-z0-9-]{2,}\.(io|com|net|org|app|dev|ai|co|cloud|xyz|info|site|mx|es)\b/i;
const RENDERED_CONTENT =
  /\blo que se (visualiza|ve|muestra|renderiza|despliega)\b|\ben pantalla\b|\bdel sitio\b|\bde la (p[áa]gina|web)\b|\bsitio web\b|\bla demo\b|\bwhat(?:'s| is) (displayed|shown|rendered)\b|\bon the (site|page|website)\b/i;
// Bare code NOUN — stripped before the authoring-verb test so EN "code" (a noun
// here) is not mistaken for the verb "code" in `CODING_VERB`.
const CODE_NOUN_BARE = /\b(c[oó]digo|codebase|code)\b/gi;
// Authoring verbs that `CODING_VERB` misses: JS `\b` is ASCII-only so accented
// Spanish clitic imperatives don't match the bare stems (arréglalo/corrígelo/
// optimízalo/…), plus a few list gaps (mejora/simplifica/convierte/improve). Stem
// + `\w*` so the clitic suffix (-lo/-melo) is absorbed. (qa-W1, 2026-06-26.)
const AUTHORING_VERB_EXTRA =
  /\b(arr[ée]gl|corr[íi]g|ed[íi]t|optim[íi]z|modif[íi]c|ren[óo]mbr|reescrib|parch|simplif|mejor|conv[ie]rt|improv|convert)\w*/i;

/**
 * True when a coding task's subject is code FROM an EXTERNAL website — a target
 * the nanoclaw sandbox (mission-control-only) cannot reach. Keyed on the
 * OUT-OF-SANDBOX TARGET, NOT on read-vs-author: reading/explaining mission-
 * control's OWN code is fine on nanoclaw, so this fires only on an external
 * signal. An exclusion on the nanoclaw gate, exactly like `targetsForeignRepo` /
 * `referencesForeignProject`. (Misroute 2026-06-26: "Extrae el código y traduce
 * al español lo que se visualiza" re wilab.io → nanoclaw → 0 output; the message
 * carried no `/root/claude` path or project name, so the foreign guards could
 * not fire.)
 *
 * Precision (the danger is a false-positive that strips the sandbox from real
 * authoring): it fires ONLY with an external signal AND no local source-file/path
 * AND no authoring verb — so "implementa un cliente para https://stripe.com"
 * (write LOCAL code that calls an external API) stays on nanoclaw, and a filename
 * INSIDE a web URL doesn't count as a local file.
 */
export function referencesExternalWebTarget(text: string): boolean {
  const t = text.replace(/^Chat:\s*/, "");
  const hasWebUrl = WEB_URL_OR_DOMAIN.test(t);
  if (!hasWebUrl && !RENDERED_CONTENT.test(t)) return false;
  // A LOCAL source-file path (or foreign /root/claude path) ⇒ "edit local code"
  // = real authoring — UNLESS a web URL/domain is present (a filename inside it,
  // e.g. example.com/app.js, is part of the target, not a local file — qa-W2).
  if (!hasWebUrl && (FILENAME_PATTERN.test(t) || FOREIGN_REPO_PATH.test(t))) {
    return false;
  }
  // An authoring verb ⇒ write LOCAL code (e.g. a client for that API) → keep
  // nanoclaw. Strip the bare code-noun first so EN "code" (noun) ≠ verb "code".
  const stripped = t.replace(CODE_NOUN_BARE, " ");
  const authoring =
    STRONG_CODING_PATTERNS.some((p) => p !== CODE_NOUN_STRONG && p.test(t)) ||
    CODING_VERB.test(stripped) ||
    AUTHORING_VERB_EXTRA.test(t) ||
    MSG_SHIP_PATTERNS.some((p) => p.test(t));
  return !authoring;
}

// GENUINELY challenging non-coding work that needs heavy's PER loop. Deliberately
// TIGHTER than CAPABLE_MSG_PATTERNS (which tiers up the model for any research
// keyword): a bare "investiga X" / "analiza Y" stays on fast — only architecture,
// strategy, deep/comprehensive work, or explicit multi-step "analyze→recommend" /
// "compare options" reasoning escalates the RUNNER. Bilingual EN/ES.
// Bound by name so the relay/readback guard below cannot drift on array order.
const STRATEGY_NOUN =
  /\bstrateg\w*\b|\bestrateg\w*\b|\broadmap\b|\bhoja de ruta\b/i;
const HEAVY_REASONING_PATTERNS: readonly RegExp[] = [
  /\barchitect\w*\b|\barquitect\w*\b/i,
  /\bredesign\b|\bredise[ñn]\w*\b/i,
  /\bdeep[- ]?(dive|analysis|research)\b|\bcomprehensive\b|\bexhaustiv\w*\b|\bthorough(ly)?\b|\ba fondo\b|\ben profundidad\b/i,
  STRATEGY_NOUN,
  // multi-step: "analyze/research X and recommend/synthesize/decide/prioritize"
  /\b(analy[sz]e|anali[zc]a|evaluate|eval[uú]a|research|investiga|assess|val[oó]ra)\b[^.!?]*\b(and|y|then|luego|para)\b[^.!?]*\b(recommend|recomienda|propose|propon|decide|synthesi\w*|sinteti\w*|conclu\w*|prioriti\w*|prioriza)\b/i,
  // "compare/evaluate options/approaches/alternatives/trade-offs"
  /\b(compare|compara|evaluate|eval[uú]a|weigh|sopesa)\b[^.!?]*\b(options|opciones|approaches|enfoques|alternativ\w*|trade[- ]?offs?)\b/i,
];

// The strategy/roadmap NOUN alone is the weakest cue in the list: it fires on
// "escribe la estrategia en un google doc" and "cuál es la estrategia de draft"
// (tasks 9246/9244, 2026-09-05 — 4.3 and 3.6 min on heavy at $3.43/$4.31 to relay a
// strategy that already sat in the KB). Those are READ-AND-RELAY requests about an
// EXISTING strategy. Five qa-audit rounds (2026-09-05) showed that a deny-list of
// design/rework verbs never converges (each round found more: reformula, pule,
// tweak, "cuando la mejores"…), so the guard is ALLOW-BY-SHAPE: the head clause
// must be consumed ENTIRELY by one of two shapes whose every slot is a closed
// class (a word list or a morphological form) — anything else keeps the status
// quo, heavy. Rounds 9–10 showed WHY every slot and both ends must be bound: a
// free "up to two words" slack or an open tail let "dame riesgos de la
// estrategia", "escribe en el doc mejoras a la estrategia", "ponla al día en el
// doc, la estrategia" and "escribe la estrategia con mejoras en el doc" ride in.
//   1. READBACK: [lead-in] opener ("cuál es", "muéstrame", "what's", "how is")
//      [one closed adverb] STRATEGY_NP TAIL.
//   2. RELAY: [lead-in] [STRATEGY_NP ,] relay verb ("escribe/pon/guarda/manda/
//      put/send…") [pronoun] [destination] STRATEGY_NP TAIL — or a relay verb
//      carrying the object as a clitic ("guárdala", "mándamela") [politeness]
//      TAIL, the noun then fronted or an appositive fragment — plus a destination
//      somewhere in the sentence ("en un google doc", "al KB", "by email") or the
//      requester as destination ("mándame", "send me").
//   STRATEGY_NP = definite determiner [existence adjective] noun [participle or
//   existence adjective] [topic phrase "de precios / para ganar el draft / for
//   week 1" [quantified "con 10 jugadores / con los mejores jugadores"]]{0,2}.
//   TAIL = any number of: destination [de X], capitalised recipient ("a Javier"),
//   consumption purpose ("para revisarla [después]", "for [final] review"), a
//   closed adverb ("primero", "first", "hoy", "going", "por favor").
//   Blockers (closed classes): a second sentence, a conjunction/coordinator or
//   subordinator (y/o/and/or/pero/cuando/si/para que/después de…), a comma
//   fragment that is not an appositive STRATEGY_NP / politeness / participle /
//   short prepositional phrase, a gerund ("…ando/iendo"), "desde cero / from
//   scratch", an evaluative adjective glued to the noun ("la mejor / la
//   estrategia óptima"), an indefinite or bare noun ("una/qué estrategia"), a
//   future opener ("cuál será", "cómo va a ser").
// Accepted limits: definiteness is a proxy for existence ("escribe la estrategia
// de draft para 10 equipos en un doc" demotes — fast can write it); a third-party
// readback ("cuál es la estrategia de Meta 2027") demotes like any bare research
// question does by design; coordination ("… y el arma secreta") stays heavy; a
// change NOUN inside an admitted phrase is not seen ("la estrategia de precios
// con los cambios", "…, con mejoras" as a comma fragment) — nouns are an open
// class and the shapes deliberately do not list them.
const STRATEGY_HEAD = String.raw`(?:estrateg\w*|strateg\w*|roadmap|hoja\s+de\s+ruta)`;
// One EXISTENCE adjective may sit between determiner and noun ("la última /
// the updated estrategia"); evaluative ones ("la mejor", "la nueva") do not — they
// ask to formulate (allow-by-membership).
const EXISTING_ADJ = String.raw`(?:(?:[uú]ltima|actual|actualizada|vigente|existente|misma|final|updated|current|latest|existing|same)\s+)?`;
const DEFINITE_DET = String.raw`(?:la|el|las|los|nuestr[ao]s?|mi|mis|tu|tus|su|sus|es[ae]|est[ae]|the|our|my|your|this|that)`;
const DEFINITE_NP = String.raw`${DEFINITE_DET}\s+${EXISTING_ADJ}${STRATEGY_HEAD}`;
const DEFINITE_STRATEGY = new RegExp(String.raw`\b${DEFINITE_NP}`, "i");
// Evaluative adjective right after the noun ⇒ formulate ("la estrategia óptima").
const EVALUATIVE_AFTER_NOUN = new RegExp(
  String.raw`\b${STRATEGY_HEAD}\s+(?:[oó]ptim[ao]s?|ideal(?:es)?|perfect[ao]s?|ganador[ae]s?|correct[ao]s?|adecuad[ao]s?|apropiad[ao]s?|nuev[ao]s?|mejor(?:es)?|optimal|ideal|perfect|winning|right|correct|best|new)\b`,
  "i",
);
// Relay verbs — stem + `\w*` so clitics survive JS's ASCII-only `\b` ("envíame",
// "guárdala"; accent moves under a clitic: "compártela", "pégala").
const RELAY_VERB_SRC = String.raw`(?:escr[ií]b\w*|env[ií]\w*|m[aá]nd\w*|gu[aá]rd\w*|s[uú]b[ea]\w*|comp[aá]rt\w*|p[eé]g[aá]\w*|c[oó]pi[aá]\w*|p[aá]sa\w*|exp[oó]rt\w*|vu[eé]lc\w*|transcr[ií]b\w*|p[oó]n(?:l[ao]s?|me|mel[ao]|ga|gan|e|er)?|write|put|copy|paste|save|upload|send|share|forward|pass|dump|drop)\b`;
// A relay verb carrying its direct object as a clitic ("guárdala", "compártela",
// "mándamela", "ponla") — the object IS the noun phrase named elsewhere.
const RELAY_VERB_DO_CLITIC = String.raw`(?:escr[ií]b|env[ií]|m[aá]nd|gu[aá]rd|s[uú]b|comp[aá]rt|p[eé]g|c[oó]pi|p[aá]s|exp[oó]rt|vu[eé]lc|transcr[ií]b|p[oó]n)\p{L}*?(?:l[ao]s?|mel[ao]s?|sel[ao]s?|nosl[ao]s?)\b`;
const RELAY_DEST_SRC = String.raw`(?:en|a|al|por|para|to|into|in|onto|on|by|via|al\s+(?:final|principio|inicio)\s+del)\s+(?:un\s+|una\s+|el\s+|la\s+|los\s+|las\s+|mi\s+|my\s+|the\s+|a\s+|an\s+)?(?:google\s*|g)?(?:docs?\b|documento|sheets?\b|hoja\s+de\s+c[aá]lculo|hoja\b(?!\s+de\s+ruta)|kb\b|base\s+de\s+conocimiento|correo|e-?mail|mail|telegram|nota|archivo|repo|readme|drive|slides?\b|presentaci[oó]n)`;
const RELAY_DESTINATION = new RegExp(String.raw`\b${RELAY_DEST_SRC}`, "i");

// ---- Slots. Each is a closed class; the shapes below are anchored at both ends
// of the head clause so nothing unlisted can sit between or after the slots.
// A clitic-bearing verb form ("ajústala", "ponla", "hazla", "mándamela") — regular
// imperatives end in a vowel before the clitic, irregular ones are a finite list.
// `\p{L}` not `\w`: JS `\w` is ASCII-only even under the `u` flag ("ajústala").
const CLITIC_VERB = String.raw`(?:\p{L}+[aáeé]|\p{L}+[aei]d|pon|haz|rehaz|deshaz|ten|ven|di|sal)(?:l[aeo]s?|me|nos|te|se|mel[aeo]s?|sel[aeo]s?)`;
// An infinitive + clitic ("mejorarla", "revisarla") is a purpose acting ON the
// noun — only the consumption purposes in PURPOSE are relay-neutral.
const INF_CLITIC = String.raw`\p{L}+[aeií]r(?:l[aeo]s?|me|nos|te|se|mel[aeo]s?|sel[aeo]s?)`;
// A token inside a noun complement: no verb form with a clitic, no accompaniment
// or relative opener (those start a change: "con mejoras", "que propongas"), no
// English object pronoun ("… rewrite it" — the EN spelling of a clitic).
const TOK = String.raw`(?!(?:${CLITIC_VERB}|${INF_CLITIC}|con|with|sin|without|m[aá]s|menos|plus|minus|including|incluyendo|que|which|that|it|them|him|her)\b)[^,\s]+`;
const ANY_DET = String.raw`(?:el|la|los|las|un|una|unos|unas|mi|mis|tu|tus|su|sus|nuestr[ao]s?|the|a|an|my|our|your)`;
// Complements of the strategy noun. Topic/name phrase ("de precios", "del draft",
// "para ganar el draft", "for week 1"), each optionally followed by a QUANTIFIED
// or definite "con" phrase ("con 10 jugadores", "con los mejores jugadores");
// ONE post-nominal participle or existence adjective ("la estrategia corregida /
// completa / actualizada", "the strategy update / changes"). A "con/with" phrase
// right on the noun, or a possessive one, reads as accompaniment = a change
// request ("con tus cambios", "with fixes", "con mejoras") and is not admitted.
const TOPIC_PP = String.raw`(?:de|del|of|for|para)\s+(?:${ANY_DET}\s+)?${TOK}(?:\s+${TOK}){0,2}`;
const CON_PP = String.raw`(?:con|with)\s+(?:\d+|el|la|los|las|the)(?:\s+${TOK}){1,2}`;
const NP_ADJ = String.raw`(?:\p{L}+(?:ad[ao]s?|id[ao]s?)|complet[ao]s?|enter[ao]s?|final|actual|vigente|existente|full|whole|complete|updated|current|latest|update|changes|docs?|document|summary|notes|file|text|version)`;
const NP_TAIL = String.raw`(?:\s+${NP_ADJ})?(?:\s+${TOPIC_PP}(?:\s+${CON_PP})?){0,2}(?:\s+${NP_ADJ})?`;
const STRATEGY_NP = String.raw`${DEFINITE_NP}${NP_TAIL}`;
// Tail elements after the object, any order: a destination ("en un google doc
// [de precios]", "by email"), a recipient — a capitalised name or e-mail marked
// as "§" by RECIPIENT_NAME below, or a closed group —, a consumption purpose
// ("para revisarla [después]", "for [a] [final] review"), a closed adverb.
const DEST_PHRASE = String.raw`${RELAY_DEST_SRC}(?:\s+(?:de|del|of)\s+(?:${ANY_DET}\s+)?${TOK}(?:\s+${TOK})?)?`;
const RECIPIENT = String.raw`(?:(?:a|to)\s+§|al\s+equipo|a\s+todos|to\s+the\s+team|to\s+everyone|to\s+all)`;
const PURPOSE = String.raw`(?:para|for)\s+(?:${ANY_DET}\s+)?(?:(?:final|later|quick|r[aá]pida|[uú]ltima)\s+)?(?:review|reference|reading|records?|the\s+record|later|revisi[oó]n|referencia|lectura|consulta|revisar|leer|ver|consultar|checar|chequear|tener|guardar|compartir|presentar|imprimir|archivar|read|check|keep|share|print|file|archive)(?:l[ao]s?|me|nos|te|mel[ao]s?)?(?:\s+(?:despu[eé]s|later|ma[ñn]ana|tomorrow|hoy|today|ahora|now))?`;
const TAIL_ADV = String.raw`(?:primero|first|despu[eé]s|later|ahora|now|hoy|today|ma[ñn]ana|tomorrow|ya|urgente|urgent|asap|cuanto\s+antes|por\s+favor|please|gracias|thanks|going|so\s+far|hasta\s+ahora|por\s+ahora|actualmente|currently)`;
// Trailing punctuation/emoji is not text; letters or digits after the last slot are.
// Bounded: the four alternatives overlap, and an unbounded `*` anchored to `$`
// backtracked exponentially — ~4× per 60 chars, 1 s at 686 chars, synchronous
// inside submitTask (logic audit F1). Real relays carry ≤3 tail slots.
const TAIL = String.raw`(?:\s+(?:${DEST_PHRASE}|${RECIPIENT}|${PURPOSE}|${TAIL_ADV})){0,4}[^\p{L}\p{N}]*$`;
// Case-SENSITIVE (no `i`): "a Javier", "to Ana" → "a §". Brand destinations are
// excluded so "a Google Docs" / "a Telegram" stay destinations. An e-mail address
// never gets here: its dot splits the sentence upstream (⇒ heavy, status quo).
// Known residual (R11-W2): a mid-sentence capitalised infinitive ("a Mejorar")
// is marked too; not a typing pattern (Title-Case/ALL-CAPS replays: 0/140 flip),
// and excluding -ar/-er/-ir would drop real names (Javier, Pilar, Omar).
const RECIPIENT_NAME =
  /\b(a|to)\s+(?!(?:Google|Drive|Docs?|Sheets?|Slides?|Telegram|KB|Notion|Gmail)\b)\p{Lu}\p{L}*(?=\s|$|[,.!?;:])/gu;
// Shape 2 (relay) over the WHOLE head clause. "Send me your recommendation on the
// strategy" has another object (R9-C1); "escribe en el doc mejoras a la
// estrategia", "ponla al día en el doc" and "escribe la estrategia con mejoras
// en el doc" have unlisted material in a slot (R10-C1..C3) ⇒ not relays.
const RELAY_SHAPE = new RegExp(
  String.raw`^\W*(?:${RELAY_VERB_SRC}(?:\s+(?:me|nos|te|us|it|please|por\s+favor))?(?:\s+${DEST_PHRASE})?\s+${STRATEGY_NP}|${RELAY_VERB_DO_CLITIC}(?:\s+(?:por\s+favor|please))?)${TAIL}`,
  "iu",
);
// Greeting / vocative / politeness / pleasantry lead-in stripped before the
// anchored tests ("Hola Jarvis, cuál es…", "Can you show me…", "Gracias. Dame…").
const READBACK_LEAD_IN =
  /^\W*(?:(?:hola|hey|hi|hello|oye|buen[oa]s(?:\s+(?:d[ií]as|tardes|noches))?|jarvis|piotr|por\s+favor|please|can\s+you|could\s+you|would\s+you|podr[ií]as|puedes|me\s+puedes|ok|okay|bueno|entonces|ahora|now|so|primero|first(?:\s+of\s+all)?|antes\s+que\s+nada|ya|gracias|thanks|thank\s+you|perfecto|genial|vale|listo|de\s+acuerdo|entendido|perfect|great|got\s+it)\b[\s,.!¡¿?:;-]*)*/i;
// Shape 1 opener: "cuál es / muéstrame / dame / resume / explícame / cómo va /
// what's / show me / how is". Deliberately excludes "cuál será/sería" and the
// periphrastic future "cómo va A SER", "how is … going to" — those FORMULATE.
const READBACK_OPENER_SRC = String.raw`(?:cu[aá]l(?:es)?\s+(?:es|son|era|eran|fue|fueron)|qu[eé]\s+(?:es|dice|contiene)|mu[eé]strame|ens[eé][ñn]ame|dame|dime|p[aá]same|res[uú]me(?:me|lo|la)?|recu[eé]rdame|rep[ií]te(?:me|lo|la)?|expl[ií]came|(?:en\s+qu[eé]|c[oó]mo)\s+(?:va|vamos|est[aá])(?!\s+a\s+\w)|how\s+is(?!\s+.*\bgoing\s+to\b)|how'?s\s+the(?!\s+.*\bgoing\s+to\b)|what(?:'s|\s+is|\s+was|\s+are|\s+does)|show\s+me|give\s+me|tell\s+me|summari[sz]e|remind\s+me|recap|read\s+(?:me\s+)?back)`;
// One closed adverb may sit between opener and noun ("muéstrame en general la
// estrategia"); a noun there ("dame riesgos de la estrategia") is analysis (R10-C1).
const RB_ADV = String.raw`(?:en\s+general|otra\s+vez|de\s+nuevo|again|ahora|now|r[aá]pido|quickly|brevemente|briefly|please|por\s+favor|ya|nom[aá]s|just|solo|s[oó]lo|me|nos|us)`;
// Shape 1 (readback) over the WHOLE head clause.
const READBACK_SHAPE = new RegExp(
  String.raw`^\W*${READBACK_OPENER_SRC}\b(?:\s+${RB_ADV})?\s+${STRATEGY_NP}${TAIL}`,
  "iu",
);
// A second action in the same clause — closed classes only: conjunctions and
// subordinators (EN/ES) and the Spanish gerund. "para revisarla" (purpose
// infinitive) and "después" as a bare adverb are NOT blocked.
const SECOND_ACTION =
  /\b(?:y|and|or|nor|ni|pero|but|luego|then|cuando|when|si|if|aunque|although|mientras|while|tras|once|una\s+vez|ya\s+que|para\s+que|so\s+that|despu[eé]s\s+de|antes\s+de|after|before|tambi[eé]n|also|adem[aá]s|plus|sino|en\s+cuanto|tan\s+pronto|apenas|hasta\s+que|siempre\s+que|a\s+menos\s+que|en\s+caso\s+de|desde\s+cero|de\s+cero|a\s+partir\s+de\s+cero|from\s+scratch)\b|,\s*(?:de\s+paso|por\s+cierto|al\s+final(?!\s+del?\b)|para\s+empezar|para\s+terminar|a\s+la\s+vez|al\s+mismo\s+tiempo|por\s+[uú]ltimo|finalmente|by\s+the\s+way|in\s+addition|on\s+top|as\s+well|lastly|finally|first|primero)\b|\bo\b(?!\/)|\be\s+(?=[ih])|\bu\s+(?=o)|\b(?!cuando\b|segundo\b|fondo\b|mundo\b|comando\b|redondo\b)\w{3,}[aei]ndo\b/i;
// Comma fragments other than the head clause must be benign — a closed set: an
// appositive STRATEGY_NP ("…, la estrategia [de precios]"), politeness ("…, por
// favor"), a bare participle ("…, revisada,"), a consumption purpose ("…, para
// revisarla después") or a short prepositional phrase ("…, por correo", "…, a
// Javier": optional determiner + at most two tokens, none a clitic-bearing verb
// form — R7-C1/R8-C1). Anything else after a comma is a second action ("…,
// mejora los precios primero" — R6-C1); a discourse marker right after a comma
// ("…, de paso ajusta") is blocked by SECOND_ACTION.
const BENIGN_FRAGMENT = new RegExp(
  String.raw`^\s*(?:${STRATEGY_NP}|por\s+favor|please|gracias|thanks|\p{L}+(?:ad[ao]s?|id[ao]s?|ed)|${PURPOSE}|(?:en|a|al|por|para|to|into|in|by|via|for|con|with|de|del|of)\s+(?:${ANY_DET}\s+)?${TOK}(?:\s+${TOK})?)\s*$`,
  "iu",
);
// "La estrategia de precios, mándamela por correo" — the leading noun phrase is
// part of the head clause, not a fragment. Bound to STRATEGY_NP so "La estrategia
// con mejoras, mándamela" is not silently accepted as a fronted object.
const NP_FIRST_PREFIX = new RegExp(
  String.raw`^\W*${STRATEGY_NP}\s*[,:]\s*`,
  "iu",
);
// "Mándame / envíame / pásame la estrategia", "send me the strategy" — the
// requester IS the destination.
const RELAY_TO_ME =
  /^\W*(?:(?:m[aá]nd[ae]|env[ií][ae]|p[aá]s[ae]|comp[aá]rt[ae])me(?:l[ao]s?)?|(?:send|share|forward|pass)\s+me)\b/i;

/**
 * True when an EXISTING strategy is asked to be relayed somewhere or read back —
 * one clause, entirely one of the two allowed shapes, no second action. Exported
 * for tests.
 */
export function isStrategyRelayOrReadback(text: string): boolean {
  const t = text.replace(/^Chat:\s*/, "");
  // A relay/read-back request is one short sentence; skip every regex below
  // on long text (the shape regexes were exponential — logic audit F1).
  if (t.length > 600) return false;
  if (!STRATEGY_NOUN.test(t)) return false;
  if (!DEFINITE_STRATEGY.test(t)) return false; // "una/qué estrategia" ⇒ formulate
  if (EVALUATIVE_AFTER_NOUN.test(t)) return false; // "la estrategia óptima" ⇒ formulate
  const hasText = (c: string) => /[\p{L}\p{N}]/u.test(c);
  const sentences = t
    .replace(READBACK_LEAD_IN, "")
    .split(/[.!?;:\n]+/)
    .filter(hasText);
  if (sentences.length !== 1) return false; // a second sentence is unknown work
  const sentence = sentences[0];
  if (SECOND_ACTION.test(sentence)) return false;
  const main = sentence.replace(NP_FIRST_PREFIX, "");
  const [rawHead, ...fragments] = main.split(",");
  if (fragments.some((f) => hasText(f) && !BENIGN_FRAGMENT.test(f)))
    return false;
  // The recipient is the one slot that is not a word list — mark a capitalised
  // name or e-mail case-sensitively before the case-blind shape tests.
  const head = rawHead.replace(RECIPIENT_NAME, "$1 §");
  // A relay/read-back request is short; the shape regexes are the costly
  // part, so never run them on a long head (see TAIL).
  if (head.length > 300) return false;
  if (READBACK_SHAPE.test(head)) return true;
  return (
    RELAY_SHAPE.test(head) &&
    (RELAY_DESTINATION.test(sentence) || RELAY_TO_ME.test(head))
  );
}

// Enumerated work order (2026-10-12): a four-part numbered request ("1) lista …
// 2) describe … 3) compara … 4) propón 3 análisis … con la consulta SQL de cada
// uno") matched no cue and ran on fast (task 50e655fe) — a numbered list of
// sub-tasks is multi-step work whatever its verbs. Shape:
//   - the text (after the "Chat: " strip) is >= 160 chars (the misrouted
//     request was ~600), which keeps short lists out ("la lista: 1) pan 2) leche
//     3) huevos", "responde con 1) sí 2) no o 3) luego", "1- A, 2- B, 3- C",
//     "el 1. de mayo, el 2. de junio y el 3. de julio");
//   - an enumerator is "1)" / "1." / "1-" / "(1)" (any 1–2 digit number) at the
//     start of the text or after whitespace or "(", then whitespace and a letter
//     — so "v1.2.3", "10.30", "1.5 kg", "1) 10 tablas" are not enumerators;
//   - an item is the text from an enumerator to the next enumerator of any
//     number (or the end) and counts only with >= 2 words;
//   - the cue fires when the enumerators, in order of appearance, hold a chain
//     n, n+1, n+2 (any n >= 1), each step taking the FIRST later enumerator with
//     that number and a >= 2-word item. Enumerators that do not fit are skipped,
//     never a restart: "sube a 2. Luego 2) describe …" and "Respondiendo: 1) ok
//     2) lista … 3) describe … 4) propón …" (chain 2-3-4) still fire.
// Accepted: a long shopping/option list with 2+-word items still routes heavy
// (cost only — measured by the eval gate and the 3p readout); "1.lista",
// "**1.**" and keycap-emoji enumerators are not covered.
// Linear: one matchAll, then one right-to-left pass over the enumerators.
const ENUMERATOR = /(?<=^|[\s(])(\d{1,2})[).-]\s+\p{L}/gu;
const MIN_WORK_ORDER_CHARS = 160;
const MIN_ITEM_WORDS = 2;

function hasMinWords(item: string): boolean {
  let n = 0;
  for (const _ of item.matchAll(/\S+/g)) if (++n >= MIN_ITEM_WORDS) return true;
  return false;
}

/** True when the text holds a numbered chain n → n+1 → n+2 of real items. */
export function isEnumeratedWorkOrder(text: string): boolean {
  if (text.length < MIN_WORK_ORDER_CHARS) return false;
  const enums = [...text.matchAll(ENUMERATOR)];
  // chain[j] = length of the chain starting at enumerator j (0: item too short).
  const chain = new Array<number>(enums.length).fill(0);
  // number → nearest later enumerator with that number and a valid item.
  const firstLater = new Map<number, number>();
  for (let j = enums.length - 1; j >= 0; j--) {
    const m = enums[j];
    const itemStart = (m.index ?? 0) + m[0].length - 1; // the item's first letter
    const itemEnd = enums[j + 1]?.index ?? text.length;
    if (!hasMinWords(text.slice(itemStart, itemEnd))) continue;
    const n = Number(m[1]);
    const k = firstLater.get(n + 1);
    chain[j] = 1 + (k === undefined ? 0 : chain[k]);
    if (chain[j] >= 3) return true;
    firstLater.set(n, j);
  }
  return false;
}

/**
 * True when a NON-coding request is challenging enough to need heavy's PER loop.
 * Coding is filtered first, so e.g. "redesign" here means a non-code redesign.
 */
export function needsHeavyReasoning(text: string): boolean {
  const t = text.replace(/^Chat:\s*/, "");
  // Ahead of the strategy relay/readback exception: an enumerated relay is work.
  if (isEnumeratedWorkOrder(t)) return true;
  const matched = HEAVY_REASONING_PATTERNS.filter((p) => p.test(t));
  if (matched.length === 0) return false;
  // Only the strategy noun fired, and the request relays/reads back an existing
  // strategy rather than designing one → fast can do it (2026-09-05).
  if (
    matched.length === 1 &&
    matched[0] === STRATEGY_NOUN &&
    isStrategyRelayOrReadback(t)
  ) {
    return false;
  }
  return true;
}

// Fan-out detection (2026-06-20): a chat that asks to PRODUCE one artifact PER
// item of a collection ("un archivo para cada prospecto", "a report for each
// chain") is an N-way fan-out. On `fast` a single agent runs the N items
// sequentially and can exhaust its turn/token budget mid-list → silent PARTIAL
// delivery. Such tasks route to `swarm` (Prometheus decomposes the goal graph and
// fans the independent items out in parallel — validated end-to-end 2026-06-20).
//
// Requires BOTH an artifact-PRODUCE verb AND an explicit per-item quantifier, so:
//   - read/summarize "each" ("explícame cada función", "dame un resumen de cada
//     reunión") stays on fast — those verbs aren't producers;
//   - a single save with no quantifier ("guarda el reporte en el repo", task 6550)
//     stays on fast;
//   - a single artifact COVERING a collection ("crea un resumen de todos los
//     puntos") stays on fast — "todos los" is deliberately NOT a quantifier here.
// Analysis verbs (analiza/investiga/research) are excluded: they're read-leaning
// and already escalate via needsHeavyReasoning, so they go to heavy, not a 10-agent
// swarm. Runs on the full inbound message (`detectionText`), or on the title when
// that is absent. Bilingual EN/ES.
const FANOUT_PRODUCE_VERB =
  /\b(crea|crear|abre|abrir|genera|generar|escribe|escribir|guarda|guardar|haz|hacer|arma|armar|prepara|preparar|redacta|redactar|construye|construir|elabora|elaborar|create|open|generate|write|save|make|build|draft|compile|produce|prepare)\b/i;
const FANOUT_QUANTIFIER =
  /\b((para|por)\s+cada\b|for\s+each\b|cada\s+uno\s+de\b|uno\s+(por|para)\s+cada\b|one\s+(per|for\s+each)\b|every\s+single\b)/i;

/** True when the text asks to produce one artifact per item of a collection. */
export function isFanOutTask(text: string): boolean {
  const t = text.replace(/^Chat:\s*/, "");
  return FANOUT_PRODUCE_VERB.test(t) && FANOUT_QUANTIFIER.test(t);
}

// Explicit swarm request (2026-10-08). A chat that literally ASKS for a swarm
// ("Lanza un Swarm profundo y complementa lo que nos falta", "Analiza ... en un
// swarm", "Haz un deep search con un swarm", "run a swarm") must reach `swarm`;
// the word "swarm" was never a signal, so such chats only got there by an
// accidental fan-out match. 60-day history: 15 chats contained "swarm" — 10 went
// to fast (which then replied it has no swarm tool), 1 to heavy, only 4 to swarm.
//
// Matches a LAUNCH form only, so a reference/question about a past swarm stays put:
//   - launch verb + optional article + optional one word + "swarm" ("lanza un
//     Swarm", "run a swarm", "spin up another deep swarm", "ejecuta el swarm");
//   - preposition + INDEFINITE article (+ optional word) + "swarm" ("en un
//     swarm", "con un swarm", "in a swarm", "with another swarm"). A definite
//     article after a bare preposition ("¿qué pasó con el swarm de ayer?") is a
//     reference, not a request, and never matches;
//   - "El Swarm y los riesgos ya los lanzaste" (past-tense verb after the noun)
//     stays out;
//   - a negation in the last 3 words of the same clause before the launch phrase
//     ("No lo hagas en un swarm", "Don't use a swarm") rejects that match. No
//     question guard: "¿Puedes lanzar un swarm?" is a request.
// Runs on the full inbound message (`detectionText`), which can include
// pasted/attached text. Bilingual EN/ES.
const SWARM_LAUNCH_VERB =
  /\b(?:lanza|lanzar|lancemos|corre|correr|ejecuta|ejecutar|dispara|arranca|usa|usar|activa|launch|run|start|spin\s+up|use|kick\s+off|fire)\s+(?:(?:un|una|el|los|a|the|another|otro)\s+)?(?:[^\s.,;:!?¿¡]+\s+)?swarms?\b/i;
const SWARM_VIA_PREPOSITION =
  /\b(?:en|con|in|with|via|mediante)\s+(?:un|una|a|another|otro)\s+(?:[^\s.,;:!?¿¡]+\s+)?swarms?\b/i;

const SWARM_NEGATION = /\b(?:no|nunca|sin|not|never|don['’]t|do\s+not)\b/i;

/** True when `re` matches and the clause words just before it are not a negation. */
function matchesUnnegated(re: RegExp, t: string): boolean {
  const m = re.exec(t);
  if (!m) return false;
  const before = t.slice(0, m.index);
  const clause = before.split(/[.,;:!?¿¡]/).pop() ?? "";
  const lead = clause.trim().split(/\s+/).slice(-3).join(" ");
  return !SWARM_NEGATION.test(lead);
}

/** True when the text explicitly asks to launch / run the task as a swarm. */
export function isExplicitSwarmRequest(text: string): boolean {
  const t = text.replace(/^Chat:\s*/, "");
  return (
    matchesUnnegated(SWARM_LAUNCH_VERB, t) ||
    matchesUnnegated(SWARM_VIA_PREPOSITION, t)
  );
}

/** The result for a valid explicit agent type, else undefined. */
function explicitOverrideRoute(
  input: ClassificationInput,
): ClassificationResult | undefined {
  // Explicit override always wins
  if (input.agentType && input.agentType !== "auto") {
    if (VALID_AGENT_TYPES.has(input.agentType as AgentType)) {
      return {
        agentType: input.agentType as AgentType,
        score: -1,
        reason: `Explicit override: ${input.agentType}`,
        explicit: true,
        modelTier: "standard",
      };
    }
  }
  return undefined;
}

/** The sandbox result for a coding task the sandbox can run, else undefined. */
function codingSandboxRoute(
  input: ClassificationInput,
  isMessaging: boolean,
  advancedRouting: boolean,
  detectText: string,
  needsHost: boolean,
): ClassificationResult | undefined {
  if (
    (!isMessaging || advancedRouting) &&
    isCodingTask(detectText) &&
    !needsHost &&
    !referencesExternalWebTarget(detectText) &&
    !targetsForeignRepo(detectText) &&
    !referencesForeignProject(detectText, input.foreignProjectNames) &&
    !referencesJarvisSelfDev(detectText)
  ) {
    return {
      agentType: "nanoclaw",
      score: 4,
      reason: "coding task → nanoclaw (containerized sandbox)",
      explicit: false,
      modelTier: "capable",
    };
  }
  return undefined;
}

/** The runner for a messaging task that is not routed to the sandbox. */
function messagingRoute(
  input: ClassificationInput,
  messagingText: string,
  advancedRouting: boolean,
): ClassificationResult {
  // Detect fan-out / heavy-reasoning / tier on the full message (`messagingText`),
  // not the truncated title — a fan-out quantifier or heavy-reasoning cue can sit
  // past char 60, and the title cut can also forge signals (see detectText in classify).
  const isFanOut = isFanOutTask(messagingText);
  // A per-item fan-out ("un archivo para cada prospecto") parallelizes cleanly:
  // swarm decomposes the goal graph and runs the independent items concurrently,
  // avoiding fast's silent-partial-on-budget-exhaustion (validated end-to-end
  // 2026-06-20). Killable independently via MESSAGING_SWARM_ESCALATION=false —
  // then a fan-out still escalates to heavy below (better than fast for N items).
  const swarmEnabled = process.env.MESSAGING_SWARM_ESCALATION !== "false";
  const asksSwarm = isExplicitSwarmRequest(messagingText);
  if (advancedRouting && (isFanOut || asksSwarm) && swarmEnabled) {
    return {
      agentType: "swarm",
      score: 9,
      reason: isFanOut
        ? "messaging fan-out → swarm (parallel per-item)"
        : "messaging: explicit swarm request",
      explicit: false,
      modelTier: "capable",
    };
  }
  // Non-coding chat: a genuinely challenging request — or a fan-out when swarm is
  // disabled — gets heavy's PER loop; everything else stays on fast (MCP tools,
  // no container).
  const heavyReasoning = needsHeavyReasoning(messagingText);
  if (advancedRouting && (heavyReasoning || isFanOut || asksSwarm)) {
    return {
      agentType: "heavy",
      score: 6,
      reason: isFanOut
        ? "messaging fan-out → heavy (swarm disabled)"
        : asksSwarm && !heavyReasoning
          ? "messaging: explicit swarm request → heavy (swarm disabled)"
          : "messaging task: challenging reasoning → heavy",
      explicit: false,
      modelTier: "capable",
    };
  }
  // Scoreable demotion: a strategy relay/readback that would have been heavy
  // before 2026-09-05 carries its own reason so the saving is measurable in `tasks`.
  const relayDemoted =
    advancedRouting && isStrategyRelayOrReadback(messagingText);
  return {
    agentType: "fast",
    score: 0,
    reason: relayDemoted
      ? "messaging task → fast (strategy relay/readback)"
      : "messaging task → fast",
    explicit: false,
    modelTier: computeMessagingTier(messagingText, input.description),
  };
}

/** The heuristic score of a non-messaging task and its reasons, in order. */
function scoreTask(
  input: ClassificationInput,
  tags: Set<string>,
): { score: number; reasons: string[]; text: string; wordCount: number } {
  let score = 0;
  const reasons: string[] = [];
  const text = `${input.title} ${input.description}`;
  const wordCount = text.split(/\s+/).length;

  // Word count scoring
  if (wordCount > 200) {
    score += 4;
    reasons.push(`long description (${wordCount} words, +4)`);
  } else if (wordCount > 100) {
    score += 2;
    reasons.push(`medium description (${wordCount} words, +2)`);
  } else if (wordCount > 50) {
    score += 1;
    reasons.push(`moderate description (${wordCount} words, +1)`);
  }

  // Multi-step patterns (+2 each)
  for (const pattern of MULTI_STEP_PATTERNS) {
    if (pattern.test(text)) {
      score += 2;
      reasons.push(`multi-step keyword (${pattern.source}, +2)`);
    }
  }

  // Parallelism patterns (+3 each)
  for (const pattern of PARALLEL_PATTERNS) {
    if (pattern.test(text)) {
      score += 3;
      reasons.push(`parallelism keyword (${pattern.source}, +3)`);
    }
  }

  // Isolation patterns (+2 each)
  for (const pattern of ISOLATION_PATTERNS) {
    if (pattern.test(text)) {
      score += 2;
      reasons.push(`isolation keyword (${pattern.source}, +2)`);
    }
  }

  // Tag-based scoring
  if (tags.has("complex") || tags.has("research")) {
    score += 2;
    reasons.push("tag: complex/research (+2)");
  }
  if (tags.has("swarm") || tags.has("parallel")) {
    score += 3;
    reasons.push("tag: swarm/parallel (+3)");
  }

  // Priority boost
  if (input.priority === "critical") {
    score += 1;
    reasons.push("priority: critical (+1)");
  }

  // Outcome-based adjustment (multi-signal feedback from historical results)
  const outcomeAdj = getOutcomeAdjustments(input);
  if (outcomeAdj.score !== 0) {
    score += outcomeAdj.score;
    reasons.push(...outcomeAdj.reasons);
  }
  return { score, reasons, text, wordCount };
}

export function classify(input: ClassificationInput): ClassificationResult {
  const override = explicitOverrideRoute(input);
  if (override) return override;

  const tags = new Set((input.tags ?? []).map((t) => t.toLowerCase()));
  const isMessaging = tags.has("messaging");
  // Detection text: messaging uses the clean, FULL user message — `detectionText`
  // (the untruncated inbound) when the router supplies it, else the `title`. The
  // title is truncated to 60 chars for display and a mid-word cut can forge a
  // coding signal ("precio"→"pr"), so detecting on it misroutes chats to the
  // nanoclaw sandbox (2026-07-06). Description is deliberately NOT used for
  // messaging (inflated by persona + memories → false positives). Non-messaging
  // uses title+description as before.
  const messagingText = input.detectionText ?? input.title;
  const detectText = isMessaging
    ? messagingText
    : `${input.title} ${input.description}`;
  // Kill switch scoped to messaging: MESSAGING_HEAVY_ESCALATION=false reverts
  // messaging to fast-for-all. Non-messaging routing is always active (rituals
  // set agentType explicitly and never reach here).
  const advancedRouting = process.env.MESSAGING_HEAVY_ESCALATION !== "false";

  // INVARIANT: every coding task runs in the nanoclaw sandbox (containerized
  // Prometheus PER + repo mount + coding tools). Takes precedence over the
  // messaging/score routing below so coding can never land on an in-process
  // runner. Messaging is gated by the kill switch.
  // A task that asks for tools the sandbox does not register (Google
  // Workspace, KB, mail, web…) cannot run there whatever its text says —
  // host runner, same as the foreign-repo/project guards.
  const needsHost = hostOnlyTools(input.tools).length > 0;
  const coding = codingSandboxRoute(
    input,
    isMessaging,
    advancedRouting,
    detectText,
    needsHost,
  );
  if (coding) return coding;
  // A coding task whose subject is code from an EXTERNAL website
  // (`referencesExternalWebTarget`) can't be served by the mission-control-only
  // sandbox — it falls through to the HOST runners below (web/file tools).
  // (Misroute 2026-06-26.)
  // Coding task that targets a sibling repo (not mission-control) — by literal
  // path (`targetsForeignRepo`) OR by registered project name
  // (`referencesForeignProject`): the nanoclaw sandbox can't reach it, so fall
  // through to the HOST runners below (score-based → fast/heavy/swarm) where the
  // repo and git_*/shell_exec actually exist.

  if (isMessaging) {
    return messagingRoute(input, messagingText, advancedRouting);
  }

  const { score, reasons, text, wordCount } = scoreTask(input, tags);

  const agentType = scoredAgentType(
    input,
    score,
    needsHost,
    detectText,
    text,
    reasons,
  );

  const modelTier = scoredModelTier(text, agentType, wordCount, score, reasons);

  return {
    agentType,
    score,
    reason: reasons.length > 0 ? reasons.join("; ") : "simple task (score 0)",
    explicit: false,
    modelTier,
  };
}

/** The runner for a scored task; adds the challenging-reasoning reason when it bumps. */
function scoredAgentType(
  input: ClassificationInput,
  score: number,
  needsHost: boolean,
  detectText: string,
  text: string,
  reasons: string[],
): AgentType {
  // Map score to agent type
  let agentType: AgentType;
  if (score >= 9) {
    agentType = "swarm";
  } else if (score >= 6) {
    agentType = "heavy";
  } else if (
    score >= 3 &&
    !needsHost &&
    !referencesExternalWebTarget(detectText) &&
    !targetsForeignRepo(detectText) &&
    !referencesForeignProject(detectText, input.foreignProjectNames) &&
    !referencesJarvisSelfDev(detectText)
  ) {
    agentType = "nanoclaw";
  } else if (score >= 3) {
    // A task that scored into the sandbox range but targets a sibling
    // repo/project (by path OR name) — or asks for host-only tools — must NOT
    // land in the mission-control-only nanoclaw sandbox — the same single-check
    // gap the coding gate above had, closed on the score path too (qa W1,
    // 2026-06-24). Keep it on a HOST runner.
    agentType = "heavy";
  } else {
    agentType = "fast";
  }

  // Be "very aware" of challenging requests: a non-coding task with hard-
  // reasoning signals (architecture / deep research / strategy / multi-option
  // eval) that only scored into fast or nanoclaw is bumped to heavy's PER loop.
  // Coding was already routed to the sandbox above, so this is non-coding work.
  if (
    (agentType === "fast" || agentType === "nanoclaw") &&
    needsHeavyReasoning(text)
  ) {
    agentType = "heavy";
    reasons.push("challenging reasoning → heavy");
  }
  return agentType;
}

/** The model tier for a scored task; adds the high-stakes reason when it applies. */
function scoredModelTier(
  text: string,
  agentType: AgentType,
  wordCount: number,
  score: number,
  reasons: string[],
): ModelTier {
  // Determine model tier based on task complexity signals
  const ARCHITECTURE_PATTERNS = [
    /\barchitect/i,
    /\bredesign/i,
    /\breview/i,
    /\bdesign/i,
    /\baudit/i,
  ];
  // High-stakes data tasks where flash-tier fabrication has burned us before.
  // 2026-05-06 task b59dbab6: a 52-word ranking question routed to flash and
  // produced 1,500 words of fabricated farmacia rankings (zero DB queries).
  // These prompts get tiered up to "capable" regardless of word count.
  // Keep the array small — each entry sends more prompts to the capable tier.
  // The fast runner's guard system message that forces analyzer endpoint usage
  // before web_search keys on its own DENUE-mention check, not on this list
  // (regression task 9ec29034: capable tier alone wasn't enough — better
  // prose, same fabrication).
  const HIGH_STAKES_DATA_PATTERNS = HIGH_STAKES_DATA_PATTERNS_EXPORTED;
  const hasArchSignal = ARCHITECTURE_PATTERNS.some((p) => p.test(text));
  const hasHighStakesData = HIGH_STAKES_DATA_PATTERNS.some((p) => p.test(text));

  let modelTier: ModelTier;
  if (
    hasArchSignal ||
    hasHighStakesData ||
    agentType === "heavy" ||
    agentType === "swarm"
  ) {
    modelTier = "capable";
  } else if (wordCount > 100 || score >= 3) {
    modelTier = "standard";
  } else {
    modelTier = "flash";
  }
  if (hasHighStakesData) {
    reasons.push("high-stakes data prompt → tier=capable");
  }
  return modelTier;
}

/**
 * Multi-signal outcome-based adjustment for the classifier.
 *
 * Signals:
 *   1. Per-runner success rates (not just fast)
 *   2. Duration anomaly (heavy finishing too fast → over-classified)
 *   3. Cost-efficiency (expensive + low success → penalize)
 *   4. Keyword similarity (similar tasks that succeeded on a specific runner)
 *
 * Guard: returns 0 with <10 total outcomes (insufficient data).
 * Clamped to [-3, +4] to prevent wild swings.
 */
interface OutcomeAdjustment {
  score: number;
  reasons: string[];
}

function getOutcomeAdjustments(input: ClassificationInput): OutcomeAdjustment {
  const ZERO: OutcomeAdjustment = { score: 0, reasons: [] };
  try {
    const stats = queryRunnerStats(30);
    const totalOutcomes = stats.reduce((sum, s) => sum + s.total, 0);
    if (totalOutcomes < 5) return ZERO;

    let adj = 0;
    const reasons: string[] = [];

    // Signal 1: Per-runner success rates
    for (const s of stats) {
      if (s.total < 3) continue;

      if (s.ran_on === "fast") {
        if (s.success_rate > 0.85) {
          adj -= 1;
          reasons.push(
            `fast success ${(s.success_rate * 100).toFixed(0)}% → prefer fast (-1)`,
          );
        } else if (s.success_rate < 0.5) {
          adj += 2;
          reasons.push(
            `fast success ${(s.success_rate * 100).toFixed(0)}% → try heavier (+2)`,
          );
        }
      }
      if (s.ran_on === "heavy") {
        if (s.success_rate > 0.9) {
          adj += 1;
          reasons.push(
            `heavy success ${(s.success_rate * 100).toFixed(0)}% → heavy works well (+1)`,
          );
        } else if (s.success_rate < 0.4) {
          adj -= 1;
          reasons.push(
            `heavy success ${(s.success_rate * 100).toFixed(0)}% → heavy struggling (-1)`,
          );
        }
      }
    }

    // Signal 2: Duration anomaly — heavy tasks finishing very fast may be over-classified
    const heavyStats = stats.find((s) => s.ran_on === "heavy");
    if (
      heavyStats &&
      heavyStats.total >= 5 &&
      heavyStats.avg_duration_ms < 15000
    ) {
      adj -= 1;
      reasons.push(
        `heavy avg ${Math.round(heavyStats.avg_duration_ms)}ms → may be over-classified (-1)`,
      );
    }

    // Signal 3: Cost-efficiency — expensive AND low success = penalize that direction
    for (const s of stats) {
      if (s.total < 5 || s.avg_cost_usd === 0) continue;
      if (s.success_rate < 0.5 && s.avg_cost_usd > 0.05) {
        const direction = s.ran_on === "fast" ? 1 : -1;
        adj += direction;
        reasons.push(
          `${s.ran_on} costly ($${s.avg_cost_usd.toFixed(3)}/task) + low success (${direction > 0 ? "+" : ""}${direction})`,
        );
      }
    }

    // Signal 4: Keyword similarity — bias toward runner that historically succeeds on similar tasks
    const keywords = extractKeywords(input.title, input.description);
    if (keywords.length > 0) {
      const similar = queryOutcomesByKeywords(keywords, 30, 20);
      if (similar.length >= 3) {
        const runnerHits = new Map<string, { ok: number; total: number }>();
        for (const o of similar) {
          const entry = runnerHits.get(o.ran_on) ?? { ok: 0, total: 0 };
          entry.total++;
          if (o.success) entry.ok++;
          runnerHits.set(o.ran_on, entry);
        }
        // If a runner dominates success for similar tasks, gentle nudge
        for (const [runner, { ok, total }] of runnerHits) {
          if (total >= 3 && ok / total > 0.8) {
            const target = runnerScoreCenter(runner);
            if (target !== null) {
              // Nudge +-1 toward that runner's score range
              const nudge = target > 4 ? 1 : -1;
              adj += nudge;
              reasons.push(
                `similar tasks succeed on ${runner} (${ok}/${total}) (${nudge > 0 ? "+" : ""}${nudge})`,
              );
              break; // Only one keyword nudge
            }
          }
        }
      }
    }

    // Signal 5: Feedback quality — high negative rate on a tier → nudge away
    try {
      const fbStats = queryFeedbackQuality(30);
      for (const fb of fbStats) {
        if (
          fb.ran_on === "fast" &&
          fb.model_tier === "flash" &&
          fb.negative_rate > 0.15
        ) {
          adj += 1;
          reasons.push(
            `fast+flash negative ${(fb.negative_rate * 100).toFixed(0)}% → tier upgrade (+1)`,
          );
          break;
        }
      }
    } catch {
      // queryFeedbackQuality returns [] on a query error, so only getDatabase()
      // throwing (database not initialized) lands here; signal 5 is skipped.
    }

    // Clamp to prevent wild swings
    const clamped = Math.max(-3, Math.min(4, adj));
    return { score: clamped, reasons };
  } catch {
    return ZERO;
  }
}

/** Map runner type to the center of its score range. */
function runnerScoreCenter(runner: string): number | null {
  switch (runner) {
    case "fast":
      return 1;
    case "nanoclaw":
      return 4;
    case "heavy":
      return 7;
    case "swarm":
      return 10;
    default:
      return null;
  }
}
