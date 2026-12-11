/**
 * Directive Evolution — v6.0 S3.
 *
 * Jarvis proposes changes to his own SOPs/directives. User approves via Telegram.
 * Proposals stored in knowledge/proposals/. Applied only after explicit approval.
 * Changelog in logs/decisions/.
 */

import type { Tool } from "../types.js";
import {
  upsertFile,
  getFile,
  deleteFile,
  listFiles,
} from "../../db/jarvis-fs.js";
import { getDatabase } from "../../db/index.js";
import { nowMexIsoDate } from "../../lib/timezone.js";
import { errMsg } from "../../lib/err-msg.js";
import { autoLoadedRefusal } from "./unattended-writes.js";

const PROPOSALS_PREFIX = "knowledge/proposals/";
const DECISIONS_PREFIX = "logs/decisions/";
const COOLDOWN_KEY = "directive_last_proposal_at";
const DEFAULT_COOLDOWN_HOURS = 48;
const COOLDOWN_UNVERIFIED = `❌ Could not verify the proposal cooldown — proposal not created. Try again later.`;

// ---------------------------------------------------------------------------
// jarvis_propose_directive
// ---------------------------------------------------------------------------

export const jarvisProposeTool: Tool = {
  name: "jarvis_propose_directive",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_propose_directive",
      description: `Propose a change to your own directives or SOPs. Does NOT apply immediately — requires user approval.

USE WHEN:
- You notice a recurring pattern that should be a directive (e.g., hallucination nudge keeps firing)
- You want to add/modify a Knowledge Base SOP based on experience
- Overnight tuning identifies a behavioral improvement

WORKFLOW:
1. Call jarvis_propose_directive with the proposal
2. You tell the user what you proposed (this tool sends no message itself)
3. User says "aprueba la propuesta" → use jarvis_apply_proposal when it is among your tools
4. Change is applied + logged in decisions/

CONSTRAINT: You can ONLY propose. You CANNOT modify directives directly.
Proposals go to knowledge/proposals/ where the user reviews them.

DO NOT USE WHEN:
- The change should take effect now: this tool only saves a proposal and does not change the target file.
- The target is code or any other file outside the knowledge base: proposals apply only to knowledge-base files.
- A modify or remove without the exact current text: without current_content the proposal is saved but cannot be applied — read the target first; use jarvis_file_read when it is among your tools.
- The text to change appears more than once and only one place should change: applying changes every occurrence of current_content.

AFTER PROPOSING: Tell the user what you proposed and ask for approval.`,
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description:
              'Short title for the proposal (e.g., "Add anti-amplification directive")',
          },
          target_path: {
            type: "string",
            description:
              'Path of the file to modify (e.g., "directives/core.md", "knowledge/procedures/sync-protocol.md")',
          },
          change_type: {
            type: "string",
            enum: ["add", "modify", "remove"],
            description:
              "Type of change: add new content, modify existing, or remove",
          },
          current_content: {
            type: "string",
            description:
              "The exact current text to replace (modify) or delete (remove). A modify or remove proposal without it is written but cannot be applied. Omit for add.",
          },
          proposed_content: {
            type: "string",
            description:
              "The new content to add or replace with. Omit for remove.",
          },
          reason: {
            type: "string",
            description:
              "Why this change is needed — what pattern triggered it, what it fixes.",
          },
        },
        required: ["title", "target_path", "change_type", "reason"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    // SG4: Directive cooldown — max 1 proposal per DIRECTIVE_COOLDOWN_HOURS (default 48)
    // parseInt reads the leading integer, so that integer decides ("0.5" and
    // "0x10" both read as 0). 0 or below disables the cooldown; a value with
    // no leading integer (unset, empty, text) falls back to the default
    // rather than reading as "off".
    const parsedCooldown = parseInt(
      process.env.DIRECTIVE_COOLDOWN_HOURS ?? "",
      10,
    );
    const cooldownHours = Number.isFinite(parsedCooldown)
      ? parsedCooldown
      : DEFAULT_COOLDOWN_HOURS;
    if (cooldownHours > 0) {
      try {
        const db = getDatabase();
        const lastProposal = db
          .prepare("SELECT value FROM safeguard_state WHERE key = ?")
          .get(COOLDOWN_KEY) as { value: string } | undefined;

        if (lastProposal) {
          const lastTime = new Date(lastProposal.value).getTime();
          if (!Number.isFinite(lastTime)) {
            // A timestamp that does not parse is as unknown as a failed read.
            console.error(
              "[jarvis_propose_directive] stored cooldown timestamp is not a valid date — proposal refused",
            );
            return COOLDOWN_UNVERIFIED;
          }
          const elapsedHours = (Date.now() - lastTime) / (1000 * 60 * 60);
          if (elapsedHours < cooldownHours) {
            const remaining = (cooldownHours - elapsedHours).toFixed(1);
            return [
              `⏳ Cooldown active.`,
              `Last proposal was ${elapsedHours.toFixed(1)}h ago.`,
              `Next allowed in ${remaining}h.`,
              `(Cooldown: ${cooldownHours}h)`,
            ].join("\n");
          }
        }
      } catch (err) {
        // safeguard_state is created by the schema at boot, so a failed read
        // is a real database error. An unknown cooldown is not an expired one:
        // refuse rather than let the rate limit lapse.
        console.error(
          `[jarvis_propose_directive] cooldown read failed — proposal refused: ${errMsg(err)}`,
        );
        return COOLDOWN_UNVERIFIED;
      }
    }

    const title = args.title as string;
    const targetPath = args.target_path as string;
    const changeType = args.change_type as "add" | "modify" | "remove";
    const currentContent = (args.current_content as string) ?? "";
    const proposedContent = (args.proposed_content as string) ?? "";
    const reason = args.reason as string;

    const slug = title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 50);
    const date = nowMexIsoDate();
    const proposalPath = `${PROPOSALS_PREFIX}${date}-${slug}.md`;

    const content = [
      `# Proposal: ${title}`,
      "",
      `**Target:** ${targetPath}`,
      `**Type:** ${changeType}`,
      `**Date:** ${new Date().toISOString()}`,
      `**Status:** pending`,
      "",
      `## Reason`,
      reason,
      "",
      ...(changeType !== "add" && currentContent
        ? [
            "## Current Content",
            "<<<CURRENT>>>",
            currentContent,
            "<<<END_CURRENT>>>",
            "",
          ]
        : []),
      ...(changeType !== "remove" && proposedContent
        ? [
            "## Proposed Content",
            "<<<PROPOSED>>>",
            proposedContent,
            "<<<END_PROPOSED>>>",
            "",
          ]
        : []),
      `## To approve`,
      `Say: "aprueba la propuesta ${slug}"`,
    ].join("\n");

    upsertFile(
      proposalPath,
      `Proposal: ${title}`,
      content,
      ["proposal", "directive"],
      "reference",
      10,
    );

    // SG4: Record proposal timestamp for cooldown enforcement
    try {
      const db = getDatabase();
      db.prepare(
        `INSERT INTO safeguard_state (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`,
      ).run(COOLDOWN_KEY, new Date().toISOString());
    } catch (err) {
      // The proposal is already written, so it stands; the error is logged
      // because without this timestamp the next cooldown check cannot see it.
      console.error(
        `[jarvis_propose_directive] cooldown timestamp write failed: ${errMsg(err)}`,
      );
    }

    return [
      `📝 **Propuesta creada:** ${title}`,
      `Archivo: ${proposalPath}`,
      `Target: ${targetPath} (${changeType})`,
      `Razón: ${reason.slice(0, 200)}`,
      "",
      `Para aprobar: "aprueba la propuesta ${slug}"`,
    ].join("\n");
  },
};

// ---------------------------------------------------------------------------
// jarvis_apply_proposal
// ---------------------------------------------------------------------------

export const jarvisApplyProposalTool: Tool = {
  name: "jarvis_apply_proposal",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  deferred: true,
  definition: {
    type: "function",
    function: {
      name: "jarvis_apply_proposal",
      description: `Apply an approved directive proposal. Only call this AFTER the user explicitly approves.

USE WHEN:
- User says "aprueba la propuesta X" or "aprueba" after reviewing a proposal

NEVER call this without explicit user approval in the current message.

DO NOT USE WHEN:
- No proposal exists yet for the change: this tool only applies a proposal already saved under knowledge/proposals/, found by its exact name — use jarvis_propose_directive when it is among your tools.
- The user asks for changes to the proposal: this tool applies the saved text exactly and takes no new text.`,
      parameters: {
        type: "object",
        properties: {
          proposal_slug: {
            type: "string",
            description:
              "The slug from the proposal (shown in the approval instruction).",
          },
        },
        required: ["proposal_slug"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const slug = args.proposal_slug as string;
    if (!slug) {
      return JSON.stringify({
        error: `No proposal name given — nothing applied.`,
      });
    }

    // Find the proposal: the given name must equal its name part, its dated
    // file name or its full path, never a part of one, and only one may match.
    const proposals = listFiles({ prefix: PROPOSALS_PREFIX }).map((p) => {
      const dated = p.path.slice(PROPOSALS_PREFIX.length).replace(/\.md$/, "");
      const name = dated.replace(/^\d{4}-\d{2}-\d{2}-/, "");
      return { path: p.path, dated, name };
    });
    const matches = proposals.filter(
      (p) => p.name === slug || p.dated === slug || p.path === slug,
    );
    if (matches.length > 1) {
      return JSON.stringify({
        error: `${matches.length} proposals match "${slug}" — nothing applied. Pass one of these names: ${matches.map((p) => p.dated).join(", ")}.`,
      });
    }
    const match = matches[0];
    if (!match) {
      return JSON.stringify({
        error: `Proposal "${slug}" not found in knowledge/proposals/.`,
      });
    }

    const proposal = getFile(match.path);
    if (!proposal) {
      return JSON.stringify({
        error: `Could not read proposal at ${match.path}.`,
      });
    }

    // Parse target and change type
    const targetMatch = proposal.content.match(/\*\*Target:\*\*\s*(.+)/);
    const typeMatch = proposal.content.match(/\*\*Type:\*\*\s*(\w+)/);
    const proposedMatch = proposal.content.match(
      /<<<PROPOSED>>>\n([\s\S]*?)\n<<<END_PROPOSED>>>/,
    );
    const currentMatch = proposal.content.match(
      /<<<CURRENT>>>\n([\s\S]*?)\n<<<END_CURRENT>>>/,
    );

    const targetPath = targetMatch?.[1]?.trim();
    const changeType = typeMatch?.[1]?.trim();

    if (!targetPath || !changeType) {
      return JSON.stringify({
        error: `Could not parse proposal — missing target or type.`,
      });
    }

    // Apply the change
    try {
      const existing = getFile(targetPath);
      const classRefused = autoLoadedRefusal(targetPath, existing?.qualifier);
      if (classRefused) return classRefused;

      if (changeType === "add") {
        const newContent = proposedMatch?.[1] ?? "";
        if (existing) {
          // Append to existing file
          upsertFile(
            targetPath,
            existing.title,
            existing.content + "\n" + newContent,
            (() => {
              try {
                return JSON.parse(existing.tags ?? "[]");
              } catch {
                return [];
              }
            })(),
            existing.qualifier,
            existing.priority,
          );
        } else {
          upsertFile(targetPath, targetPath, newContent, [], "reference", 50);
        }
      } else if (changeType === "modify") {
        if (!existing) {
          return JSON.stringify({
            error: `Target file ${targetPath} not found.`,
          });
        }
        const oldText = currentMatch?.[1] ?? "";
        if (!oldText) {
          return JSON.stringify({
            error: `Proposal at ${match.path} is a modify without current content — nothing applied. Propose it again with the text to replace.`,
          });
        }
        if (!existing.content.includes(oldText)) {
          return JSON.stringify({
            error: `The current content in ${match.path} is not in ${targetPath} — nothing applied.`,
          });
        }
        const newText = proposedMatch?.[1] ?? "";
        // replaceAll: if the pattern appears multiple times, change all of them
        const updated = existing.content.split(oldText).join(newText);
        upsertFile(
          targetPath,
          existing.title,
          updated,
          (() => {
            try {
              return JSON.parse(existing.tags ?? "[]");
            } catch {
              return [];
            }
          })(),
          existing.qualifier,
          existing.priority,
        );
      } else if (changeType === "remove") {
        if (!existing) {
          return JSON.stringify({
            error: `Target file ${targetPath} not found.`,
          });
        }
        const oldText = currentMatch?.[1] ?? "";
        if (!oldText) {
          return JSON.stringify({
            error: `Proposal at ${match.path} is a remove without current content — nothing applied. Propose it again with the text to remove.`,
          });
        }
        if (!existing.content.includes(oldText)) {
          return JSON.stringify({
            error: `The current content in ${match.path} is not in ${targetPath} — nothing applied.`,
          });
        }
        const updated = existing.content.split(oldText).join("").trim();
        upsertFile(
          targetPath,
          existing.title,
          updated,
          (() => {
            try {
              return JSON.parse(existing.tags ?? "[]");
            } catch {
              return [];
            }
          })(),
          existing.qualifier,
          existing.priority,
        );
      } else {
        return JSON.stringify({
          error: `Proposal at ${match.path} has the unknown type "${changeType}" — nothing applied.`,
        });
      }

      // Log the decision
      const date = nowMexIsoDate();
      const decisionPath = `${DECISIONS_PREFIX}${date}-${slug}.md`;
      upsertFile(
        decisionPath,
        `Decision: ${slug}`,
        [
          `# Decision: Applied proposal "${slug}"`,
          "",
          `**Date:** ${new Date().toISOString()}`,
          `**Target:** ${targetPath}`,
          `**Type:** ${changeType}`,
          `**Applied by:** Jarvis (user-approved)`,
          "",
          `## Proposal`,
          proposal.content,
        ].join("\n"),
        ["decision", "directive"],
        "reference",
        50,
      );

      // Remove the proposal (consumed)
      deleteFile(match.path);

      return [
        `✅ **Propuesta aplicada:** ${slug}`,
        `Target: ${targetPath} (${changeType})`,
        `Decision logged: ${decisionPath}`,
      ].join("\n");
    } catch (err) {
      return JSON.stringify({
        error: `Failed to apply: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};
