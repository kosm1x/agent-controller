/**
 * Mechanical auto-persist — stores noteworthy conversation summaries
 * based on heuristics, without relying on the LLM to decide what to remember.
 *
 * Rules:
 * 1. Response >2K chars AND >3 tools called → persist
 * 2. Any Playwright tool used → always persist (browser sessions are expensive)
 * 3. Explanatory question AND response >1K chars → persist
 */

import { getMemoryService } from "./index.js";
import { getDatabase } from "../db/index.js";
import { upsertFile } from "../db/jarvis-fs.js";
import { isTaskId, threadTaskTags } from "../lib/thread-reply.js";
import { safeSlice } from "../lib/unicode-safe.js";
import { getOutcomeTag } from "./outcome-tag.js";
import { nowMexIsoDate } from "../lib/timezone.js";
import { scrubSecrets } from "../lib/secret-refs.js";
import { withholdForStore } from "../lib/v8-4/store-withhold.js";
import { AUTO_PERSIST_USER_CUT, autoPersistHeader } from "./types.js";

export { readAutoPersistHeader } from "./types.js";

export interface AutoPersistInput {
  userText: string;
  responseText: string;
  toolCalls: string[];
  channel: string;
  taskId: string;
}

/** Question patterns: starts with interrogative or ends with ? */
const QUESTION_RE =
  /^(qu[eé]|what|how|why|where|when|who|which|c[oó]mo|d[oó]nde|cu[aá]ndo|cu[aá]l|por\s*qu[eé]|para\s*qu[eé]|explain|explica)/i;

function isQuestion(text: string): boolean {
  return QUESTION_RE.test(text.trim()) || text.trim().endsWith("?");
}

/** Stop words filtered from topic slugs (ES + EN). */
const STOP_WORDS = new Set([
  "el",
  "la",
  "los",
  "las",
  "un",
  "una",
  "de",
  "del",
  "en",
  "con",
  "por",
  "para",
  "que",
  "qué",
  "como",
  "cómo",
  "es",
  "son",
  "está",
  "este",
  "esta",
  "the",
  "a",
  "an",
  "of",
  "in",
  "to",
  "for",
  "and",
  "is",
  "are",
  "was",
  "me",
  "mi",
  "te",
  "se",
  "lo",
  "le",
  "nos",
  "les",
  "yo",
  "tu",
  "su",
  "my",
  "your",
  "his",
  "her",
  "its",
  "our",
  "their",
  "this",
  "that",
  "do",
  "does",
  "did",
  "will",
  "can",
  "could",
  "should",
  "would",
  "hay",
  "no",
  "si",
  "sí",
  "ya",
  "más",
  "muy",
  "pero",
  "o",
  "y",
]);

/**
 * Derive a filesystem-safe topic slug from user text (v6.2 S4).
 * Extracts first 3 significant words, lowercased, hyphenated.
 * Falls back to "misc" if no meaningful words found.
 */
export function deriveTopicSlug(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-záéíóúüñ0-9\s]/gi, "")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w))
    .slice(0, 3);

  return words.length > 0 ? words.join("-") : "misc";
}

function hasPlaywrightTool(toolCalls: string[]): boolean {
  return toolCalls.some(
    (t) => t.startsWith("playwright__") || t.startsWith("browser_"),
  );
}

/**
 * Determine if a conversation exchange is worth persisting.
 * Pure function — no side effects, fully testable.
 */
export function shouldAutoPersist(input: AutoPersistInput): boolean {
  const { responseText, toolCalls, userText } = input;

  // Rule 1: substantial response + substantial tool usage
  if (responseText.length > 2000 && toolCalls.length > 3) return true;

  // Rule 2: browser sessions are expensive — always persist
  if (hasPlaywrightTool(toolCalls)) return true;

  // Rule 2b: document reads — persist so follow-up turns recall the content
  if (
    toolCalls.some(
      (t) =>
        t === "gsheets_read" ||
        t === "gdocs_read" ||
        t === "gdocs_read_full" ||
        t === "file_read" ||
        t === "market_history" ||
        t === "market_signals" ||
        t === "prediction_markets" ||
        t === "whale_trades" ||
        t === "sentiment_snapshot" ||
        t === "alpha_run" ||
        t === "alpha_latest" ||
        t === "alpha_explain" ||
        t === "backtest_run" ||
        t === "backtest_latest" ||
        t === "backtest_explain" ||
        t === "paper_rebalance" ||
        t === "paper_portfolio" ||
        t === "paper_history" ||
        t === "market_calendar" ||
        t === "alert_budget_status" ||
        t === "pm_alpha_run" ||
        t === "pm_alpha_latest" ||
        t === "pm_paper_rebalance" ||
        t === "pm_paper_portfolio" ||
        t === "pm_paper_history",
    )
  )
    return true;

  // Rule 3: explanatory question with meaningful response
  if (isQuestion(userText) && responseText.length > 1000) return true;

  return false;
}

/** The bank this module writes to, and where the router stores the exchange. */
const BANK = "mc-jarvis";

/**
 * Did the router store this task's exchange? Its store runs before this module
 * is called, so its row is already in the table if it was stored at all.
 */
function routerStoredExchange(taskId: string): boolean {
  if (!isTaskId(taskId)) return false;
  try {
    return (
      getDatabase()
        .prepare(
          `SELECT 1 FROM conversations c
           WHERE c.bank = ? AND c.created_at >= datetime('now', '-1 hour')
             AND c.source = 'router'
             AND EXISTS (SELECT 1 FROM json_each(c.tags) je WHERE je.value = ?)
           LIMIT 1`,
        )
        .get(BANK, ...threadTaskTags(taskId)) !== undefined
    );
  } catch {
    // Unknown counts as not stored: a second copy is better than none.
    return false;
  }
}

/**
 * Persist a noteworthy conversation exchange to memory.
 * Stores a compact summary with auto-persist tags.
 * Intentionally fire-and-forget — never blocks the response path.
 */
export async function autoPersistConversation(
  input: AutoPersistInput,
): Promise<void> {
  if (!shouldAutoPersist(input)) return;

  const { toolCalls, channel, taskId } = input;
  // Ruling 3c (audit R3 S2): stored credential values never reach the title,
  // the topic path or the summary — scrubbed before any cut.
  // The mailbox-password store rule (store-withhold.ts) also runs before any cut.
  const userText = withholdForStore(scrubSecrets(input.userText));
  const responseText = withholdForStore(scrubSecrets(input.responseText));

  // Build a compact summary (no LLM call — keep it mechanical and fast)
  const toolList = [...new Set(toolCalls)].slice(0, 10).join(", ");
  const responsePreview =
    responseText.length > 2000
      ? safeSlice(responseText, 2000) + "..."
      : responseText;

  const summary =
    autoPersistHeader(taskId, safeSlice(userText, AUTO_PERSIST_USER_CUT)) +
    `Tools (${toolCalls.length}): ${toolList}\n` +
    `Response: ${responsePreview}`;

  // An exchange the router stored gets no second row in the bank, only the file.
  if (!routerStoredExchange(taskId)) {
    await getMemoryService().retain(summary, {
      bank: BANK,
      tags: [channel, "auto-persist", "noteworthy", getOutcomeTag(taskId)],
      async: true,
      trustTier: 2,
      source: "auto-persist",
    });
  }

  // Also persist to jarvis_files with meaningful topic-based paths (v6.2 S4)
  try {
    const date = nowMexIsoDate();
    const topicSlug = deriveTopicSlug(userText);
    const path = `workspace/${topicSlug}-${date}.md`;
    upsertFile(
      path,
      userText.slice(0, 60),
      summary,
      ["auto-persist", channel],
      "workspace",
      80,
    );
  } catch {
    // Non-fatal — Hindsight is primary, this is secondary
  }
}
