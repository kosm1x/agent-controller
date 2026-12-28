/**
 * Trace events for ruling-3c refusals (combined audit 2026-10-03, should-fix 2).
 *
 * Every decision point emits a trace event visible in the dashboard SSE
 * stream: a tool call refused for a secret reference / rendered placeholder,
 * and a model request not sent because the outbound scrub could not run.
 * Also the `tool.completed` row of every finished registry tool call, and the
 * `tool.secret_ref_used` row of every use of a stored credential.
 * Keyed by the run's task id (execution context first, then the run-tool
 * context); outside a run there is no timeline to write to, so nothing is
 * emitted, except one of these two rows whose caller names the task.
 * Best-effort: `emitTraceEvent` never throws.
 */

import { emitTraceEvent } from "../observability/task-trace.js";
import { currentExecutionContext } from "../inference/execution-context.js";
import { currentRunTaskId } from "../tools/rule-of-two.js";

/** Why a call carrying a secret reference or placeholder was refused. */
export type SecretRefRefusalReason =
  /** A rendered `[oculto · …]` placeholder the call cannot carry. */
  | "rendered_placeholder"
  /** `$SECRET_X` / `{{SECRET_X}}` naming no stored credential. */
  | "unknown_name"
  /** A `${…SECRET_…}` shell expansion other than the bare `${SECRET_X}`. */
  | "shell_expansion";

function traceTaskId(): string | undefined {
  return currentExecutionContext()?.taskId ?? currentRunTaskId();
}

export function traceSecretRefRefused(
  tool: string,
  reason: SecretRefRefusalReason,
  stage: "pre_gate" | "execute",
  /** The caller's own task id when it holds one (the per-task executor). */
  taskIdHint?: string,
): void {
  const taskId = taskIdHint ?? traceTaskId();
  if (!taskId) return;
  emitTraceEvent({
    taskId,
    name: "tool.secret_ref_refused",
    tool,
    attrs: { tool, reason, stage },
  });
}

/** How the destination of a credential relates to the site it was first used with. */
export type SecretRefBinding =
  /** In a shell command: the destination is not known. */
  | "command"
  /** A template tool call without a known host. */
  | "no_host"
  /** No site was recorded for this name: this host becomes it. */
  | "first"
  | "same"
  | "other";

/** One use of a stored credential: its name and host names only, never a value or a URL. */
export function traceSecretRefUsed(
  tool: string,
  ref: string,
  binding: SecretRefBinding,
  host?: string,
  /** The recorded site, when the host is another one. */
  boundHost?: string,
  /** The task the call is attributed to; read only when no context has one. */
  taskIdHint?: string,
): void {
  const taskId = traceTaskId() ?? taskIdHint;
  if (!taskId) return;
  emitTraceEvent({
    taskId,
    name: "tool.secret_ref_used",
    tool,
    attrs: {
      tool,
      ref,
      binding,
      ...(host !== undefined && { host }),
      ...(boundHost !== undefined && { bound_host: boundHost }),
    },
  });
}

/**
 * One finished registry tool call: its duration and, for a text result, its
 * length. Names, numbers, flags and words of closed lists only — never an
 * argument value, the result text or an error text.
 */
export function traceToolCompleted(
  tool: string,
  latencyMs: number,
  outcome: "ok" | "error" | "thrown",
  resultChars?: number,
  /** The task the call is attributed to; read only when no context has one. */
  taskIdHint?: string,
  /** More attributes of the call; they never replace the two written here. */
  extra?: Readonly<Record<string, string | number | boolean>>,
): void {
  const taskId = traceTaskId() ?? taskIdHint;
  if (!taskId) return;
  emitTraceEvent({
    taskId,
    name: "tool.completed",
    tool,
    latencyMs,
    attrs: {
      ...extra,
      outcome,
      ...(resultChars !== undefined && { result_chars: resultChars }),
    },
  });
}

/** `where`: which choke point refused to send (no detail of the cause). */
export function traceScrubUnavailable(
  where: "openai" | "claude_sdk" | "claude_sdk_tool_error",
): void {
  const taskId = traceTaskId();
  if (!taskId) return;
  emitTraceEvent({
    taskId,
    name: "inference.scrub_unavailable",
    attrs: { where },
  });
}
