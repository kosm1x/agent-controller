/**
 * The extra attributes of a finished tool call's `tool.completed` record: how a
 * shell call ended and which kind of command it was, whether the full result
 * went to a file, and how many calls with the same name and arguments were
 * started earlier in this run, whatever their outcome (a call refused before it
 * ran counts too and has no record of its own). Numbers, flags and words of
 * closed lists only, never an argument value, its hash or any result text.
 */

import { argsSha256 } from "../lib/args-sha256.js";
import { commandHeads } from "../lib/command-heads.js";

/** At most this many distinct calls are counted per run. */
const REPEAT_KEYS_MAX = 500;

/** Per run: how many calls had the same tool name and arguments. */
const callCounts = new WeakMap<object, Map<string, number>>();

type CallAttrs = Record<string, string | number | boolean>;

/** The top-level fields of a JSON object text; undefined for any other text. */
function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    // not JSON: the caller treats it as a result without fields
    return undefined;
  }
}

function shellEnding(fields: Record<string, unknown> | undefined): string {
  if (typeof fields?.exit_code === "number") {
    if (fields.exit_code === 0) return "exit_zero";
    if (fields.exit_code === -2) return "time_limit";
    if (fields.exit_code === -1) return "not_run";
    return "exit_nonzero";
  }
  return fields && "error" in fields ? "refused" : "unknown";
}

/**
 * Counts this call and returns how many earlier ones in the run were the same.
 * Called before the tool runs, with the arguments as the model sent them (no
 * stored credential filled in). `runKey` is the run's context object; without
 * one nothing is counted. A new call past REPEAT_KEYS_MAX is not stored. Both
 * return 0, and so does any failure: never throws.
 */
export function countEarlierSameCalls(
  name: string,
  args: Record<string, unknown>,
  runKey: object | undefined,
): number {
  if (!runKey) return 0;
  try {
    let counts = callCounts.get(runKey);
    if (!counts) callCounts.set(runKey, (counts = new Map()));
    const key = `${name}\n${argsSha256(args)}`;
    const earlier = counts.get(key) ?? 0;
    if (earlier > 0 || counts.size < REPEAT_KEYS_MAX) counts.set(key, earlier + 1);
    return earlier;
  } catch {
    // best-effort: arguments that cannot be hashed are not counted
    return 0;
  }
}

/**
 * The attributes that apply to this call, or undefined when none does. `args`
 * are the arguments as the model sent them, before any stored credential is
 * filled in. `earlier` is what `countEarlierSameCalls` returned for this call.
 * Never throws.
 */
export function callRecordAttrs(
  name: string,
  args: Record<string, unknown>,
  result: unknown,
  earlier: number,
): CallAttrs | undefined {
  if (typeof result !== "string") return undefined;
  const attrs: CallAttrs = {};
  try {
    const shell = name === "shell_exec";
    const fields =
      shell || result.includes('"full_content_path"') ? parseObject(result) : undefined;
    if (shell) {
      attrs.ending = shellEnding(fields);
      if (typeof fields?.exit_code === "number") attrs.exit_code = fields.exit_code;
      if (typeof args.command === "string" && args.command !== "")
        attrs.heads = commandHeads(args.command);
    }
    if (typeof fields?.full_content_path === "string" && fields.full_content_path !== "")
      attrs.moved_out = true;
    if (earlier > 0) attrs.repeat_n = earlier;
  } catch {
    // best-effort: a lost attribute must not change the call or its result
  }
  return Object.keys(attrs).length > 0 ? attrs : undefined;
}
