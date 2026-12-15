/**
 * User fact tools — agent-accessible tools to persist and retrieve
 * personal facts about the user.
 *
 * In a chat turn, facts in the personal, contact and preferences categories
 * are always injected into the prompt; facts of the other categories are
 * injected when a word of the current message appears in them (substring
 * match), up to a size budget (`formatRelevantUserFactsBlock` in
 * db/user-facts.ts).
 */

import type { Tool } from "../types.js";
import {
  setUserFact,
  getUserFacts,
  deleteUserFact,
  factDisplayValue,
  isCredentialFact,
} from "../../db/user-facts.js";
import { toMexTime } from "../../lib/timezone.js";
import {
  belowScrubLength,
  resolveStoredReference,
  visibleDestinationError,
} from "../../lib/secret-refs.js";

/** user_fact_set result when the value holds a mailbox password (store rule). */
const MAILBOX_PASSWORD_NOT_A_FACT =
  "No guardo contraseñas de buzón como dato del usuario: la contraseña vigente sale solo de la herramienta del buzón (stalwart-inbox vía shell_exec). Ejecútala para obtenerla.";

/** Appended to the success line when a non-empty credential is below the cleaner's minimum length. */
const SHORT_SECRET_NOTE =
  " Tell the user now: this value is too short to be hidden automatically if it shows up in tool output; it was saved and works by name as usual.";

// ---------------------------------------------------------------------------
// user_fact_set
// ---------------------------------------------------------------------------

export const userFactSetTool: Tool = {
  name: "user_fact_set",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "user_fact_set",
      description: `Store or update a personal fact about the user. Facts persist permanently. In a chat turn, "personal" and "preferences" facts are always in context; others come in when they match message words.

USE WHEN:
- The user shares personal information: age, name, birthday, location, family
- The user states aspirations, values, work ethic, life philosophy
- The user corrects a previous fact ("actually I'm 32, not 30")
- The user shares preferences that should persist forever (language, communication style)
- The user shares health data, routines, or habits they want tracked
- The user provides technical data: API keys, measurement IDs, credentials, configuration values, URLs, access tokens
- The user provides project-specific data: site names, domains, account IDs, service configurations

CATEGORIES (use these exact strings):
- "personal" — age, birthday, full name, location, family, nationality
- "preferences" — communication preferences, language, formatting, AI interaction style
- "work" — job role, company, projects, professional goals, work ethic
- "health" — health goals, routines, metrics, dietary preferences
- "philosophy" — life values, aspirations, mindset, mottos, beliefs
- "projects" — technical config per project: API keys, GA4 IDs, credentials, domains, URLs, service accounts, measurement IDs, FTP/SSH access, third-party integrations

TIPS:
- Use specific keys: "age", "birthday", "work_ethic", "main_aspiration", "livingjoyfully_ga4_id"
- Keep values concise but complete
- If the user corrects a fact, update it (same category+key overwrites)
- PROACTIVELY save facts — don't wait for the user to ask you to remember
- When the user provides ANY technical ID, key, token, or credential → IMMEDIATELY store it. These are easy to lose and hard to recover.

BOUNDARY: user_fact_set is for SHORT, permanent facts (name, age, API keys, credentials). For longer knowledge (procedures, analyses, project docs), use jarvis_file_write instead.`,
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: [
              "personal",
              "preferences",
              "work",
              "health",
              "philosophy",
              "projects",
            ],
            description: "Fact category.",
          },
          key: {
            type: "string",
            description:
              'Fact identifier within the category. Use snake_case. Examples: "age", "birthday", "work_ethic", "main_aspiration", "dietary_preference".',
          },
          value: {
            type: "string",
            description:
              "The fact value. Be concise but complete. Include units where applicable.",
          },
        },
        required: ["category", "key", "value"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const category = args.category as string;
    const key = args.key as string;
    let value = args.value as string;

    // Audit round 5 (B2): a stored credential written back by name — its
    // placeholder, {{SECRET_X}} or $SECRET_X as the whole value — is saved
    // as the stored VALUE (moving / renaming keeps it), and only under a key
    // that keeps it hidden. A value carrying a placeholder inside other text
    // is refused (it would store the placeholder and lose the credential).
    if (typeof value === "string") {
      const ref = resolveStoredReference(value);
      if (ref.kind === "error") return JSON.stringify({ error: ref.error });
      if (ref.kind === "resolved") {
        if (!isCredentialFact(category, key, ref.value)) {
          return JSON.stringify({
            error: visibleDestinationError(`[${category}] ${key}`),
          });
        }
        value = ref.value;
      }
    }

    if (!setUserFact(category, key, value, "conversation")) {
      return JSON.stringify({ error: MAILBOX_PASSWORD_NOT_A_FACT });
    }

    // Ruling 3c: a credential is confirmed by its by-name placeholder, never echoed.
    const short = value !== "" && isCredentialFact(category, key, value) && belowScrubLength(value);
    return `Fact stored: [${category}] ${key} = ${factDisplayValue({ category, key, value })}. This will be included in all future conversations.${short ? SHORT_SECRET_NOTE : ""}`;
  },
};

// ---------------------------------------------------------------------------
// user_fact_list
// ---------------------------------------------------------------------------

export const userFactListTool: Tool = {
  name: "user_fact_list",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "user_fact_list",
      description: `List all stored personal facts about the user, optionally filtered by category.

USE WHEN:
- The user asks "what do you know about me?"
- You need to verify what facts are already stored before saving new ones
- The user wants to review or audit their stored profile

DO NOT USE WHEN:
- You need the value of a stored credential: this tool shows a fact it detects as a credential only as a placeholder, never the value itself.
- You want the user's projects or their status: this tool lists stored facts, not the project records — use project_list when it is among your tools.
- You want something from an earlier conversation or a stored memory: this tool reads only the stored facts — use memory_search when it is among your tools.`,
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: [
              "personal",
              "preferences",
              "work",
              "health",
              "philosophy",
              "projects",
            ],
            description: "Optional category filter. Omit to list all facts.",
          },
        },
        required: [],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const category = args.category as string | undefined;
    const facts = getUserFacts(category);

    if (facts.length === 0) {
      return category
        ? `No facts stored in category "${category}".`
        : "No user facts stored yet.";
    }

    return facts
      .map(
        (f) =>
          `[${f.category}] ${f.key}: ${factDisplayValue(f)} (updated: ${toMexTime(f.updated_at)})`,
      )
      .join("\n");
  },
};

// ---------------------------------------------------------------------------
// user_fact_delete
// ---------------------------------------------------------------------------

export const userFactDeleteTool: Tool = {
  name: "user_fact_delete",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "user_fact_delete",
      description: `Delete a stored personal fact. Use when the user explicitly asks to remove a fact or when a fact is no longer accurate and should be removed rather than updated.

DO NOT USE WHEN:
- The fact only changed (a new value, a correction): this tool removes the fact rather than updating it — use user_fact_set when it is among your tools (same category and key).
- The thing to forget is a knowledge-graph fact or a stored correction, not a stored user fact: this tool deletes only the fact with this exact category and key — use memory_forget when it is among your tools.
- You are not sure of the exact key: this tool deletes only an exact category and key match and nothing otherwise — use user_fact_list when it is among your tools to check them first.`,
      parameters: {
        type: "object",
        properties: {
          category: {
            type: "string",
            enum: [
              "personal",
              "preferences",
              "work",
              "health",
              "philosophy",
              "projects",
            ],
            description: "Fact category.",
          },
          key: {
            type: "string",
            description: "Fact key to delete.",
          },
        },
        required: ["category", "key"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const category = args.category as string;
    const key = args.key as string;

    const deleted = deleteUserFact(category, key);
    return deleted
      ? `Fact deleted: [${category}] ${key}`
      : `No fact found: [${category}] ${key}`;
  },
};
