/**
 * Telegram streaming controller — progressive message updates.
 *
 * Sends a placeholder message, then edits it as LLM chunks arrive.
 * Throttled to ~1 edit per 1.5s to respect Telegram rate limits.
 * On finalize, applies full HTML formatting via formatForTelegram().
 */

import type { Bot } from "grammy";
import { errMsg } from "../../lib/err-msg.js";
import { createLogger } from "../../lib/logger.js";
import { cutKeepingWithheldLine } from "../../lib/v8-4/password-gate.js";
import { recordOutboundSend } from "../../observability/outcome-counters.js";
import { formatForTelegram } from "../formatter.js";
import { redactBotToken } from "./telegram.js";

const log = createLogger("telegram-stream");

const EDIT_THROTTLE_MS = 1_500;
const MAX_MSG_LENGTH = 4_000; // leave margin below Telegram's 4096 limit
const TYPING_INDICATOR = "▍";
const NOT_DELIVERED = "streamed reply was not delivered";

export class TelegramStreamController {
  private bot: Bot;
  private chatId: string;
  private messageId: number | null = null;
  private accumulatedText = "";
  private lastEditTime = 0;
  private editTimer: ReturnType<typeof setTimeout> | null = null;
  private finalized = false;
  /** Called synchronously whenever this controller shows the chat new text. */
  private onShow?: () => void;

  constructor(bot: Bot, chatId: string, onShow?: () => void) {
    this.bot = bot;
    this.chatId = chatId;
    this.onShow = onShow;
  }

  /** Send the initial placeholder message. Must be called before appendChunk. */
  async sendPlaceholder(text = "⏳"): Promise<void> {
    this.onShow?.();
    try {
      const result = await this.bot.api.sendMessage(this.chatId, text);
      this.messageId = result.message_id;
    } catch (err) {
      console.error("[telegram-stream] Placeholder send failed:", err);
    }
  }

  /** Append a text chunk from the LLM. Triggers throttled edits. */
  appendChunk(text: string): void {
    if (this.finalized || !this.messageId) return;
    this.accumulatedText += text;
    this.scheduleEdit();
  }

  /**
   * Finalize with the complete response text (from task result).
   * Applies HTML formatting. This is the last edit — uses the guard-modified
   * text if hallucination guard fired.
   * The reply is counted once as an outbound send, however many chunks it has.
   * The promise rejects when the reply was not delivered in full, so that the
   * caller can send it another way; part of it may already be in the chat.
   */
  async finalize(fullText: string): Promise<void> {
    // Once only: with no placeholder a second call would send a second copy.
    if (this.finalized) return;
    this.finalized = true;
    this.onShow?.();
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }

    if (!this.messageId) {
      // The placeholder never landed (sendPlaceholder swallows its error) and
      // the router skips its «Recibido» ack whenever a controller exists, so
      // nothing of this reply is in the chat yet. Send it fresh.
      try {
        const chunks = formatForTelegram(fullText);
        await this.sendChunks(chunks, 0);
        console.log(
          `[telegram-stream] Placeholder missing — sent ${chunks.length} chunk(s) fresh to ${this.chatId}`,
        );
        recordOutboundSend("telegram", "sent");
      } catch (err) {
        console.error("[telegram-stream] Fresh send failed:", err);
        recordOutboundSend("telegram", "failed");
        throw new Error(NOT_DELIVERED);
      }
      return;
    }

    let plainFallbacks = 0;
    try {
      const chunks = formatForTelegram(fullText);
      // Edit the existing message with the first chunk (HTML formatted)
      await this.bot.api
        .editMessageText(this.chatId, this.messageId, chunks[0], {
          parse_mode: "HTML",
        })
        .catch(async () => {
          // Fallback: plain text if HTML fails
          plainFallbacks++;
          const plain = chunks[0].replace(/<[^>]+>/g, "");
          await this.bot.api.editMessageText(
            this.chatId,
            this.messageId!,
            plain,
          );
        });

      // Send remaining chunks as new messages (for long responses)
      plainFallbacks += await this.sendChunks(chunks, 1);

      console.log(
        `[telegram-stream] Finalized ${chunks.length} chunk(s) to ${this.chatId} (msgId=${this.messageId}${plainFallbacks ? `, ${plainFallbacks} HTML→plain fallback` : ""})`,
      );
      // Last statement of the try: a throw before it is counted below instead.
      recordOutboundSend("telegram", "sent");
    } catch (err) {
      console.error("[telegram-stream] Finalize failed:", err);
      // Last resort: send as new message
      try {
        // The withheld-password line stays whole inside the same limit.
        await this.bot.api.sendMessage(
          this.chatId,
          cutKeepingWithheldLine(fullText, (t, room) =>
            t.slice(0, 4000 - room),
          ),
        );
        recordOutboundSend("telegram", "sent");
      } catch (lastErr) {
        recordOutboundSend("telegram", "failed");
        log.warn(
          `[telegram-stream] Last-resort send failed: ${redactBotToken(errMsg(lastErr))}`,
        );
        throw new Error(NOT_DELIVERED);
      }
    }
  }

  /** Send `chunks[from..]` as new messages; returns the HTML→plain fallback count. */
  private async sendChunks(chunks: string[], from: number): Promise<number> {
    let plainFallbacks = 0;
    for (let i = from; i < chunks.length; i++) {
      await this.bot.api
        .sendMessage(this.chatId, chunks[i], { parse_mode: "HTML" })
        .catch(async () => {
          plainFallbacks++;
          const plain = chunks[i].replace(/<[^>]+>/g, "");
          await this.bot.api.sendMessage(this.chatId, plain);
        });
      if (i < chunks.length - 1) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    return plainFallbacks;
  }

  /**
   * Usability Phase 1.2: the streamed text was a scope-ask the router is
   * about to re-run silently. Wipe what the operator can see (the ask is
   * already on screen via live edits), keep the same message so the re-run's
   * answer lands in place, and accept chunks again.
   */
  reset(placeholder = "⏳"): void {
    // 2026-09-06 (qa-audit R2 W2): a reset after finalize() would un-finalize
    // the message and replace a DELIVERED reply with the placeholder — a late
    // chunk draining after «/stop» reaches holdScopeAsks() once the reply is
    // already «🛑 Detenido.». Delivered is final; the re-run path only ever
    // resets a controller that has not finalized.
    if (this.finalized) return;
    this.onShow?.();
    if (this.editTimer) {
      clearTimeout(this.editTimer);
      this.editTimer = null;
    }
    this.accumulatedText = "";
    this.finalized = false;
    this.lastEditTime = Date.now();
    if (!this.messageId) return;
    this.bot.api
      .editMessageText(this.chatId, this.messageId, placeholder)
      .catch(() => {
        /* best effort — the finalize edit will overwrite anyway */
      });
  }

  /** Get the placeholder message ID (for the router to track). */
  getMessageId(): number | null {
    return this.messageId;
  }

  private scheduleEdit(): void {
    const now = Date.now();
    const elapsed = now - this.lastEditTime;

    if (elapsed >= EDIT_THROTTLE_MS) {
      this.doEdit();
    } else if (!this.editTimer) {
      this.editTimer = setTimeout(
        () => this.doEdit(),
        EDIT_THROTTLE_MS - elapsed,
      );
    }
  }

  private doEdit(): void {
    if (this.finalized || !this.messageId) return;
    this.editTimer = null;
    this.lastEditTime = Date.now();

    // Show accumulated text + typing indicator (plain text during streaming)
    const displayText =
      this.accumulatedText.slice(0, MAX_MSG_LENGTH) + TYPING_INDICATOR;

    this.bot.api
      .editMessageText(this.chatId, this.messageId, displayText)
      .catch(() => {
        // Silently ignore edit failures (rate limit, message unchanged, etc.)
      });
  }
}
