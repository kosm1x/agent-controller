/**
 * memory_inspect — one read-only look at what is held about a topic in every
 * store `listHeld` reads (src/memory/held.ts), with the ids and days.
 */

import { listHeld, MIN_TOPIC_CHARS } from "../../memory/held.js";
import { scrubSecrets } from "../../lib/secret-refs.js";
import { defineTool } from "../define-tool.js";
import type { Tool } from "../types.js";

const DEFAULT_PER_STORE = 5;
const MAX_PER_STORE = 10;

/** Places that can hold something about a topic and that this tool does not read. */
const NOT_LISTED = [
  "hosted_note_copies",
  "knowledge_graph",
  // Earlier forget markers, task completion facts, learning and reflection logs.
  "other_internal_records",
  "past_task_records",
  "recall_log",
  "turns_not_yet_processed",
];

function perStoreOf(value: unknown): number {
  if (typeof value !== "number" || Number.isNaN(value)) return DEFAULT_PER_STORE;
  return Math.min(Math.max(Math.trunc(value), 1), MAX_PER_STORE);
}

export const memoryInspectTool: Tool = defineTool({
  name: "memory_inspect",
  description: `List what is remembered about a topic, per store: profile, extracted facts, past exchanges and notes, with ids and days.

It changes nothing. "more" is how many further rows match (a lower bound when "more_capped" is true), archived rows come as counts only, and "not_listed" names the places this tool does not read. A listed fact or exchange is removed with memory_forget, by its id and the same topic; exchanges of the system bank are always kept.

USE WHEN:
- The user asks what is remembered or stored about something ("qué recuerdas de...", "qué tienes guardado sobre...")
- You need to know where something is stored
- You are about to correct something remembered and need to see every place that holds it

DO NOT USE WHEN:
- You want the answer to a question from memory (use memory_search when it is among your tools)
- You want the full text of a note (use jarvis_file_read when it is among your tools)
- You want only the user's profile facts (use user_fact_list when it is among your tools)`,
  parameters: {
    type: "object",
    properties: {
      topic: {
        type: "string",
        description:
          "A name, word or short phrase, at least 3 characters, e.g. 'acme website'. A row matches when it holds this exact text; upper and lower case are the same. Notes match by their words instead.",
      },
      max_per_store: {
        type: "integer",
        description: "Maximum rows shown per store (1-10). Default: 5.",
      },
    },
    required: ["topic"],
  },
  triggerPhrases: [
    "qué recuerdas de",
    "qué tienes guardado sobre",
    "dónde está guardado",
    "what do you remember about",
    "what is stored about",
  ],
  deferred: true,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,

  async execute(args: Record<string, unknown>): Promise<string> {
    const topic = typeof args.topic === "string" ? args.topic.trim() : "";
    if (topic.length < MIN_TOPIC_CHARS) {
      return JSON.stringify({ error: `topic must be a text of at least ${MIN_TOPIC_CHARS} characters` });
    }
    return JSON.stringify({
      topic: scrubSecrets(topic),
      ...listHeld(topic, perStoreOf(args.max_per_store)),
      not_listed: NOT_LISTED,
    });
  },
});
