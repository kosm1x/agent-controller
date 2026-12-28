/**
 * Tool registry — manages available tools for runners.
 */

import type { ZodType } from "zod";
import type { ToolDefinition } from "../inference/adapter.js";
import type { Tool, ToolAnnotations } from "./types.js";
import { getToolAnnotations } from "./types.js";
import {
  currentRunOrigin,
  currentRunTaskId,
  priorRunTools,
  recordRunTool,
  runToolContext,
} from "./rule-of-two.js";
import { callRecordAttrs, countEarlierSameCalls } from "./call-record.js";
import {
  UNRESOLVED_TARGET_TOOL_RE,
  hasRunWrites,
  isEvidenceTool,
  recordRunWrite,
  recordToolEvidence,
  recordWriteOutcome,
  targetsRunWrite,
} from "../lib/v8-4/numbers.js";
import { registerMailboxResult } from "../lib/v8-4/mailbox-passwords.js";
import { toolMetrics } from "../observability/tool-metrics.js";
import { recordToolExecution } from "../observability/outcome-counters.js";
import {
  resolveRenderedPlaceholders,
  resolveSecretRefs,
  scrubSecrets,
  scrubJsonText,
} from "../lib/secret-refs.js";
import {
  traceSecretRefRefused,
  traceToolCompleted,
} from "../lib/secret-ref-trace.js";
import { noteSecretRefUse } from "../lib/secret-ref-hosts.js";
import { errMsg } from "../lib/err-msg.js";
import { attributedTaskId, isToolOfferedToCurrentRun } from "../projects/capabilities.js";
import { createLogger } from "../lib/logger.js";
import { jsonSchemaToZod, validateArgs } from "./schema-validator.js";
import {
  recordGatedExecution,
  shouldRecordGatedExecution,
} from "../lib/v8-3/gated-execution.js";

const log = createLogger("tools");

/** Compute Levenshtein distance between two strings. */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);

  for (let i = 1; i <= m; i++) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      dp[j] =
        a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return dp[n];
}

// Path-like keys (any length ≥ 3) or opaque ids (≥ 8 chars) — a short
// plain word like "data" would poison unrelated reads (R3 audit W-4).
const str = (v: unknown): string[] =>
  typeof v === "string" && (v.length >= 8 || (v.length >= 3 && /[/.]/.test(v)))
    ? [v]
    : [];

/**
 * WRITE tools → the artifact key(s) a call targets (paths / doc / sheet ids),
 * from its args. With CREATE_TOOL_RE this is the ONE list of write-class
 * tool names: `writeTargetKeys`, `createdKeys` and `isWriteClassTool` all
 * read it — never a second hand-maintained list.
 */
const WRITE_TARGET_KEYS = new Map<
  string,
  (args: Record<string, unknown>) => string[]
>([
  ["jarvis_file_write", (a) => str(a.path)],
  ["jarvis_file_update", (a) => str(a.path)],
  ["file_write", (a) => str(a.path)],
  ["file_edit", (a) => str(a.path)],
  ["jarvis_file_move", (a) => [...str(a.old_path), ...str(a.new_path)]],
  [
    "jarvis_files_batch_write",
    (a) =>
      Array.isArray(a.files)
        ? (a.files as Array<{ path?: unknown }>).flatMap((f) => str(f?.path))
        : [],
  ],
  [
    "kb_batch_insert",
    (a) =>
      Array.isArray(a.entries)
        ? (a.entries as Array<{ path?: unknown }>).flatMap((f) => str(f?.path))
        : [],
  ],
  ["kb_ingest_pdf_structured", (a) => [...str(a.namespace), ...str(a.pdf_path)]],
  ["gdocs_write", (a) => str(a.document_id)],
  ["gdocs_replace", (a) => str(a.document_id)],
  ["gsheets_write", (a) => str(a.spreadsheet_id)],
  ["gdrive_upload", (a) => str(a.file_id)],
  ["file_convert", (a) => str(a.output_path)],
]);

/** CREATE tools: they report the new artifact's id in their RESULT (createdKeys). */
const CREATE_TOOL_RE =
  /^(gslides_create|gdrive_create|gtasks_create|wp_publish|wp_create\w*|memory_store|gdrive_upload|file_convert)$/;

/** Artifact keys a WRITE tool call targets (paths / doc / sheet ids), from its args. */
export function writeTargetKeys(
  name: string,
  args: Record<string, unknown>,
): string[] {
  return WRITE_TARGET_KEYS.get(name)?.(args) ?? [];
}

/**
 * Queue 2026-10-08 (late) item 10: is this a WRITE-class tool (write or
 * create), by name? `shell_exec` is deliberately NOT write-class: it is an
 * evidence (read) tool here and most of its calls observe, not write.
 */
export function isWriteClassTool(name: string): boolean {
  return WRITE_TARGET_KEYS.has(name) || CREATE_TOOL_RE.test(name);
}

/** Ids a CREATE tool reports in its result (gslides_create, gdrive_create, gtasks_create, wp_publish…). */
function createdKeys(name: string, result: unknown): string[] {
  if (!CREATE_TOOL_RE.test(name) || typeof result !== "string") return [];
  try {
    const parsed = JSON.parse(result) as Record<string, unknown>;
    const out: string[] = [];
    for (const k of ["id", "file_id", "document_id", "spreadsheet_id", "presentation_id", "post_id", "memory_id", "output_path"]) {
      const v = parsed[k];
      if (typeof v === "string" && v.length >= 8) out.push(v);
      if (typeof v === "number") out.push(String(v));
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Item 10 (W2): the readable error (`{"error":"…"}` gives its field, anything
 * else the text itself), scrubbed of stored values after that decode, as that
 * is what is recorded; a fixed sentence when the scrub throws.
 */
function writeErrorText(text: string): string {
  let readable = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof (parsed as { error?: unknown }).error === "string"
    )
      readable = (parsed as { error: string }).error;
  } catch {
    // not JSON: the raw text
  }
  try {
    return scrubResultText(readable);
  } catch {
    return "tool failed without a readable error message";
  }
}

/**
 * A write result that parses to an object with `success === false` (the batch
 * write's partial- or full-failure envelope) is a failed write: its short
 * failure text, or undefined for any other result. The text is the envelope's
 * own `error` when non-empty, else "<errors> of <total> items failed" (plus
 * the first failed item's `error`), else a plain sentence.
 */
function successFalseText(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const o = parsed as { success?: unknown; error?: unknown; errors?: unknown; total?: unknown; results?: unknown };
  if (o.success !== false) return undefined;
  if (typeof o.error === "string" && o.error !== "") return o.error;
  if (typeof o.errors === "number" && typeof o.total === "number") {
    const items = Array.isArray(o.results) ? (o.results as Array<{ error?: unknown } | null>) : [];
    const first = items.find((r) => typeof r?.error === "string" && r.error !== "")?.error;
    return `${o.errors} of ${o.total} items failed${first ? `: ${first as string}` : ""}`;
  }
  return "the tool reported success: false";
}

/**
 * A write result that parses to an object whose top-level `error` is a
 * non-empty string or a non-null object (not an array) is a failed write
 * wherever that field sits: its text is the string, else the object's
 * non-empty `message`, else the JSON of the `error` value. Undefined for
 * any other result.
 */
function errorFieldText(text: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object") return undefined;
  const e = (parsed as { error?: unknown }).error;
  if (typeof e === "string") return e === "" ? undefined : e;
  if (typeof e !== "object" || e === null || Array.isArray(e)) return undefined;
  const m = (e as { message?: unknown }).message;
  return typeof m === "string" && m !== "" ? m : JSON.stringify(e);
}

/** Item 10: a failed write-class call of the current run, with its target keys (no-op outside a run). */
export function recordFailedWrite(
  name: string,
  args: Record<string, unknown>,
  text: string,
): void {
  const runTaskId = currentRunTaskId();
  if (runTaskId && isWriteClassTool(name))
    recordWriteOutcome(
      runTaskId,
      name,
      false,
      writeErrorText(text),
      writeTargetKeys(name, args),
    );
}

/** Any error-shaped result — `{"error":…}` JSON or a plain "Error:" string. */
function isErrorResult(result: unknown): boolean {
  return typeof result !== "string" || /^\s*(\{\s*"error"|Error\b|❌)/.test(result);
}

/**
 * Audit R7 B-4: a JSON result is scrubbed structurally (each string leaf in
 * its DECODED form), so a value stored raw inside a field gets the raw
 * placeholder — the substring scrub of the serialized text would see its
 * JSON-escaped form and tag the placeholder "forma JSON", and a write-back
 * would then JSON-escape a value that was raw. Non-JSON text: substring scrub.
 */
function scrubResultText(text: string): string {
  const t = text.trimStart();
  return t.startsWith("{") || t.startsWith("[")
    ? scrubJsonText(text)
    : scrubSecrets(text);
}

/**
 * Ruling 3c (audit R3 N1): a tool result scrubbed of stored credentials. The
 * contract is a string, but MCP bridges and a few builtins can hand back
 * undefined, null or an object: those must not throw here. A JSON-able object
 * is scrubbed through its JSON text (the placeholder is JSON-safe, so the
 * shape survives); anything else passes through unchanged.
 */
function scrubResult(result: unknown): string {
  if (typeof result === "string") return scrubResultText(result);
  if (result === null || typeof result !== "object") return result as string;
  let json: string | undefined;
  try {
    json = JSON.stringify(result);
  } catch {
    return result as unknown as string; // circular / BigInt: not JSON-able
  }
  if (typeof json !== "string") return result as unknown as string;
  // A scrub failure (no index, no last-good) propagates: fail closed.
  const clean = scrubResultText(json);
  if (clean === json) return result as unknown as string;
  try {
    return JSON.parse(clean) as string;
  } catch {
    // Audit round 4 S4: never fall back to the original object — the
    // scrubbed JSON text is what the model gets.
    return clean;
  }
}

/**
 * The fixed sentence for a thrown value whose message or stack cannot be
 * read, or whose text cannot be scrubbed.
 */
const UNREADABLE_THROWN_TEXT = "tool failed without a readable error message";

/**
 * Ruling 3c: a thrown value scrubbed of stored credentials. The original is
 * rethrown untouched when nothing changed; an Error on which an assignment
 * throws, or that does not keep the scrubbed message (DOMException's is
 * read-only), is replaced by a plain Error with the scrubbed message and,
 * when it can be read, the original name. An Error's message or stack that
 * is not a string, null or undefined is replaced by `thrownText`'s text for
 * it; an Error whose message or stack cannot be read is replaced by a plain
 * Error with `thrownText`'s fixed sentence.
 */
function scrubThrown(err: unknown): unknown {
  if (typeof err === "string") return scrubSecrets(err);
  if (!(err instanceof Error)) return err;
  let rawMessage: string;
  let rawStack: string | undefined;
  try {
    rawMessage = err.message;
    rawStack = err.stack;
  } catch {
    return new Error(UNREADABLE_THROWN_TEXT);
  }
  const message =
    typeof rawMessage === "string"
      ? scrubSecrets(rawMessage)
      : rawMessage == null
        ? rawMessage
        : thrownText(rawMessage);
  const stack =
    typeof rawStack === "string"
      ? scrubSecrets(rawStack)
      : rawStack == null
        ? rawStack
        : thrownText(rawStack);
  if (message === rawMessage && stack === rawStack) return err;
  try {
    err.message = message;
    if (stack !== undefined) err.stack = stack;
    if (err.message === message) return err;
  } catch {
    // read-only message: fall through to a replacement
  }
  const replacement = new Error(message);
  try {
    replacement.name = err.name;
  } catch {
    // best-effort: an unreadable name leaves the replacement its default name
  }
  return replacement;
}

/**
 * The text of a thrown value that is not an Error (recorded), or of an
 * Error's message or stack that is not a string: `errMsg`'s text, scrubbed
 * like a thrown string; a fixed sentence when the scrub throws.
 */
function thrownText(value: unknown): string {
  try {
    return scrubSecrets(errMsg(value));
  } catch {
    return UNREADABLE_THROWN_TEXT;
  }
}

/**
 * Whether a tool's result or error text names a read-only file system: the
 * word `EROFS` (exact case) or the phrase `read-only file system` in any
 * letter case, each as a plain substring. Non-string values never match.
 */
function namesReadOnlyFileSystem(text: unknown): boolean {
  return (
    typeof text === "string" &&
    (text.includes("EROFS") || /read-only file system/i.test(text))
  );
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private readonly schemas = new Map<string, ZodType>();

  /** Register a tool. Compiles its JSON Schema to Zod for validation. */
  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
    try {
      const schema = jsonSchemaToZod(
        tool.definition.function.parameters as Record<string, unknown>,
      );
      if (schema) this.schemas.set(tool.name, schema);
    } catch (e) {
      // Schema conversion failed — the tool will execute WITHOUT arg
      // validation. Log it: a silently-unvalidated tool is a latent misuse
      // trap (malformed LLM args reach the handler unchecked).
      log.warn(
        `schema compile failed for tool "${tool.name}" — running unvalidated: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  /** Validate args against a tool's compiled Zod schema. */
  validate(
    name: string,
    args: Record<string, unknown>,
  ): { success: true } | { success: false; error: string } {
    const schema = this.schemas.get(name);
    if (!schema) return { success: true }; // no schema = passthrough
    return validateArgs(schema, args);
  }

  /** Get a tool by name. */
  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /** Check if a tool is registered. */
  has(name: string): boolean {
    return this.tools.has(name);
  }

  /**
   * Find the closest matching tool name via normalization + fuzzy match.
   * Returns null if no match within 30% edit distance.
   */
  /** Common LLM misnaming patterns → correct tool name. */
  private static readonly TOOL_ALIASES: Record<string, string> = {
    gsheets_update: "gsheets_write",
    sheets_write: "gsheets_write",
    sheets_update: "gsheets_write",
    sheets_read: "gsheets_read",
    google_sheets_write: "gsheets_write",
    google_sheets_read: "gsheets_read",
    send_email: "gmail_send",
    email_send: "gmail_send",
    search_web: "web_search",
    read_file: "file_read",
    write_file: "file_write",
    edit_file: "file_edit",
  };

  findClosest(name: string): string | null {
    const normalized = name.toLowerCase().replace(/[-\s]/g, "_");
    if (this.tools.has(normalized)) return normalized;

    // Check common aliases before fuzzy matching
    const alias = ToolRegistry.TOOL_ALIASES[normalized];
    if (alias && this.tools.has(alias)) return alias;

    let best: string | null = null;
    let bestDist = Infinity;
    const maxDist = Math.ceil(normalized.length * 0.3);

    for (const registered of this.tools.keys()) {
      const dist = levenshtein(normalized, registered);
      if (dist < bestDist && dist <= maxDist) {
        bestDist = dist;
        best = registered;
      }
    }
    return best;
  }

  /**
   * Get tool definitions for LLM function calling. Optionally filter by name list.
   * When `excludeDeferred` is true, tools marked `deferred: true` are omitted —
   * use `getDeferredCatalog()` to include them as a text summary instead.
   */
  getDefinitions(names?: string[], excludeDeferred = false): ToolDefinition[] {
    let tools: Tool[];
    if (names && names.length > 0) {
      tools = names
        .map((n) => this.tools.get(n))
        .filter((t): t is Tool => t !== undefined);
    } else {
      tools = Array.from(this.tools.values());
    }
    if (excludeDeferred) {
      tools = tools.filter((t) => !t.deferred);
    }
    // S6 ruling 5b: a record-gated tool only for its project's runs.
    tools = tools.filter((t) => isToolOfferedToCurrentRun(t.name));
    return tools.map((t) => t.definition);
  }

  /**
   * Build a text catalog of deferred tools (name + description only).
   * Injected as a system message so the LLM knows these tools exist
   * but doesn't carry their full parameter schemas in context.
   * Returns null if no deferred tools match the scope.
   */
  getDeferredCatalog(names?: string[]): string | null {
    let tools: Tool[];
    if (names && names.length > 0) {
      tools = names
        .map((n) => this.tools.get(n))
        .filter((t): t is Tool => t !== undefined && t.deferred === true);
    } else {
      tools = Array.from(this.tools.values()).filter((t) => t.deferred);
    }
    tools = tools.filter((t) => isToolOfferedToCurrentRun(t.name));
    if (tools.length === 0) return null;
    const lines = tools.map((t) => {
      let line = `- **${t.name}**: ${t.definition.function.description.slice(0, 120)}`;
      // v6.4 CL1.4: Append trigger phrases so the LLM matches informal requests
      if (t.triggerPhrases && t.triggerPhrases.length > 0) {
        line += ` [triggers: ${t.triggerPhrases.join(", ")}]`;
      }
      return line;
    });
    return `[DEFERRED TOOLS] The following tools are available but their full schemas are not loaded. Call any of them by name — the system will return the parameter schema so you can retry with correct arguments.\n\n${lines.join("\n")}`;
  }

  // Blocking responsibility lives in task-executor (CCP5+CCP9).
  // Registry only handles execution + audit logging.

  /**
   * CCP5: Get effective risk tier for a tool.
   * Priority: Rule-of-Two single-tool trifecta (→ high, structural) >
   * explicit riskTier > requiresConfirmation (→ high) > default (low).
   * Delegates to `getToolAnnotations` — the one resolver — so the interactive
   * confirm flow (task-executor) cannot see a tier the resolver refused.
   */
  getEffectiveRiskTier(name: string): "low" | "medium" | "high" {
    const tool = this.tools.get(name);
    if (!tool) return "low";
    return getToolAnnotations(tool).riskTier;
  }

  /** Normalized annotations for a registered tool, or undefined if unknown. */
  annotationsOf(name: string): ToolAnnotations | undefined {
    const tool = this.tools.get(name);
    return tool ? getToolAnnotations(tool) : undefined;
  }

  /**
   * Execute a tool by name.
   *
   * V8.3 background seam (2026-08-08, gate-validity assessment): this is the
   * general tool-execution chokepoint — scheduled/ritual tasks (task-executor),
   * the Prometheus executor, and the claude-sdk MCP bridge all funnel here. A
   * tool that maps to an ACTIVE gated capability is recorded in the V8.3
   * decision ledger (audit-only: any ledger failure degrades to a direct
   * execute, the tool runs at most once, output is never swallowed). The
   * interactive confirm seam (`lib/v8-3/trigger.ts`) records its OWN decision
   * and passes `{v83: "skip"}` so one execution never lands two rows. The
   * check is O(1) map+env lookups when V8.3 is dormant or the tool is ungated.
   *
   * Source/thread label (2026-08-17): read from the run's origin (dispatcher
   * seeds it from `TaskSubmission.threadId`) — an operator chat turn that
   * calls a gated tool WITHOUT a confirmation gate ledgers as
   * `source:"operator"` on its thread key; scheduled/ritual/reaction runs and
   * calls outside any run stay `"background"`. This is a LABEL: every path to
   * a gated handler already funnels through this method (fast-runner via
   * task-executor, Prometheus, claude-sdk MCP bridge, trigger.ts) — see
   * `docs/planning/v8-3-seam-origin-plan.md` §1.
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    opts?: { v83?: "skip" },
  ): Promise<string> {
    // Rule of Two (V8.5 Phase 5.2): a gated tool's seam sees the tools this
    // run invoked BEFORE this call (`undefined` outside a dispatcher run —
    // the pipeline fails closed on that); the call itself is recorded AFTER
    // the snapshot so a tool never counts as its own prior. Every call is
    // recorded (gated or not) so later gated calls see the full run.
    if (opts?.v83 !== "skip" && shouldRecordGatedExecution(name)) {
      const priorToolNames = priorRunTools();
      recordRunTool(name);
      const origin = currentRunOrigin();
      return recordGatedExecution(
        name,
        args,
        () => this.executeDirect(name, args),
        {
          source: origin.source,
          threadId: origin.threadId,
          priorToolNames,
          resolveToolAnnotations: (n) => this.annotationsOf(n),
        },
      );
    }
    recordRunTool(name);
    return this.executeDirect(name, args);
  }

  /** The unwrapped execution path (risk-tier audit log + metrics + dispatch). */
  private async executeDirect(
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      const error = JSON.stringify({ error: `Unknown tool: ${name}` });
      recordFailedWrite(name, args, error);
      return error;
    }

    // CCP5: Audit trail for risk-tiered tools. Blocking is handled by
    // task-executor (single responsibility — prevents dual-gate bugs).
    // The line holds the tool, its tier and the length of the serialised
    // arguments, never their content.
    const riskTier = this.getEffectiveRiskTier(name);
    if (riskTier === "high" || riskTier === "medium") {
      log.warn(
        { tool: name, riskTier, argsChars: JSON.stringify(args).length },
        "destructive tool called",
      );
    }
    // Counted here, so a call that throws or changes its arguments counts too.
    const earlier = countEarlierSameCalls(name, args, runToolContext.getStore());
    // Ruling 3c: `{{SECRET_X}}` is filled in on a COPY handed to the tool
    // (allow-listed tools only), after every gate and recording point above;
    // `args` itself keeps the reference. What comes back is scrubbed of every
    // stored credential value before anything else sees it.
    // Audit R6 B2: a rendered placeholder (what a read shows) written back —
    // file-content writes get the stored value again, every other write is
    // refused (use the reference). On a copy; `args` keeps what was sent.
    const rendered = resolveRenderedPlaceholders(
      name,
      args,
      this.annotationsOf(name)?.readOnlyHint === true,
    );
    if ("error" in rendered) {
      traceSecretRefRefused(name, "rendered_placeholder", "execute");
      recordFailedWrite(name, args, rendered.error);
      return rendered.error;
    }
    const resolved = resolveSecretRefs(name, rendered.args);
    if ("error" in resolved) {
      traceSecretRefRefused(name, resolved.reason, "execute");
      recordFailedWrite(name, args, resolved.error);
      return resolved.error;
    }
    // A confirmed call runs outside both contexts, attributed to its task.
    const attributedTo = attributedTaskId();
    noteSecretRefUse(name, args, attributedTo);
    const start = Date.now();
    try {
      const result = scrubResult(await tool.execute(resolved.args));
      // One line with the tool name only, so these results can be counted
      // from the service log.
      if (namesReadOnlyFileSystem(result)) {
        log.warn({ tool: name }, "tool result names a read-only file system");
      }
      const elapsed = Date.now() - start;
      // A non-string result (the contract allows only text, scrubResult lets
      // one through) is not an error here.
      const outcome =
        typeof result === "string" && isErrorResult(result) ? "error" : "ok";
      // Mailbox passwords (mailbox-passwords.ts): on the result the model
      // receives, independent of the evidence rules below — a run that wrote
      // a file must not lose a real login result. Never throws.
      registerMailboxResult(name, args, result, currentRunTaskId());
      // V8.4 numbers-provenance corpus: every tool result of the current run
      // (task id from the run-tool context; no-op outside a run). Digested +
      // capped inside the collector; freed by the dispatcher at completion.
      // Only READ-class results count as evidence (named allow-list — the
      // readOnlyHint is a risk annotation and excludes shell_exec), never an
      // error string, and never a read of an artifact THIS run wrote: a
      // figure the model wrote and read back must not source its own claim
      // (usability Phase 3 R1 C4 / R2 C-1, C-4).
      const runTaskId = currentRunTaskId();
      if (runTaskId) {
        const isError = isErrorResult(result);
        // Item 10: the run's write-class outcome, with the call's target keys
        // (a done-claim after a failed write is checked at completion —
        // consumer.ts; the LAST outcome decides it, the keys only let the
        // trace see a failure a later write left unrepaired). A write that
        // reports `success: false`, or a top-level `error` field that is a
        // non-empty string or a non-null, non-array object in any key
        // position, failed too (`success: false` is read first); for that
        // outcome only — the written keys and the evidence below still follow
        // the error check.
        if (isWriteClassTool(name)) {
          const reported = isError
            ? undefined
            : (successFalseText(String(result)) ?? errorFieldText(String(result)));
          recordWriteOutcome(
            runTaskId,
            name,
            !isError && reported === undefined,
            isError ? writeErrorText(String(result)) : reported,
            writeTargetKeys(name, args),
          );
        }
        const written = isError
          ? []
          : [...writeTargetKeys(name, args), ...createdKeys(name, result)];
        for (const key of written) recordRunWrite(runTaskId, key);
        if (
          written.length === 0 &&
          isEvidenceTool(name) &&
          !isError &&
          !targetsRunWrite(runTaskId, JSON.stringify(args)) &&
          !(
            UNRESOLVED_TARGET_TOOL_RE.test(name) &&
            typeof args.path !== "string" &&
            hasRunWrites(runTaskId)
          )
        ) {
          recordToolEvidence(runTaskId, result as string);
        }
      }
      const resultChars = typeof result === "string" ? result.length : undefined;
      // Last: a throw above gets the catch's counts and row, so a call never
      // has two of either.
      toolMetrics.record(name, elapsed, outcome === "ok");
      recordToolExecution(outcome);
      const extra = callRecordAttrs(name, args, result, earlier);
      traceToolCompleted(name, elapsed, outcome, resultChars, attributedTo, extra);
      return result;
    } catch (err) {
      const elapsed = Date.now() - start;
      toolMetrics.record(name, elapsed, false);
      recordToolExecution("thrown");
      traceToolCompleted(name, elapsed, "thrown", undefined, attributedTo);
      const scrubbed = scrubThrown(err);
      // A THROWN write is a failed write too: recorded from the scrubbed
      // value (an Error's message, or `thrownText` for any other value).
      const errorText =
        scrubbed instanceof Error ? scrubbed.message : thrownText(scrubbed);
      if (namesReadOnlyFileSystem(errorText)) {
        log.warn({ tool: name }, "tool result names a read-only file system");
      }
      recordFailedWrite(name, args, errorText);
      throw scrubbed;
    }
  }

  /** List registered tool names. */
  list(): string[] {
    return Array.from(this.tools.keys());
  }
}

/** Global tool registry singleton. */
export const toolRegistry = new ToolRegistry();
