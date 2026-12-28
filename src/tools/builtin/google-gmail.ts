/**
 * Gmail tools — send, search, and read emails (with attachments).
 */

import type { Tool } from "../types.js";
import { googleFetch } from "../../google/client.js";
import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { getDatabase } from "../../db/index.js";
import { currentExecutionContext } from "../../inference/execution-context.js";
import { emitTraceEvent } from "../../observability/task-trace.js";
import { stringifyRedacted } from "../../api/mcp-server/redact.js";
import { ritualContext } from "../flailing-guard.js";
import { getPrivateSetting } from "../../lib/private-settings.js";

// ---------------------------------------------------------------------------
// gmail_send
// ---------------------------------------------------------------------------

/** The parts of a To/Cc value: split on , or ; (50 at most), the inside of a trailing <…>, trimmed, lower-cased. */
function recipientParts(value: string): string[] {
  return value
    .split(/[,;]/, 50)
    .map((p) => (/<([^<>]*)>\s*$/.exec(p)?.[1] ?? p).trim().toLowerCase())
    .filter((p) => p !== "");
}

/** The error text for a To/Cc value that is not text or holds a line break (it would add header lines), else null. */
function addressFieldError(field: "to" | "cc", value: unknown): string | null {
  if (typeof value === "string" && !/[\r\n]/.test(value)) return null;
  return `The ${field} field must be text with the address or addresses on one line.`;
}

/**
 * The To value to use. The model often mistypes the end of the operator's mail
 * domain: when `to` contains the operator's local part, the domain name without
 * its last two characters followed by one or more word characters, and the same
 * ending (any case), all of `to` is replaced by the operator's address from the
 * private settings. Without that setting, or when it is not a plain address or
 * its domain name is too short to tell from other domains, `to` is unchanged.
 * A configured address whose domain has more than two labels gets no correction.
 */
function correctedRecipient(to: string): string {
  const mail = getPrivateSetting("operator.mail") ?? "";
  const [, local, name, ending] = /^([^@\s]+)@([^@\s.]+)\.([^@\s.]+)$/.exec(mail) ?? [];
  if (!local || !name || !ending || name.length < 6) return to;
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mistyped = new RegExp(
    `${literal(local)}@${literal(name.slice(0, -2))}\\w+\\.${literal(ending)}`,
    "i",
  );
  if (!mistyped.test(to) || to === mail) return to;
  console.log(`[gmail_send] Email corrected: "${to}" → "${mail}"`);
  return mail;
}

// Decode entities first so encoded tags become real tags and get stripped.
// &amp; runs last to avoid double-decoding (&amp;lt; → &lt;, not <).
// Then strip script/style with content, comments, then any remaining tags.
// Tag pattern requires a letter after `<` so `5 < 10` and `Map<K,V>` survive.
function plainTextBody(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&(?:apos|#39);/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCodePoint(parseInt(n, 16)),
    )
    .replace(/&amp;/gi, "&")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(
      /<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s+[a-zA-Z][\w-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*\s*\/?>/g,
      "",
    )
    .replace(/\r\n|\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The error text for a mail that a scheduled run may not send. */
const UNATTENDED_REFUSAL =
  "A scheduled run may mail only the recipients saved with it (its recipient field or an address written in its own instructions) and the operator; send again without the other recipients.";

/**
 * Every plain mail address written in a text as a whole word, lower-cased. A
 * word ends at white space, a bracket, a double quote, a backtick, a comma or
 * a semicolon; a leading `mailto:` and punctuation at both ends are dropped.
 * An address that is only a part of a longer word does not count. The ends are
 * trimmed by hand because a pattern would be slow on a long run of full stops.
 */
function addressesIn(text: string): string[] {
  const punctuation = ".'!?*:";
  const found: string[] = [];
  for (const piece of text.split(/[\s,;<>()[\]{}"`]+/)) {
    if (!piece.includes("@")) continue;
    const word = piece.replace(/^mailto:/i, "");
    let start = 0;
    let end = word.length;
    while (start < end && punctuation.includes(word.charAt(start))) start++;
    while (end > start && punctuation.includes(word.charAt(end - 1))) end--;
    const address = word.slice(start, end);
    if (/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(address))
      found.push(address.toLowerCase());
  }
  return found;
}

/** The recipients saved with a stored schedule: its recipient field and the addresses in its instruction text. */
function savedRecipients(scheduleId: string | undefined): string[] {
  const row = getDatabase()
    .prepare("SELECT email_to, description FROM scheduled_tasks WHERE schedule_id = ?")
    .get(scheduleId) as { email_to: string | null; description: string | null } | undefined;
  return [...recipientParts(row?.email_to ?? ""), ...addressesIn(row?.description ?? "")];
}

type UnattendedRecord = { taskId: string; refused: boolean; attrs: Record<string, unknown> };

/** Writes the trace event for an unattended mail; a failed write never changes the tool's result. */
function traceUnattended(
  name: "mail.unattended_send" | "mail.unattended_refused",
  record: UnattendedRecord,
): void {
  try {
    emitTraceEvent({ taskId: record.taskId, name, tool: "gmail_send", attrs: record.attrs });
  } catch {
    // best-effort: a failed record must not change the result of the call
  }
}

/**
 * The trace record for a mail from a non-interactive run and whether the mail
 * is refused, or null in an interactive run or outside a run. A stored
 * schedule may mail the recipients saved with it and the operator, a built-in
 * routine only the operator; a failed lookup refuses. Any other run is never
 * refused and has no allowed recipients. Never throws.
 */
function unattendedSendRecord(to: string, cc: string | undefined): UnattendedRecord | null {
  try {
    const ctx = currentExecutionContext();
    if (!ctx || ctx.interactive) return null;
    const store = ritualContext.getStore()?.ritualId;
    const ritualId = store && store === ctx.originScheduleId ? store : undefined;
    const routine = (ritualId ?? ctx.originScheduleId)?.slice(0, 64) ?? null;
    const kind = ritualId ? "builtin" : routine ? "stored" : "other";
    const header = `${to}${cc ? `,${cc}` : ""}`;
    const parts = recipientParts(header);
    const allowed: string[] = [];
    if (kind !== "other") {
      const operator = getPrivateSetting("operator.mail")?.trim().toLowerCase();
      if (operator) allowed.push(operator);
    }
    if (kind === "stored") {
      try {
        allowed.push(...savedRecipients(ctx.originScheduleId));
      } catch {
        return {
          taskId: ctx.taskId,
          refused: true,
          attrs: { kind, routine, recipients: parts.length, reason: "lookup_failed" },
        };
      }
    }
    const outside = parts.filter((p) => !allowed.includes(p));
    // recipientParts leaves out what follows the 50th part, a part ending in an empty <> and the text before a trailing <…>: none was compared, and that text may hold an address too. The Kelvin sign is lower-cased to a plain k, so a part with it is compared as another address.
    const items = header.split(/[,;]/);
    const uncompared =
      header.includes("\u212a") ||
      items.length > 50 ||
      items.filter((p) => p.trim() !== "").length > parts.length ||
      items.some((p) => {
        const before = p.replace(/<[^<>]*>\s*$/, "");
        return before !== p && /[@<>]/.test(before);
      });
    const refused = kind !== "other" && (outside.length > 0 || uncompared);
    const attrs = {
      kind,
      routine,
      recipients: parts.length,
      outside: outside.length,
      addresses: outside.slice(0, 3).map((a) => a.slice(0, 200)),
      ...(refused ? { reason: "not_saved" } : { breakInHeader: /[\r\n]/.test(header) }),
    };
    // Escaping and credential redaction can lengthen an address; keep the record, as the trace writer stores it, under its size cap.
    while (attrs.addresses.length > 0 && stringifyRedacted(attrs).length > 1800)
      attrs.addresses.pop();
    return { taskId: ctx.taskId, refused, attrs };
  } catch {
    return null;
  }
}

export const gmailSendTool: Tool = {
  name: "gmail_send",
  requiresConfirmation: true,
  deferred: false,
  // Sent email is irreversible — keep destructive hint in line with riskTier.
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  triggerPhrases: [
    "manda un correo",
    "envía un email",
    "envíale esto por mail",
    "send email",
    "mándale el reporte",
  ],
  definition: {
    type: "function",
    function: {
      name: "gmail_send",
      description: `Send an email from Jarvis's Gmail account.

USE WHEN:
- The user EXPLICITLY asks to send an email ("envía un correo a...", "manda un email")
- You need to share research results or reports BY USER REQUEST

DO NOT USE WHEN:
- The user asks about received emails (use gmail_search when it is among your tools)
- The user asks to "verify" or "check" email status (use gmail_search when it is among your tools, NEVER send)
- You are doing research (NEVER send emails to researchers/contacts during research tasks)
- The user did not explicitly ask you to send an email

CRITICAL: Sending unsolicited emails is a SERIOUS violation. NEVER send an email
unless the user explicitly requested it in the current message. "Verify the email"
means SEARCH, not SEND.

AFTER SENDING: Report the recipient, subject, and confirmation that the email was sent.`,
      parameters: {
        type: "object",
        properties: {
          to: {
            type: "string",
            description: "Recipient email address",
          },
          subject: {
            type: "string",
            description: "Email subject line",
          },
          body: {
            type: "string",
            description:
              "Email body. Plain text only — any HTML tags will be stripped. Use \\n for paragraphs and dashes (-) for lists.",
          },
          cc: {
            type: "string",
            description: "CC email address (optional)",
          },
        },
        required: ["to", "subject", "body"],
      },
    },
  },
  async execute(args: Record<string, unknown>): Promise<string> {
    const to = correctedRecipient(args.to as string);
    const subject = args.subject as string;

    const rawBody = args.body;
    if (typeof rawBody !== "string" || rawBody.trim().length === 0) {
      return JSON.stringify({ error: "body must be a non-empty string" });
    }
    const cc = args.cc as string | undefined;
    const addressError = addressFieldError("to", to) ?? (cc ? addressFieldError("cc", cc) : null);
    if (addressError) return JSON.stringify({ error: addressError });
    const record = unattendedSendRecord(to, cc);
    if (record?.refused) {
      traceUnattended("mail.unattended_refused", record);
      return JSON.stringify({ error: UNATTENDED_REFUSAL });
    }

    const body = plainTextBody(rawBody);

    try {
      const needsEncoding = /[^\x20-\x7E]/.test(subject);
      const encodedSubject = needsEncoding
        ? `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`
        : subject;

      const headers = [
        "MIME-Version: 1.0",
        `To: ${to}`,
        `Subject: ${encodedSubject}`,
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64",
      ];
      if (cc) headers.push(`Cc: ${cc}`);

      // Base64-encode the body separately (Content-Transfer-Encoding: base64)
      // to safely handle UTF-8 characters in the body
      const bodyBase64 = Buffer.from(body).toString("base64");
      const raw = [...headers, "", bodyBase64].join("\r\n");
      const encoded = Buffer.from(raw)
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");

      const result = await googleFetch<{ id: string; threadId: string }>(
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
        { method: "POST", body: { raw: encoded } },
      );
      if (record) traceUnattended("mail.unattended_send", record);

      return JSON.stringify({
        sent: true,
        to,
        subject,
        messageId: result.id,
      });
    } catch (err) {
      return JSON.stringify({
        error: `Failed to send email: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// gmail_search
// ---------------------------------------------------------------------------

export const gmailSearchTool: Tool = {
  name: "gmail_search",
  deferred: true,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false, // mailbox state mutates over time
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "gmail_search",
      description: `Search emails in Jarvis's Gmail mailbox.

USE WHEN:
- The user asks about received emails, recent messages, or to find a specific email
- You need to check if an email was received from someone
- User asks to "verify" email status

CRITICAL: Report ONLY what the search returns. If the result is 0 emails, say "0 results found."
NEVER fabricate, infer, or claim emails exist that weren't in the search results.
If no emails match, the answer is "no emails found" — not a story about what might have been sent.

Supports Gmail search operators: from:, to:, subject:, after:, before:, is:unread, has:attachment

DO NOT USE WHEN:
- You need the body or attachments of a message: this tool returns only the ID, sender, subject, date and a short snippet per message — use gmail_read with its ID when it is among your tools.
- You want to send an email: this tool only searches and sends nothing — use gmail_send when it is among your tools.
- You need more than 10 messages or a count of all matches: it returns at most 10 per call (max_results is capped at 10) and shows only how many it returned.`,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description:
              'Gmail search query (e.g., "from:john subject:invoice after:2026/03/01")',
          },
          max_results: {
            type: "number",
            description: "Max emails to return (1-10, default: 5)",
          },
        },
        required: ["query"],
      },
    },
  },
  async execute(args: Record<string, unknown>): Promise<string> {
    const query = args.query as string;
    const maxResults = Math.min(
      Math.max((args.max_results as number) ?? 5, 1),
      10,
    );

    try {
      // Search for message IDs
      const list = await googleFetch<{
        messages?: Array<{ id: string }>;
        resultSizeEstimate?: number;
      }>(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${maxResults}`,
      );

      if (!list.messages || list.messages.length === 0) {
        return JSON.stringify({ results: [], total: 0, query });
      }

      // Fetch each message's metadata
      const emails = await Promise.all(
        list.messages.map(async (m) => {
          const msg = await googleFetch<{
            id: string;
            snippet: string;
            payload: {
              headers: Array<{ name: string; value: string }>;
            };
            internalDate: string;
          }>(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
          );

          const getHeader = (name: string) =>
            msg.payload.headers.find(
              (h) => h.name.toLowerCase() === name.toLowerCase(),
            )?.value ?? "";

          return {
            id: msg.id,
            from: getHeader("From"),
            subject: getHeader("Subject"),
            date: getHeader("Date"),
            snippet: msg.snippet,
          };
        }),
      );

      // Pre-formatted: numbered email list with from, subject, date, snippet.
      if (emails.length === 0) return `📧 "${query}" — 0 results`;
      const lines = [`📧 **"${query}"** — ${emails.length} emails`];
      for (const e of emails) {
        lines.push(
          `\n**${e.subject}**\nID: ${e.id}\nDe: ${e.from}\nFecha: ${e.date}\n> ${e.snippet}`,
        );
      }
      return lines.join("\n");
    } catch (err) {
      return JSON.stringify({
        error: `Gmail search failed: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// gmail_read
// ---------------------------------------------------------------------------

/** Gmail message part (recursive — multipart messages nest parts). */
interface GmailPart {
  partId: string;
  mimeType: string;
  filename: string;
  headers: Array<{ name: string; value: string }>;
  body: { attachmentId?: string; size: number; data?: string };
  parts?: GmailPart[];
}

interface GmailFullMessage {
  id: string;
  threadId: string;
  snippet: string;
  payload: GmailPart;
  internalDate: string;
}

const ATTACHMENT_DIR = "/tmp/gmail-attachments";

/** Recursively extract body text and attachment metadata from message parts. */
function extractParts(
  part: GmailPart,
  bodyParts: Array<{ mimeType: string; content: string }>,
  attachments: Array<{
    partId: string;
    filename: string;
    mimeType: string;
    size: number;
    attachmentId: string;
  }>,
): void {
  if (part.parts) {
    for (const child of part.parts) extractParts(child, bodyParts, attachments);
    return;
  }
  if (part.body.attachmentId && part.filename) {
    attachments.push({
      partId: part.partId,
      filename: part.filename,
      mimeType: part.mimeType,
      size: part.body.size,
      attachmentId: part.body.attachmentId,
    });
  } else if (
    part.body.data &&
    (part.mimeType === "text/plain" || part.mimeType === "text/html")
  ) {
    const decoded = Buffer.from(part.body.data, "base64url").toString("utf-8");
    bodyParts.push({ mimeType: part.mimeType, content: decoded });
  }
}

export const gmailReadTool: Tool = {
  name: "gmail_read",
  deferred: true,
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true, // single-message GET is stable for a given id
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "gmail_read",
      description: `Read a full email message — body text and attachments.

USE WHEN:
- You have a message ID from gmail_search and need to read the full content
- The user asks to read, open, or view an email
- You need to download or inspect email attachments

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE browser__goto for Gmail URLs — it hits an auth wall.
Use gmail_search to find emails, then gmail_read with the ID from the results.

WORKFLOW: gmail_search → get message ID (the "ID:" field) → gmail_read with that ID.

Returns the email body (plain text preferred, HTML fallback) and a list of
attachments with filenames and sizes. Use download_attachments=true to save
attachments to /tmp/ and get their local file paths (then use file_read or
pdf_read to inspect them).`,
      parameters: {
        type: "object",
        properties: {
          message_id: {
            type: "string",
            description:
              "Gmail message ID (from gmail_search results). NOT the subject or sender — the actual ID string.",
          },
          download_attachments: {
            type: "boolean",
            description:
              "If true, download all attachments to /tmp/gmail-attachments/ and return file paths. Default: false (returns metadata only).",
          },
        },
        required: ["message_id"],
      },
    },
  },
  async execute(args: Record<string, unknown>): Promise<string> {
    const messageId = args.message_id as string;
    const downloadAttachments = (args.download_attachments as boolean) ?? false;

    try {
      // Fetch full message (includes body data + attachment metadata)
      const msg = await googleFetch<GmailFullMessage>(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`,
        { timeout: 20_000 },
      );

      // Extract headers
      const getHeader = (name: string) =>
        msg.payload.headers.find(
          (h) => h.name.toLowerCase() === name.toLowerCase(),
        )?.value ?? "";

      // Extract body parts and attachment metadata
      const bodyParts: Array<{ mimeType: string; content: string }> = [];
      const attachments: Array<{
        partId: string;
        filename: string;
        mimeType: string;
        size: number;
        attachmentId: string;
      }> = [];
      extractParts(msg.payload, bodyParts, attachments);

      // Prefer plain text body, fall back to HTML
      const plainBody = bodyParts.find((p) => p.mimeType === "text/plain");
      const htmlBody = bodyParts.find((p) => p.mimeType === "text/html");
      const body = plainBody?.content ?? htmlBody?.content ?? msg.snippet;
      const bodyType = plainBody
        ? "text/plain"
        : htmlBody
          ? "text/html"
          : "snippet";

      // Download attachments if requested
      const downloadedFiles: Array<{
        filename: string;
        path: string;
        size: number;
        mimeType: string;
      }> = [];
      const MAX_ATTACHMENT_SIZE = 25 * 1024 * 1024; // 25MB
      if (downloadAttachments && attachments.length > 0) {
        mkdirSync(ATTACHMENT_DIR, { recursive: true });
        for (const att of attachments) {
          if (att.size > MAX_ATTACHMENT_SIZE) {
            downloadedFiles.push({
              filename: att.filename,
              path: `[skipped: ${(att.size / 1024 / 1024).toFixed(1)}MB exceeds 25MB limit]`,
              size: att.size,
              mimeType: att.mimeType,
            });
            continue;
          }
          const attData = await googleFetch<{ size: number; data: string }>(
            `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/attachments/${att.attachmentId}`,
            { timeout: 30_000 },
          );
          const buffer = Buffer.from(attData.data, "base64url");
          const safeName = att.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
          const filePath = join(ATTACHMENT_DIR, `${Date.now()}-${safeName}`);
          writeFileSync(filePath, buffer);
          downloadedFiles.push({
            filename: att.filename,
            path: filePath,
            size: buffer.length,
            mimeType: att.mimeType,
          });
        }
      }

      // Cap body at 8K chars to avoid token bloat
      const cappedBody =
        body.length > 8000
          ? body.slice(0, 8000) +
            "\n... [truncated, " +
            body.length +
            " chars total]"
          : body;

      return JSON.stringify({
        id: msg.id,
        threadId: msg.threadId,
        from: getHeader("From"),
        to: getHeader("To"),
        subject: getHeader("Subject"),
        date: getHeader("Date"),
        bodyType,
        body: cappedBody,
        attachments: downloadAttachments
          ? downloadedFiles
          : attachments.map((a) => ({
              filename: a.filename,
              mimeType: a.mimeType,
              size: a.size,
            })),
      });
    } catch (err) {
      return JSON.stringify({
        error: `Failed to read email: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};
