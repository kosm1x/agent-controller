/**
 * Enrichment service — queries Hindsight mental models, task outcomes,
 * and saved skills to build adaptive, context-rich prompts before task creation.
 *
 * Injects: user behavior profile, active project state, tool effectiveness hints,
 * matching skills as known procedures, and confidence assessment.
 *
 * All queries have 3s timeout and degrade gracefully to empty strings.
 * Mental model content is cached for 5 minutes to avoid re-querying on rapid messages.
 */

import { getMemoryService } from "../memory/index.js";
import { precedentsMode, shadowLogPrecedents } from "../memory/precedents.js";
import { queryOutcomes } from "../db/task-outcomes.js";
import { getSkill, type SkillRow } from "../db/skills.js";
import { retrieveSkills } from "../skills/retrieval.js";
import { closeOpenFence } from "../messaging/kb-injection.js";
import { firstTimeAfterClear, readThreadClear } from "../messaging/thread-clear.js";
import { isNorthStarPath } from "../tools/builtin/immutable-core.js";
import { getJarvisKbRoot } from "../db/jarvis-fs.js";
import { createLogger } from "../lib/logger.js";
import { dropCutDayTag, mexDayTag } from "../lib/timezone.js";
import type {
  GatheredContextRecord,
  NotesOutcome,
  NotesSearchRecord,
} from "../observability/memory-trace.js";

const log = createLogger("enrichment");

/** Ends the heading of a section whose rows start with their stored day. */
const STORED_DAY_NOTE = " ([AAAA-MM-DD] = día en que se guardó)";

/** A recalled row as a list line: its stored day, then its content cut at 400 chars. */
function recallLine(m: { content: string; createdAt?: string }): string {
  return `- ${mexDayTag(m.createdAt)}${m.content.slice(0, 400)}${m.content.length > 400 ? "…" : ""}`;
}

export interface EnrichmentResult {
  contextBlock: string;
  toolHints: string[];
  matchedSkillIds: string[];
  confidence: "high" | "medium" | "low";
  /** Counts of what was gathered, for the task's trace. */
  gathered?: GatheredContextRecord;
}

/** Stores how the notes search ended; the first outcome stays. */
function settleNotes(
  notes: NotesSearchRecord,
  startedAt: number,
  outcome: NotesOutcome,
  hits?: { raw: number; shown: number },
): void {
  if (notes.outcome !== undefined) return;
  Object.assign(notes, { outcome, ms: Date.now() - startedAt, ...hits });
}

/** The recall option that leaves out what a channel stored up to its clear; empty when it has none. */
function sinceClear(channel: string): { createdFrom?: string } {
  const clearedAt = readThreadClear(channel, Date.now());
  return clearedAt === null ? {} : { createdFrom: firstTimeAfterClear(clearedAt) };
}

/** How long the turn waits for each of the two recalls and the skill match. */
const RECALL_LIMIT_MS = 3_000;

/**
 * Tags of the operational bank's lessons; a row with either is recalled. The
 * planner's own list is in `src/prometheus/planner.ts`, at its recall.
 */
const LESSON_TAGS = ["planning", "reflection"];

/**
 * Waits for `work` up to RECALL_LIMIT_MS. `use` gets its result only when it
 * comes in time: a later one is dropped. A failure and a missed limit both
 * count in `gathered.recallsFailed`. Never rejects.
 */
function withinLimit<T>(work: Promise<T>, gathered: GatheredContextRecord, use: (result: T) => void): Promise<void> {
  return new Promise((resolve) => {
    let open = true;
    const end = (step: () => void): void => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      try {
        step();
      } catch {
        gathered.recallsFailed++;
      }
      resolve();
    };
    const failed = (): void => {
      gathered.recallsFailed++;
    };
    const timer = setTimeout(() => end(failed), RECALL_LIMIT_MS);
    work.then(
      (result) => end(() => use(result)),
      () => end(failed),
    );
  });
}

/** Starts the user-context recall for the channel; appends its section when rows come back. */
function pushUserContextRecall(
  recallPromises: Promise<void>[],
  memory: ReturnType<typeof getMemoryService>,
  messageText: string,
  channel: string,
  createdBefore: string | undefined,
  sections: string[],
  gathered: GatheredContextRecord,
): void {
  // User context recall (async)
  const recall = memory.recall(messageText, {
    bank: "mc-jarvis",
    tags: [channel],
    maxResults: 5,
    caller: "chat-enrichment",
    ...sinceClear(channel),
    ...(createdBefore !== undefined && { createdBefore }),
  });
  recallPromises.push(
    withinLimit(recall, gathered, (results) => {
      if (results.length > 0) {
        // Same per-row cap as the operational bank: 89.7 % of mc-jarvis
        // rows exceed 400 chars, 329 exceed the whole 5,000-char budget
        // (qa R2 W3).
        const lines = results.map(recallLine).join("\n");
        sections.push(`## Contexto relevante del usuario${STORED_DAY_NOTE}\n${lines}`);
      }
    }),
  );
}

/** Starts the operational-learnings recall; appends its section when rows come back. */
function pushOperationalRecall(
  recallPromises: Promise<void>[],
  memory: ReturnType<typeof getMemoryService>,
  messageText: string,
  sections: string[],
  gathered: GatheredContextRecord,
): void {
  // Operational learnings recall (async). Used to be gated on the Hindsight
  // backend, which has been demoted since 2026-05-15 — the branch never ran
  // on a chat turn (design audit D8). SQLite serves mc-operational fine.
  // Rows are capped: 56 of the bank's rows are raw transcripts averaging
  // ~10 K chars, which alone would fill the 5,000-char enrichment budget
  // and starve the user-context section (qa W3).
  const recall = memory.recall(messageText, {
    bank: "mc-operational",
    tags: LESSON_TAGS,
    maxResults: 3,
    caller: "chat-enrichment",
  });
  recallPromises.push(
    withinLimit(recall, gathered, (results) => {
      if (results.length > 0) {
        const lines = results.map(recallLine).join("\n");
        sections.push(`## Aprendizajes previos${STORED_DAY_NOTE}\n${lines}`);
      }
    }),
  );
}

/** Keeps the relevant pgvector hits, best first, appends their section and returns how many it holds. */
function appendPgvectorSection(
  allResults: { combined_score: number; title: string; content: string; stale: boolean }[],
  sections: string[],
): number {
  // Minimal sufficiency: filter low-relevance results, sort, take top 5
  const PG_MIN_RELEVANCE = 0.15;
  allResults.sort((a, b) => b.combined_score - a.combined_score);
  const topResults = allResults
    .filter((r) => r.combined_score >= PG_MIN_RELEVANCE)
    .slice(0, 5);

  if (topResults.length > 0) {
    const lines: string[] = [];
    for (const r of topResults) {
      let line = `- [${r.combined_score.toFixed(2)}] **${r.title}**: ${r.content.slice(0, 200)}`;
      if (r.stale) line += " ⚠ STALE";
      lines.push(line);
    }
    sections.push(
      `## Contexto semántico (pgvector)\n${lines.join("\n")}`,
    );
  }
  return topResults.length;
}

/** Starts the pgvector search raced against its timeout; appends its section when it wins in time. */
function pushPgvectorRecall(
  recallPromises: Promise<void>[],
  messageText: string,
  sections: string[],
  notes: NotesSearchRecord,
): void {
  // v6.2 M0.5: pgvector semantic search on the raw message, IN PARALLEL with
  // the Hindsight recalls. The v6.4 G1.5 LLM query expansion is gone: the leg
  // awaited it (~3.5 s p50 via the SDK) inside a 4 s race, so every enriched
  // turn waited ~4 s and the section was usually dropped by the timeout
  // anyway (audit 2026-09-22 speed-01).
  const PGVECTOR_TIMEOUT_MS = 1500;
  const MAX_RESULTS_PER_SOURCE = 2; // Session diversity cap (v6.4 G1.5)
  let pgTimedOut = false;
  let pgDone = false;
  let pgTimer: ReturnType<typeof setTimeout> | undefined;
  const pgStart = Date.now();
  recallPromises.push(
    Promise.race([
      (async () => {
        try {
          const { isPgvectorEnabled, pgHybridSearch, pgRecordAccess } =
            await import("../db/pgvector.js");
          const { generateEmbedding } =
            await import("../inference/embeddings.js");

          if (!isPgvectorEnabled()) return settleNotes(notes, pgStart, "switched_off");

          const qEmbedding = await generateEmbedding(messageText);
          if (!qEmbedding || qEmbedding.length === 0) return settleNotes(notes, pgStart, "no_embedding");
          const results = await pgHybridSearch(
            qEmbedding,
            messageText,
            3,
            0.25,
          );

          // Collect unique results by path
          const seenPaths = new Set<string>();
          const sourceCount = new Map<string, number>();
          const allResults: typeof results = [];
          for (const r of results) {
            if (seenPaths.has(r.path)) continue;
            // NorthStar is retired (2026-11-03): its rows never reach the prompt.
            if (isNorthStarPath(r.path, getJarvisKbRoot())) continue;
            // Session diversity: cap per source_task_id
            const sourceKey =
              (r as { source_task_id?: string }).source_task_id ?? "unknown";
            const count = sourceCount.get(sourceKey) ?? 0;
            if (count >= MAX_RESULTS_PER_SOURCE) continue;
            sourceCount.set(sourceKey, count + 1);
            seenPaths.add(r.path);
            allResults.push(r);
            pgRecordAccess(r.path).catch(() => {});
          }

          // Guard: don't mutate sections after timeout (race condition C1)
          if (pgTimedOut) return;
          log.info(
            `[enrichment] pgvector: ${results.length} hits in ${Date.now() - pgStart} ms`,
          );

          const shown = appendPgvectorSection(allResults, sections);
          settleNotes(notes, pgStart, shown > 0 ? "shown" : "empty", { raw: results.length, shown });
        } catch {
          // Non-fatal — pgvector search is best-effort
          settleNotes(notes, pgStart, "error");
        } finally {
          pgDone = true;
          // The leg always awaits an import first, so the timer is set.
          clearTimeout(pgTimer);
        }
      })(),
      new Promise<void>((resolve) => {
        pgTimer = setTimeout(() => {
          pgTimedOut = true;
          settleNotes(notes, pgStart, "timed_out");
          // A dropped section is otherwise silent (qa R1 W2).
          if (!pgDone) {
            log.info(
              `[enrichment] pgvector: timed out (${PGVECTOR_TIMEOUT_MS} ms)`,
            );
          }
          resolve();
        }, PGVECTOR_TIMEOUT_MS);
      }),
    ]),
  );
}

/**
 * Enrich the task context with adaptive intelligence.
 * Returns a context block to inject into the prompt, tool usage hints,
 * matched skill IDs for tracking, and a confidence level.
 * Never throws — returns empty result on any failure.
 * `createdBefore` leaves out of the user-context recall what was stored from
 * that time on: the exchanges the live thread already holds.
 */
export async function enrichContext(
  messageText: string,
  channel: string,
  createdBefore?: string,
): Promise<EnrichmentResult> {
  const sections: string[] = [];
  const toolHints: string[] = [];
  const matchedSkillIds: string[] = [];
  let confidence: "high" | "medium" | "low" = "low";

  // Recall context + tool hints IN PARALLEL (saves 100-300ms)
  const memory = getMemoryService();
  const recallPromises: Promise<void>[] = [];

  // Agent-memory 5-layer plan P1, SHADOW: precedent lookup over past task
  // records is computed + logged to recall_audit (bank `precedents`) and NOT
  // injected. Scheduled via setImmediate inside — nothing here awaits it, so
  // the turn's latency is unchanged. `MEMORY_PRECEDENTS_MODE=off` disables.
  if (precedentsMode() !== "off") shadowLogPrecedents(messageText);

  // Skill matching works on SQLite — no Hindsight required. Joined to the
  // parallel batch below: its embed round-trip was previously awaited to
  // completion before any recall started, serializing two network calls.
  // The block is captured separately (not pushed inline) so it keeps its
  // first-section priority under the MAX_ENRICHMENT_CHARS truncation
  // regardless of which parallel promise settles first.
  let skillBlock: string | null = null;
  const gathered: GatheredContextRecord = { chars: 0, cut: false, recallsFailed: 0, notes: {} };
  recallPromises.push(
    withinLimit(getMatchingSkills(messageText), gathered, (skillResult) => {
      if (skillResult.block) {
        skillBlock = skillResult.block;
        matchedSkillIds.push(...skillResult.skillIds);
        confidence = skillResult.confidence;
      }
    }),
  );

  pushUserContextRecall(recallPromises, memory, messageText, channel, createdBefore, sections, gathered);

  pushOperationalRecall(recallPromises, memory, messageText, sections, gathered);

  pushPgvectorRecall(recallPromises, messageText, sections, gathered.notes);

  // Wait for ALL recalls (Hindsight + pgvector) to complete in parallel
  await Promise.all(recallPromises);

  // Skill block leads — it carries known procedures, the highest-value
  // enrichment under the char cap.
  if (skillBlock) {
    sections.unshift(skillBlock);
  }

  await flagDriftedPaths(sections);

  appendToolHints(sections, toolHints);

  // Tool-first guard: inject mandatory tool reminder for data queries
  const toolFirstReminder = getToolFirstReminder(messageText);
  if (toolFirstReminder) {
    sections.unshift(toolFirstReminder);
  }

  const { contextBlock, cut } = capContextBlock(sections);

  return {
    contextBlock,
    toolHints,
    matchedSkillIds,
    confidence,
    gathered: { ...gathered, chars: contextBlock.length, cut },
  };
}

/** Appends a stale-path note to each section that names a path missing on disk. */
async function flagDriftedPaths(sections: string[]): Promise<void> {
  // Memory drift verification (OpenClaude pattern): recalled memories that
  // name specific file paths may be stale. Verify referenced paths exist
  // and flag stale entries so the LLM doesn't act on outdated claims.
  try {
    const { existsSync } = await import("fs");
    for (let i = 0; i < sections.length; i++) {
      const pathRegex = /(?:^|\s)(\/(?:root|home|opt|tmp|var|etc)\/[\w./-]+)/gm;
      const pathMatches: string[] = [];
      let m: RegExpExecArray | null;
      while ((m = pathRegex.exec(sections[i])) !== null) {
        pathMatches.push(m[1]);
      }
      if (pathMatches.length > 0) {
        const stalePaths = pathMatches.filter((p) => !existsSync(p));
        if (stalePaths.length > 0) {
          sections[i] +=
            `\n⚠ DRIFT: paths may be stale: ${stalePaths.join(", ")}`;
        }
      }
    }
  } catch {
    // Non-fatal
  }
}

/** Appends the tool-effectiveness section and collects the most-used tools. */
function appendToolHints(sections: string[], toolHints: string[]): void {
  // Tool effectiveness from SQLite outcomes (sync, single query for both)
  try {
    const { hints, topTools: top } = getToolHintsAndTopTools();
    if (hints) {
      sections.push(`## Herramientas más efectivas\n${hints}`);
    }
    if (top.length > 0) {
      toolHints.push(...top);
    }
  } catch {
    // Non-fatal
  }
}

/** Joins the sections into the context block, cut to the enrichment cap; `cut` says whether it was. */
function capContextBlock(sections: string[]): { contextBlock: string; cut: boolean } {
  // Cap total enrichment to prevent prompt bloat — each recalled memory can be
  // 1-2K chars, and with 10 recalls + skills + tool hints, this can hit 10K+.
  // The DashScope ceiling is ~30K tokens total; we need headroom for the actual
  // conversation, so cap enrichment at 5K chars (~1.7K tokens).
  // Raised from 3K (2026-03-31): 3K was too small to recall meaningful analyses.
  const MAX_ENRICHMENT_CHARS = 5_000;
  let contextBlock = sections.length > 0 ? "\n\n" + sections.join("\n\n") : "";
  const cut = contextBlock.length > MAX_ENRICHMENT_CHARS;
  if (cut) {
    contextBlock =
      // 10.7 % of mc-jarvis rows carry ``` fences: an arbitrary cut can leave
      // one open and swallow the rest of the prompt (qa R2 W4) — close it.
      // A stored day the cut splits is dropped whole.
      closeOpenFence(dropCutDayTag(contextBlock.slice(0, MAX_ENRICHMENT_CHARS))) +
      "\n...(contexto adicional omitido para conservar espacio)";
  }
  return { contextBlock, cut };
}

// ---------------------------------------------------------------------------
// Skill matching (SQLite-based, no Hindsight required)
// ---------------------------------------------------------------------------

interface SkillMatchResult {
  block: string | null;
  skillIds: string[];
  confidence: "high" | "medium" | "low";
}

async function getMatchingSkills(
  messageText: string,
): Promise<SkillMatchResult> {
  try {
    // v7.7 Spine 3 Phase 3 B2: route through vector retrieval. With no
    // certified+embedded skills present, retrieveSkills falls back to
    // the legacy keyword-LIKE path via findSkillsByKeywords (unchanged
    // behavior for today's no-vectors state). Once Phase 5 certifies
    // the first 5 skills and backfill embeds them, vector ranking wins.
    const ranked = await retrieveSkills(messageText, { k: 3 });
    const matches: SkillRow[] = ranked
      .map((r) => getSkill(r.skillId))
      .filter((r): r is SkillRow => r !== null);

    if (matches.length === 0) {
      return { block: null, skillIds: [], confidence: "low" };
    }

    const lines = matches.map((s: SkillRow) => {
      const steps = JSON.parse(s.steps) as string[];
      const tools = JSON.parse(s.tools) as string[];
      const successRate =
        s.use_count > 0
          ? Math.round((s.success_count / s.use_count) * 100)
          : 100;

      // R1-W3 fold: new-schema (Phase 1+) skills have `steps`/`tools`
      // JSON arrays empty — the body lives in `jarvis_files` and gets
      // loaded on demand via `skill_load` (Phase 4). Render a
      // placeholder so the operator's prompt doesn't show a confusing
      // empty "Pasos:" section.
      const stepsLine =
        steps.length > 0
          ? `Pasos:\n${steps.map((st, i) => `${i + 1}. ${st}`).join("\n")}`
          : `Pasos: (cargar con skill_load ${s.skill_id})`;
      const toolsLine =
        tools.length > 0
          ? `Herramientas: ${tools.join(", ")}`
          : `Herramientas: (declared in frontmatter; load via skill_load)`;

      return (
        `### ${s.name} (usado ${s.use_count} veces, ${successRate}% éxito)\n` +
        `Trigger: ${s.trigger_text}\n` +
        `${stepsLine}\n` +
        `${toolsLine}`
      );
    });

    const block =
      "## Procedimientos conocidos\n" +
      "Tienes experiencia con estos procedimientos. Úsalos como guía:\n\n" +
      lines.join("\n\n");

    const skillIds = matches.map((s: SkillRow) => s.skill_id);

    // Compute confidence from best match
    const best = matches[0];
    let confidence: "high" | "medium" | "low" = "medium";
    if (
      best.use_count >= 3 &&
      best.success_count / Math.max(best.use_count, 1) >= 0.7
    ) {
      confidence = "high";
    } else if (best.use_count === 0) {
      confidence = "medium";
    }

    return { block, skillIds, confidence };
  } catch {
    return { block: null, skillIds: [], confidence: "low" };
  }
}

// ---------------------------------------------------------------------------
// Tool hints from outcomes
// ---------------------------------------------------------------------------

/** Build tool hints + top tools from a SINGLE query (avoids duplicate DB scan). */
function getToolHintsAndTopTools(): {
  hints: string | null;
  topTools: string[];
} {
  try {
    const outcomes = queryOutcomes({ days: 14, limit: 50 });
    if (outcomes.length < 5) return { hints: null, topTools: [] };

    const successCount = outcomes.filter((o) => o.success).length;
    const rate = Math.round((successCount / outcomes.length) * 100);

    const toolFreq = new Map<string, number>();
    const toolSuccess = new Map<string, number>();
    const toolFail = new Map<string, number>();
    for (const o of outcomes) {
      try {
        const tools = JSON.parse(o.tools_used) as string[];
        for (const t of tools) {
          toolFreq.set(t, (toolFreq.get(t) ?? 0) + 1);
          if (o.success) {
            toolSuccess.set(t, (toolSuccess.get(t) ?? 0) + 1);
          } else {
            toolFail.set(t, (toolFail.get(t) ?? 0) + 1);
          }
        }
      } catch {
        continue;
      }
    }

    const sorted = [...toolFreq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 7);

    if (sorted.length === 0) return { hints: null, topTools: [] };

    const lines = sorted.map(([tool, count]) => {
      const succ = toolSuccess.get(tool) ?? 0;
      const toolRate = Math.round((succ / count) * 100);
      const label = tool;
      if (toolRate < 40 && count >= 5) {
        return `- ${label}: ${count} usos, ${toolRate}% éxito (EVITAR para tareas simples)`;
      }
      return `- ${label}: ${count} usos, ${toolRate}% éxito`;
    });

    return {
      hints: `Tasa de éxito reciente: ${rate}%. Herramientas:\n${lines.join("\n")}`,
      topTools: sorted.map(([tool]) => tool),
    };
  } catch {
    return { hints: null, topTools: [] };
  }
}

// ---------------------------------------------------------------------------
// Tool-first guard — prevents "cognitive laziness" on data queries
// ---------------------------------------------------------------------------

/**
 * Mapping of query patterns to mandatory tools.
 * When the user's message matches a pattern, we inject a reminder
 * telling the LLM to call the tool BEFORE generating any text.
 */
const TOOL_FIRST_RULES: { pattern: RegExp; tools: string[]; label: string }[] =
  [
    {
      pattern:
        /\b(qu[eé]\s+(reportes?|schedules?|programad|agendad|automatizaci))/i,
      tools: ["list_schedules"],
      label: "reportes programados",
    },
    {
      pattern: /\b(qu[eé]\s+(tareas?|pendientes?|tasks?))\b/i,
      tools: ["jarvis_file_read"],
      label: "tareas",
    },
    {
      pattern: /\b(qu[eé]\s+(metas?|goals?))\b/i,
      tools: ["jarvis_file_read"],
      label: "metas",
    },
    {
      pattern: /\b(qu[eé]\s+(objetivos?|objectives?))\b/i,
      tools: ["jarvis_file_read"],
      label: "objetivos",
    },
    {
      pattern:
        /\b(qu[eé]\s+(hay|tengo|tienes?).*(calendario|agenda|calendar))/i,
      tools: ["calendar_list"],
      label: "eventos del calendario",
    },
    {
      pattern: /\b(qu[eé]\s+(skills?|habilidades?|procedimientos?))\b/i,
      tools: ["skill_list"],
      label: "skills guardados",
    },
    {
      pattern:
        /\b(cu[aá]ntos?|lista(r|me)?|mu[eé]stra(me)?|dame)\b.*\b(reportes?|tareas?|schedules?|metas?|objetivos?|skills?)\b/i,
      tools: ["list_schedules", "jarvis_file_read"],
      label: "datos del sistema",
    },
    {
      pattern: /\b(olvidaste|falta|te equivocaste|incompleto|falt[oó])\b/i,
      tools: [],
      label: "CORRECCIÓN",
    },
  ];

/**
 * If the user's message matches a data-query pattern, return a mandatory
 * tool-first reminder to inject into the prompt context.
 */
function getToolFirstReminder(messageText: string): string | null {
  const matched: { tools: string[]; label: string }[] = [];

  for (const rule of TOOL_FIRST_RULES) {
    if (rule.pattern.test(messageText)) {
      matched.push(rule);
    }
  }

  if (matched.length === 0) return null;

  const isCorrection = matched.some((m) => m.label === "CORRECCIÓN");
  const tools = [...new Set(matched.flatMap((m) => m.tools))];
  const labels = [
    ...new Set(matched.map((m) => m.label).filter((l) => l !== "CORRECCIÓN")),
  ];

  if (isCorrection) {
    return (
      `## ⚠️ OBLIGATORIO: Protocolo de corrección activado\n` +
      `El usuario indica que tu respuesta anterior fue incompleta o incorrecta.\n` +
      `1. NO agregues solo lo faltante — regenera desde CERO usando la herramienta correspondiente\n` +
      `2. Presenta la lista COMPLETA de la fuente de la verdad\n` +
      `3. Compara con tu respuesta anterior y reconoce TODAS las discrepancias`
    );
  }

  return (
    `## ⚠️ OBLIGATORIO: Consulta herramienta antes de responder\n` +
    `Esta pregunta es sobre ${labels.join(", ")}.\n` +
    `DEBES llamar a ${tools.join(", ")} ANTES de generar cualquier texto de respuesta.\n` +
    `NO respondas basándote en tu memoria conversacional — la fuente de la verdad es la herramienta.`
  );
}
