/**
 * The context a mined or rated tool-selection case is probed with: the tool
 * list of the request the case came from, the stored exchanges of that
 * request's thread that existed before it, and the CURRENT code's system
 * prompt for that tool list (so a prompt change under test is what the probe
 * sees), in the two places the fast runner's SDK path sends it: the cacheable
 * system text (`system.stable`) and the pieces it puts at the head of the
 * user prompt (`system.variable`).
 *
 * Pure assembly over a read-only view of the store: every outside thing comes
 * in through `deps` (the paid check passes `loadProbeContextDeps`, whose
 * database handle is the check's snapshot). Nothing here writes, emits or
 * calls the network, and no result field other than `system` and `history`
 * holds text of a case.
 */

import { createHash } from "node:crypto";
import type { CaseSourceGroup, SandboxConfig } from "./types.js";
import { parseExchanges, type Turn } from "./jev-scope-chain.js";

/** Why a case gets no request context. */
export type ProbeContextReason =
  "no_source" | "source_gone" | "erased" | "ambiguous" | "no_tools";

/**
 * True for a reason that leaves the case out of the probe (only `erased`);
 * a case with any other reason is probed from its own message.
 */
export function leavesCaseOut(reason: ProbeContextReason): boolean {
  return reason === "erased";
}

/** What `resolveCaseSource` can answer besides a task id. */
export type CaseSourceReason = Extract<
  ProbeContextReason,
  "no_source" | "source_gone" | "ambiguous"
>;

export type CaseSource = { taskId: string } | { reason: CaseSourceReason };

/** The fields of a loaded case this module reads. */
export interface ProbeCaseInput {
  caseId: string;
  /** Absent = seed. */
  sourceGroup?: CaseSourceGroup;
  /** The case's `input.message`. */
  message: string;
  /** `mined_test_cases.mined_from`. */
  minedFrom?: string | null;
  /** `mined_test_cases.source_task_id`. */
  sourceTaskId?: string | null;
}

/**
 * Names of the production prompt blocks this context does not build. Fixed
 * words, never text. `org_persona` is added for a mail thread.
 */
export const PROBE_CONTEXT_GAPS = [
  "stable_profile",
  "user_facts",
  "enrichment",
  "cohort",
  "description_extras",
  "precedent",
  "jme_recall",
  "deferred_catalog",
  "denue_guard",
  "time_line",
  "reply_tail",
  "poison_verified",
  "essentials",
] as const;

export type ProbeContextGap = (typeof PROBE_CONTEXT_GAPS)[number] | "org_persona";

/** Counts for the caller's record: numbers only. */
export interface ProbeContextCounts {
  historyTurns: number;
  systemChars: number;
  toolsOffered: number;
  toolsNotRegistered: number;
}

/**
 * The system prompt as the fast runner's SDK path sends it: `stable` is the
 * cacheable system text, `variable` the pieces sent at the head of the user
 * prompt, in order.
 */
export interface ProbeSystem {
  stable: string;
  variable: string[];
}

export type ProbeContext =
  | {
      ok: true;
      system: ProbeSystem;
      history: Turn[];
      tools: string[];
      /** The request's stored tool names, deduplicated, before the registry filter that gives `tools`. */
      requestTools: string[];
      sourceTaskId: string;
      gaps: ProbeContextGap[];
      counts: ProbeContextCounts;
    }
  | {
      ok: false;
      reason: ProbeContextReason;
      /** A case with `leaveOut` is not probed at all; any other case without request context is probed from its message. */
      leaveOut: boolean;
    };

/** The statements this module runs: `prepare(sql).get / .all`, SELECTs only. */
export interface ProbeDb {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

export interface ProbeContextDeps {
  db: ProbeDb;
  /** The registry of the probing process. */
  registered: { has(name: string): boolean };
  /** The persona builder for a tool list, as `{stable, variable}` halves. */
  buildPersona(tools: string[]): { stable: string; variable: string };
  /** Appended to the stable half, as the fast runner does. */
  statusSuffix: string;
  isReadOnlyTool(name: string): boolean;
  /** The knowledge-base block of a read-only tool set (enforce rows only). */
  kbSingle(tools: string[], message: string): string | null;
  /** The knowledge-base blocks of any other tool set. */
  kbSplit(
    tools: string[],
    message: string,
  ): { stable: string | null; variable: string | null };
  /** The erase command's placeholder. */
  placeholder: string;
  isPoisoned(assistantText: string): boolean;
  scrub(text: string): string;
}

/** Stored exchanges a thread replays, newest last. */
export const HISTORY_EXCHANGES = 15;
/** An assistant reply of an exchange older than the newest one is cut here. */
export const OLDER_REPLY_CHARS = 3000;

const AUTO_RATED_CASE_PREFIX = "flywheel-auto-";
const AUTO_RATED_ORIGIN_PREFIX = "flywheel:excelente:";
const HAND_RATED_ORIGIN_PREFIX = "flywheel:task:";
const MEMORY_BANK = "mc-jarvis";

/**
 * The task a case came from.
 * - rated, hand-made from a task: the id in `mined_from`;
 * - rated, automatic (`flywheel-auto-<taskId>`): the id in the case id;
 * - mined with a stored source task: that id;
 * - mined without one: the telemetry rows whose trimmed message equals the
 *   case's (equal text means equal miner hash); exactly one task id among
 *   them, else `source_gone` (none) or `ambiguous` (more than one, a row
 *   without a task counting as another one). Nothing is written back;
 * - seed, and a rated case of neither form: `no_source`.
 */
export function resolveCaseSource(
  input: ProbeCaseInput,
  deps: Pick<ProbeContextDeps, "db">,
): CaseSource {
  if (input.sourceGroup === "flywheel") {
    const origin = input.minedFrom ?? null;
    if (origin?.startsWith(HAND_RATED_ORIGIN_PREFIX)) {
      const taskId = origin.slice(HAND_RATED_ORIGIN_PREFIX.length);
      return taskId ? { taskId } : { reason: "no_source" };
    }
    const automatic =
      origin === null || origin.startsWith(AUTO_RATED_ORIGIN_PREFIX);
    if (automatic && input.caseId.startsWith(AUTO_RATED_CASE_PREFIX)) {
      const taskId = input.caseId.slice(AUTO_RATED_CASE_PREFIX.length);
      return taskId ? { taskId } : { reason: "no_source" };
    }
    return { reason: "no_source" };
  }
  if (input.sourceGroup !== "mined") return { reason: "no_source" };
  if (input.sourceTaskId) return { taskId: input.sourceTaskId };

  const message = input.message.trim();
  if (!message) return { reason: "source_gone" };
  const rows = deps.db
    .prepare(
      `SELECT task_id, message FROM scope_telemetry WHERE instr(message, ?) > 0`,
    )
    .all(message) as Array<{ task_id: string | null; message: string }>;
  const ids = new Set<string | null>();
  for (const r of rows) if (r.message.trim() === message) ids.add(r.task_id);
  if (ids.size > 1) return { reason: "ambiguous" };
  const [taskId] = ids;
  return taskId ? { taskId } : { reason: "source_gone" };
}

/** The channel tag the stored exchanges of a thread carry. */
export function channelTagOf(threadKey: string): string {
  if (isMailThread(threadKey)) return threadKey;
  const at = threadKey.indexOf(":");
  return at === -1 ? threadKey : threadKey.slice(0, at);
}

function isMailThread(threadKey: string): boolean {
  return threadKey === "email" || threadKey.startsWith("email:");
}

function parseJson(text: string | null | undefined): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** A non-empty array of strings, else null. */
function nameList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const names = value.filter((v): v is string => typeof v === "string");
  return names.length > 0 ? names : null;
}

/**
 * The CURRENT code's system prompt for a tool list and a message, layered as
 * the fast runner does: persona stable half plus the status suffix, then the
 * knowledge-base block(s); a read-only tool set gets the single block in the
 * stable text, any other set the split blocks with the persona's variable
 * half and the variable knowledge-base block as `variable` pieces.
 */
export function buildProbeSystem(
  tools: string[],
  message: string,
  deps: Pick<
    ProbeContextDeps,
    "buildPersona" | "statusSuffix" | "isReadOnlyTool" | "kbSingle" | "kbSplit"
  >,
): ProbeSystem {
  const persona = deps.buildPersona(tools);
  const stableParts = [persona.stable + deps.statusSuffix];
  const variable: string[] = [];
  if (tools.every((t) => deps.isReadOnlyTool(t))) {
    const kb = deps.kbSingle(tools, message);
    if (kb) stableParts.push(kb);
  } else {
    const kb = deps.kbSplit(tools, message);
    if (kb.stable) stableParts.push(kb.stable);
    if (persona.variable) variable.push(persona.variable);
    if (kb.variable) variable.push(kb.variable);
  }
  return { stable: stableParts.join("\n\n"), variable };
}

/** Builds the probe context of one case; see the module comment. */
export function buildProbeContext(
  input: ProbeCaseInput,
  deps: ProbeContextDeps,
): ProbeContext {
  const fail = (reason: ProbeContextReason): ProbeContext => ({
    ok: false,
    reason,
    leaveOut: leavesCaseOut(reason),
  });
  const erased = (text: string | null | undefined): boolean =>
    typeof text === "string" && text.includes(deps.placeholder);

  const source = resolveCaseSource(input, deps);
  if ("reason" in source) return fail(source.reason);
  const { taskId } = source;

  const task = deps.db
    .prepare(
      `SELECT title, metadata, created_at FROM tasks WHERE task_id = ?`,
    )
    .get(taskId) as
    | { title: string | null; metadata: string | null; created_at: string }
    | undefined;
  if (!task) return fail("source_gone");

  const telemetry = deps.db
    .prepare(
      `SELECT message, tools_in_scope FROM scope_telemetry
        WHERE task_id = ? ORDER BY id DESC`,
    )
    .all(taskId) as Array<{ message: string; tools_in_scope: string | null }>;
  // The erase command rewrites matches inside `tasks` columns with the
  // placeholder and deletes matching telemetry and exchange rows, so the
  // placeholder is looked for in the task row only. The title is derived from
  // the message, so it counts only when the case's message does not itself
  // hold those characters.
  if (
    erased(task.metadata) ||
    (!erased(input.message) && erased(task.title))
  ) {
    return fail("erased");
  }
  const message = input.message.trim();
  const request = telemetry.find((r) => r.message.trim() === message);
  if (!request) return fail("source_gone");

  const meta = parseJson(task.metadata);
  const metaObj =
    meta !== null && typeof meta === "object"
      ? (meta as Record<string, unknown>)
      : {};
  const listed =
    nameList(metaObj.tools) ?? nameList(parseJson(request.tools_in_scope)) ?? [];
  const unique = [...new Set(listed)];
  const tools = unique.filter((t) => deps.registered.has(t));
  if (tools.length === 0) return fail("no_tools");

  const threadKey =
    typeof metaObj.threadId === "string" && metaObj.threadId
      ? metaObj.threadId
      : null;
  // A deleted earlier exchange makes `history` shorter and this module does
  // not detect it.
  const history: Turn[] = [];
  if (threadKey) {
    const exchanges = (
      deps.db
        .prepare(
          `SELECT content FROM conversations
            WHERE bank = ? AND created_at < ?
              AND EXISTS (SELECT 1 FROM json_each(tags) je WHERE je.value = ?)
            ORDER BY created_at DESC, id DESC
            LIMIT ?`,
        )
        .all(
          MEMORY_BANK,
          task.created_at,
          channelTagOf(threadKey),
          HISTORY_EXCHANGES,
        ) as Array<{ content: string }>
    )
      .map((r) => r.content)
      .reverse();
    exchanges.forEach((text, i) => {
      const older = i < exchanges.length - 1;
      for (const turn of parseExchanges([text], deps.isPoisoned)) {
        const content = deps.scrub(turn.content);
        history.push({
          role: turn.role,
          content:
            older && turn.role === "assistant"
              ? content.slice(0, OLDER_REPLY_CHARS)
              : content,
        });
      }
    });
  }

  const system = buildProbeSystem(tools, message, deps);

  const gaps: ProbeContextGap[] = [...PROBE_CONTEXT_GAPS];
  if (threadKey && isMailThread(threadKey)) gaps.push("org_persona");

  return {
    ok: true,
    system,
    history,
    tools,
    requestTools: unique,
    sourceTaskId: taskId,
    gaps,
    counts: {
      // Turns left after poisoned replies are dropped.
      historyTurns: history.length,
      systemChars:
        system.stable.length +
        system.variable.reduce((sum, piece) => sum + piece.length, 0),
      toolsOffered: tools.length,
      toolsNotRegistered: unique.length - tools.length,
    },
  };
}

/**
 * The eval runner's `SandboxConfig.probeContext` over these deps: `forCase`
 * builds a loaded case's context, `systemFor` the system text of a case
 * probed from its own message.
 */
export function makeProbeContext(
  deps: ProbeContextDeps,
): NonNullable<SandboxConfig["probeContext"]> {
  return {
    forCase: (tc) =>
      buildProbeContext(
        {
          caseId: tc.case_id,
          sourceGroup: tc.sourceGroup,
          message: tc.input.message,
          minedFrom: tc.minedFrom,
          sourceTaskId: tc.sourceTaskId,
        },
        deps,
      ),
    // Trimmed, as `buildProbeContext` builds a request's system text.
    systemFor: (toolNames, message) =>
      buildProbeSystem(toolNames, message.trim(), deps),
  };
}

/**
 * How a case is probed, as one word for its keyed definition digest
 * (src/tuning/gate.ts `keyedDefinitionDigest`): `"request:"` + sha256 hex of
 * the request's STORED tool list (`requestTools`, before the registry filter)
 * and history turns (role and text, in order) for a case with request
 * context; `"erased"` for one left out; `"message"` for any other. Neither the
 * system text nor the registry is part of it: both are the current code's,
 * the thing a compare measures, so a registry change stays visible to it. The
 * value only ever goes into that digest's payload; it is never stored,
 * printed or returned to a caller that prints.
 */
export function probeContextWord(ctx: ProbeContext): string {
  if (!ctx.ok) return ctx.leaveOut ? "erased" : "message";
  return (
    "request:" +
    createHash("sha256")
      .update(JSON.stringify([ctx.requestTools, ctx.history.map((t) => [t.role, t.content])]))
      .digest("hex")
  );
}

/**
 * The same probe context with `forCase` computed once per case id for the
 * life of the object: one process reads one snapshot, so the definitions and
 * the three passes of a paid run (DRY, the free pre-spend pass, the paid run)
 * all see the same answer for a case. `systemFor` passes through.
 */
export function memoProbeContext(
  pc: NonNullable<SandboxConfig["probeContext"]>,
): NonNullable<SandboxConfig["probeContext"]> {
  const answers = new Map<string, ProbeContext>();
  return {
    forCase: (tc) => {
      let answer = answers.get(tc.case_id);
      if (answer === undefined) {
        answer = pc.forCase(tc);
        answers.set(tc.case_id, answer);
      }
      return answer;
    },
    systemFor: (toolNames, message) => pc.systemFor(toolNames, message),
  };
}

/** Log prefix of the knowledge-base builders when called from here. */
const KB_LOG_TAG = "probe-context";

/**
 * The real deps, over the process's open database (the paid check's snapshot)
 * and tool registry. `placeholder` is the erase command's `PLACEHOLDER`,
 * defined in src/lib/erase-marker.ts (scripts/forget.ts writes it and
 * re-exports it), passed by the caller. The registry is the probing
 * process's own: a process that registered no tools gets `no_tools` for
 * every case.
 */
export async function loadProbeContextDeps(
  placeholder: string,
): Promise<ProbeContextDeps> {
  const [
    { getDatabase },
    { toolRegistry },
    { buildJarvisSystemPrompt },
    { isReadOnlyTool },
    { buildKnowledgeBaseSection, buildKnowledgeBaseSections },
    { STATUS_SUFFIX },
    { isPoisonedExchange },
    { scrubSecrets },
  ] = await Promise.all([
    import("../db/index.js"),
    import("../tools/registry.js"),
    import("../messaging/system-prompt.js"),
    import("../inference/guards.js"),
    import("../messaging/kb-injection.js"),
    import("../runners/fast-runner-messages.js"),
    import("../messaging/poisoned-exchange.js"),
    import("../lib/secret-refs.js"),
  ]);
  return {
    db: getDatabase(),
    registered: toolRegistry,
    buildPersona: (tools) =>
      buildJarvisSystemPrompt(tools, "", "", "", null, false, false),
    statusSuffix: STATUS_SUFFIX,
    isReadOnlyTool,
    kbSingle: (tools, message) =>
      buildKnowledgeBaseSection(tools, true, message, KB_LOG_TAG),
    kbSplit: (tools, message) =>
      buildKnowledgeBaseSections(tools, message, KB_LOG_TAG),
    placeholder,
    isPoisoned: (text) => isPoisonedExchange(text),
    scrub: scrubSecrets,
  };
}
