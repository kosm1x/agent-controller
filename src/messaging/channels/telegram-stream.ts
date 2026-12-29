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
import { recordOutboundSend } from "../../observability/outcome-counters.js";
import { formatForTelegram } from "../formatter.js";
import { redactBotToken } from "./telegram.js";

const log = createLogger("telegram-stream");

const EDIT_THROTTLE_MS = 1_500;
const MAX_MSG_LENGTH = 4_000; // leave margin below Telegram's 4096 limit
const TYPING_INDICATOR = "▍";
const NOT_DELIVERED = "streamed reply was not delivered";
/** What the placeholder becomes once a late reply stands below it. */
const LATE_POINTER = "Respuesta abajo ↓";

const ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&amp;": "&",
};

/** A formatted chunk as plain text, for when HTML is refused: a link becomes
 *  `text (address)`, the tags go, then the entity codes become characters. */
const plainText = (chunk: string): string =>
  chunk
    .replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, "$2 ($1)")
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:lt|gt|quot|amp);/g, (code) => ENTITIES[code]);

/** Raw text in pieces of at most 2000 code points (so at most 4000 characters,
 *  no surrogate pair split), cut at a line break where there is one. */
const rawPieces = (text: string): string[] =>
  text.match(/\S[\s\S]{0,1999}(?=\n|$)|\S[\s\S]{0,1999}/gu) ?? [text];

/** How an unusual delivery went: numbers and fixed words only. */
interface DeliveryNote {
  /** new = new messages because the chat had moved on; edit = over the placeholder. */
  way: "new" | "edit";
  chunks: number;
  /** Whole seconds since this controller was made (just before the placeholder). */
  waited_s: number;
  /** The chunk (from 1) the last resort started at; absent when it did not run. */
  resumed_from?: number;
  outcome: "sent" | "failed";
}

export class TelegramStreamController {
  private bot: Bot;
  private chatId: string;
  private messageId: number | null = null;
  private accumulatedText = "";
  private lastEditTime = 0;
  private editTimer: ReturnType<typeof setTimeout> | null = null;
  private finalized = false;
  private late = false;
  /** Just before the placeholder: the operator's wait starts here. */
  readonly createdAt = Date.now();
  /** Chunks of the final reply that are in the chat. */
  private delivered = 0;
  /** Set by finalize() for a late reply or when the last resort ran, sent or not. */
  deliveryNote?: DeliveryNote;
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
   * A message was sent below the placeholder: an edit of it would now land
   * above that message and give no alert, so finalize() sends the reply as new
   * messages. Kept across reset().
   */
  markLate(): void {
    this.late = true;
  }

  /**
   * Finalize with the complete response text (from task result).
   * Applies HTML formatting. This is the last edit — uses the guard-modified
   * text if hallucination guard fired.
   * After markLate() the reply goes out as new messages and the placeholder
   * then becomes a pointer to it; `inPlace` keeps the edit even then.
   * The reply is counted once as an outbound send, however many chunks it has.
   * The promise rejects when the reply was not delivered in full, so that the
   * caller can send it another way; part of it may already be in the chat.
   */
  async finalize(
    fullText: string,
    opts: { inPlace?: boolean } = {},
  ): Promise<void> {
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

    const late = this.late && !opts.inPlace;
    let chunks: string[] | undefined;
    let plainFallbacks = 0;
    try {
      chunks = formatForTelegram(fullText);
      if (!late) {
        const first = chunks[0];
        // Edit the existing message with the first chunk (HTML formatted)
        await this.bot.api
          .editMessageText(this.chatId, this.messageId, first, {
            parse_mode: "HTML",
          })
          .catch(async () => {
            // Fallback: plain text if HTML fails
            plainFallbacks++;
            await this.bot.api.editMessageText(
              this.chatId,
              this.messageId!,
              plainText(first),
            );
          });
        this.delivered = 1;
      }

      // Send remaining chunks as new messages (for long responses)
      plainFallbacks += await this.sendChunks(chunks, this.delivered);
      if (late) this.noteDelivery(late, chunks.length, "sent");

      console.log(
        `[telegram-stream] Finalized ${chunks.length} chunk(s) to ${this.chatId} (msgId=${this.messageId}${plainFallbacks ? `, ${plainFallbacks} HTML→plain fallback` : ""})`,
      );
      // Last statement of the try: a throw before it is counted below instead.
      recordOutboundSend("telegram", "sent");
    } catch (err) {
      console.error("[telegram-stream] Finalize failed:", err);
      // Nothing in the chat yet (or the formatting threw): the raw text, which
      // loses nothing. Otherwise the chunks that are missing, as plain text.
      await this.lastResort(
        chunks && this.delivered > 0
          ? chunks.slice(this.delivered).map(plainText)
          : rawPieces(fullText),
        late,
      );
    }
    if (late) {
      // Only now is the whole reply out.
      this.bot.api
        .editMessageText(this.chatId, this.messageId, LATE_POINTER)
        .catch(() => {
          /* best-effort: the reply itself is already in the chat */
        });
    }
  }

  /** Send what is left of the reply as new messages, or reject. */
  private async lastResort(rest: string[], late: boolean): Promise<void> {
    const count = this.delivered + rest.length;
    const resumedFrom = this.delivered + 1;
    try {
      for (const [i, text] of rest.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, 200));
        await this.bot.api.sendMessage(this.chatId, text);
      }
      this.noteDelivery(late, count, "sent", resumedFrom);
      recordOutboundSend("telegram", "sent");
    } catch (lastErr) {
      this.noteDelivery(late, count, "failed", resumedFrom);
      recordOutboundSend("telegram", "failed");
      log.warn(
        `[telegram-stream] Last-resort send failed: ${redactBotToken(errMsg(lastErr))}`,
      );
      throw new Error(NOT_DELIVERED);
    }
  }

  private noteDelivery(
    late: boolean,
    chunks: number,
    outcome: DeliveryNote["outcome"],
    resumedFrom?: number,
  ): void {
    this.deliveryNote = {
      way: late ? "new" : "edit",
      chunks,
      waited_s: Math.round((Date.now() - this.createdAt) / 1000),
      ...(resumedFrom !== undefined && { resumed_from: resumedFrom }),
      outcome,
    };
  }

  /** Send `chunks[from..]` as new messages; returns the HTML→plain fallback count. */
  private async sendChunks(chunks: string[], from: number): Promise<number> {
    let plainFallbacks = 0;
    for (let i = from; i < chunks.length; i++) {
      await this.bot.api
        .sendMessage(this.chatId, chunks[i], { parse_mode: "HTML" })
        .catch(async () => {
          plainFallbacks++;
          await this.bot.api.sendMessage(this.chatId, plainText(chunks[i]));
        });
      this.delivered = i + 1;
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
