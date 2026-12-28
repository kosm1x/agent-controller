/**
 * Per-task tool executor — wraps toolRegistry.execute() with context-aware
 * destructive lock checks.
 *
 * The toolRegistry becomes a read-only singleton for tool definitions,
 * validation, and fuzzy matching. Mutable per-task state (destructive locks,
 * memory rate limits) lives in the TaskExecutionContext.
 *
 * v5.0 S2: enables safe concurrent task execution.
 */

import type { TaskExecutionContext } from "../inference/execution-context.js";
import type { ToolRegistry } from "./registry.js";
import { recordFailedWrite } from "./registry.js";
import type { ToolExecutor } from "../inference/adapter.js";
import { createLogger } from "../lib/logger.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { resolveRenderedPlaceholders } from "../lib/secret-refs.js";
import { traceSecretRefRefused } from "../lib/secret-ref-trace.js";
import { recordMutationFromResult } from "../db/task-mutations.js";
import {
  NOT_OUTSIDE_CONTENT,
  OUTWARD_TOOLS,
  previousTurnTools,
  priorRunTools,
} from "./rule-of-two.js";

import { existsSync } from "fs";

const log = createLogger("task-executor");

// ---------------------------------------------------------------------------
// Pre-flight verification (v6.4 H2)
// ---------------------------------------------------------------------------

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Check preconditions before executing a critical tool.
 * Returns an error string if precondition fails, null if OK.
 */
function checkPreflight(
  name: string,
  args: Record<string, unknown>,
): string | null {
  switch (name) {
    case "gmail_send": {
      const to = args.to as string | undefined;
      const body = args.body as string | undefined;
      if (to && !EMAIL_RE.test(to)) {
        return `Pre-flight failed: invalid email address "${to}"`;
      }
      if (body && body.length < 20) {
        return `Pre-flight failed: email body too short (${body.length} chars). Likely truncated or incomplete.`;
      }
      return null;
    }
    case "git_push":
    case "git_commit": {
      const cwd = args.cwd as string | undefined;
      if (cwd && !existsSync(cwd)) {
        return `Pre-flight failed: working directory "${cwd}" does not exist`;
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * CCP9: Generate a lightweight fingerprint from tool args for scope-bounded approval.
 * Deterministic: sorted keys, first 64 chars. Used to scope destructive unlocks
 * to the specific target the user approved.
 */
export function argsFingerprint(args: Record<string, unknown>): string {
  const sorted = Object.keys(args)
    .sort()
    .map((k) => `${k}:${String(args[k] ?? "").slice(0, 20)}`)
    .join("|");
  return sorted.slice(0, 64);
}

// ---------------------------------------------------------------------------
// Confirmation gate (CCP5+CCP9) — the ONE implementation. Called by the
// per-task executor below (openai path), by the Claude SDK MCP bridge
// (`wrapTool` in inference/claude-sdk.ts, the production path) and by the
// planner's openai-path tool executor (`gatedExecute` in prometheus/executor.ts).
// ---------------------------------------------------------------------------

/**
 * google_workspace_cli read methods (operator ruling R2, 2026-09-29): the
 * tool's `method` arg is the Discovery method name (`list`, `get`,
 * `searchContacts`, `getBatchGet`, …). An ALLOW-list — any other method,
 * a missing one, or `--help` spelled differently asks.
 */
const GWS_READ_METHOD_RE =
  /^(?:--help|(?:list|get|search|batchGet)(?:[A-Z][A-Za-z]*)?)$/;

/** A plain gws command word — never a flag (`--x`) or helper (`+send`). */
const GWS_SEGMENT_RE = /^[a-z][A-Za-z0-9]*$/;

/**
 * A google_workspace_cli call is a read only when EVERY argv word it builds
 * is plain: `service` and each `resource.split(".")` segment become argv
 * words BEFORE `method` (audit 2026-09-30 C1: `resource:"+send.--space…"`
 * with `method:"list"` posts a message), and a `json` body is a write.
 * An empty resource adds no word (service-level `--help`).
 */
function isGwsReadCall(args: Record<string, unknown>): boolean {
  const { service, resource, method } = args;
  return (
    typeof method === "string" &&
    GWS_READ_METHOD_RE.test(method) &&
    typeof service === "string" &&
    GWS_SEGMENT_RE.test(service) &&
    typeof resource === "string" &&
    (resource === "" ||
      resource.split(".").every((seg) => GWS_SEGMENT_RE.test(seg))) &&
    args.json === undefined
  );
}

/**
 * Per-tool "does THIS call need the operator's yes" predicates for high-risk
 * tools whose read calls are harmless. A tool without an entry always asks.
 */
const CONFIRMATION_PREDICATES: Readonly<
  Record<string, (args: Record<string, unknown>) => boolean>
> = {
  google_workspace_cli: (args) => !isGwsReadCall(args),
};

/**
 * Declared tools that hand THEIR runs a tool set the caller picks, so a
 * low tier says nothing about what those runs can reach: `schedule_task`
 * (a new schedule with any tools) and `batch_decompose` (sub-tasks with
 * any tools, inheriting the run's interactive=false).
 */
const TOOL_SET_CARRIERS: ReadonlySet<string> = new Set([
  "schedule_task",
  "batch_decompose",
]);

/**
 * A tool whose runs can reach ANY tool, so its tier says nothing: a declared
 * tool-set carrier, or a name the registry does not know (an MCP tool whose
 * server has not loaded, a typo, a future tool — its tier is unknown).
 */
export function isToolSetCarrier(
  registry: Pick<ToolRegistry, "has">,
  name: string,
): boolean {
  return TOOL_SET_CARRIERS.has(name) || !registry.has(name);
}

/** High-risk by tier, or a carrier / unregistered name (see above). */
export function isUnattendedRisky(
  registry: Pick<ToolRegistry, "getEffectiveRiskTier" | "has">,
  name: string,
): boolean {
  return (
    registry.getEffectiveRiskTier(name) === "high" ||
    isToolSetCarrier(registry, name)
  );
}

/**
 * Tools that are not marked read-only and that a schedule may carry without
 * the operator's yes unless `isUnattendedRisky` flags them: the agent's own
 * knowledge-base file writes and its memory store. Any other tool that is
 * not marked read-only needs it.
 */
export const SCHEDULE_APPROVAL_EXEMPT: ReadonlySet<string> = new Set([
  "jarvis_file_write",
  "jarvis_file_update",
  "jarvis_file_move",
  "jarvis_files_batch_write",
  "memory_store",
]);

/**
 * Tools that carry the confirmation mark under a tier that is not high: for
 * these the mark alone does not ask in chat, and the other rules of the gate
 * apply to them unchanged.
 */
export const MARKED_TOOLS_NOT_ASKED_IN_CHAT: ReadonlySet<string> = new Set([
  "gemini_image",
  "calendar_create",
  "calendar_update",
]);

/** Tools without the confirmation mark that ask in chat as a marked tool does. */
export const UNMARKED_TOOLS_ASKED_IN_CHAT: ReadonlySet<string> = new Set([
  "gemini_upload",
]);

/**
 * Whether `name` asks for its confirmation mark: the registry marks it as
 * needing confirmation and it is not in MARKED_TOOLS_NOT_ASKED_IN_CHAT, or it
 * is in UNMARKED_TOOLS_ASKED_IN_CHAT.
 */
function asksInChatForMark(
  registry: Pick<ToolRegistry, "annotationsOf">,
  name: string,
): boolean {
  return registry.annotationsOf(name)?.requiresConfirmation === true
    ? !MARKED_TOOLS_NOT_ASKED_IN_CHAT.has(name)
    : UNMARKED_TOOLS_ASKED_IN_CHAT.has(name);
}

/**
 * The tools a `schedule_task` call would hand to its unattended runs that
 * need the operator's yes when the schedule is created: the declared
 * `tools`, plus `gmail_send` when it delivers by email (dynamic.ts adds it
 * to every email/both run), each judged by the registry — never by the
 * prompt text. A tool counts when `isUnattendedRisky` says so (high tier, a
 * tool-set carrier, or a name that is not registered), or when the registry
 * does not mark it read-only and it is not in SCHEDULE_APPROVAL_EXEMPT.
 */
export function scheduledToolsNeedingApproval(
  registry: Pick<
    ToolRegistry,
    "getEffectiveRiskTier" | "has" | "annotationsOf"
  >,
  args: Record<string, unknown>,
): string[] {
  const declared = Array.isArray(args.tools)
    ? args.tools.filter((t): t is string => typeof t === "string")
    : [];
  if (args.delivery === "email" || args.delivery === "both") {
    declared.push("gmail_send");
  }
  return [...new Set(declared)].filter(
    (t) =>
      isUnattendedRisky(registry, t) ||
      (registry.annotationsOf(t)?.readOnlyHint !== true &&
        !SCHEDULE_APPROVAL_EXEMPT.has(t)),
  );
}

/**
 * The reverse of CONFIRMATION_PREDICATES: a tool that is NOT high-risk asks
 * for THIS call (a schedule carrying a tool `scheduledToolsNeedingApproval`
 * names asks once, at creation; its runs stay unattended). Each entry
 * returns the tools it found (empty = no escalation). A Map, so only a
 * listed tool name can match.
 */
const CONFIRMATION_ESCALATIONS: ReadonlyMap<
  string,
  (
    args: Record<string, unknown>,
    registry: Pick<
      ToolRegistry,
      "getEffectiveRiskTier" | "has" | "annotationsOf"
    >,
  ) => string[]
> = new Map([
  [
    "schedule_task",
    (args, registry) => scheduledToolsNeedingApproval(registry, args),
  ],
]);

/**
 * A background run (scheduled, ritual, batch child, API interactive:false)
 * cannot create a schedule carrying a risky tool: nobody is there to say
 * "sí", and the schedule would run it unattended from then on.
 */
export function noConfirmBackgroundScheduleError(tools: string[]): string {
  return `Un schedule que usa herramientas que requieren la aprobación del operador (${tools.join(", ")}) solo puede crearse desde la conversación del operador, donde se confirma. Esta tarea en segundo plano no puede crearlo. No se ejecutó.`;
}

/**
 * Re-audit should-fix (2026-10-03): an API task (interactive, no chat, not
 * A2A) asked to create a schedule carrying a risky tool. Not "en segundo
 * plano" (it is not a background run) and no `interactive: false` hint —
 * resubmitting that way is refused too (`noConfirmBackgroundScheduleError`).
 */
export function noConfirmApiScheduleError(tools: string[]): string {
  return `Un schedule que usa herramientas que requieren la aprobación del operador (${tools.join(", ")}) solo puede crearse desde la conversación del operador, donde se confirma. Esta tarea no tiene esa conversación, así que no puede crearlo (tampoco como tarea no interactiva). No se ejecutó.`;
}

/**
 * Operator ruling 2026-10-03 (batch_decompose): a sub-task of a background
 * run used a high-risk tool or a carrier that run's schedule did not declare.
 */
export function undeclaredToolError(tool: string): string {
  return `La herramienta ${tool} requiere la aprobación del operador y el schedule de esta tarea en segundo plano no la declaró, así que esta sub-tarea no puede usarla. No se ejecutó.`;
}

/**
 * Operator ruling R6: an interactive task that cannot ask (API/A2A task —
 * no chat) is refused; the hint tells the API caller how to run it.
 */
export const NO_CONFIRM_CHANNEL_ERROR =
  "Esta acción de alto riesgo requiere confirmación del operador y esta tarea no tiene una conversación donde pedirla. No se ejecutó. Pídela en una conversación directa con Jarvis, o envía la tarea como no interactiva (interactive: false).";

/**
 * The same refusal for a run that answers a chat but cannot ask (non-owner
 * sender, sub-task, retry): no API hint — it can reach any sender (S3).
 */
export const NO_CONFIRM_IN_CHAT_ERROR =
  "Esta acción requiere la confirmación del operador y no puede pedirse desde aquí. No se ejecutó.";

/**
 * The same refusal for an A2A task (round 3): a peer agent cannot resubmit
 * with `interactive: false`, so no API hint.
 */
export const NO_CONFIRM_A2A_ERROR =
  "Esta acción requiere la confirmación del operador y una tarea A2A no tiene dónde pedirla. No se ejecutó.";

/** Tools that never run unattended: no schedule and no declaration stands in for the operator's yes. */
export const NEVER_UNATTENDED_TOOLS: ReadonlySet<string> = new Set([
  "memory_forget",
]);

/** A background run called a tool of NEVER_UNATTENDED_TOOLS. */
export const NO_FORGET_IN_BACKGROUND_ERROR =
  "Olvidar algo de la memoria requiere que el operador esté presente en el chat y lo confirme ahí. Esta tarea en segundo plano no puede hacerlo. No se ejecutó.";

/**
 * Outward tools that publish or push: a chat run that cannot ask the operator
 * is refused them after a read of outside content. Only names that are not
 * high-risk by tier; a high-risk tool is refused there anyway.
 */
const PUBLISH_OR_PUSH_TOOLS: ReadonlySet<string> = new Set([
  "wp_publish",
  "wp_media_upload",
  "wp_settings",
  "wp_plugins",
  "git_push",
  "gh_create_pr",
  "gh_repo_create",
]);

export type ConfirmationGateDecision =
  | { action: "proceed" }
  | { action: "confirm"; reason?: "outside_read" }
  | {
      action: "refuse";
      error: string;
      reason?: "undeclared_tool" | "outside_read";
    };

/**
 * True when a tool that reached the registry earlier in this run's tool
 * session, or in the chat thread's previous turn (its text is still in the
 * conversation), takes outside content: it carries the untrusted-input flag
 * and is not in NOT_OUTSIDE_CONTENT. False outside a run and for a name the
 * registry does not know.
 */
function readOutsideContent(
  registry: Pick<ToolRegistry, "annotationsOf">,
): boolean {
  return [...(priorRunTools() ?? []), ...previousTurnTools()].some(
    (n) =>
      !NOT_OUTSIDE_CONTENT.has(n) &&
      registry.annotationsOf(n)?.untrustedInputHint === true,
  );
}

/**
 * Decide whether a tool call may run now.
 * - batch child of a background run, a risky tool its run did not declare:
 *   refuse, with `reason: "undeclared_tool"`.
 * - any other non-interactive run, a tool of NEVER_UNATTENDED_TOOLS: refuse,
 *   whatever its arguments.
 * - non-interactive run (scheduled, ritual, reflection): proceed — the
 *   schedule itself is the prior authorization — except a new schedule
 *   carrying a tool that needs approval, which nobody authorized: refuse.
 * - not high-risk, an outward tool (OUTWARD_TOOLS), a context that can ask
 *   and is not unattended, and a tool that takes outside content reached the
 *   registry earlier in the run's tool session or in the previous chat turn
 *   (readOutsideContent): handled like a high-risk call below, and an ask
 *   carries `reason: "outside_read"`.
 * - not high-risk, a context that can ask and is not unattended, and a tool
 *   that asks for its confirmation mark (asksInChatForMark): handled
 *   like a high-risk call below, with no reason unless the bullet above
 *   applies too.
 * - not high-risk, a tool of PUBLISH_OR_PUSH_TOOLS, a chat run that cannot
 *   ask, and an earlier read of outside content, in this run or the previous
 *   chat turn (readOutsideContent): handled like a high-risk call below, and a
 *   refusal carries `reason: "outside_read"`.
 * - not high-risk (unless CONFIRMATION_ESCALATIONS says this call is — a
 *   schedule carrying a tool that needs approval — or a bullet above
 *   applies), a read call of a mixed tool (R2), or already unlocked: proceed.
 * - the context can ask (fast runner on a router-tracked operator root):
 *   confirm (ask first).
 * - anything else cannot ask — API/A2A task, non-owner sender, sub-task,
 *   retry, a runner that does not surface the ask: refuse (R6, audit
 *   2026-09-30 C2/W3).
 * No text matching on the operator's message — an instruction in the
 * request is never a confirmation (R3).
 */
export function confirmationGate(
  registry: Pick<
    ToolRegistry,
    "getEffectiveRiskTier" | "has" | "annotationsOf"
  >,
  context: Pick<
    TaskExecutionContext,
    "interactive" | "isDestructiveUnlocked" | "canAskOperator" | "chatOrigin"
  > &
    Partial<
      Pick<
        TaskExecutionContext,
        "a2aOrigin" | "inheritedDeclaredTools" | "unattended"
      >
    >,
  name: string,
  args: Record<string, unknown>,
): ConfirmationGateDecision {
  if (!context.interactive) {
    // Operator ruling 2026-10-03: a sub-task of a background run (batch
    // child) may not reach a risky tool its run did not declare. A read
    // call of a mixed tool (CONFIRMATION_PREDICATES) is not risky.
    const declared = context.inheritedDeclaredTools;
    if (
      declared !== undefined &&
      !declared.includes(name) &&
      isUnattendedRisky(registry, name) &&
      CONFIRMATION_PREDICATES[name]?.(args) !== false
    ) {
      return {
        action: "refuse",
        error: undeclaredToolError(name),
        reason: "undeclared_tool",
      };
    }
    if (NEVER_UNATTENDED_TOOLS.has(name)) {
      return { action: "refuse", error: NO_FORGET_IN_BACKGROUND_ERROR };
    }
    const risky = CONFIRMATION_ESCALATIONS.get(name)?.(args, registry) ?? [];
    return risky.length > 0
      ? { action: "refuse", error: noConfirmBackgroundScheduleError(risky) }
      : { action: "proceed" };
  }
  let escalated: string[] = [];
  let reason: "outside_read" | undefined;
  if (registry.getEffectiveRiskTier(name) !== "high") {
    escalated = CONFIRMATION_ESCALATIONS.get(name)?.(args, registry) ?? [];
    if (!escalated.length) {
      const canAskHere = context.canAskOperator && !context.unattended;
      const refusedHere =
        context.chatOrigin &&
        !context.canAskOperator &&
        PUBLISH_OR_PUSH_TOOLS.has(name);
      const outsideRead =
        ((canAskHere && OUTWARD_TOOLS.has(name)) || refusedHere) &&
        readOutsideContent(registry);
      if (
        !outsideRead &&
        !(canAskHere && asksInChatForMark(registry, name))
      ) {
        return { action: "proceed" };
      }
      if (outsideRead) reason = "outside_read";
    }
  }
  const predicate = CONFIRMATION_PREDICATES[name];
  if (predicate && !predicate(args)) return { action: "proceed" };
  if (context.isDestructiveUnlocked(name, argsFingerprint(args))) {
    return { action: "proceed" };
  }
  if (!context.canAskOperator) {
    return {
      action: "refuse",
      error: context.chatOrigin
        ? NO_CONFIRM_IN_CHAT_ERROR
        : context.a2aOrigin
          ? NO_CONFIRM_A2A_ERROR
          : escalated.length > 0
            ? // An escalated schedule: `interactive: false` is refused too.
              noConfirmApiScheduleError(escalated)
            : NO_CONFIRM_CHANNEL_ERROR,
      ...(reason && { reason }),
    };
  }
  return reason ? { action: "confirm", reason } : { action: "confirm" };
}

/**
 * Operator ruling 2026-10-03: record an undeclared-tool refusal on the run
 * (the dispatcher fails the run from it) and put it on the trace timeline.
 */
export function noteUndeclaredRefusal(
  context: Pick<TaskExecutionContext, "taskId" | "recordUndeclaredRefusal">,
  name: string,
  origin?: string,
): void {
  context.recordUndeclaredRefusal(name);
  emitTraceEvent({
    taskId: context.taskId,
    name: "tool.gated",
    tool: name,
    attrs: {
      decision: "refused_undeclared",
      ...(origin !== undefined && { origin }),
    },
  });
}

/**
 * Combined audit 2026-10-03 (should-fix 3): the registry refuses a call whose
 * arguments carry a rendered `[oculto · …]` placeholder it cannot resolve
 * (`resolveRenderedPlaceholders`). When the confirmation gate would ask the
 * operator, run that same rule FIRST: otherwise the operator sees a card,
 * approves, and the approved call is refused anyway. Returns the registry's
 * `{error}` text, or null to go on. Only consulted for a call the gate would
 * confirm, so it is judged as a non-read-only call (a read-only tool is never
 * gated). A failure to build the index here is not a refusal: the registry
 * makes that decision again at execution.
 */
export function placeholderRefusalBeforeGate(
  name: string,
  args: Record<string, unknown>,
  taskId?: string,
): string | null {
  let r: ReturnType<typeof resolveRenderedPlaceholders>;
  try {
    r = resolveRenderedPlaceholders(name, args, false);
  } catch {
    return null;
  }
  if (!("error" in r)) return null;
  traceSecretRefRefused(name, "rendered_placeholder", "pre_gate", taskId);
  return r.error;
}

/**
 * The per-task memory_store limit, counted on the run's execution context:
 * null when the call may run (a memory_store call is then counted), else the
 * refusal, recorded as a failed write of the current run (nothing outside a
 * run). Used by the tool loop below and by the SDK bridge (claude-sdk.ts
 * `wrapTool`).
 */
export function memoryStoreLimitRefusal(
  context: Pick<TaskExecutionContext, "tryMemoryStore" | "getMemoryStoreLimit">,
  name: string,
  args: Record<string, unknown>,
): string | null {
  if (name !== "memory_store" || context.tryMemoryStore()) return null;
  const refused = JSON.stringify({
    error: `Memory store limit reached (${context.getMemoryStoreLimit()}/task): nothing was stored. Further memory_store calls in this task are refused too.`,
  });
  recordFailedWrite(name, args, refused);
  return refused;
}

/**
 * Tool result for a gated call that did not fit on the pending card (the
 * card's add answered "full"): it is neither on the card nor executed.
 */
const CONFIRMATION_CARD_FULL_ERROR =
  "La confirmación pendiente ya tiene el máximo de acciones: esta acción NO se añadió y NO se ejecutó, y no se ejecutará aunque el usuario confirme. No digas que se hará; pídela de nuevo después de que el usuario responda a la confirmación pendiente.";

/**
 * Create a per-task executor that delegates to toolRegistry but uses the
 * task's own execution context for destructive lock checks and memory
 * rate limiting.
 */
export function createTaskExecutor(
  registry: ToolRegistry,
  context: TaskExecutionContext,
): ToolExecutor {
  return async (
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> => {
    // CCP5+CCP9: a call the gate asks about ("confirm") requires user approval.
    // Multi-turn confirmation flow: tool returns CONFIRMATION_REQUIRED →
    // LLM asks user → task completes → pending stored → user confirms →
    // router executes directly on next message. Pattern from Executor.
    // Bypass: non-interactive tasks (scheduled, rituals) have no user to confirm —
    // the schedule itself serves as prior authorization. Not for a tool of
    // NEVER_UNATTENDED_TOOLS: the gate refuses it there.
    const gate = confirmationGate(registry, context, name, args);
    if (gate.action === "refuse" && gate.reason === "undeclared_tool") {
      noteUndeclaredRefusal(context, name);
    }
    if (gate.action === "refuse") {
      log.info(
        { tool: name, taskId: context.taskId },
        gate.reason === "undeclared_tool"
          ? "tool refused — not declared by the run's schedule"
          : "tool refused — no conversation to confirm in",
      );
      return JSON.stringify({ error: gate.error });
    }
    if (gate.action === "confirm") {
      // No card for a call the registry would refuse after the approval;
      // recorded as the registry records that refusal.
      const refused = placeholderRefusalBeforeGate(name, args, context.taskId);
      if (refused !== null) {
        recordFailedWrite(name, args, refused);
        return refused;
      }
      // Store the pending operation so the router can execute it on
      // confirmation; a later ask in the same run joins the same card. A
      // repeat of a call already on the card and an ask past the card's
      // limit are not added; the latter is refused, as it will not run.
      if (context.getPendingConfirmation()) {
        if (context.addPendingConfirmation(name, args) === "full") {
          log.info(
            { tool: name, taskId: context.taskId },
            "tool refused — the pending confirmation card is full",
          );
          return JSON.stringify({ error: CONFIRMATION_CARD_FULL_ERROR });
        }
      } else {
        context.setPendingConfirmation(name, args);
      }
      log.info(
        { tool: name, taskId: context.taskId },
        gate.reason
          ? "outward tool after an outside read requires confirmation — pausing for user approval"
          : "tool requires confirmation — pausing for user approval",
      );
      return JSON.stringify({
        error: "CONFIRMATION_REQUIRED",
        message:
          "Esta acción requiere confirmación del usuario. " +
          "Presenta lo que vas a hacer y pregunta: '¿Procedo?' o '¿Lo envío?' " +
          "El usuario confirmará en el siguiente mensaje y la acción se ejecutará automáticamente.",
        tool: name,
      });
    }

    // Memory store rate limiting via context
    const memoryRefused = memoryStoreLimitRefusal(context, name, args);
    if (memoryRefused !== null) return memoryRefused;

    // v6.4 H2: Pre-flight verification on critical tools.
    // Check preconditions BEFORE execution to prevent cryptic failures.
    const preflightError = checkPreflight(name, args);
    if (preflightError) {
      log.warn({ tool: name, taskId: context.taskId }, preflightError);
      return JSON.stringify({ error: preflightError });
    }

    // Delegate actual execution to the registry (read-only singleton)
    const result = await registry.execute(name, args);

    // v6.2 S3: Record file mutations after successful tool execution.
    // Centralized so individual tool handlers don't need modification; the
    // error convention lives in the helper (shared with the SDK path).
    recordMutationFromResult(context.taskId, name, args, result);

    return result;
  };
}
