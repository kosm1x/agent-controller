/**
 * Claude Agent SDK integration — uses Max Plan + Extra Usage billing.
 *
 * Wraps our toolRegistry as an in-process MCP server and routes inference
 * through the Agent SDK's query() function. Claude Code subprocess handles
 * auth automatically from ~/.claude/.credentials.json.
 *
 * Switchback: set INFERENCE_PRIMARY_PROVIDER=openai to revert to DashScope.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  tool as sdkTool,
  createSdkMcpServer,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import { sanitizeToolResult } from "./guards.js";
import { circuitRegistry } from "../lib/circuit-breaker.js";
// The shared provider-health singleton, from the leaf module provider-metrics.ts.
// This file records into it so the SDK path's latency, success and token
// metrics reach the /health view and the exported mc_provider_* series. The
// leaf imports nothing from the adapter modules, so there is no static cycle.
import { providerMetrics } from "./provider-metrics.js";
import type {
  HookCallback,
  Options as SdkOptions,
  SDKResultSuccess,
  SDKResultError,
  SDKUserMessage,
  SdkMcpToolDefinition,
  TerminalReason,
  ModelUsage,
  ThinkingConfig,
} from "@anthropic-ai/claude-agent-sdk";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodType } from "zod";
import { toolRegistry, recordFailedWrite } from "../tools/registry.js";
import { isToolOfferedToCurrentRun } from "../projects/capabilities.js";
import { getToolAnnotations, type Tool } from "../tools/types.js";
import { MCP_NAMESPACE_SEP } from "../mcp/types.js";
import { sanitizeSurrogates, safeSlice } from "../lib/unicode-safe.js";
import type {
  ChatMessage,
  InferenceResponse,
  ToolDefinition,
  ToolExecutor,
  OnTextChunk,
  CostLedgerAttribution,
} from "./adapter.js";
// Outbound secret scrub (ruling 3c, audit round 4). Shared helper lives in
// outbound-scrub.ts (re-exported by adapter.ts); queryClaudeSdk is the SDK
// path's one choke point.
import { scrubOutboundText, SecretScrubUnavailableError } from "./adapter.js";
import { traceScrubUnavailable } from "../lib/secret-ref-trace.js";
import { errMsg } from "../lib/err-msg.js";
import { labelOperatorTurn } from "../lib/turn-text.js";
import { isEvictedPath } from "../lib/eviction.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import {
  noteWriteFailure,
  noteZeroContentFailure,
  type ZeroContentFailureKind,
} from "../observability/failure-counters.js";
import {
  makeGatesStopHook,
  STOP_HOOK_SDK_TIMEOUT_S,
} from "../lib/v8-4/stop-hook.js";
import {
  currentExecutionContext,
  CONFIRMATION_LIST_MAX,
  type TaskExecutionContext,
} from "./execution-context.js";
import {
  externalToolArgs,
  externalToolRefusal,
  filterExternalToolResult,
} from "../tools/external-tool-guard.js";
import {
  confirmationGate,
  memoryStoreLimitRefusal,
  placeholderRefusalBeforeGate,
  NO_CONFIRM_IN_CHAT_ERROR,
  noteUndeclaredRefusal,
} from "../tools/task-executor.js";
import { currentRunOrigin, currentRunTaskId } from "../tools/rule-of-two.js";
import { recordMutationFromResult } from "../db/task-mutations.js";
// Seam metering + enforcement (V8.5 Phase 3.3). budget/service imports only
// db/config/pricing — no static cycle back into the inference layer.
import {
  recordCost,
  getRemainingBudgetUsd,
  BudgetExhaustedError,
} from "../budget/service.js";
import { getConfig } from "../config.js";
import { excludeNetworkFromReports, sdkHelperPath } from "./sdk-helper-path.js";

// A diagnostic report (on linux the SDK takes one when it looks up its helper) does
// synchronous reverse name lookups for open sockets on the main thread.
excludeNetworkFromReports();

// ---------------------------------------------------------------------------
// JSON Schema → Zod raw shape (for SDK tool() definitions)
// ---------------------------------------------------------------------------

function jsonPropToZod(prop: Record<string, unknown>): ZodType {
  const desc = String(prop.description ?? "");

  if (prop.enum && Array.isArray(prop.enum) && prop.enum.length > 0) {
    return z.enum(prop.enum as [string, ...string[]]).describe(desc);
  }

  switch (prop.type) {
    case "string":
      return z.string().describe(desc);
    // Coerce like the registry validator (schema-validator.ts) — the model's
    // most common arg drift is `"5"` for a numeric field, and this is the
    // validator on the live path (logic audit F5).
    case "number":
      return z.coerce.number().describe(desc);
    case "integer":
      return z.coerce.number().int().describe(desc);
    case "boolean":
      return z.boolean().describe(desc);
    case "array":
      return z.array(z.unknown()).describe(desc);
    case "object":
      return z.record(z.string(), z.unknown()).describe(desc);
    default:
      return z.unknown();
  }
}

function jsonSchemaToZodShape(
  params: Record<string, unknown>,
): Record<string, ZodType> {
  const properties = params.properties as
    Record<string, Record<string, unknown>> | undefined;
  if (!properties) return {};

  const required = new Set((params.required as string[]) ?? []);
  const shape: Record<string, ZodType> = {};

  for (const [key, prop] of Object.entries(properties)) {
    const field = jsonPropToZod(prop);
    shape[key] = required.has(key) ? field : field.optional();
  }
  return shape;
}

// ---------------------------------------------------------------------------
// Tool wrapping: our Tool → SDK MCP tool
// ---------------------------------------------------------------------------

/**
 * V8.5 Phase 3.2 — first-party SDK tool search. When armed, the SDK's
 * subprocess receives ENABLE_TOOL_SEARCH=true, the jarvis MCP server drops
 * its server-level `alwaysLoad: true` pin (kept for a call that passes
 * `loadToolsUpFront`), and per-tool `alwaysLoad`
 * (baked into every wrap as `!tool.deferred`) takes over: the always-on
 * core stays in the turn-1 prompt, the deferred long tail is discovered
 * on demand via the API-native search tool instead of shipping ~150 full
 * schemas per call. Read per-call (no module-const freeze) — flip
 * TOOL_SEARCH_ENABLED without a rebuild, kill switch = unset.
 *
 * DORMANT by default. Arming changes the tool block → invalidates the
 * cached prompt prefix → contaminates any running cache experiment
 * (see the DEBUG_CACHE_DIAG window); arm deliberately.
 */
export function toolSearchEnabled(): boolean {
  return process.env.TOOL_SEARCH_ENABLED === "true";
}

/**
 * Wrap-cache (2026-07-05 efficiency audit): tool definitions are static after
 * registration, yet every query() rebuilt ~30 tools' Zod shapes (~150 zod
 * allocations per message) through wrapTool. Keyed by Tool OBJECT identity
 * (WeakMap), so a source that re-registers a tool under the same name gets a
 * fresh wrap automatically — no invalidation policy to maintain. The handler
 * closes over the registry lookup by name, so execution behavior is identical.
 */
const wrappedToolCache = new WeakMap<Tool, ReturnType<typeof wrapTool>>();

/** @internal exported for the memoization contract test only. */
export function wrapToolCached(t: Tool): ReturnType<typeof wrapTool> {
  let wrapped = wrappedToolCache.get(t);
  if (!wrapped) {
    wrapped = wrapTool(t);
    wrappedToolCache.set(t, wrapped);
  }
  return wrapped;
}

/** Read-only by the risk annotation but NOT safe to run beside another call
 *  from the same response: gdrive_download writes the file its description
 *  tells the model to pdf_read next. */
const SERIAL_READ_TOOLS = new Set(["gdrive_download"]);

/** A final turn shorter than this is a "thin closer"; same threshold as the
 *  fast runner's leg stitching. STATUS trailers are excluded from the count
 *  (see `finalTurnBodyLength`). */
const THIN_CLOSER_CHARS = 200;

/** Trimmed length of `text` cut at the earlier of (a) the first `STATUS:` on
 *  its final line and (b) the first `STATUS: DONE_WITH_CONCERNS` anywhere —
 *  the cuts fast-runner's `stripFinalStatusLine` and `stripConcernsTrailer`
 *  make (inlined: the fast runner imports this module). (b) covers a concern
 *  that wraps onto a second line, leaving no `STATUS:` on the final line. */
function finalTurnBodyLength(text: string): number {
  const a = text.indexOf("STATUS:", text.lastIndexOf("\n") + 1);
  const b = text.indexOf("STATUS: DONE_WITH_CONCERNS");
  const end = Math.min(a < 0 ? text.length : a, b < 0 ? text.length : b);
  return text.slice(0, end).trim().length;
}

/** Queue 4ah-c: caps for the `tool.called` trace row's `arg_keys`. 32 keys
 *  of 48 chars + the truncated flag + the 4ce `evicted_spill` marker stay
 *  under task-trace's ATTRS_MAX_CHARS (2,000; worst case 1,693), so a
 *  worst-case row is never stored as a `truncated` wrapper. */
const TRACE_ARG_KEYS_MAX = 32;
const TRACE_ARG_KEY_MAX_CHARS = 48;

/**
 * `tool.called` trace attrs (operator ruling 2026-10-23): the KEY NAMES of a
 * tool_use `input`, in insertion order — values NEVER leave this function.
 * Non-object / array / null input → undefined (the row carries no attrs).
 */
function toolArgKeysAttrs(
  input: unknown,
): Record<string, unknown> | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return undefined;
  }
  const keys = Object.keys(input);
  const argKeys = keys
    .slice(0, TRACE_ARG_KEYS_MAX)
    .map((k) => k.slice(0, TRACE_ARG_KEY_MAX_CHARS));
  return keys.length > TRACE_ARG_KEYS_MAX
    ? { arg_keys: argKeys, arg_keys_truncated: true }
    : { arg_keys: argKeys };
}

/** The SDK's deferred-tool lookup, as its `tool.called` row names it. */
const LOOKUP_TOOL_NAME = "ToolSearch";
const LOOKUP_NAMED_MAX = 5;
/** Splits a lookup query into whole words of tool-name characters. */
const LOOKUP_WORD_SPLIT_RE = /[^A-Za-z0-9_-]+/;

/**
 * What a ToolSearch lookup asked for, by tool NAME only (2026-12-21): the
 * query TEXT never leaves this function. `query_len` = the query's length;
 * `named` = the registered tool names that occur in it as a whole word,
 * the `mcp__jarvis__` prefix stripped as for the row's own name (registry
 * order, at most LOOKUP_NAMED_MAX), left out when none;
 * `named_loaded` = how many of those are not deferred. No string `query` →
 * nothing added.
 */
function lookupQueryAttrs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const query = args.query;
  if (typeof query !== "string") return {};
  const words = new Set(
    query
      .split(LOOKUP_WORD_SPLIT_RE)
      .map((w) => w.replace(/^mcp__jarvis__/, "")),
  );
  const named = toolRegistry
    .list()
    .filter((n) => words.has(n))
    .slice(0, LOOKUP_NAMED_MAX);
  if (named.length === 0) return { query_len: query.length };
  const namedLoaded = named.filter(
    (n) => toolRegistry.get(n)?.deferred !== true,
  ).length;
  return { query_len: query.length, named, named_loaded: namedLoaded };
}

/**
 * `tool.called` attrs = `toolArgKeysAttrs(input)` plus, for a `file_read`
 * whose path (`path ?? file_path ?? filepath`, file_read's own chain) is
 * inside the evicted-tool-results dir, `evicted_spill: true` (queue 4ce,
 * ruling 2026-11-09): a boolean only, the path never enters attrs. A
 * ToolSearch row adds `lookupQueryAttrs`.
 */
function toolCalledAttrs(
  toolName: string | undefined,
  input: unknown,
): Record<string, unknown> | undefined {
  const attrs = toolArgKeysAttrs(input);
  if (attrs && toolName === LOOKUP_TOOL_NAME) {
    return { ...attrs, ...lookupQueryAttrs(input as Record<string, unknown>) };
  }
  if (!attrs || toolName !== "file_read") return attrs;
  const args = input as Record<string, unknown>;
  const path = args.path ?? args.file_path ?? args.filepath;
  return typeof path === "string" && isEvictedPath(path)
    ? { ...attrs, evicted_spill: true }
    : attrs;
}

/**
 * Concurrency is decided here, not by editing readOnlyHint (which feeds the
 * Rule-of-Two resolver). MCP-bridged tools stay serial: the browser server
 * marks goto/navigate/tabs read-only, and they change the page a following
 * read in the same response depends on (qa R1 C1, 2026-09-22).
 */
function runsConcurrently(t: Tool): boolean {
  return (
    getToolAnnotations(t).readOnlyHint &&
    !t.name.includes(MCP_NAMESPACE_SEP) &&
    !SERIAL_READ_TOOLS.has(t.name)
  );
}

/** Tool result for a call the gate paused (model-facing, Spanish). */
const CONFIRMATION_PENDING_MESSAGE = `Acción en espera de confirmación del operador: NO se ejecutó; no la reintentes y no digas que ya se hizo. Si esta misma solicitud necesita OTRAS acciones que también requieren confirmación, llámalas ahora en esta misma respuesta: se añadirán a la misma tarjeta (hasta ${CONFIRMATION_LIST_MAX}) sin ejecutarse. Cualquier llamada que no requiera confirmación será rechazada y terminará tu turno. Luego explica qué vas a hacer y pregunta '¿Procedo?'. Si el operador confirma, se ejecutarán en orden y se retomará lo que falte.`;

/** Tool result for a gated call queued onto the pending card (queue 4l). */
function confirmationQueuedMessage(total: number, duplicate = false): string {
  if (duplicate) {
    return `Esta acción ya estaba en la confirmación pendiente del operador (${total} en total): NO se ejecutó y no se añadió de nuevo. No la repitas y no digas que ya se hizo. Si el operador confirma, se ejecutarán todas en orden.`;
  }
  return `Acción añadida a la confirmación pendiente del operador junto con la(s) anterior(es) (${total} en total): NO se ejecutó. No la reintentes y no digas que ya se hizo. Si el operador confirma, se ejecutarán todas en orden.`;
}

/**
 * Abort reason when a call after the run's pending confirmation ends the SDK
 * loop (queue 3r): a clean end of the turn, never a timeout or a failure.
 */
export const PENDING_TURN_ENDED_ABORT_REASON = "pending_confirmation_turn_ended";

/** The run's live SDK queries, so the gate can end the turn (queue 3r). */
const liveQueries = new WeakMap<TaskExecutionContext, Set<AbortController>>();

/** Track `controller` as a live query of `ctx`'s run; returns the release. */
function registerLiveQuery(
  ctx: TaskExecutionContext,
  controller: AbortController,
): () => void {
  let set = liveQueries.get(ctx);
  if (!set) {
    set = new Set();
    liveQueries.set(ctx, set);
  }
  set.add(controller);
  return () => set.delete(controller);
}

/**
 * The run's live queries' "pending set" listeners: called once, when the gate
 * opens the run's card, so each query marks where its closing turn starts
 * (queue 3r residual).
 */
const pendingSetListeners = new WeakMap<TaskExecutionContext, Set<() => void>>();

/** @internal Live "pending set" listeners of `ctx`'s run (test-only). */
export function pendingSetListenerCount(ctx: TaskExecutionContext): number {
  return pendingSetListeners.get(ctx)?.size ?? 0;
}

/** Call `onPendingSet` when `ctx`'s card is opened; returns the release. */
function registerPendingSetListener(
  ctx: TaskExecutionContext,
  onPendingSet: () => void,
): () => void {
  let set = pendingSetListeners.get(ctx);
  if (!set) {
    set = new Set();
    pendingSetListeners.set(ctx, set);
  }
  set.add(onPendingSet);
  return () => set.delete(onPendingSet);
}

/** Tool result for any call after the run's pending confirmation (queue 3r). */
function turnEndedRefusal(pendingTool: string): string {
  return JSON.stringify({
    error: `Ya hay una confirmación pendiente en esta respuesta (${pendingTool}). Esta acción NO se ejecutó. Tu turno terminó: cierra tu respuesta ahora explicando qué harás cuando el operador responda y no llames más herramientas.`,
  });
}

/**
 * The confirmation gate on the SDK path (the production path — `permissionMode:
 * "dontAsk"` means the SDK itself never asks). Returns the tool-result text
 * when the call must NOT execute, or null to run it. The decision itself is
 * `confirmationGate` (task-executor.ts); this applies it to the run's
 * execution context: the dispatcher enters one around every runner (so heavy,
 * swarm and Prometheus runs are gated too — they cannot ask, so they refuse),
 * and the fast runner enters its own, the only one that may ask.
 * First pending opens the card and ends the turn: a later call that would
 * also ask is queued onto the same card (queue 4l, up to
 * CONFIRMATION_LIST_MAX); every other later call — and a gated one past the
 * cap — is refused unexecuted and aborts the query (queue 3r). The approved
 * actions run later, in the router, outside this run.
 */
function gateSdkToolCall(
  name: string,
  args: Record<string, unknown>,
): string | null {
  const ctx = currentExecutionContext();
  const origin = currentRunOrigin();
  const trace = (
    decision: string,
    taskId: string | undefined,
    reason?: "outside_read",
  ): void => {
    if (!taskId) return;
    emitTraceEvent({
      taskId,
      name: "tool.gated",
      tool: name,
      attrs: { decision, origin: origin.source, ...(reason && { reason }) },
    });
  };
  if (!ctx) {
    return gateWithoutContext(name, args, trace);
  }
  const gate = confirmationGate(toolRegistry, ctx, name, args);
  // Queue 3r: once the run holds a pending confirmation the turn is over —
  // every later call is refused unexecuted. A refuse keeps its own text and
  // accounting (undeclared → dispatcher).
  const pending = ctx.getPendingConfirmation();
  // Queue 4l (ruling a): another call that would ask joins the pending card
  // (up to CONFIRMATION_LIST_MAX) instead of ending the turn, so one yes
  // covers every gated call the response made. Unexecuted, like the first.
  if (pending && gate.action === "confirm") {
    const queuedAnswer = queueOnPendingCard(
      ctx,
      name,
      args,
      pending,
      gate,
      trace,
    );
    if (queuedAnswer !== undefined) return queuedAnswer;
  }
  if (pending && gate.action !== "refuse") {
    ctx.recordGatedCall(name);
    trace(
      gate.action === "confirm"
        ? "refused_already_pending"
        : "refused_turn_ended",
      ctx.taskId,
    );
    // The refusal is returned, and the SDK loop ends: the model already had
    // its chance to close the turn after the pending result.
    for (const c of liveQueries.get(ctx) ?? []) {
      c.abort(PENDING_TURN_ENDED_ABORT_REASON);
    }
    return turnEndedRefusal(pending.toolName);
  }
  if (gate.action === "proceed") return null;
  if (gate.action === "confirm") {
    // No card for a call the registry would refuse after the approval
    // (combined audit 2026-10-03, should-fix 3).
    const refused = placeholderRefusalBeforeGate(name, args, ctx.taskId);
    if (refused !== null) {
      // It never ran: recorded like any gated call, so the run does not
      // list it among the tools already executed (resume prompt, output,
      // telemetry — fast-runner `withoutGated`).
      ctx.recordGatedCall(name);
      // A failed write of the run, as in queueOnPendingCard.
      recordFailedWrite(name, args, refused);
      return refused;
    }
  }
  ctx.recordGatedCall(name);
  if (gate.action === "refuse") {
    if (gate.reason === "undeclared_tool") {
      // Operator ruling 2026-10-03: recorded so the dispatcher fails the run.
      noteUndeclaredRefusal(ctx, name, origin.source);
    } else {
      trace("refused_cannot_ask", ctx.taskId, gate.reason);
    }
    return JSON.stringify({ error: gate.error });
  }
  ctx.setPendingConfirmation(name, args);
  for (const onPendingSet of pendingSetListeners.get(ctx) ?? []) {
    onPendingSet();
  }
  trace("confirmation_required", ctx.taskId, gate.reason);
  return JSON.stringify({
    error: "CONFIRMATION_REQUIRED",
    message: CONFIRMATION_PENDING_MESSAGE,
    tool: name,
  });
}

/** The gate for a call with no execution context: null runs it, else the refusal text. */
function gateWithoutContext(
  name: string,
  args: Record<string, unknown>,
  trace: (
    decision: string,
    taskId: string | undefined,
    reason?: "outside_read",
  ) => void,
): string | null {
  // Outside any dispatched task: no run, no one to ask — as before.
  const taskId = currentRunTaskId();
  if (taskId === undefined) return null;
  // Inside a run with no execution context (a wiring gap — the dispatcher
  // enters one around every runner): whether it is interactive is unknown,
  // so a call that would need the operator's yes does not run.
  const gate = confirmationGate(
    toolRegistry,
    {
      interactive: true,
      isDestructiveUnlocked: () => false,
      canAskOperator: false,
      chatOrigin: true,
    },
    name,
    args,
  );
  if (gate.action === "proceed") return null;
  trace("refused_no_context", taskId);
  return JSON.stringify({ error: NO_CONFIRM_IN_CHAT_ERROR });
}

/** Queues a gated call onto the run's open card; the answer text, or undefined when the card is full. */
function queueOnPendingCard(
  ctx: TaskExecutionContext,
  name: string,
  args: Record<string, unknown>,
  pending: NonNullable<
    ReturnType<TaskExecutionContext["getPendingConfirmation"]>
  >,
  gate: Extract<ReturnType<typeof confirmationGate>, { action: "confirm" }>,
  trace: (
    decision: string,
    taskId: string | undefined,
    reason?: "outside_read",
  ) => void,
): string | undefined {
  const refused = placeholderRefusalBeforeGate(name, args, ctx.taskId);
  if (refused !== null) {
    // Visible like every other gated decision; no abort (qa R1 W5).
    ctx.recordGatedCall(name);
    // Recorded as a failed write of the run, as on the tool-loop path (the
    // recorder does nothing outside a run or for a non-write-class tool).
    recordFailedWrite(name, args, refused);
    trace("refused_placeholder", ctx.taskId);
    return refused;
  }
  // A repeat of a call already on the card (same tool, same args sha) gets
  // the same answer but is not added twice (qa R1 W1).
  const queued = ctx.addPendingConfirmation(name, args);
  if (queued !== "full") {
    ctx.recordGatedCall(name);
    trace(
      queued === "duplicate" ? "queued_duplicate" : "queued_with_pending",
      ctx.taskId,
      gate.reason,
    );
    return JSON.stringify({
      error: "CONFIRMATION_REQUIRED",
      message: confirmationQueuedMessage(
        pending.items.length,
        queued === "duplicate",
      ),
      tool: name,
    });
  }
  return undefined;
}

/**
 * A thrown tool error as the model will see it: outbound-scrubbed (ruling
 * 3c); when the secret index is unavailable the detail is withheld.
 */
function scrubToolErrorText(err: unknown): string {
  try {
    return scrubOutboundText(`Error: ${errMsg(err)}`);
  } catch (scrubErr) {
    // Withheld on ANY scrub failure; traced only as what it is (parity
    // with the openai / claude_sdk choke points).
    if (scrubErr instanceof SecretScrubUnavailableError) {
      traceScrubUnavailable("claude_sdk_tool_error");
    }
    return "Error: tool failed (detail withheld: secret index unavailable)";
  }
}

function wrapTool(t: Tool) {
  const params = t.definition.function.parameters as Record<string, unknown>;
  const shape = jsonSchemaToZodShape(params);

  return sdkTool(
    t.name,
    t.definition.function.description,
    shape,
    async (args: Record<string, unknown>): Promise<CallToolResult> => {
      try {
        const gated = gateSdkToolCall(t.name, args);
        if (gated !== null) {
          return { content: [{ type: "text", text: gated }] };
        }
        // External request (jarvis-pull): tool list + KB path policy.
        const external = currentExecutionContext()?.externalTools;
        if (external) {
          const refusal = externalToolRefusal(t.name, args, external);
          if (refusal !== null) {
            return { content: [{ type: "text", text: refusal }] };
          }
          args = externalToolArgs(t.name, args);
        }
        // The per-task memory_store limit on the run's context; no context, no limit.
        const runCtx = currentExecutionContext();
        const memoryRefused = runCtx
          ? memoryStoreLimitRefusal(runCtx, t.name, args)
          : null;
        if (memoryRefused !== null) {
          return { content: [{ type: "text", text: memoryRefused }] };
        }
        const raw = await toolRegistry.execute(
          t.name,
          args as Record<string, unknown>,
        );
        // Queue 4t: record from raw, before the external filter (the mutation happened regardless).
        const runTaskId = currentRunTaskId();
        if (runTaskId !== undefined)
          recordMutationFromResult(runTaskId, t.name, args, raw);
        const result = external
          ? filterExternalToolResult(t.name, raw, args)
          : raw;
        // Sec10 round-1 fix: parity with the OpenAI-compat tool loop
        // (`sanitizeToolResult` in `inferWithToolsViaOpenAi`, adapter-openai.ts).
        // SDK tool results were reaching Sonnet unsanitized — role markers
        // (`SYSTEM:`, `[INST]`, `<system>`) were not being defanged, so
        // prompt-injection via tool output bypassed guards on claude-sdk path.
        // See docs/audit/2026-04-22-security.md C-INJ-1.
        const sanitized = sanitizeToolResult(t.name, result);
        // The registry already scrubbed `raw`; this outbound pass also covers
        // the external-request filter's rewrite (ruling 3c, audit round 4).
        return {
          content: [{ type: "text", text: scrubOutboundText(sanitized) }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: scrubToolErrorText(err) }],
          isError: true,
        };
      }
    },
    {
      // V8.5 Phase 3.2: per-tool tool-search deferral. Inert while the
      // server-level alwaysLoad pin is true (the SDK ORs them); when the
      // TOOL_SEARCH_ENABLED flag drops the pin, the registry's existing
      // `deferred` annotation decides prompt residency — the same core/
      // long-tail split the OpenAI-path scope system uses. triggerPhrases
      // double as the search hint (they exist to match informal requests).
      alwaysLoad: !t.deferred,
      // The CLI runs same-response MCP calls concurrently only when
      // readOnlyHint is true; without it every read ran serially (audit
      // 2026-09-22 speed-02). destructiveHint stays unset so permission
      // behaviour does not change.
      annotations: { readOnlyHint: runsConcurrently(t) },
      ...(t.triggerPhrases &&
        t.triggerPhrases.length > 0 && {
          searchHint: t.triggerPhrases.join(", "),
        }),
    },
  );
}

/**
 * Wrap raw tool definitions as SELECTION-PROBE stubs: the model sees the real
 * name/description/schema, but the handler never executes anything. Used by
 * `queryClaudeSdkAsInfer` when a caller passes `tools` — the eval runner's
 * tool_selection cases need "which tool WOULD you call", never the side
 * effects. With `rounds` 1 the query ends at the model's first tool_use turn
 * and the stub handler is dead code (present in case the SDK ever executes
 * within the turn). With `rounds` > 1 (multi-round probe, eval scoring v3)
 * every call gets a generic SIMULATED success so the model continues to its
 * next step — still nothing executes.
 */
export const PROBE_STUB_TEXT = "PROBE — tool not executed";
export const PROBE_SIMULATED_TEXT =
  "Simulated result (evaluation run): the call succeeded. Assume it returned what you needed and continue with the next step of the user's request.";
export function buildProbeTools(
  defs: ToolDefinition[],
  rounds = 1,
): InlineSdkTool[] {
  const text = rounds > 1 ? PROBE_SIMULATED_TEXT : PROBE_STUB_TEXT;
  return defs.map((d) =>
    sdkTool(
      d.function.name,
      d.function.description,
      jsonSchemaToZodShape(d.function.parameters as Record<string, unknown>),
      async (): Promise<CallToolResult> => ({
        content: [{ type: "text", text }],
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// MCP server builder
// ---------------------------------------------------------------------------

/**
 * Inline SDK tool — already wrapped via the SDK's `tool()` factory, ready to
 * register without going through `toolRegistry`. Used by callers that need a
 * one-shot tool scoped to a single query (e.g. the S2 critic's `submit_verdict`
 * pattern from 2026-05-27 — forced structured-output without polluting the
 * global tool registry).
 *
 * Generic-widened: the SDK's `tool()` factory infers a specific Zod-shape
 * generic per call, but `buildMcpServer` accepts the union via
 * `SdkMcpToolDefinition<any>` (matching the SDK's own `createSdkMcpServer`
 * signature). Callers stay strongly-typed at the `sdkTool(...)` call site;
 * we only erase the schema generic at the registry boundary.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type InlineSdkTool = SdkMcpToolDefinition<any>;

/** Text parts of an MCP tool result, scrubbed of stored credential values. */
export function scrubCallToolResult(r: CallToolResult): CallToolResult {
  if (!r || !Array.isArray(r.content)) return r;
  return {
    ...r,
    content: r.content.map((c) =>
      c.type === "text" && typeof c.text === "string"
        ? { ...c, text: scrubOutboundText(c.text) }
        : c,
    ),
  };
}

export function buildMcpServer(
  toolNames: string[],
  extraTools: InlineSdkTool[] = [],
  load: { loadToolsUpFront?: boolean } = {},
) {
  // Audit-R2: guard against inline tools whose name collides with a
  // registry tool BEING REGISTERED IN THIS SERVER. The SDK's
  // `createSdkMcpServer` accepts duplicate names with undefined merge
  // behavior (last-wins, first-wins, or runtime error depending on SDK
  // version). Surface the collision loudly here so a caller that re-uses a
  // name from `toolNames` gets a clear error instead of a silent override
  // of (e.g.) `shell_exec`. Scoped to this server's contents (2026-07-10):
  // the original registry-wide check also rejected probe stubs that
  // deliberately mirror registry tool names while NO registry tool is
  // registered — a case with no duplicate and no override.
  for (const t of extraTools) {
    if (toolNames.includes(t.name)) {
      throw new Error(
        `inline tool name '${t.name}' collides with a registry tool in this server — pick a distinct name`,
      );
    }
  }

  const registryTools = toolNames
    // S6 ruling 5b: the same offer filter as `getDefinitions` (a record-gated
    // tool only for its project's runs), so both inference paths agree.
    .filter((n) => isToolOfferedToCurrentRun(n))
    .map((n) => toolRegistry.get(n))
    .filter((t): t is Tool => t !== undefined)
    .map(wrapToolCached);

  // Inline tools are ALWAYS loaded, tool search or not: they are the point
  // of their call (selection-probe stubs, forced-structured-output submit
  // tools like the S2 critic's submit_verdict). A deferred probe stub would
  // silently break the eval gate's tool_selection signal — the eval-silence
  // class. `_meta['anthropic/alwaysLoad']` is the SDK's documented per-tool
  // carrier (what `tool({ alwaysLoad })` sets); pinned by spec in tests.
  //
  // Inline tools bypass the registry, so its scrub too: their results (the
  // critics' recall_check / KB searches read jarvis_files) are scrubbed here
  // before the model sees them (ruling 3c, audit round 4).
  const inlineTools = extraTools.map((t) => ({
    ...t,
    handler: async (args: Parameters<InlineSdkTool["handler"]>[0], extra: unknown) =>
      scrubCallToolResult(await t.handler(args, extra)),
    _meta: { ...t._meta, "anthropic/alwaysLoad": true },
  }));

  return createSdkMcpServer({
    name: "jarvis",
    version: "1.0.0",
    tools: [...registryTools, ...inlineTools],
    // SDK 0.3.x connects MCP servers non-blocking and may defer tools behind
    // SDK tool search. With tool search OFF (default), every allowed tool
    // must be in the prompt when turn 1 is built (eval selection probes +
    // fast-runner assume it) — alwaysLoad pins that; verified via
    // scripts/validate-sdk-tool-visibility.ts (30/30 visible). With
    // TOOL_SEARCH_ENABLED=true (V8.5 Phase 3.2) the pin drops so the
    // per-tool `alwaysLoad: !deferred` baked into each wrap takes over
    // (the SDK ORs server-level with per-tool), unless the caller asks for
    // every listed tool up front (`loadToolsUpFront`).
    alwaysLoad: !toolSearchEnabled() || load.loadToolsUpFront === true,
  });
}

// ---------------------------------------------------------------------------
// Query interface
// ---------------------------------------------------------------------------

/**
 * Canonical model IDs for cost_ledger attribution.
 *
 * The Claude Agent SDK auths via ~/.claude/.credentials.json. The config's
 * INFERENCE_PRIMARY_MODEL env var is unused under provider='claude-sdk' (often
 * stale qwen-era string), so every call site that needs to record a model name
 * for SDK-routed calls must use these constants instead of
 * cfg.inferencePrimaryModel. The constant below is also what queryClaudeSdk
 * passes as the SDK `model` option, so it IS the primary engine, not just a
 * label.
 *
 * 2026-05-10: HAIKU_MODEL_ID and OPUS_MODEL_ID added for the operator-directed
 * cutover off Fireworks/Groq. Haiku replaces the OpenAI-compat fallback chain;
 * Opus is reserved for Prometheus complex paths (planner/executor/reflector).
 * 2026-06-30: SONNET_MODEL_ID bumped claude-sonnet-4-6 → claude-sonnet-5.
 * 2026-07-01: REVERTED to claude-sonnet-4-6. Sonnet 5's new tokenizer counts
 * ~30% more tokens for the same text, which in production shifted the cached
 * prompt-prefix boundaries (cache-read hit ~62%→49%, 0%-cache calls ~15%→27%
 * on the first live day) and pushed fast-runner tasks into heavier SDK
 * compaction — slower, pricier, plus one empty-completion delivery miss on a
 * daily report that had shipped fine for a week. Re-attempt only with
 * cache/context tuning that accounts for the +30% footprint. The bound on THIS
 * path is the SDK compaction budget below + maxTurns; INFERENCE_MAX_TOKENS /
 * INFERENCE_CONTEXT_LIMIT govern only the OpenAI-compat path
 * (adapter-openai.ts: the revert path and the SDK last line), so there is no
 * 6144 output-cap truncation risk on this engine.
 * 2026-09-29: env-driven for the Sonnet 5.5 fast-path evaluation
 * (docs/planning/sonnet-tier-benchmark-2026-09-29.md §10 step 1).
 * SONNET_MODEL_ID (trimmed, must match /^claude-sonnet-\d/) replaces the
 * literal; unset or invalid ⇒ claude-sonnet-5-6. A 5.x model gets
 * adaptive thinking (defaultThinkingFor) and SONNET_EFFORT applies to this
 * leg only (queryClaudeSdk options builder).
 * 2026-12-21: default literal moved to claude-sonnet-5-6 (operator request).
 * The live service has set the id through SONNET_MODEL_ID since 2026-10-07, so
 * the literal only decides what an unset environment runs.
 */
const SONNET_MODEL_ENV = process.env.SONNET_MODEL_ID?.trim();
export const SONNET_MODEL_ID =
  SONNET_MODEL_ENV && /^claude-sonnet-\d/.test(SONNET_MODEL_ENV)
    ? SONNET_MODEL_ENV
    : "claude-sonnet-5-6";
if (SONNET_MODEL_ID === SONNET_MODEL_ENV) {
  console.log(`[claude-sdk] SONNET_MODEL_ID override: ${SONNET_MODEL_ID}`);
}
export const HAIKU_MODEL_ID = "claude-haiku-4-5-20251001";
// 2026-07-12 (V8.5 Phase 2.1): claude-opus-4-7 → claude-opus-4-8. Same request
// surface and tokenizer as 4-7 (no Sonnet-5-style cache re-baseline); affects
// Prometheus complex paths only. 4.8 flags uncertainties more readily — targets
// the confabulation-guard class.
export const OPUS_MODEL_ID = "claude-opus-4-8";

/**
 * Benchmark-only override seam (2026-09-15, Opus-tier A/B harness
 * `scripts/benchmark-opus-tier.ts`). Lets an OFFLINE harness process point
 * the Opus tier at a candidate model / thinking / effort shape and observe
 * every raw SDK result, WITHOUT any env knob or signature change on the
 * production planner/executor/reflector. Never set in the service: the
 * override is process-local state that only the harness calls; when unset
 * (always, in production) every branch below is the unchanged default.
 */
export interface OpusTierBenchmarkOverride {
  /** Model the Opus tier calls instead of OPUS_MODEL_ID. */
  opusModel?: string;
  /** SDK thinking config instead of `defaultThinkingFor(model)`. */
  thinking?: ThinkingConfig;
  /** Effort applied when the caller passed none (ahead of SONNET_EFFORT). */
  effort?: "low" | "medium" | "high" | "max";
  /** Surface an Opus failure instead of masking it with the Sonnet retry. */
  noFallback?: boolean;
  /**
   * Model used when the caller passed no `model` (the Sonnet/fast tier);
   * benchmark-only, never set in the service
   * (`scripts/benchmark-sonnet-tier.ts`).
   */
  defaultModel?: string;
  /** Observes every raw SDK result (text, usage, model, turns, duration). */
  tap?: (result: ClaudeSdkResult) => void;
}
let benchmarkOverride: OpusTierBenchmarkOverride | undefined;

/** 5.x Sonnet/Opus reject `disabled` thinking; every other model keeps it off. */
function defaultThinkingFor(model: string): ThinkingConfig {
  return /^claude-(sonnet|opus)-5/.test(model)
    ? { type: "adaptive" }
    : { type: "disabled" };
}
export function setOpusTierBenchmarkOverride(
  override: OpusTierBenchmarkOverride | undefined,
): void {
  benchmarkOverride = override;
}

/**
 * Opus→Sonnet fallback wrapper for Prometheus complex paths.
 *
 * Heavy/swarm tasks call planner/executor/reflector with Opus, but Opus access
 * is plan-gated and can return 403 when the auth token's plan doesn't cover
 * it. Without a fallback the entire heavy task fails. This wrapper retries
 * with Sonnet on any Opus failure (5xx, circuit OPEN, plan denial), trading
 * the Opus quality bump for availability.
 *
 * Generic over the call shape so both queryClaudeSdkAsInfer (returns
 * InferenceResponse) and queryClaudeSdkAsInferWithTools (returns custom
 * shape) can share the wrapper without type erasure.
 *
 * Round-2 audit W8: aborts skip the Sonnet retry. A user-cancelled task
 * should not silently consume a second SDK subprocess + initial token
 * submission on the retry. Detected via Error.name === "AbortError" or
 * the SDK's own "aborted" error message substring.
 */
export async function queryClaudeSdkComplexWithFallback<T>(
  call: (model: string) => Promise<T>,
): Promise<T> {
  try {
    return await call(benchmarkOverride?.opusModel ?? OPUS_MODEL_ID);
  } catch (err) {
    if (benchmarkOverride?.noFallback) throw err;
    // 2026-05-13 R3-3: this abort branch is defensive belt-and-suspenders.
    // `queryClaudeSdk` catches AbortError internally (see the `catch` around
    // the stream loop in `queryClaudeSdk`) and returns a degraded `ClaudeSdkResult` whose `text`
    // is the partial streamed content or an "Error: query aborted — …"
    // marker, so the typical production path never throws aborts up to here.
    // The guard exists for (a) integration tests that throw synthetic aborts
    // and (b) any future direct caller that bypasses the internal catch. Do
    // not simplify it out without first confirming abort handling in every
    // call shape.
    const errorName =
      err instanceof Error
        ? err.name
        : ((err as { name?: string })?.name ?? "");
    const errorMsg = errMsg(err);
    if (errorName === "AbortError" || /aborted/i.test(errorMsg)) {
      throw err;
    }
    console.warn(
      `[claude-sdk] Opus failed (${errorMsg}), retrying with Sonnet`,
    );
    return await call(SONNET_MODEL_ID);
  }
}

/**
 * Complexity-tiered variant of {@link queryClaudeSdkComplexWithFallback}.
 *
 * Prometheus (planner/executor/reflector) historically hardcoded the
 * Opus-first complex path for EVERY step of EVERY task — so a trivial coding
 * chat ("clamp a percentage") ran the same Opus loop as a deep architecture
 * task, at ~5× the cost. This lets the orchestrator pick the model by assessed
 * task complexity:
 *
 * - `useOpus === true`  → Opus-first with the Sonnet-on-error fallback (the old
 *   behavior, unchanged). The safe default — anything not *confidently* simple
 *   stays here, so nothing silently regresses.
 * - `useOpus === false` → Sonnet directly (no Opus attempt). Used only for
 *   tasks the orchestrator assessed as confidently simple.
 *
 * The fallback semantics differ deliberately: the Opus path degrades to Sonnet
 * on error, but the Sonnet path does NOT escalate to Opus — a simple task that
 * errors on Sonnet is a genuine failure for the reflect/replan loop to handle,
 * not a reason to silently pay Opus prices.
 */
export async function queryClaudeSdkTiered<T>(
  useOpus: boolean,
  call: (model: string) => Promise<T>,
): Promise<T> {
  if (useOpus) {
    return queryClaudeSdkComplexWithFallback(call);
  }
  return call(SONNET_MODEL_ID);
}

export interface ClaudeSdkResult {
  text: string;
  /** Bare tool names called during the run (mcp__jarvis__ prefix stripped). */
  toolCalls: string[];
  /** Same calls as `toolCalls` but with the SDK's `input` payload preserved.
   * Optional / additive — old consumers still read `toolCalls`. Added 2026-05-26
   * so the Prometheus selfAssess judge can verify criteria that reference tool
   * arguments (e.g. "memory_store called with bank='operational'"); previously
   * the synthesized assistant turn shipped `arguments: "{}"` for every call. */
  toolCallsWithArgs?: Array<{ name: string; input: unknown }>;
  /** Selection probe only: 1-based model round of each `toolCalls` entry. */
  toolCallRounds?: number[];
  numTurns: number;
  /**
   * Token usage from the SDK's terminal `result` message.
   *
   * `promptTokens` is the SUM of `input_tokens` + `cache_creation_input_tokens`
   * + `cache_read_input_tokens` (per Anthropic Messages API spec: "Total input
   * tokens in a request is the summation of" those three). Recording only the
   * raw `input_tokens` field under-counts by the cache-hit portion — which is
   * 90%+ of the prompt when SDK prompt caching is active.
   *
   * `cacheReadTokens` and `cacheCreationTokens` are surfaced separately so
   * cache hit ratio can be derived: cacheReadTokens / promptTokens.
   */
  usage: {
    promptTokens: number;
    completionTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
  /** Actual model ID reported by the SDK (e.g. the fast-tier model's). */
  model: string;
  costUsd: number;
  /**
   * True iff `costUsd` came from an SDK terminal `result` message (success
   * or error subtype). False on the abort/timeout catch path where no
   * result message fires and `costUsd` stays at its initial 0 — the dispatcher
   * must NOT treat that 0 as authoritative (it would override calculateCost()
   * via the costUsdOverride spread, writing a phantom-$0 row to cost_ledger).
   *
   * A legitimate $0 under Max-plan auth still has costAuthoritative=true.
   * Surfaced 2026-05-23 (5 phantom-$0 rows over 14d on fast Sonnet).
   */
  costAuthoritative: boolean;
  durationMs: number;
  /**
   * Typed class of an `[error_api_response — …]` terminal (the CLI's
   * `SDKAssistantMessageError`: `overloaded`, `authentication_failed`, …;
   * "unknown" when the CLI sent none). Unset on every other result. Read by
   * the fast-runner's SDK last line (2026-10-23).
   */
  errorClass?: string;
  /** True when this adapter, not the model, wrote the closing status line. */
  syntheticStatus?: true;
}

/** Vision input: base64 image payload already split from the data URL. */
export interface ClaudeSdkImage {
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  data: string;
}

/**
 * Build a single-message streaming input for the SDK's `query({ prompt })`.
 * The message content is a mixed text+image block array in Anthropic format.
 * Yielded as an async iterable because the SDK treats non-string prompts as
 * a stream of user messages — one yield is enough for a one-shot query.
 */
async function* buildVisionPromptStream(
  text: string,
  images: ClaudeSdkImage[],
): AsyncIterable<SDKUserMessage> {
  yield {
    type: "user",
    parent_tool_use_id: null,
    message: {
      role: "user",
      content: [
        { type: "text", text },
        ...images.map((img) => ({
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: img.mediaType,
            data: img.data,
          },
        })),
      ],
    },
  };
}

/**
 * Wrap a hook so the text it hands the model (`reason`, `systemMessage`) is
 * scrubbed of stored credential values (ruling 3c, audit round 4).
 */
export function scrubHookOutput(hook: HookCallback): HookCallback {
  return async (...args) => {
    const out = await hook(...args);
    if (!out || typeof out !== "object") return out;
    const o = out as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...o };
    for (const k of ["reason", "systemMessage", "stopReason"]) {
      if (typeof o[k] === "string") copy[k] = scrubOutboundText(o[k] as string);
    }
    return copy as typeof out;
  };
}

/** The options of one queryClaudeSdk call. */
interface ClaudeSdkQueryOptions {
  prompt: string;
  systemPrompt: string;
  toolNames: string[];
  maxTurns?: number;
  /** `/loop`: no wall-clock timer (the caller lifts the turn cap). */
  unlimited?: boolean;
  model?: string;
  /**
   * Reasoning effort, mapped to SDK Options.effort; when unset, the options
   * builder in queryClaudeSdk applies its fallbacks. Set today by the two
   * shims, queryClaudeSdkAsInfer and queryClaudeSdkAsInferWithTools; the
   * fast-runner's tier-derived effort is deliberately not passed on this
   * path (a ruled choice, revisited at model upgrades). Do NOT pass on Haiku
   * legs — Haiku 4.5 has no effort support (the SDK silently downgrades,
   * but the fallback leg should carry the minimal request).
   */
  effort?: "low" | "medium" | "high" | "max";
  /**
   * API-side task budget in tokens (V8.5 Phase 3.4, beta
   * task-budgets-2026-03-13). When set, the model sees its remaining token
   * budget and paces tool use / wraps up gracefully instead of hitting a
   * hard maxTurns or timeout cutoff — targets the §13 cold-start/token-
   * blowout class. Callers gate this behind TASK_BUDGET_PACING_ENABLED;
   * this function just forwards it.
   */
  taskBudgetTokens?: number;
  abortSignal?: AbortSignal;
  /**
   * When true and the caller's `abortSignal` fired, a non-success outcome is
   * NOT recorded on the circuit breaker: the caller cut the call short on its
   * own budget, which says nothing about provider health (V9 W1 grader). The
   * signal may also fire because the run was stopped or reached its time
   * limit. A HALF_OPEN probe the call held is released unjudged (next caller
   * probes). A call cut before its first reply after two minutes of waiting
   * is recorded as a failure all the same.
   */
  skipBreakerOnCallerAbort?: boolean;
  /** Optional vision payloads. When present, the SDK receives a streaming
   *  user message whose content is [text, image, image, ...] so the model
   *  actually sees the pixels. Without this, callers that stuff images into
   *  `prompt` will silently lose them — the SDK takes only a string there. */
  images?: ClaudeSdkImage[];
  /**
   * Inline SDK tools registered alongside `toolNames`-resolved registry
   * tools. Each must already be wrapped via `sdkTool(...)`. Their names are
   * auto-added to `allowedTools` (no need to spell them in `toolNames`).
   * Use case: one-shot forced-structured-output tools that should NOT
   * pollute the global toolRegistry — e.g. `submit_verdict` in the S2
   * critic (2026-05-27 `fail_returned_anyway` fix).
   */
  extraTools?: InlineSdkTool[];
  /**
   * Selection probe (eval tool_selection, set only by
   * `queryClaudeSdkAsInfer`): `extraTools` are no-op stubs, so a run that
   * exhausts `maxTurns` with tool calls is the probe completing, not a wedge.
   */
  selectionProbe?: boolean;
  /**
   * Cost-ledger seam metering (V8.5 Phase 3.3). Every call records its own
   * cost_ledger row just before returning UNLESS this is `false` (the
   * caller's spend is already recorded elsewhere — dispatcher aggregate,
   * recordReflectionCost, skills writeCostLedger, self-healing).
   * `undefined` records as `agent_type='sdk:unattributed'` — the default
   * fails toward metered so a forgetful future caller over-counts visibly
   * instead of leaking silently. See CostLedgerAttribution in adapter.ts.
   */
  costLedger?: CostLedgerAttribution | false;
  /**
   * Task-trace correlation (V8.5 Phase 6). When set, every assistant turn
   * emits `turn.completed` (turn tokens + wall-clock latency) and every
   * tool_use block emits `tool.called` (round + bare tool name +
   * `attrs.arg_keys` = the input's key names, never values) to
   * task_trace_events. Unset (all non-task callers: chat fast-path,
   * briefing, critics) = no turn, run or `tool.called` rows from this path;
   * `tool.completed` rows depend on the task context, not on this option.
   * Emits are best-effort by contract — a trace failure never fails the query.
   */
  trace?: { taskId: string; runId?: string };
  /**
   * false = `trace` emits rows only and the V8.4 Stop hook stays unarmed.
   * Prometheus goal legs (queryClaudeSdkAsInferWithTools) pass false: the
   * hook judges the WHOLE task ledger, so a goal leg would be blocked by a
   * sibling goal's plan gate, and plan gates never block by contract
   * (orchestrator.ts). Queue 3p readout 2026-10-23.
   */
  gatesStopHook?: false;
  /**
   * true = every tool of `toolNames` that this run is offered is in the
   * prompt from turn 1 even with tool search on (the server-level load flag
   * stays true), so the model
   * calls a deferred tool of the list without searching for it first.
   * Unset or false = the flags follow tool search as usual.
   */
  loadToolsUpFront?: boolean;
}

export async function queryClaudeSdk(
  opts: ClaudeSdkQueryOptions,
): Promise<ClaudeSdkResult> {
  const maxBudgetUsd = sdkBudgetCap();
  const {
    effectiveModel,
    envSonnetEffort,
    breakerKey,
    breaker,
    probe,
  } = admitSdkBreaker(opts);
  // A throw between here and the outcome record below is a local fault, not
  // a provider failure: hand back a HALF_OPEN probe (no-op otherwise), or the
  // breaker stays HALF_OPEN with nothing in flight and refuses every caller.
  const releaseProbeOnThrow = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      breaker.releaseProbe(probe);
      throw err;
    }
  };

  const extraTools = opts.extraTools ?? [];
  const mcpServer = releaseProbeOnThrow(() =>
    buildMcpServer(opts.toolNames, extraTools, {
      loadToolsUpFront: opts.loadToolsUpFront,
    }),
  );

  const allowedTools = sdkAllowedTools(opts, extraTools);

  const { safePromptText, safeSystemPromptText } = scrubSdkPromptPair(
    opts,
    breaker,
    probe,
  );

  const { abortController, onCallerAbort } = linkSdkCallerAbort(opts);

  // Hard timeout: kill the subprocess if it hangs. SDK has no built-in timeout
  // for the full query — maxTurns only caps turns, not wall-clock time.
  // 15 minutes covers multi-document synthesis tasks (read 5+ files → summarize
  // → write to Google Doc). Was 10 min but real integration tasks hit that
  // ceiling when iterating through large research corpora.
  const SDK_TIMEOUT_MS = 15 * 60_000;
  let timedOut = false;
  // `/loop` (unlimited): no wall-clock timer — the operator's hard stop is the
  // only kill switch. `clearTimeout(undefined)` below is a no-op.
  const timeoutTimer = opts.unlimited
    ? undefined
    : setTimeout(() => {
        // Queue 3r: an abort that already happened is never a timeout.
        if (abortController.signal.aborted) return;
        console.warn(
          `[claude-sdk] Query timed out after ${SDK_TIMEOUT_MS / 1000}s — aborting`,
        );
        timedOut = true;
        abortController.abort();
      }, SDK_TIMEOUT_MS);

  logSdkCacheDiag(opts, safeSystemPromptText, effectiveModel);

  const { gatesStopHook, helperPath } = sdkStopHookAndHelperPath(
    opts,
    releaseProbeOnThrow,
  );

  const options: SdkOptions = {
    model: effectiveModel,
    systemPrompt: safeSystemPromptText,
    mcpServers: { jarvis: mcpServer },
    allowedTools,
    // Disable all Claude Code built-in tools — EXCEPT the ToolSearchTool
    // when tool search is armed (the mode decision requires it present).
    tools: toolSearchEnabled() ? ["ToolSearch"] : [],
    // dontAsk + allowedTools: auto-approve listed tools, deny unlisted.
    // bypassPermissions crashes with MCP servers (exit code 1).
    permissionMode: "dontAsk",
    ...sdkIsolationOptions(),
    maxTurns: opts.maxTurns ?? 20,
    // Effort sent: the caller's opts.effort, else the benchmark override's,
    // else SONNET_EFFORT when the effective model is SONNET_MODEL_ID; with
    // none of them the field is omitted and the SDK's own default applies.
    // Its effect on the cached prompt is not established here.
    ...((opts.effort ?? benchmarkOverride?.effort ?? envSonnetEffort) && {
      effort: opts.effort ?? benchmarkOverride?.effort ?? envSonnetEffort,
    }),
    // Task-budget pacing (V8.5 Phase 3.4): only forwarded when a caller
    // passed a value; queryClaudeSdkAsInferWithTools sets it only when
    // TASK_BUDGET_PACING_ENABLED is "true".
    ...(opts.taskBudgetTokens && {
      taskBudget: { total: opts.taskBudgetTokens },
    }),
    // Enforcement tooth 2 (V8.5 Phase 3.3): the SDK hard-stops the run when
    // its cost reaches the remaining window headroom (error_max_budget_usd).
    // Undefined while enforcement is dormant — no request-shape change.
    ...(maxBudgetUsd !== undefined && { maxBudgetUsd }),
    abortController,
    ...(gatesStopHook && {
      hooks: {
        Stop: [{ hooks: [gatesStopHook], timeout: STOP_HOOK_SDK_TIMEOUT_S }],
      },
    }),
    persistSession: false, // Ephemeral — Jarvis manages its own sessions
    cwd: process.cwd(),
    ...(helperPath !== undefined && {
      pathToClaudeCodeExecutable: helperPath,
    }),
    thinking: benchmarkOverride?.thinking ?? defaultThinkingFor(effectiveModel),
    env: sdkChildEnv(),
  };

  let resultText = "";
  /**
   * Tri-state tracking for circuit-breaker classification.
   * 'success' = SDK returned a usable result (including partial-with-content).
   * 'failure' = SDK failed with zero content produced (timeout, dead provider,
   *             auth error, empty error subtype).
   * null = not yet decided; set to 'failure' at end if no success signal fired.
   */
  let providerOutcome: "success" | "failure" | null = null;
  /** Accumulated text from streaming assistant messages. Used as fallback
   *  when the query aborts (timeout/signal) before a `type: "result"` success
   *  arrives — prevents data loss on long multi-tool runs. */
  let streamingText = "";
  const toolCallNames: string[] = [];
  // Parallel array to toolCallNames with the SDK's `input` payload preserved.
  // Populated alongside the name push so indices line up. Surfaced via
  // `toolCallsWithArgs` for downstream consumers (Prometheus selfAssess).
  const toolCallsWithArgs: Array<{ name: string; input: unknown }> = [];
  // Selection probe only: 1-based model round of each toolCallNames entry.
  // A round is one API message (the SDK may split one message's blocks
  // across several `assistant` events sharing a message id).
  const toolCallRounds: number[] = [];
  let probeRound = 0;
  let probeMsgId: string | undefined;
  const metrics: SdkRunMetrics = {
    numTurns: 0,
    usage: {
      promptTokens: 0,
      completionTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    },
    costUsd: 0,
    // True once a terminal `result` message (success or error subtype) fires.
    // The stream loop's `catch` (abort/timeout) leaves this false so the
    // adapter knows costUsd=0 there is a "no-data" sentinel, not Max-plan $0.
    costAuthoritative: false,
    durationMs: 0,
    // SDK `duration_api_ms`: time spent in model API calls only (no tool
    // execution). Feeds the providerMetrics latency sample when a terminal
    // result fired.
    apiDurationMs: 0,
    actualModel: effectiveModel,
    // The dominant model's ModelUsage from the terminal result (SDK ≥0.3.285
    // carries costBasis/thinkingTokens there). Surfaced on the Completed log
    // line + cost_ledger.cost_basis only when the SDK reported them — never
    // defaulted (absent ≠ "unknown").
    dominantUsage: undefined,
  };
  let assistantTurns = 0;
  /** Structural refusal signal (assistant stop_reason — see comment below). */
  let sawRefusal = false;
  let refusalCategory: string | null = null;
  /** Catch-path crash with zero content — outranks the refusal override. */
  let crashedWithoutContent = false;
  /** Typed error class the CLI stamps on its synthetic error assistant
   *  message (`authentication_failed`, `overloaded`, …). */
  let assistantErrorClass: string | null = null;
  /** Stamped on the result when the run ended on an API error (is_error). */
  let errorClass: string | undefined;

  const sdkPrompt = sdkPromptInput(opts, safePromptText);

  // Wall-clock fallback for providerMetrics latency. The SDK-reported
  // `durationMs` is authoritative on terminal-result paths but stays 0 on the
  // abort/timeout catch path (no `result` message fires) — mirror the infer
  // shim's `durationMs || Date.now() - start` pattern so a timed-out call still
  // records its real elapsed time instead of a phantom 0ms latency sample.
  const queryStart = Date.now();
  // Phase 6: wall-clock anchor for per-turn latency. Assistant messages have
  // no SDK-side duration; the delta between consecutive assistant messages
  // (first one: since queryStart) is the turn's observable latency.
  let lastTurnEndedAt = queryStart;
  // Abort-path latency sample only: when the stream last handed back a model
  // turn (`assistant`) or tool results (`user`), i.e. since when the run has
  // been waiting on the model. Separate from lastTurnEndedAt, which must not
  // move on tool results (Phase 6 per-turn latency).
  let lastTurnOrToolResultAt = queryStart;
  const q = releaseProbeOnThrow(() => query({ prompt: sdkPrompt, options }));
  const runCtx = currentExecutionContext();
  const releaseLiveQuery = runCtx
    ? registerLiveQuery(runCtx, abortController)
    : () => {};
  // Queue 3r residual: where the accumulator stood when the gate opened the
  // run's card — the turn-ended path delivers only the text after it.
  let pendingMark: number | null = null;
  const releasePendingSet = runCtx
    ? registerPendingSetListener(runCtx, () => {
        pendingMark = streamingText.length;
      })
    : () => {};
  const turnEndedByGate = (): boolean =>
    abortController.signal.reason === PENDING_TURN_ENDED_ABORT_REASON;

  try {
    for await (const message of q) {
      if (message.type === "assistant" || message.type === "user") {
        lastTurnOrToolResultAt = Date.now();
      }
      if (message.type === "assistant") {
        assistantTurns++;
        // SDK 0.3.162: safety refusals surface structurally as
        // stop_reason "refusal" (+ stop_details.category) instead of only as
        // error text. Track it so a refused query produces a deterministic
        // explanation below rather than empty text or a breaker failure —
        // never-silent-reply floor at the SDK seam.
        const stopMeta = message.message as {
          stop_reason?: string;
          stop_details?: { category?: string | null };
        };
        if (stopMeta?.stop_reason === "refusal") {
          sawRefusal = true;
          refusalCategory = stopMeta.stop_details?.category ?? null;
        }
        // Per turn, not latched: a recovered early error must not label the
        // terminal one (qa W3).
        assistantErrorClass = message.error ?? null;
        const turnUsage = addSdkTurnUsage(message, metrics.usage);
        // Capture streaming assistant text and tool names. MCP tools arrive
        // with the `mcp__jarvis__` prefix — strip so downstream code sees
        // bare names that match the registry.
        const toolCountBeforeTurn = toolCallNames.length;
        if (opts.selectionProbe) {
          const id = (message.message as { id?: string } | undefined)?.id;
          if (!id || id !== probeMsgId) probeRound++;
          probeMsgId = id;
        }
        if (message.message?.content) {
          for (const block of message.message.content) {
            if (typeof block !== "object" || !("type" in block)) continue;
            if (
              block.type === "text" &&
              "text" in block &&
              typeof block.text === "string"
            ) {
              if (streamingText && !streamingText.endsWith("\n")) {
                streamingText += "\n\n";
              }
              streamingText += block.text;
            } else if (
              block.type === "tool_use" &&
              "name" in block &&
              typeof block.name === "string"
            ) {
              const bareName = block.name.replace(/^mcp__jarvis__/, "");
              toolCallNames.push(bareName);
              // SDK tool_use blocks carry `input` as the args object. Capture
              // it so downstream consumers (selfAssess) can verify criteria
              // referencing call args, not just call names.
              const input = "input" in block ? block.input : undefined;
              toolCallsWithArgs.push({ name: bareName, input });
              if (opts.selectionProbe) toolCallRounds.push(probeRound);
            }
          }
        }
        emitSdkTurnTrace(
          opts,
          lastTurnEndedAt,
          toolCountBeforeTurn,
          toolCallNames,
          toolCallsWithArgs,
          assistantTurns,
          turnUsage,
        );
        lastTurnEndedAt = Date.now();

        // Progress log every 3 assistant turns so long-running queries are
        // observable (previously silent 10-min runs were impossible to diagnose).
        if (assistantTurns % 3 === 0) {
          console.log(
            `[claude-sdk] progress: ${assistantTurns} turns, ${toolCallNames.length} tool calls, ${streamingText.length} chars`,
          );
        }
      } else if (
        message.type === "system" &&
        (message as { subtype?: string }).subtype === "model_refusal_fallback"
      ) {
        // SDK-side one-shot retry of a refused turn on a fallback model —
        // log it so a quality dip on a task is attributable to the swap.
        console.log(
          `[claude-sdk] model_refusal_fallback: refused turn retried on fallback model`,
        );
        metrics.refusalNotice ??= "fallback";
      } else if (
        message.type === "system" &&
        message.subtype === "model_refusal_no_fallback"
      ) {
        metrics.refusalNotice = "no_fallback";
      } else if (message.type === "result") {
        if (message.subtype === "success") {
          providerOutcome = "success";
          const success = message as SDKResultSuccess;
          warnIfDeferredToolUnresolved(success);
          // success.result captures only the FINAL assistant turn's text.
          // A substantive final turn is the answer: earlier-turn narration
          // must not be glued onto it. Only a thin closer (d80e29c: poem in
          // turn 1, tool-only turns, "STATUS: DONE") falls back to the
          // accumulated streamingText so earlier body text is not dropped.
          // v7.7.2 audit nit: coerce `success.result ?? ""` so `resultText`
          // never transiently holds `undefined` (the declared type is
          // `string`).
          const resolvedResult = success.result ?? "";
          resultText =
            finalTurnBodyLength(resolvedResult) >= THIN_CLOSER_CHARS ||
            resolvedResult.length >= streamingText.length
              ? resolvedResult
              : streamingText;
          sdkSuccessMetrics(success, metrics);
          ({ errorClass, resultText, providerOutcome } = sdkSuccessApiError(
            success,
            resolvedResult,
            assistantErrorClass,
            streamingText,
            {
              errorClass,
              resultText,
              providerOutcome,
            },
            metrics,
          ));
        } else {
          // SDK reported a non-success terminal result (error_max_turns,
          // error_max_budget_usd, error_max_structured_output_retries,
          // error_during_execution). The accumulated streamingText often
          // contains real work — preserve it and emit an explicit STATUS
          // line so the fast-runner parser classifies deterministically
          // instead of defaulting to DONE on a raw error string.
          const error = message as SDKResultError;
          // 3.2 tripwire on the error branch too (audit W3): a maxTurns-1
          // run that dies ON the unresolved deferral ends as an error
          // subtype — exactly the low-turn blind spot.
          warnIfDeferredToolUnresolved(error);
          const errorMsgs = error.errors?.join("; ") ?? "unknown";
          const marker = `[${error.subtype} — ${errorMsgs}]`;
          sdkErrorMetrics(error, assistantTurns, metrics);
          ({ providerOutcome, resultText } = sdkErrorOutcome(
            error,
            marker,
            opts,
            streamingText,
            toolCallNames,
            {
              providerOutcome,
              resultText,
            },
            metrics,
          ));
        }
      }
    }
  } catch (err) {
    ({ providerOutcome, crashedWithoutContent, resultText } =
      applySdkStreamCrash(
        err,
        turnEndedByGate,
        streamingText,
        {
          providerOutcome,
          crashedWithoutContent,
          resultText,
        },
      ));
  }

  clearTimeout(timeoutTimer);
  opts.abortSignal?.removeEventListener("abort", onCallerAbort);
  releaseLiveQuery();
  releasePendingSet();

  ({ providerOutcome, resultText } = applySdkGateTurnEnd(
    turnEndedByGate,
    streamingText,
    pendingMark,
    {
      providerOutcome,
      resultText,
    },
  ));

  // Timeout with zero content is always a failure signal regardless of
  // what the for-await loop classified it as — the provider couldn't
  // answer within 15 minutes. Not after the gate's turn end: the timer can
  // still fire between that abort and the unwind (queue 3r residual).
  if (timedOut && !streamingText && !turnEndedByGate()) {
    providerOutcome = "failure";
  }

  ({ providerOutcome, errorClass, resultText } = applySdkRefusalOverride(
    {
      sawRefusal,
      timedOut,
      crashedWithoutContent,
    },
    streamingText,
    refusalCategory,
    {
      providerOutcome,
      errorClass,
      resultText,
    },
    metrics,
  ));

  recordSdkBreakerOutcome(providerOutcome, opts, breaker, probe, {
    assistantTurns,
    queryStart,
  });

  recordSdkProviderMetrics({
    numTurns: metrics.numTurns,
    assistantTurns,
    breakerKey,
    costAuthoritative: metrics.costAuthoritative,
    apiDurationMs: metrics.apiDurationMs,
    durationMs: metrics.durationMs,
    queryStart,
    lastTurnOrToolResultAt,
    providerOutcome,
    usage: metrics.usage,
    actualModel: metrics.actualModel,
  });

  settleZeroContent(metrics, opts, turnEndedByGate, streamingText, {
    sawRefusal,
    timedOut,
    crashedWithoutContent,
    noResult: providerOutcome === null,
  });
  emitSdkRunTrace(opts, metrics, assistantTurns);

  // If the loop ended without a "result" success message but streaming text
  // exists (e.g. abort signaled externally), fall back to streamed text.
  // Not after the gate's turn end: an empty closing turn stays empty.
  if (!resultText && streamingText && !turnEndedByGate()) {
    resultText = streamingText;
  }

  // If we timed out, annotate the partial response so the LLM/user know
  // delivery was interrupted.
  if (timedOut && resultText && !resultText.startsWith("[timeout]")) {
    metrics.syntheticStatus = true;
    resultText = `[timeout after ${SDK_TIMEOUT_MS / 1000}s — partial response below]\n\n${resultText}\n\nSTATUS: DONE_WITH_CONCERNS — query hit the ${SDK_TIMEOUT_MS / 1000}s hard timeout, response is incomplete`;
  }

  logSdkCompleted({
    usage: metrics.usage,
    numTurns: metrics.numTurns,
    assistantTurns,
    toolCallNames,
    costUsd: metrics.costUsd,
    durationMs: metrics.durationMs,
    dominantUsage: metrics.dominantUsage,
    stopKind: metrics.stopKind,
    timedOut,
    turnEndedByGate,
  });

  recordSdkSeamCost(opts, {
    costAuthoritative: metrics.costAuthoritative,
    usage: metrics.usage,
    actualModel: metrics.actualModel,
    costUsd: metrics.costUsd,
    dominantUsage: metrics.dominantUsage,
  });

  const result: ClaudeSdkResult = {
    text: resultText,
    toolCalls: toolCallNames,
    toolCallsWithArgs,
    ...(opts.selectionProbe && { toolCallRounds }),
    numTurns: metrics.numTurns || assistantTurns,
    usage: metrics.usage,
    model: metrics.actualModel,
    costUsd: metrics.costUsd,
    costAuthoritative: metrics.costAuthoritative,
    durationMs: metrics.durationMs,
    ...(errorClass !== undefined && { errorClass }),
    ...(metrics.syntheticStatus && { syntheticStatus: true }),
  };
  benchmarkOverride?.tap?.(result);
  return result;
}

/** The armed budget gate: throws with no headroom left, else the SDK spend cap (undefined while dormant). */
function sdkBudgetCap() {
  // Budget enforcement gate (V8.5 Phase 3.3) — dormant unless the operator
  // arms BOTH existing flags (BUDGET_ENABLED + BUDGET_ENFORCE, default off).
  // Runs BEFORE the circuit-breaker check so a budget refusal never touches
  // breaker state (it is not a provider failure). Two teeth:
  //   1. remaining ≤ 0 → refuse pre-call (zero spend, BudgetExhaustedError).
  //   2. remaining > 0 → forward as SDK maxBudgetUsd so an in-flight agentic
  //      loop hard-stops at the cap (error_max_budget_usd terminal) instead
  //      of finishing an arbitrarily expensive run. This is the "breach cuts
  //      the loop" tooth — the SDK carries it natively.
  // The ledger read fails OPEN (warn + proceed unguarded): a broken budget
  // query must degrade to the pre-3.3 soft-cap posture, not silence every
  // reply channel including "help, my server is down" chat.
  let maxBudgetUsd: number | undefined;
  {
    // getConfig() THROWS on missing required env (MC_API_KEY etc.) —
    // standalone scripts/harnesses run queryClaudeSdk without the service
    // env and must not crash on an enforcement gate that is dormant for
    // them anyway. Config-unavailable = enforcement skipped (same fail-open
    // posture as the ledger-read guard below).
    let cfg: { budgetEnabled: boolean; budgetEnforce: boolean } | undefined;
    try {
      cfg = getConfig();
    } catch {
      cfg = undefined;
    }
    if (cfg?.budgetEnabled && cfg.budgetEnforce) {
      let remaining: number | undefined;
      try {
        remaining = getRemainingBudgetUsd();
      } catch (err) {
        console.warn(
          `[claude-sdk] budget enforcement check failed — failing OPEN (unguarded call): ${errMsg(err)}`,
        );
      }
      if (remaining !== undefined) {
        if (remaining <= 0) {
          throw new BudgetExhaustedError(
            `budget_exhausted: all spending-window headroom consumed (remaining $${remaining.toFixed(4)}) — call refused before spawn`,
          );
        }
        maxBudgetUsd = remaining;
      }
    }
  }
  return maxBudgetUsd;
}

/** The call's effective model and Sonnet effort, and its admission on the model family's breaker (throws when OPEN). */
function admitSdkBreaker(opts: ClaudeSdkQueryOptions): {
  effectiveModel: string;
  envSonnetEffort: "low" | "medium" | "high" | "max" | undefined;
  breakerKey: string;
  breaker: ReturnType<typeof circuitRegistry.get>;
  probe: number;
} {
  // Dim-4 R2 fix: claude-sdk path was unguarded since the 2026-04-22 Sonnet
  // primary flip. The shared circuitRegistry (src/lib/circuit-breaker.ts) only protected
  // the openai path, so N consecutive Sonnet 500s each burned the full
  // SDK_TIMEOUT_MS before failing over.
  //
  // 2026-05-10 cutover audit C2: with Sonnet→Haiku and Opus→Sonnet fallback
  // chains active, a SHARED breaker key would collapse those fallbacks —
  // when Sonnet trips OPEN the immediate Haiku/Opus retry would be rejected
  // on the same OPEN breaker, defeating the point of the fallback in the
  // exact outage window it was designed for. Bucket per model so each model
  // family has independent failure-tracking. Default ('claude-sdk') stays
  // for callers that don't pass a model — preserves the historical breaker
  // identity that the Dim-4 R2 fix introduced.
  //
  // Round-2 audit W9: prefix-match by model FAMILY rather than exact-equality
  // against the constant. Model IDs version (HAIKU_MODEL_ID has bumped from
  // claude-haiku-3-5-* to claude-haiku-4-5-20251001) and exact-equality would
  // silently collapse a future-bumped Haiku ID to the default 'claude-sdk'
  // bucket — the precise drift this audit was added to prevent.
  // Effective model: the caller's, else the benchmark default (Sonnet-tier
  // A/B harness only; unset in the service), else SONNET_MODEL_ID. Feeds the
  // breaker key, cache_diag, options.model and the actualModel default so a
  // benchmark arm is attributed to the model it actually requested.
  const effectiveModel =
    opts.model ?? benchmarkOverride?.defaultModel ?? SONNET_MODEL_ID;
  const sonnetEffort = process.env.SONNET_EFFORT;
  const envSonnetEffort =
    effectiveModel === SONNET_MODEL_ID &&
    (sonnetEffort === "low" ||
      sonnetEffort === "medium" ||
      sonnetEffort === "high" ||
      sonnetEffort === "max")
      ? sonnetEffort
      : undefined;
  let breakerKey = "claude-sdk";
  if (effectiveModel.startsWith("claude-haiku-"))
    breakerKey = "claude-sdk-haiku";
  else if (effectiveModel.startsWith("claude-opus-"))
    breakerKey = "claude-sdk-opus";
  const breaker = circuitRegistry.get(breakerKey);
  const probe = breaker.admit();
  if (probe === null) {
    throw new Error(
      `[${breakerKey}] Circuit breaker OPEN — refusing call until cooldown elapses`,
    );
  }
  return { effectiveModel, envSonnetEffort, breakerKey, breaker, probe };
}

/** The SDK names of the call's registry and inline tools, plus ToolSearch when armed. */
function sdkAllowedTools(
  opts: ClaudeSdkQueryOptions,
  extraTools: InlineSdkTool[],
) {
  const allowedTools = [
    ...opts.toolNames.map((n) => `mcp__jarvis__${n}`),
    ...extraTools.map((t) => `mcp__jarvis__${t.name}`),
    // V8.5 Phase 3.2: the CLI refuses tool-search mode unless the built-in
    // ToolSearchTool is available AND allowed ("mcp_search_unavailable" in
    // tengu_tool_search_mode_decision) — the SDK options' `tools: []` removes
    // every built-in, so it must be re-admitted explicitly when armed.
    ...(toolSearchEnabled() ? ["ToolSearch"] : []),
  ];
  return allowedTools;
}

/** The prompt pair scrubbed and surrogate-repaired; on a throw the breaker probe is handed back first. */
function scrubSdkPromptPair(
  opts: ClaudeSdkQueryOptions,
  breaker: ReturnType<typeof circuitRegistry.get>,
  probe: number,
) {
  // Sanitize lone UTF-16 surrogates before sending to the API. The Claude
  // server rejects JSON containing unpaired surrogates with a 400 error
  // ("no low surrogate in string"). This catches any upstream slice/substring
  // truncation that cut a non-BMP char (emoji, etc.) mid-pair. One-pass, zero
  // copy for clean strings — only allocates when repair is needed.
  //
  // Outbound secret scrub (ruling 3c, audit round 4): EVERY SDK call —
  // queryClaudeSdkAsInfer / AsInferWithTools (infer, inferWithTools), the
  // tiered and Opus→Sonnet fallback wrappers, and every direct caller — sends
  // its text only through this prompt + systemPrompt pair, so stored
  // credential values are replaced by their placeholders here. Sessions are
  // never resumed (persistSession: false), so no history reaches the model
  // except what passes this point; in-turn tool results pass wrapTool's scrub.
  // Throws (fail closed) only with no current index. Runs BEFORE the abort
  // listener and the 15-minute timer are armed (audit round 5), so a throw
  // leaves no timer or listener behind and nothing reaches the SDK.
  let safePromptText: string;
  let safeSystemPromptText: string;
  try {
    safePromptText = sanitizeSurrogates(scrubOutboundText(opts.prompt));
    safeSystemPromptText = sanitizeSurrogates(
      scrubOutboundText(opts.systemPrompt),
    );
  } catch (err) {
    breaker.releaseProbe(probe);
    // Not sent — a decision point on the run's timeline (combined audit SF2).
    if (err instanceof SecretScrubUnavailableError) {
      traceScrubUnavailable("claude_sdk");
    }
    throw err;
  }
  return { safePromptText, safeSystemPromptText };
}

/** The query's own abort controller, aborted with (or already by) the caller's signal. */
function linkSdkCallerAbort(opts: ClaudeSdkQueryOptions) {
  const abortController = new AbortController();
  // Removed when queryClaudeSdk cleans up, so a long-lived caller signal does
  // not keep one listener per finished query.
  const onCallerAbort = () => abortController.abort();
  if (opts.abortSignal) {
    // A signal aborted BEFORE this point never fires the listener; for an
    // `unlimited` query there is no timer to catch that race (qa-audit W6).
    if (opts.abortSignal.aborted) abortController.abort();
    else
      opts.abortSignal.addEventListener("abort", onCallerAbort, {
        once: true,
      });
  }
  return { abortController, onCallerAbort };
}

/** Logs the prompt and tool-list hashes of the call when DEBUG_CACHE_DIAG is on. */
function logSdkCacheDiag(
  opts: ClaudeSdkQueryOptions,
  safeSystemPromptText: string,
  effectiveModel: string,
): void {
  // cache_diag (2026-05-22): diagnostic for grouping consecutive query() calls
  // by scope to attribute cache misses (same/different promptHash × toolsHash —
  // see git history for the decision table). The investigation concluded with
  // the 2026-06 Sonnet-5 revert; hashing ~34K chars twice per message is pure
  // overhead now, so it's opt-in behind DEBUG_CACHE_DIAG for future regressions.
  if (process.env.DEBUG_CACHE_DIAG === "true") {
    const promptHash = createHash("sha256")
      .update(safeSystemPromptText)
      .digest("hex")
      .slice(0, 12);
    const toolsHash = createHash("sha256")
      .update([...opts.toolNames].sort().join(","))
      .digest("hex")
      .slice(0, 8);
    console.log(
      `[claude-sdk] cache_diag systemPromptHash=${promptHash} toolsHash=${toolsHash} toolsN=${opts.toolNames.length} chars=${safeSystemPromptText.length} model=${effectiveModel}`,
    );
  }
}

/** The run's V8.4 Stop hook (scrubbed; null when dormant) and the SDK helper path. */
function sdkStopHookAndHelperPath(
  opts: ClaudeSdkQueryOptions,
  releaseProbeOnThrow: <T>(fn: () => T) => T,
) {
  // V8.4 ledger wall: an in-process Stop hook that blocks ending the turn
  // while a runnable acceptance gate is FAILED. Null when dormant
  // (TASK_GATES_STOP_HOOK unset / mode off / task has no ledger / no task id)
  // so queryClaudeSdk's SDK options object is byte-for-byte today's shape.
  const rawGatesStopHook =
    opts.trace?.taskId && opts.gatesStopHook !== false
      ? releaseProbeOnThrow(() => makeGatesStopHook(opts.trace!.taskId))
      : null;
  // The block reason quotes gate evidence (command output) back to the model.
  const gatesStopHook = rawGatesStopHook
    ? scrubHookOutput(rawGatesStopHook)
    : null;
  // Without this option the SDK looks up its helper on each query, taking a
  // synchronous diagnostic report on linux that blocks the event loop.
  // Undefined (not linux, or none or both candidates found): the key is left out.
  const helperPath = sdkHelperPath();
  return { gatesStopHook, helperPath };
}

/** The SDK prompt: a streaming user message with image blocks when images came, else the plain text. */
function sdkPromptInput(
  opts: ClaudeSdkQueryOptions,
  safePromptText: string,
) {
  // When images are present, switch to streaming-input mode so the user
  // message can carry Anthropic-format image blocks alongside the text.
  // Otherwise use the plain string path (cheaper, preserves prompt caching).
  const sdkPrompt: string | AsyncIterable<SDKUserMessage> =
    opts.images && opts.images.length > 0
      ? buildVisionPromptStream(safePromptText, opts.images)
      : safePromptText;
  return sdkPrompt;
}

/** Adds an assistant message's per-turn usage to `usage`; returns that turn's usage block. */
function addSdkTurnUsage(
  message: Extract<
    Awaited<ReturnType<ReturnType<typeof query>["next"]>>["value"],
    { type: "assistant" }
  >,
  usage: ClaudeSdkResult["usage"],
) {
  // Accumulate per-turn usage so abort/timeout paths capture partial
  // spend instead of writing $0/0-tokens to cost_ledger. The `result`
  // message at end carries the SDK's authoritative cumulative total
  // and REPLACES this value (the terminal `result` message's success and
  // error branches) — this accumulator is only the fallback for queries
  // that never reach a result message (the stream loop's `catch`).
  //
  // Each Anthropic Message's `usage` block is per-call (per-turn),
  // not cumulative; summing across turns matches `result.usage`.
  // Surfaced 2026-05-23 from 5 phantom-$0 rows over 14d on fast Sonnet
  // (all aborts/timeouts) — see feedback memory same date.
  const turnUsage = (
    message.message as {
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    }
  )?.usage;
  if (turnUsage) {
    const turnInput = turnUsage.input_tokens ?? 0;
    const turnCacheCreation = turnUsage.cache_creation_input_tokens ?? 0;
    const turnCacheRead = turnUsage.cache_read_input_tokens ?? 0;
    usage.promptTokens += turnInput + turnCacheCreation + turnCacheRead;
    usage.completionTokens += turnUsage.output_tokens ?? 0;
    usage.cacheReadTokens += turnCacheRead;
    usage.cacheCreationTokens += turnCacheCreation;
  }
  return turnUsage;
}

/** Emits the turn's `tool.called` rows and its `turn.completed` row for a task-correlated call. */
function emitSdkTurnTrace(
  opts: ClaudeSdkQueryOptions,
  lastTurnEndedAt: number,
  toolCountBeforeTurn: number,
  toolCallNames: string[],
  toolCallsWithArgs: Array<{ name: string; input: unknown }>,
  assistantTurns: number,
  turnUsage: ReturnType<typeof addSdkTurnUsage>,
): void {
  // Phase 6: per-turn trace events for task-correlated calls. Emitted
  // AFTER the block scan so tool.called rows carry this turn's tools
  // (the slice of toolCallNames this turn appended); turn tokens come
  // from turnUsage (per-call, not cumulative).
  if (opts.trace) {
    const turnLatencyMs = Date.now() - lastTurnEndedAt;
    // Queue 4ah-c (ruling 2026-10-23): each row carries the KEY NAMES
    // of its own tool_use input (toolCallsWithArgs is index-aligned
    // with toolCallNames), never the values; queue 4ce adds the
    // boolean evicted_spill marker for file_read on a spill file.
    for (let i = toolCountBeforeTurn; i < toolCallNames.length; i++) {
      const attrs = toolCalledAttrs(
        toolCallNames[i],
        toolCallsWithArgs[i]?.input,
      );
      emitTraceEvent({
        taskId: opts.trace.taskId,
        runId: opts.trace.runId,
        name: "tool.called",
        round: assistantTurns,
        tool: toolCallNames[i],
        ...(attrs ? { attrs } : {}),
      });
    }
    emitTraceEvent({
      taskId: opts.trace.taskId,
      runId: opts.trace.runId,
      name: "turn.completed",
      round: assistantTurns,
      tokensIn: turnUsage
        ? (turnUsage.input_tokens ?? 0) +
          (turnUsage.cache_creation_input_tokens ?? 0) +
          (turnUsage.cache_read_input_tokens ?? 0)
        : undefined,
      tokensOut: turnUsage?.output_tokens,
      latencyMs: turnLatencyMs,
      // V8.1 gate (ruling 2026-10-06): per-turn cache split, from the
      // same usage object. A field the SDK did not report is omitted,
      // never written as 0 (0 would read as a measured cache miss).
      ...(typeof turnUsage?.cache_read_input_tokens === "number" ||
      typeof turnUsage?.cache_creation_input_tokens === "number"
        ? {
            attrs: {
              ...(typeof turnUsage?.cache_read_input_tokens ===
                "number" && {
                cache_read_tokens: turnUsage.cache_read_input_tokens,
              }),
              ...(typeof turnUsage?.cache_creation_input_tokens ===
                "number" && {
                cache_creation_tokens:
                  turnUsage.cache_creation_input_tokens,
              }),
            },
          }
        : {}),
    });
  }
}

/**
 * One `inference.completed` row per traced SDK run: the model time without
 * tools (`latencyMs`, the SDK's API-call time), so a reply's time can be split
 * into model time and the rest. A task may hold several runs; a reader sums
 * their rows. A figure the run did not report is left out, never written as 0.
 * A run refused before the stream starts (breaker open, budget, scrub, a start
 * failure) writes no row. `model_calls` is the SDK's turn count, approximate:
 * the fallback count can run high when one message arrives as several events.
 * `stop_kind`, `terminal_reason`, `result_subtype` and `refusal_notice` name
 * how the run stopped, never message text: `stop_kind` is a short lowercase
 * code or "other", the rest are the SDK's own enum names.
 */
function emitSdkRunTrace(
  opts: ClaudeSdkQueryOptions,
  metrics: SdkRunMetrics,
  assistantTurns: number,
): void {
  if (!opts.trace) return;
  const terminal = metrics.costAuthoritative;
  emitTraceEvent({
    taskId: opts.trace.taskId,
    runId: opts.trace.runId,
    name: "inference.completed",
    ...(terminal &&
      metrics.apiDurationMs > 0 && { latencyMs: metrics.apiDurationMs }),
    attrs: {
      model_calls: metrics.numTurns || assistantTurns,
      ...(metrics.durationMs > 0 && { run_ms: metrics.durationMs }),
      terminal,
      ...(metrics.stopKind && { stop_kind: metrics.stopKind }),
      ...(metrics.terminalReason && {
        terminal_reason: metrics.terminalReason,
      }),
      ...(metrics.resultSubtype && { result_subtype: metrics.resultSubtype }),
      ...(metrics.refusalNotice && { refusal_notice: metrics.refusalNotice }),
      ...(metrics.zeroContent && { zero_content: metrics.zeroContent }),
    },
  });
}

/** The run's turns, usage, cost, durations and attributed model; a terminal result overwrites them. */
interface SdkRunMetrics {
  numTurns: number;
  usage: ClaudeSdkResult["usage"];
  costUsd: number;
  costAuthoritative: boolean;
  durationMs: number;
  apiDurationMs: number;
  actualModel: string;
  dominantUsage: ModelUsage | undefined;
  /** The terminal result's `stop_reason`, `terminal_reason` and `subtype`; unset when not reported. */
  stopKind?: string;
  terminalReason?: string;
  resultSubtype?: string;
  /** The SDK's refusal notice seen in the stream; `no_fallback` wins over `fallback`. */
  refusalNotice?: "fallback" | "no_fallback";
  /** How the run failed without producing any content; unset otherwise. */
  zeroContent?: ZeroContentFailureKind;
  /** See `ClaudeSdkResult.syntheticStatus`. */
  syntheticStatus?: true;
}

/** Writes how a terminal result says the run stopped into `metrics`; a null, missing or empty value is left unset. */
function sdkStopMetrics(
  result: SDKResultSuccess | SDKResultError,
  metrics: SdkRunMetrics,
): void {
  // `stop_reason` is a free-form string in the SDK's types, so only a
  // code-shaped value is recorded as given.
  const reason = result.stop_reason || undefined;
  metrics.stopKind =
    reason && !/^[a-z_]{1,40}$/.test(reason) ? "other" : reason;
  metrics.terminalReason = result.terminal_reason || undefined;
  metrics.resultSubtype = result.subtype || undefined;
}

/** Writes the turns, usage, cost, durations and attributed model a terminal success result reports into `metrics`. */
function sdkSuccessMetrics(
  success: SDKResultSuccess,
  metrics: SdkRunMetrics,
): void {
  metrics.numTurns = success.num_turns;
  // Anthropic Messages API: "Total input tokens in a request is the
  // summation of `input_tokens`, `cache_creation_input_tokens`, and
  // `cache_read_input_tokens`." Recording only `input_tokens` misses
  // the cache-hit bulk (often 90%+ with SDK prompt caching active),
  // which made cost_ledger.prompt_tokens show ~8 avg on Sonnet path
  // vs. a true prompt size in the tens of thousands.
  const inputTokens = success.usage?.input_tokens ?? 0;
  const cacheCreation = success.usage?.cache_creation_input_tokens ?? 0;
  const cacheRead = success.usage?.cache_read_input_tokens ?? 0;
  metrics.usage = {
    promptTokens: inputTokens + cacheCreation + cacheRead,
    completionTokens: success.usage?.output_tokens ?? 0,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
  };
  metrics.costUsd = success.total_cost_usd ?? 0;
  metrics.costAuthoritative = true;
  metrics.durationMs = success.duration_ms ?? 0;
  metrics.apiDurationMs = success.duration_api_ms ?? 0;
  sdkStopMetrics(success, metrics);
  // modelUsage keys are the exact model IDs the SDK invoked. Under
  // SDK 0.2.x (in-process) the only key was the requested model, so
  // keys[0] was safe. The 0.3.x native binary adds its own internal
  // aux calls (Haiku) to modelUsage and key order is NOT
  // primary-first — from the 07-12 cutover every fast run was
  // misattributed to Haiku in cost_ledger while zero Haiku retry
  // legs fired. Attribute to the dominant model instead.
  const dominant = dominantModel(success.modelUsage ?? {});
  if (dominant) {
    metrics.actualModel = dominant;
    metrics.dominantUsage = success.modelUsage[dominant];
  }
}

/** A success result that ended on an API error: its marker text, error class and breaker outcome. */
function sdkSuccessApiError(
  success: SDKResultSuccess,
  resolvedResult: string,
  assistantErrorClass: string | null,
  streamingText: string,
  {
    errorClass,
    resultText,
    providerOutcome,
  }: {
    errorClass: string | undefined;
    resultText: string;
    providerOutcome: "success" | "failure" | null;
  },
  metrics: SdkRunMetrics,
) {
  // `subtype: "success"` + `is_error: true` is the SDK's shape for a
  // turn that ENDED on an API error (dead login, 401/403, overload
  // after retries): `result` is the error text, not an answer. Until
  // 2026-09-19 this counted as a provider success — an expired OAuth
  // login logged `Completed … tokens=0` and its error string became
  // the task output. Same two-way split as the error subtypes below.
  if (success.is_error) {
    const rawErrText = resolvedResult.trim();
    const errText = rawErrText || "unknown";
    const marker = `[error_api_response — ${assistantErrorClass ?? "unknown"}, status ${success.api_error_status ?? "n/a"}: ${errText}]`;
    // Both variants below (partial and zero-output BLOCKED) carry it.
    errorClass = assistantErrorClass ?? "unknown";
    console.warn(`[claude-sdk] result is_error: ${marker}`);
    // The CLI streams the same error text as a synthetic assistant
    // message — that is not content. Strip every copy, and only a
    // real error text (never the "unknown" placeholder).
    const partial = (
      rawErrText ? streamingText.split(rawErrText).join("") : streamingText
    ).trim();
    metrics.syntheticStatus = true;
    if (partial) {
      resultText =
        `${marker} Partial response below — the turn ended on an API error.\n\n${partial}\n\n` +
        `STATUS: DONE_WITH_CONCERNS — SDK reported an API error; content above is partial and the task did not formally complete.`;
    } else {
      metrics.zeroContent = "api_error";
      // Request-shaped classes say nothing about provider health —
      // one bad caller must not open the shared breaker (same
      // reasoning as the refusal override below).
      const requestFault =
        assistantErrorClass === "invalid_request" ||
        assistantErrorClass === "max_output_tokens" ||
        assistantErrorClass === "model_not_found";
      if (!requestFault) providerOutcome = "failure";
      resultText =
        `${marker} No content produced.\n\n` +
        `STATUS: BLOCKED — SDK reported an API error with zero streamed output.`;
    }
  }
  return { errorClass, resultText, providerOutcome };
}

/** Writes the turns, usage, cost, durations and attributed model a terminal error result reports into `metrics`. */
function sdkErrorMetrics(
  error: SDKResultError,
  assistantTurns: number,
  metrics: SdkRunMetrics,
): void {
  metrics.numTurns =
    (error as unknown as { num_turns?: number }).num_turns ??
    assistantTurns;
  const errUsage = (
    error as unknown as {
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    }
  ).usage;
  const errInput = errUsage?.input_tokens ?? 0;
  const errCacheCreation = errUsage?.cache_creation_input_tokens ?? 0;
  const errCacheRead = errUsage?.cache_read_input_tokens ?? 0;
  metrics.usage = {
    promptTokens: errInput + errCacheCreation + errCacheRead,
    completionTokens: errUsage?.output_tokens ?? 0,
    cacheReadTokens: errCacheRead,
    cacheCreationTokens: errCacheCreation,
  };
  metrics.costUsd =
    (error as unknown as { total_cost_usd?: number }).total_cost_usd ??
    0;
  // Error subtype reached terminal `result`; cost+usage are SDK-reported
  // (may legitimately be 0 under Max-plan auth). Marks the override
  // path active for the dispatcher.
  metrics.costAuthoritative = true;
  metrics.durationMs =
    (error as unknown as { duration_ms?: number }).duration_ms ?? 0;
  metrics.apiDurationMs =
    (error as unknown as { duration_api_ms?: number })
      .duration_api_ms ?? 0;
  sdkStopMetrics(error, metrics);
  // Attribution parity with the success branch (audit I1, 2026-07-13):
  // SDKResultError also carries modelUsage — without this an
  // error_max_turns on an Opus heavy run stayed labeled Sonnet
  // (the `actualModel` default) in cost_ledger.
  const errDominant = dominantModel(error.modelUsage ?? {});
  if (errDominant) {
    metrics.actualModel = errDominant;
    metrics.dominantUsage = error.modelUsage[errDominant];
  }
}

/** An error result's text and breaker outcome: partial content kept as DONE_WITH_CONCERNS, else BLOCKED. */
function sdkErrorOutcome(
  error: SDKResultError,
  marker: string,
  opts: ClaudeSdkQueryOptions,
  streamingText: string,
  toolCallNames: string[],
  {
    providerOutcome,
    resultText,
  }: {
    providerOutcome: "success" | "failure" | null;
    resultText: string;
  },
  metrics: SdkRunMetrics,
) {
  metrics.syntheticStatus = true;
  if (
    streamingText ||
    ((opts.selectionProbe || opts.maxTurns === 1) &&
      toolCallNames.length > 0)
  ) {
    // Partial content counts as a working provider — the turn/budget
    // limit is an SDK-internal guard, not a provider outage. Avoids
    // tripping the breaker on legitimate long-running queries that
    // ran out of maxTurns while the model was still responsive.
    // Probe tool_use counts the same as text (2026-07-10): a
    // selection probe (see queryClaudeSdkAsInfer) whose model went
    // STRAIGHT to tool calls — the correct behavior — ends here with
    // zero prose once its rounds run out; without this clause every
    // good probe recorded a breaker failure and the eval run tripped
    // the claude-sdk breaker open mid-flight. Applies to an explicit
    // `selectionProbe` (any round count, multi-round probes) and, as
    // before, to any single-turn run (maxTurns===1): a NON-probe
    // multi-turn run that looped tool calls to the ceiling with zero
    // prose is a wedge and must keep its BLOCKED text +
    // breaker-failure classification (qa-audit W1).
    providerOutcome = "success";
    resultText =
      `${marker} Partial response below — turn/budget limit hit before completion.\n\n${streamingText}\n\n` +
      `STATUS: DONE_WITH_CONCERNS — SDK reported ${error.subtype}; content above is partial and the task did not formally complete.`;
  } else {
    metrics.zeroContent = "sdk_error";
    // Zero streamed text + non-success terminal = provider-side
    // failure (auth, quota, or outage masquerading as error_during_execution).
    providerOutcome = "failure";
    resultText =
      `${marker} No content produced before the limit was hit.\n\n` +
      `STATUS: BLOCKED — SDK reported ${error.subtype} with zero streamed output.`;
  }
  return { providerOutcome, resultText };
}

/** Reclassifies a refused run as a working provider and gives it a deterministic text when it produced none. */
function applySdkRefusalOverride(
  {
    sawRefusal,
    timedOut,
    crashedWithoutContent,
  }: {
    sawRefusal: boolean;
    timedOut: boolean;
    crashedWithoutContent: boolean;
  },
  streamingText: string,
  refusalCategory: string | null,
  {
    providerOutcome,
    errorClass,
    resultText,
  }: {
    providerOutcome: "success" | "failure" | null;
    errorClass: string | undefined;
    resultText: string;
  },
  metrics: SdkRunMetrics,
) {
  // A refused turn is a WORKING provider making a safety decision, not an
  // outage — it must not trip the circuit breaker (which would cascade
  // healthy traffic onto the Haiku leg), and it must never reach the caller
  // as empty text or a generic zero-output error. Live-capable on 0.2.x too:
  // `stop_reason: "refusal"` is a typed BetaStopReason on the bundled
  // Anthropic API ("streaming classifiers intervene"), formalized on the
  // agent-SDK surface in 0.3.162 (qa-audit 2026-07-12: not merely dormant).
  // When the refusal produced no real prose, replace whatever marker the
  // error branch set with a deterministic explanation (never-silent floor at
  // the SDK seam). Runs BEFORE the breaker record below so the
  // classification wins. Two failure signals keep precedence (qa-audit W2):
  // a hard timeout, and a catch-path crash with zero content — a refusal
  // turn followed by a subprocess death in the same query is still an outage.
  if (sawRefusal && !timedOut && !crashedWithoutContent) {
    // Substitute the deterministic text only when the query produced no real
    // answer (pre-override outcome was failure with nothing streamed) — a
    // populated success result must never be clobbered (qa-audit Info-2).
    const hadRealAnswer =
      (providerOutcome === "success" && resultText.trim().length > 0) ||
      streamingText.trim().length > 0;
    providerOutcome = "success";
    // A refused turn is not an API outage: never hand the caller a typed
    // error class (the fast-runner would send the refused request to the
    // SDK last line).
    errorClass = undefined;
    if (!hadRealAnswer) {
      const cat = refusalCategory ? ` (category: ${refusalCategory})` : "";
      metrics.syntheticStatus = true;
      resultText =
        `[refusal] The model declined to complete this request${cat}.\n\n` +
        `STATUS: BLOCKED — safety refusal from the model; rephrasing or narrowing the request may help.`;
    }
  }
  return { providerOutcome, errorClass, resultText };
}

/** Decides whether and how the run failed without content, writes it into `metrics` and counts it once. */
function settleZeroContent(
  metrics: SdkRunMetrics,
  opts: ClaudeSdkQueryOptions,
  turnEndedByGate: () => boolean,
  streamingText: string,
  {
    sawRefusal,
    timedOut,
    crashedWithoutContent,
    noResult,
  }: {
    sawRefusal: boolean;
    timedOut: boolean;
    crashedWithoutContent: boolean;
    noResult: boolean;
  },
): void {
  let kind = metrics.zeroContent;
  if (turnEndedByGate()) kind = undefined;
  else if (opts.abortSignal?.aborted) kind = undefined;
  else if (timedOut && !streamingText) kind = "timeout";
  else if (crashedWithoutContent) kind = "crash";
  else if (sawRefusal) kind = undefined;
  else if (!kind && noResult && !streamingText) kind = "no_result";
  metrics.zeroContent = kind;
  if (kind) noteZeroContentFailure(kind);
}

/**
 * A call that its caller cut before the first reply counts against the provider once it
 * has waited this long. Above the grader's default budget, so that budget alone never counts.
 */
const NO_REPLY_COUNTS_AFTER_MS = 120_000;

/**
 * Records the run's outcome on the circuit breaker, or hands back its probe on a caller abort,
 * unless the cut call never got a reply.
 */
function recordSdkBreakerOutcome(
  providerOutcome: "success" | "failure" | null,
  opts: ClaudeSdkQueryOptions,
  breaker: ReturnType<typeof circuitRegistry.get>,
  probe: number,
  run: { assistantTurns: number; queryStart: number },
): void {
  // Dim-4 round-2 M-RES-4 fix: default null → failure. The prior inversion
  // treated "no terminal signal ever emitted" (SDK subprocess died mid-stream,
  // abort without streamingText, etc.) as success, under-reporting outages to
  // the breaker. An explicit success signal is the only thing that counts as
  // success — everything else conservatively trips the failure counter.
  if (providerOutcome === "success") {
    breaker.recordSuccess();
  } else if (
    opts.skipBreakerOnCallerAbort &&
    opts.abortSignal?.aborted &&
    !(
      run.assistantTurns === 0 &&
      Date.now() - run.queryStart >= NO_REPLY_COUNTS_AFTER_MS
    )
  ) {
    // Caller's own budget abort — not a provider failure (see option doc).
    // Still hand back a HALF_OPEN probe it held, or the breaker freezes.
    breaker.releaseProbe(probe);
  } else {
    breaker.recordFailure();
  }
}

/** Records one provider-health sample under the breaker's label. */
function recordSdkProviderMetrics({
  numTurns,
  assistantTurns,
  breakerKey,
  costAuthoritative,
  apiDurationMs,
  durationMs,
  queryStart,
  lastTurnOrToolResultAt,
  providerOutcome,
  usage,
  actualModel,
}: {
  numTurns: number;
  assistantTurns: number;
  breakerKey: string;
  costAuthoritative: boolean;
  apiDurationMs: number;
  durationMs: number;
  queryStart: number;
  lastTurnOrToolResultAt: number;
  providerOutcome: "success" | "failure" | null;
  usage: ClaudeSdkResult["usage"];
  actualModel: string;
}): void {
  // Provider-health metric on BOTH success and failure paths, under the SAME
  // label the circuit breaker buckets on (`claude-sdk` / `claude-sdk-haiku` /
  // `claude-sdk-opus` — see `breakerKey` above) so the Prometheus provider
  // series and /health.providers finally reflect SDK traffic (latency
  // degradation, error storms, Sonnet→Haiku fallback rate). `success` mirrors
  // the breaker's outcome classification exactly. Mirrors the LatencyEntry
  // shape the OpenAI-compat path records (`providerMetrics.record` in
  // `callAnthropicProvider` and `callOpenAIProvider`, adapter-openai.ts).
  // `latencyMs` approximates one model call, the unit the OpenAI-compat path
  // records; whole-run `durationMs` (all turns + tool execution) made a
  // 21-turn 129 s run a 129 s "provider latency" sample. Three cases:
  // - a result message arrived with an API duration: `duration_api_ms`
  //   divided by the turn count (the run's average model-call time);
  // - a result message arrived without one: `duration_ms` (wall time if
  //   that is 0 too) divided by the turn count;
  // - no result message (abort/timeout): the time since the stream last
  //   handed back a model turn or tool results (since the start when it
  //   handed back neither), not divided, so a hang late in a long run is not
  //   averaged away and a tool that already finished is not counted.
  // Trade-off: a per-run average hides one slow call among fast ones.
  // "A result arrived" is `costAuthoritative`, set only by the two terminal
  // result branches. `durationMs` itself stays whole-run for every other
  // consumer.
  const modelCalls = Math.max(numTurns || assistantTurns, 1);
  providerMetrics.record(
    breakerKey,
    {
      timestamp: Date.now(),
      latencyMs: costAuthoritative
        ? Math.round(
            (apiDurationMs > 0
              ? apiDurationMs
              : durationMs || Date.now() - queryStart) / modelCalls,
          )
        : Date.now() - lastTurnOrToolResultAt,
      success: providerOutcome === "success",
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
    },
    actualModel,
  );
}

/** Logs the run's one-line completion summary. */
function logSdkCompleted({
  usage,
  numTurns,
  assistantTurns,
  toolCallNames,
  costUsd,
  durationMs,
  dominantUsage,
  stopKind,
  timedOut,
  turnEndedByGate,
}: {
  usage: ClaudeSdkResult["usage"];
  numTurns: number;
  assistantTurns: number;
  toolCallNames: string[];
  costUsd: number;
  durationMs: number;
  dominantUsage: ModelUsage | undefined;
  stopKind: string | undefined;
  timedOut: boolean;
  turnEndedByGate: () => boolean;
}): void {
  const cacheHitRatio =
    usage.promptTokens > 0 ? usage.cacheReadTokens / usage.promptTokens : 0;
  console.log(
    `[claude-sdk] Completed: ${numTurns || assistantTurns} turns, ${toolCallNames.length} tool calls, ` +
      `$${costUsd.toFixed(4)}, ${durationMs}ms, ` +
      `tokens=${usage.promptTokens + usage.completionTokens} ` +
      `(cache ${(cacheHitRatio * 100).toFixed(0)}%: ${usage.cacheReadTokens} read, ${usage.cacheCreationTokens} created)` +
      (dominantUsage?.costBasis ? ` basis=${dominantUsage.costBasis}` : "") +
      (typeof dominantUsage?.thinkingTokens === "number"
        ? ` thinking=${dominantUsage.thinkingTokens}`
        : "") +
      (stopKind ? ` stop=${stopKind}` : "") +
      (timedOut ? " [TIMED OUT]" : "") +
      (turnEndedByGate() ? " [TURN ENDED: pending confirmation]" : ""),
  );
}

/** Writes the run's cost-ledger row at the SDK seam, unless the caller opted out or there is nothing to record. */
function recordSdkSeamCost(
  opts: ClaudeSdkQueryOptions,
  {
    costAuthoritative,
    usage,
    actualModel,
    costUsd,
    dominantUsage,
  }: {
    costAuthoritative: boolean;
    usage: ClaudeSdkResult["usage"];
    actualModel: string;
    costUsd: number;
    dominantUsage: ModelUsage | undefined;
  },
): void {
  // Seam metering (V8.5 Phase 3.3): the ONE spot every host-side SDK call
  // flows through with authoritative usage+cost in scope — success, error
  // subtype, and abort/timeout all reach this call. Recording here is what
  // makes the budget windows complete: pre-3.3, only dispatched-runner /
  // reflection / skills / self-healing spend was recorded, so chat, messaging
  // aux, v8-2 delivery, tool-handler nested calls, audit critics, and tuning
  // were all invisible to the $-softcap. Swallow-safe: a ledger write must
  // never fail the inference call (e.g. scripts running without the DB).
  if (opts.costLedger !== false) {
    const attribution = opts.costLedger ?? { agentType: "sdk:unattributed" };
    // Skip only when there is nothing to record: no terminal result AND zero
    // accumulated tokens (breaker-open throws never reach here; this is the
    // abort-before-any-turn case). A row with all-zero token counts would be
    // ledger noise with no spend information.
    const hasSignal =
      costAuthoritative || usage.promptTokens + usage.completionTokens > 0;
    if (hasSignal) {
      try {
        recordCost({
          runId: `sdk-${randomUUID()}`,
          taskId: attribution.taskId ?? attribution.agentType,
          agentType: attribution.agentType,
          model: actualModel,
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          // Same phantom-$0 discipline as the shims/dispatcher: SDK cost is
          // used verbatim only when a terminal result reported it; on the
          // abort path recordCost falls back to calculateCost() over the
          // accumulated tokens.
          ...(costAuthoritative && { costUsdOverride: costUsd }),
          cacheReadTokens: usage.cacheReadTokens,
          cacheCreationTokens: usage.cacheCreationTokens,
          ...(dominantUsage?.costBasis && {
            costBasis: dominantUsage.costBasis,
          }),
        });
      } catch (err) {
        warnSeamRecordFailureOnce(err);
      }
    }
  }
}

/** The SDK options that keep the operator's settings, MCP servers, claude.ai sync and auto-memory out of the run. */
function sdkIsolationOptions() {
  return {
    // EXPLICIT isolation (2026-07-12, V8.5 Phase 1b root cause). With
    // settingSources UNSET, the 0.2.x CLI loaded the OPERATOR'S Claude Code
    // config into every Jarvis call — ~/.claude/CLAUDE.md, ~/.claude/rules/*,
    // /root/CLAUDE.md, repo CLAUDE.md, auto-memory MEMORY.md: ~23k tokens of
    // someone else's operating rules silently coupled to Jarvis's behavior,
    // eval scores (tool_selection 57.95 contaminated vs ~54 clean) and cache
    // economics. Explicit [] is REQUIRED for isolation — per the installed
    // 0.3.207 types, OMITTING settingSources still loads all sources (CLI
    // defaults); do not trust any "lean default" to isolate. Do NOT remove:
    // Jarvis's context comes from its own systemPrompt/KB, never from
    // operator dotfiles. Pinned by spec in claude-sdk.test.ts.
    // CORRECTION (2026-11-07): [] does NOT isolate the auto-memory MEMORY.md
    // listed above — it stays on until a settings layer turns it off; that
    // is autoMemoryEnabled: false in `settings` below.
    settingSources: [],
    // EXPLICIT MCP isolation (2026-07-15). settingSources: [] does NOT cover
    // MCP config — without this flag the CLI merges the OPERATOR'S servers
    // (/root/claude/.mcp.json playwright/supabase, claude.ai account
    // connectors like Gmail/Drive) into every Jarvis subprocess. Execution
    // was held by the allowedTools deny, but the schemas were visible: with
    // tool search armed (Ph3.2) agents hunted for them — scheduled tasks
    // attempted mcp__claude_ai_Gmail__create_draft and shipped "no tengo
    // herramienta de Telegram" complaints inside deliverables (07-13..15).
    // Only the jarvis server passed above may exist. Pinned by spec in
    // claude-sdk.test.ts.
    strictMcpConfig: true,
    // EXPLICIT claude.ai sync opt-out (2026-10-07, SDK 0.3.285 / CLI
    // 2.1.285). The CLI syncs the skills and (since 2.1.275) the plugins the
    // operator enabled on claude.ai into every session signed in with that
    // account — Jarvis's OAuth login included — and re-syncs plugins at each
    // launch. settingSources: [] does not gate it (the opt-out is read from
    // user settings or --settings only), so pass it in the flag-settings
    // layer. Only `false` is honored. Pinned by spec in claude-sdk.test.ts.
    // EXPLICIT auto-memory opt-out (2026-11-07, SDK 0.3.285). The CLI reads
    // (and may write) ~/.claude/projects/<sanitized-cwd>/memory/MEMORY.md for
    // cwd: process.cwd() — the OPERATOR'S Claude Code memory for this repo —
    // and settingSources: [] does not gate it: auto-memory is on unless a
    // settings layer sets autoMemoryEnabled: false (sdk.d.ts: "When false,
    // Claude will not read from or write to the auto-memory directory").
    // Proven by the continuity bench's extracted leg (Port 4): the nightly
    // JME consolidator (Haiku) emitted a fact about another project
    // in 16 of 26 scenarios; that project's name occurs nowhere in the corpus,
    // the bench or jme.ts, only in that MEMORY.md. Every Jarvis SDK call ran
    // with the same cwd and user. Pinned by spec in claude-sdk.test.ts.
    settings: {
      syncClaudeAiSkills: false,
      syncClaudeAiPlugins: false,
      autoMemoryEnabled: false,
    },
    // The three flags hold nothing secret, so the command line exposes nothing.
    // "argv" is what an unset option does; naming it keeps that when the SDK's
    // default changes. "initialize" makes the first prompt wait for the CLI to
    // confirm the settings, and ends the session if it does not.
    settingsDelivery: "argv" as const,
  };
}

/** The environment the SDK's CLI subprocess runs with. */
function sdkChildEnv() {
  return {
    ...process.env,
    // The model process never holds the agent's GitHub token; GitHub children get it from github-authority.ts.
    JARVIS_GH_TOKEN: undefined,
    CLAUDE_AGENT_SDK_CLIENT_APP: "mission-control/1.0.0",
    // V8.5 Phase 3.2: the tool-search capability lives behind a binary
    // env flag read by the CLI subprocess — options.env REPLACES the
    // child's environment (0.2.113+ contract), so the flag must be set
    // here explicitly; the process.env spread above only forwards it if
    // the operator exported it globally.
    ...(toolSearchEnabled() && { ENABLE_TOOL_SEARCH: "true" }),
    // v7.7.3: compact earlier than the 200k model ceiling to preserve
    // context fidelity before the window fills. Adopted from NanoClaw
    // v1.2.50 (2026-04-12) after they observed that compacting at the
    // ceiling collapses too much history into summary. 165k leaves a
    // 35k budget for the post-compact suffix instead of the ~10-15k
    // you get at 200k. Operator override wins (env var respected).
    // Range: SDK enforces 100k-1M bounds; auto-clamped to model default.
    CLAUDE_CODE_AUTO_COMPACT_WINDOW:
      process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? "165000",
    // Auto-memory backstop (2026-11-07): settings.autoMemoryEnabled is the documented switch; this env var is checked first by the CLI (DS() in 0.3.285) and wins over any inherited value.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  };
}

/** Keeps the partial streamed text when the message stream throws, else marks a content-less crash. */
function applySdkStreamCrash(
  err: unknown,
  turnEndedByGate: () => boolean,
  streamingText: string,
  {
    providerOutcome,
    crashedWithoutContent,
    resultText,
  }: {
    providerOutcome: "success" | "failure" | null;
    crashedWithoutContent: boolean;
    resultText: string;
  },
) {
  // Abort/timeout paths throw here. Capture the partial streamed text as
  // the result so whatever Jarvis produced before the abort isn't lost.
  // The fast-runner's safety net promotes BLOCKED/NEEDS_CONTEXT with >100
  // chars to DONE_WITH_CONCERNS so the partial delivery reaches the user.
  // The gate's turn end (queue 3r) is handled below, not as a crash.
  if (!resultText && !turnEndedByGate()) {
    if (streamingText) {
      // Partial content pre-abort = provider was working until we killed it.
      providerOutcome ??= "success";
      resultText = streamingText;
    } else {
      providerOutcome = "failure";
      crashedWithoutContent = true;
      resultText = `Error: query aborted — ${errMsg(err)}`;
    }
  }
  return { providerOutcome, crashedWithoutContent, resultText };
}

/** A turn the confirmation gate ended counts as success and keeps only the text streamed after the card opened. */
function applySdkGateTurnEnd(
  turnEndedByGate: () => boolean,
  streamingText: string,
  pendingMark: number | null,
  {
    providerOutcome,
    resultText,
  }: {
    providerOutcome: "success" | "failure" | null;
    resultText: string;
  },
) {
  // Queue 3r: the gate ended the turn after a pending confirmation — a
  // working provider and a clean end. The text is the closing turn only:
  // what the model streamed after the card opened, never the narration
  // before the gated call (may be empty: the fast runner then shows the
  // confirmation card).
  if (turnEndedByGate()) {
    providerOutcome = "success";
    if (!resultText) {
      resultText = streamingText.slice(pendingMark ?? 0).trimStart();
    }
  }
  return { providerOutcome, resultText };
}

/**
 * The terminal_reason values that mean "a deferred tool never ran". Pinned to
 * the SDK's TerminalReason union with `satisfies` (qa R1 W3, 0.3.245 bump):
 * tsc fails the BUILD if a future SDK renames or drops either literal, instead
 * of the tripwire below going silently dead (test files are excluded from tsc,
 * so a test-side pin would not be enforced).
 */
const DEFERRED_TERMINAL_REASONS = [
  "tool_deferred",
  "tool_deferred_unavailable",
] as const satisfies readonly TerminalReason[];

/**
 * V8.5 Phase 3.2 tripwire: with tool search armed the SDK should
 * load-and-execute deferred tools transparently; a run that ENDS holding a
 * deferred_tool_use (terminal_reason tool_deferred / tool_deferred_unavailable)
 * means a tool the model wanted never ran — loud log on BOTH result branches
 * so it can't decay silently (eval-silence class).
 */
function warnIfDeferredToolUnresolved(result: unknown): void {
  const r = result as {
    terminal_reason?: string;
    deferred_tool_use?: { name?: string };
  };
  if (
    r.deferred_tool_use ||
    (r.terminal_reason !== undefined &&
      (DEFERRED_TERMINAL_REASONS as readonly string[]).includes(r.terminal_reason))
  ) {
    console.warn(
      `[claude-sdk] run ended with UNRESOLVED deferred tool use (terminal_reason=${r.terminal_reason ?? "n/a"}, tool=${r.deferred_tool_use?.name ?? "n/a"}) — tool search deferral did not resolve`,
    );
  }
}

/**
 * Rate-limited warn for seam-metering write failures. In a process without
 * the DB (eval/tuning scripts, one-off validators) EVERY call's write fails
 * identically — one warn carries the signal, 172 repeats bury the log.
 */
let seamRecordFailureWarned = false;
function warnSeamRecordFailureOnce(err: unknown): void {
  noteWriteFailure("cost_sdk", err);
  if (seamRecordFailureWarned) return;
  seamRecordFailureWarned = true;
  console.warn(
    `[claude-sdk] cost_ledger seam write failed (non-fatal, warning once per process): ${errMsg(err)}`,
  );
}

// ---------------------------------------------------------------------------
// Adapters for openai-path callers (Prometheus planner/reflector/executor)
//
// 2026-04-14 (v7.9 Prometheus Sonnet port): the fast-runner was migrated to
// claude-sdk in 70f8cc5, but every other infer()/inferWithTools() caller kept
// hitting the openai adapter → qwen3.5-plus. Prometheus (heavy-runner) is the
// place where reasoning and tool-calling quality matter most, and it was
// silently running on the worse model. These two adapters let callers that
// were built against the openai-path contract route through the SDK instead
// with a narrow branch at each callsite, without rewriting the whole adapter.
//
// Intentional lossiness:
//   - Temperature is not forwarded (Anthropic SDK does not expose it).
//     Sonnet at default temperature is more deterministic than qwen at 0.1
//     for the JSON-structured outputs Prometheus asks for.
//   - Tool repairs come back empty (SDK handles repairs internally).
//   - Synthesized messages[] on return is lossy compared to a full conversation
//     log — it reconstructs a single assistant turn with all tool calls
//     collapsed into one tool_calls array. Downstream provenance extraction
//     (`extractProvenance` in prometheus/provenance.ts) degrades to empty on
//     the SDK path; that is non-critical metadata, tasks still complete
//     correctly.
//
// ---------------------------------------------------------------------------

/**
 * v7.9 audit C1 follow-up: handles all three ChatContent shapes — string,
 * null, and Array<{type,text,...}> — so that non-string content (vision
 * blocks, normalized assistant arrays) is not silently erased. Unknown
 * block types become `[non-text block omitted]` placeholders so the shape
 * is preserved even when we can't render the payload.
 */
function normalizeContent(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object") {
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          parts.push(b.text);
        } else if (b.type) {
          parts.push(`[non-text block omitted: ${String(b.type)}]`);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Pick the model a run should be attributed to from the SDK's per-model
 * usage map. The 0.3.x native binary includes its internal aux calls
 * (Haiku title/summarization work) alongside the primary model, and the
 * Record's key order is not primary-first — cost_ledger attribution must
 * therefore pick the DOMINANT entry: highest costUSD, ties broken by
 * total token volume. Returns undefined for an empty map.
 * Surfaced 2026-07-13 (V8.5 Phase 3.1 re-measure): every fast run since
 * the 07-12 SDK cutover was attributed to Haiku while the Sonnet primary
 * leg served it (zero Haiku retry legs in the journal).
 */
export function dominantModel(
  modelUsage: Record<string, ModelUsage>,
): string | undefined {
  let best: string | undefined;
  let bestCost = -1;
  let bestTokens = -1;
  for (const [model, u] of Object.entries(modelUsage)) {
    const cost = u.costUSD ?? 0;
    const tokens =
      (u.inputTokens ?? 0) +
      (u.outputTokens ?? 0) +
      (u.cacheReadInputTokens ?? 0) +
      (u.cacheCreationInputTokens ?? 0);
    if (cost > bestCost || (cost === bestCost && tokens > bestTokens)) {
      best = model;
      bestCost = cost;
      bestTokens = tokens;
    }
  }
  return best;
}

/**
 * Flatten a ChatMessage[] into the system prompt + single user prompt form
 * that queryClaudeSdk expects. Assistant and tool messages become labeled
 * blocks in the user prompt so multi-turn context (e.g. executor retry with
 * reflection) is preserved as readable history even though the SDK receives
 * it as a single turn. The system message stays separate because the SDK
 * has a dedicated field for it.
 *
 * Used by `queryClaudeSdkAsInfer` and `queryClaudeSdkAsInferWithTools`.
 * The fast-runner's SDK path does not call it: it splits system messages with
 * `splitSystemMessagesByCache` (fast-runner.ts) and builds the user prompt in
 * its own loop, because it also extracts image payloads in the same pass; the
 * two are not shared code.
 *
 * **Precondition (cacheable:false ordering)**: when `cacheable: false` is set
 * on a system message, that text is routed to the START of `userPrompt`
 * (before any user/assistant/tool block in the original array). For inputs
 * where all system messages precede all non-system messages (the fast-runner
 * + Prometheus convention), this preserves the original ordering as
 * `stable_sys, variable_sys, user_blocks...`. For inputs that interleave
 * variable-system content mid-conversation, the relative position is LOST —
 * variable system content always lands at the head of userPrompt regardless
 * of where it sat in the input array. Callers that need mid-conversation
 * variable injection should expose the desired position explicitly (e.g.
 * by emitting the content as a `role: "user"` message instead).
 * Surfaced 2026-05-23 (qa-audit W2). Intentional for the current call sites.
 */
export function flattenMessagesForSdk(messages: ChatMessage[]): {
  systemPrompt: string;
  userPrompt: string;
} {
  let systemPrompt = "";
  // Variable system content goes to a USER-message prefix so byte-drift here
  // doesn't invalidate the cached systemPrompt (the SDK places one
  // cache_control marker at the end of the systemPrompt string — see the
  // ChatMessage.cacheable JSDoc). Collected separately so the order
  // [...variableSystemBlocks, ...blocks] is preserved.
  // Surfaced 2026-05-22; fix shipped 2026-05-23.
  const variableSystemBlocks: string[] = [];
  const blocks: string[] = [];

  for (const m of messages) {
    if (m.role === "system") {
      // Concatenate system messages — planner/reflector/executor never emit
      // more than one, but fast-runner composition can produce several.
      const text = normalizeContent(m.content);
      if (m.cacheable === false) {
        // Variable per-task content (task description, precedent, dynamic
        // facts). Route to user-message prefix to preserve systemPrompt
        // cacheability.
        if (text) variableSystemBlocks.push(text);
      } else {
        systemPrompt = systemPrompt ? `${systemPrompt}\n\n${text}` : text;
      }
    } else if (m.role === "user") {
      blocks.push(labelOperatorTurn(m, normalizeContent(m.content)));
    } else if (m.role === "assistant") {
      const text = normalizeContent(m.content);
      if (text) blocks.push(`[previous assistant response]\n${text}`);
      const toolCalls = (
        m as unknown as {
          tool_calls?: Array<{ function: { name: string; arguments: string } }>;
        }
      ).tool_calls;
      if (toolCalls?.length) {
        const calls = toolCalls
          .map((tc) => `  - ${tc.function.name}(${tc.function.arguments})`)
          .join("\n");
        blocks.push(`[previous tool calls]\n${calls}`);
      }
    } else if (m.role === "tool") {
      const text = normalizeContent(m.content);
      // safeSlice avoids stranding a UTF-16 high surrogate when a tool result
      // contains an emoji near the 600-char boundary.
      const truncated = text.length > 600 ? `${safeSlice(text, 600)}...` : text;
      blocks.push(`[previous tool result]\n${truncated}`);
    }
  }

  // Variable system content prepended to user blocks (in order); no cache
  // marker so per-task byte-drift here stays local instead of invalidating
  // the cached systemPrompt prefix.
  const allUserBlocks = [...variableSystemBlocks, ...blocks];

  return {
    systemPrompt: systemPrompt || "You are a helpful assistant.",
    userPrompt: allUserBlocks.join("\n\n"),
  };
}

/**
 * openai-path `infer()` compatibility wrapper. Routes a single-turn text
 * inference call through queryClaudeSdk with no tools. Returns the same
 * shape as `InferenceResponse` so existing Prometheus call sites (planner,
 * reflector, selfAssess) can branch on config with one line instead of
 * being rewritten.
 *
 * TOOL SEMANTICS (2026-07-10): when `options.tools` is non-empty, the call
 * becomes a SELECTION PROBE — the definitions are registered as no-op stubs,
 * `maxTurns` is forced to 1, and the model's first-turn tool_use blocks come
 * back as `tool_calls` (openai shape) WITHOUT any tool executing. This
 * restored the eval runner's tool_selection signal, which had silently
 * measured "no tools ever offered" since the 2026-05-10 cutover (`infer()`
 * dropped `request.tools` on this path — §13-adjacent postmortem in
 * docs/PROJECT-STATUS.md). A caller that wants tools EXECUTED belongs on
 * `queryClaudeSdkAsInferWithTools`, not here.
 *
 * MULTI-ROUND PROBE (eval scoring v3): `probeRounds` (1-5, default 1) sets
 * `maxTurns`; each stub call gets a simulated success so the model continues,
 * and the calls of ALL rounds come back in call order, with the 1-based round
 * of each in `probe_call_rounds`.
 */
export async function queryClaudeSdkAsInfer(
  messages: ChatMessage[],
  options?: {
    signal?: AbortSignal;
    maxTurns?: number;
    model?: string;
    tools?: ToolDefinition[];
    /** Selection-probe rounds, integer 1-5 (default 1); ignored without `tools`. */
    probeRounds?: number;
    effort?: "low" | "medium" | "high" | "max";
    costLedger?: CostLedgerAttribution | false;
  },
): Promise<InferenceResponse> {
  const { systemPrompt, userPrompt } = flattenMessagesForSdk(messages);
  const start = Date.now();
  const probing = (options?.tools?.length ?? 0) > 0;
  const rounds = options?.probeRounds ?? 1;
  if (probing && !(Number.isInteger(rounds) && rounds >= 1 && rounds <= 5)) {
    throw new Error(`probeRounds must be an integer 1-5 (got ${rounds})`);
  }
  const result = await queryClaudeSdk({
    prompt: userPrompt,
    systemPrompt,
    toolNames: [],
    extraTools: probing ? buildProbeTools(options!.tools!, rounds) : undefined,
    ...(probing && { selectionProbe: true }),
    maxTurns: probing ? rounds : (options?.maxTurns ?? 3),
    model: options?.model,
    effort: options?.effort,
    abortSignal: options?.signal,
    skipBreakerOnCallerAbort: true,
    costLedger: options?.costLedger,
  });

  // Map captured tool_use blocks to the openai `tool_calls` shape the
  // infer() contract exposes. Prefer toolCallsWithArgs (has inputs); fall
  // back to bare names if a future path populates only `toolCalls`.
  const probeCalls = !probing
    ? undefined
    : (
        result.toolCallsWithArgs ??
        result.toolCalls.map((name) => ({ name, input: {} }))
      ).map((c, i) => ({
        id: `probe_${i}`,
        type: "function" as const,
        function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
      }));

  return {
    content: result.text,
    ...(probeCalls && probeCalls.length > 0 && { tool_calls: probeCalls }),
    ...(probeCalls &&
      probeCalls.length > 0 &&
      result.toolCallRounds?.length === probeCalls.length && {
        probe_call_rounds: result.toolCallRounds,
      }),
    usage: {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      total_tokens: result.usage.promptTokens + result.usage.completionTokens,
      // v8 S4 phase 2: emit cache fields only when nonzero so the shim's
      // shape matches the openai path's (which omits these entirely).
      // Downstream consumers that test `!== undefined` then mean "this
      // call had cache info" rather than "this call ran on a cache-aware
      // provider" — the latter is no longer derivable from the value of 0.
      ...(result.usage.cacheReadTokens > 0 && {
        cache_read_tokens: result.usage.cacheReadTokens,
      }),
      ...(result.usage.cacheCreationTokens > 0 && {
        cache_creation_tokens: result.usage.cacheCreationTokens,
      }),
      // Surface SDK-reported total_cost_usd so Prometheus can roll it up.
      // Emit 0 (Max-plan legitimate $0) only when costAuthoritative=true.
      // Abort/timeout paths (catch block) leave costAuthoritative=false and
      // we OMIT cost_usd so the dispatcher's optional-spread skips and
      // recordCost falls back to calculateCost() over the now-non-zero
      // accumulated token usage. Without this distinction, abort paths
      // wrote phantom $0 rows into cost_ledger (5 such rows over 14d on
      // fast Sonnet observed 2026-05-23).
      ...(result.costAuthoritative && { cost_usd: result.costUsd }),
    },
    provider: "claude-sdk",
    latency_ms: result.durationMs || Date.now() - start,
    // 2026-05-10 cutover audit C1: surface SDK-reported model so dispatcher
    // attributes Opus/Haiku traffic correctly in cost_ledger instead of
    // falling through to getModelFromTask() which hardcodes Sonnet.
    model: result.model,
  };
}

/**
 * openai-path `inferWithTools()` compatibility wrapper. Routes a tool-calling
 * inference through queryClaudeSdk. The SDK auto-wraps tools via toolRegistry
 * given their names, so the `tools` parameter is read only to extract names
 * and the `executor` parameter is ignored (SDK calls the registry directly).
 *
 * Returns a synthetic `inferWithTools` result shape: `messages[]` contains
 * one system, one user, and one assistant turn with all tool_calls collapsed.
 * This is lossy vs the real conversation history but sufficient for the
 * executor's downstream consumers — provenance extraction gracefully handles
 * empty input, and tool-call name extraction walks the synthetic assistant
 * turn's `tool_calls` field the same way.
 */
export async function queryClaudeSdkAsInferWithTools(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  _executor: ToolExecutor,
  options?: {
    maxRounds?: number;
    signal?: AbortSignal;
    onTextChunk?: OnTextChunk;
    tokenBudget?: number;
    compressionContext?: string;
    providerName?: string;
    model?: string;
    effort?: "low" | "medium" | "high" | "max";
    costLedger?: CostLedgerAttribution | false;
    /** Rows only — the Stop hook stays unarmed (queue 3p readout 2026-10-23). */
    trace?: { taskId: string; runId?: string };
  },
): Promise<{
  content: string;
  messages: ChatMessage[];
  totalUsage: {
    prompt_tokens: number;
    completion_tokens: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
  };
  toolRepairs: Array<{ original: string; repaired: string }>;
  exitReason: string;
  roundsCompleted: number;
  contextPressure: number;
  /**
   * 2026-05-10 cutover audit C1: SDK-reported model surfaced so the
   * dispatcher's `result.tokenUsage.actualModel` path attributes Opus/Haiku
   * runs correctly in cost_ledger.
   */
  model?: string;
  /**
   * SDK-reported `total_cost_usd` for this single SDK invocation. Aggregated
   * by the executor across self-assess + retry rounds and surfaced through
   * the orchestrator so heavy/swarm runners record real spend instead of $0.
   */
  costUsd?: number;
}> {
  const { systemPrompt, userPrompt, toolNames } = sdkInferWithToolsPrompts(
    messages,
    tools,
    options,
  );

  const taskBudgetTokens = sdkTaskBudgetTokens(options);

  const result = await queryClaudeSdk({
    prompt: userPrompt,
    systemPrompt,
    toolNames,
    maxTurns: options?.maxRounds ?? 20,
    model: options?.model,
    effort: options?.effort,
    taskBudgetTokens,
    abortSignal: options?.signal,
    skipBreakerOnCallerAbort: true,
    costLedger: options?.costLedger,
    ...(options?.trace && { trace: options.trace, gatesStopHook: false }),
  });

  const { syntheticMessages, exitReason } = sdkSyntheticMessages(
    result,
    systemPrompt,
    userPrompt,
  );

  return {
    content: result.text,
    messages: syntheticMessages,
    totalUsage: {
      prompt_tokens: result.usage.promptTokens,
      completion_tokens: result.usage.completionTokens,
      // v8 S4 phase 2: emit only when nonzero (matches openai-path shape).
      ...(result.usage.cacheReadTokens > 0 && {
        cache_read_tokens: result.usage.cacheReadTokens,
      }),
      ...(result.usage.cacheCreationTokens > 0 && {
        cache_creation_tokens: result.usage.cacheCreationTokens,
      }),
    },
    toolRepairs: [],
    exitReason,
    roundsCompleted: result.numTurns,
    contextPressure: 0,
    model: result.model,
    // Same costAuthoritative pattern as the infer() path: omit costUsd on
    // abort/timeout so the dispatcher's optional-spread falls back to
    // calculateCost() over the accumulated tokens instead of writing $0.
    ...(result.costAuthoritative && { costUsd: result.costUsd }),
  };
}

/** The system prompt, user prompt and tool names an inferWithTools call hands the SDK. */
function sdkInferWithToolsPrompts(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  options: Parameters<typeof queryClaudeSdkAsInferWithTools>[3],
) {
  const flat = flattenMessagesForSdk(messages);
  const systemPrompt = flat.systemPrompt;
  // v7.9 audit M1 partial: surface compressionContext on the SDK path by
  // prepending it to the user prompt. The openai-path uses it mid-loop for
  // wrap-up compaction, which we can't replicate without SDK token counters,
  // but at least the signal reaches the model instead of being silently
  // discarded.
  const userPrompt = options?.compressionContext
    ? `${options.compressionContext}\n\n---\n\n${flat.userPrompt}`
    : flat.userPrompt;
  const toolNames = tools.map((t) => t.function.name);
  return { systemPrompt, userPrompt, toolNames };
}

/** The API-side task budget for an inferWithTools call, when pacing is enabled. */
function sdkTaskBudgetTokens(
  options: Parameters<typeof queryClaudeSdkAsInferWithTools>[3],
) {
  // V8.5 Phase 3.4 (flag-gated, dormant by default): map the caller's
  // tokenBudget — which previously had NO enforcement on the SDK path
  // (only the 15-minute timeout and maxTurns ceiling) — to the API-side
  // task budget so the model paces itself and wraps up gracefully.
  // Executor already passes TOKEN_BUDGET_HEAVY; fast-runner its own budget.
  const taskBudgetTokens =
    process.env.TASK_BUDGET_PACING_ENABLED === "true" && options?.tokenBudget
      ? options.tokenBudget
      : undefined;
  return taskBudgetTokens;
}

/** The synthetic system/user/assistant history and exit reason an inferWithTools caller receives. */
function sdkSyntheticMessages(
  result: ClaudeSdkResult,
  systemPrompt: string,
  userPrompt: string,
) {
  // Build a synthetic assistant turn with all tool calls collapsed into one
  // message. Downstream consumers walk messages[].tool_calls to extract names;
  // this preserves that contract even though the real turn structure is lost.
  // IDs include a timestamp nonce to avoid collisions when two runs in the
  // same task are logged together (audit m5).
  const nonce = Date.now().toString(36);
  const syntheticAssistant = {
    role: "assistant" as const,
    content: result.text,
    ...(result.toolCalls.length > 0
      ? {
          // Prefer toolCallsWithArgs (carries the SDK's `input` payload) so
          // downstream consumers reading messages[].tool_calls[].function.arguments
          // see real args, not the legacy "{}" placeholder. Fall back to the
          // name-only list when the structured field isn't present.
          tool_calls: (result.toolCallsWithArgs ?? result.toolCalls).map(
            (entry, i) => {
              const name = typeof entry === "string" ? entry : entry.name;
              const args =
                typeof entry === "string"
                  ? "{}"
                  : (() => {
                      try {
                        return JSON.stringify(entry.input ?? {});
                      } catch {
                        return "{}";
                      }
                    })();
              return {
                id: `sdk_call_${nonce}_${i}`,
                type: "function" as const,
                function: { name, arguments: args },
              };
            },
          ),
        }
      : {}),
  } as ChatMessage;

  const syntheticMessages: ChatMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
    syntheticAssistant,
  ];

  // exitReason maps: SDK normal completion → "stop". queryClaudeSdk emits
  // TWO distinct STATUS markers on terminal errors (see the error branch in
  // the main loop): "STATUS: BLOCKED" only when there is zero streamed text,
  // and "STATUS: DONE_WITH_CONCERNS" when streaming text exists. Timeouts
  // prepend "[timeout after ...]". All three are non-stop exit conditions
  // and any future caller that branches on exitReason must see the
  // distinction. Audit C2 follow-up — the old check only hit BLOCKED.
  const exitReason =
    result.text.includes("STATUS: BLOCKED") ||
    result.text.includes("STATUS: DONE_WITH_CONCERNS") ||
    result.text.startsWith("[timeout")
      ? "max_rounds"
      : "stop";
  return { syntheticMessages, exitReason };
}
