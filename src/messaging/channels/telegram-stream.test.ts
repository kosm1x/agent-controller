import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { TelegramStreamController } from "./telegram-stream.js";
import {
  PASSWORD_WITHHELD_LINE,
  PASSWORD_WITHHELD_PLACEHOLDER,
} from "../../lib/v8-4/password-gate.js";

const { recordOutboundSend } = vi.hoisted(() => ({
  recordOutboundSend: vi.fn(),
}));
vi.mock("../../observability/outcome-counters.js", () => ({
  recordOutboundSend,
}));

// The real logger, with each warning of the stream controller noted. Assigned,
// not spied on: vi.restoreAllMocks() below would take a spy off again.
const logWarn = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) => {
      const logger = actual.createLogger(...args);
      if (args[0] === "telegram-stream") logger.warn = logWarn;
      return logger;
    },
  };
});

/** The one text finalize() rejects with when the reply was not delivered in full. */
const NOT_DELIVERED = "streamed reply was not delivered";

function fakeBot() {
  const edits: string[] = [];
  const bot = {
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 777 }),
      editMessageText: vi
        .fn()
        .mockImplementation(async (_chat: string, _id: number, text: string) => {
          edits.push(text);
          return true;
        }),
    },
  };
  return { bot, edits };
}

describe("TelegramStreamController.reset()", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("before finalize: wipes to the placeholder and accepts chunks again (Phase 1.2 re-run contract)", async () => {
    const { bot, edits } = fakeBot();
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    ctl.appendChunk("Necesito `shell_exec` para esto.");
    ctl.reset("⏳");
    await Promise.resolve();
    expect(edits.at(-1)).toBe("⏳");
    await ctl.finalize("Publicado.");
    expect(edits.at(-1)).toContain("Publicado.");
  });

  it("2026-09-06 (qa-audit R2 W2): after finalize it is a no-op — a delivered reply is never replaced by ⏳", async () => {
    const { bot, edits } = fakeBot();
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    await ctl.finalize("🛑 Detenido.");
    const delivered = edits.at(-1);
    expect(delivered).toContain("Detenido");
    ctl.reset("⏳");
    ctl.appendChunk("Necesito `shell_exec` para esto.");
    await Promise.resolve();
    expect(edits.at(-1)).toBe(delivered);
  });
});

describe("TelegramStreamController.finalize()", () => {
  it("2026-09-24 (qa-audit W1): a placeholder that never landed → the reply is sent fresh, not dropped", async () => {
    const { bot, edits } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("429 Too Many Requests"));
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    expect(ctl.getMessageId()).toBeNull();
    await ctl.finalize("ESPN pide iniciar sesión otra vez.");
    expect(edits).toHaveLength(0);
    expect(bot.api.sendMessage).toHaveBeenLastCalledWith(
      "12345",
      expect.stringContaining("ESPN pide iniciar sesión"),
      { parse_mode: "HTML" },
    );
  });

  const longText = Array.from(
    { length: 150 },
    (_, i) => `Línea ${i}: ` + "palabra ".repeat(8),
  ).join("\n");

  it("edit path (qa-audit R2 W1): a long reply = one edit + the remaining chunks sent once each", async () => {
    const { bot, edits } = fakeBot();
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    bot.api.sendMessage.mockClear();
    await ctl.finalize(longText);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toContain("Línea 0:");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
    const sent = bot.api.sendMessage.mock.calls.map((c) => String(c[1]));
    expect(sent.some((t) => t.includes("Línea 0:"))).toBe(false);
    expect(sent.at(-1)).toContain("Línea 149:");
  });

  it("fresh path (qa-audit R2 W1): a long reply with no placeholder = every chunk sent once, from the first", async () => {
    const { bot, edits } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("placeholder down"));
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    bot.api.sendMessage.mockClear();
    await ctl.finalize(longText);
    expect(edits).toHaveLength(0);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(3);
    expect(String(bot.api.sendMessage.mock.calls[0][1])).toContain("Línea 0:");
    expect(String(bot.api.sendMessage.mock.calls[2][1])).toContain("Línea 149:");
  });

  it("spaces chunks 200 ms apart (Telegram rate limit) and waits after none but the last", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("placeholder down"));
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    bot.api.sendMessage.mockClear();
    vi.useFakeTimers();
    try {
      let done = false;
      const p = ctl.finalize(longText).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(199);
      expect(bot.api.sendMessage).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(200);
      expect(bot.api.sendMessage).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(true); // no trailing wait after the last chunk
      await p;
    } finally {
      vi.useRealTimers();
    }
  });

  it("an HTML chunk Telegram rejects is resent as plain text and the later chunks still go out (qa-audit R2 W1)", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("placeholder down"));
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    bot.api.sendMessage.mockClear();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("400 can't parse entities"));
    await ctl.finalize(longText);
    // chunk 0: HTML rejected → plain resend; chunks 1..2 as HTML.
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(4);
    expect(bot.api.sendMessage.mock.calls[1]).toHaveLength(2);
    expect(String(bot.api.sendMessage.mock.calls[3][1])).toContain("Línea 149:");
  });

  it("with no placeholder and Telegram down, finalize rejects with the fixed text", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage.mockRejectedValue(new Error("network down"));
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    await expect(ctl.finalize("hola")).rejects.toMatchObject({
      message: NOT_DELIVERED,
    });
  });

  it("finalize runs once (qa-audit R2 W2): a second call sends nothing", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("placeholder down"));
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
    await ctl.sendPlaceholder("⏳");
    await ctl.finalize("uno");
    const calls = bot.api.sendMessage.mock.calls.length;
    await ctl.finalize("dos");
    expect(bot.api.sendMessage.mock.calls.length).toBe(calls);
  });
});

describe("TelegramStreamController onShow", () => {
  it("fires synchronously on placeholder, reset and the one finalize — never after finalize", () => {
    const { bot } = fakeBot();
    const onShow = vi.fn();
    const ctl = new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
      onShow,
    );
    void ctl.sendPlaceholder("⏳");
    expect(onShow).toHaveBeenCalledTimes(1);
    ctl.reset("⏳");
    expect(onShow).toHaveBeenCalledTimes(2);
    void ctl.finalize("listo");
    expect(onShow).toHaveBeenCalledTimes(3);
    void ctl.finalize("otra vez");
    ctl.reset("⏳");
    expect(onShow).toHaveBeenCalledTimes(3);
  });
});

// The last-resort send cuts the reply to Telegram's limit after the reply
// check: a kept placeholder still ends with the full line, once, inside the
// same limit; a text without the placeholder is cut exactly as before.
describe("TelegramStreamController.finalize() last resort: the password-withheld line", () => {
  const P = PASSWORD_WITHHELD_PLACEHOLDER;
  const L = PASSWORD_WITHHELD_LINE;
  async function lastResort(fullText: string): Promise<string> {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctl = new TelegramStreamController(
        bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
        "12345",
      );
      await ctl.sendPlaceholder("⏳");
      await ctl.finalize(fullText);
    } finally {
      errSpy.mockRestore();
    }
    return String(bot.api.sendMessage.mock.calls.at(-1)![1]);
  }

  it("a long reply with a kept placeholder ends with the full line once, within 4000 characters", async () => {
    const sent = await lastResort(`Clave: ${P}\n${"z".repeat(5000)}\n\n${L}`);
    expect(sent.length).toBeLessThanOrEqual(4000);
    expect(sent.startsWith(`Clave: ${P}\n`)).toBe(true);
    expect(sent.endsWith(`\n\n${L}`)).toBe(true);
    expect(sent.split(L)).toHaveLength(2);
  });

  it("a placeholder past the cut leaves no line", async () => {
    const sent = await lastResort(`${"z".repeat(5000)} ${P}\n\n${L}`);
    expect(sent).toBe("z".repeat(4000 - L.length - 2));
  });

  it("a reply within the limit that ends with the line is sent unchanged", async () => {
    const text = `Clave: ${P}\n\n${L}`;
    expect(await lastResort(text)).toBe(text);
  });

  it("a reply without the placeholder is cut at 4000 as before", async () => {
    expect(await lastResort("z".repeat(5000))).toBe("z".repeat(4000));
  });
});

describe("TelegramStreamController: one outbound send counted per finalized reply", () => {
  beforeEach(() => {
    recordOutboundSend.mockReset();
    logWarn.mockReset();
  });

  const threeChunks = Array.from(
    { length: 150 },
    (_, i) => `Línea ${i}: ` + "palabra ".repeat(8),
  ).join("\n");

  function controller(bot: ReturnType<typeof fakeBot>["bot"]) {
    return new TelegramStreamController(
      bot as unknown as ConstructorParameters<typeof TelegramStreamController>[0],
      "12345",
    );
  }

  /** Placeholder, then finalize, with the failing paths' log lines silenced. */
  async function reply(
    bot: ReturnType<typeof fakeBot>["bot"],
    text: string,
  ): Promise<void> {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctl = controller(bot);
      await ctl.sendPlaceholder("⏳");
      await expect(ctl.finalize(text)).resolves.toBeUndefined();
    } finally {
      errSpy.mockRestore();
    }
  }

  /** The same for a reply not delivered in full: finalize() must reject with the
   *  fixed text and no cause. Returns the controller and the rejection. */
  async function undelivered(
    bot: ReturnType<typeof fakeBot>["bot"],
    text: string,
  ): Promise<{ ctl: TelegramStreamController; error: unknown }> {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const ctl = controller(bot);
      await ctl.sendPlaceholder("⏳");
      const error: unknown = await ctl.finalize(text).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(NOT_DELIVERED);
      expect((error as Error).cause).toBeUndefined();
      return { ctl, error };
    } finally {
      errSpy.mockRestore();
    }
  }

  function expectCountedOnce(outcome: "sent" | "failed"): void {
    expect(recordOutboundSend).toHaveBeenCalledTimes(1);
    expect(recordOutboundSend).toHaveBeenCalledWith("telegram", outcome);
  }

  it("a short reply over the placeholder: sent", async () => {
    const { bot } = fakeBot();
    await reply(bot, "Publicado.");
    expectCountedOnce("sent");
  });

  it("a reply of three chunks: sent once, not once per chunk", async () => {
    const { bot, edits } = fakeBot();
    await reply(bot, threeChunks);
    expect(edits).toHaveLength(1);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(3); // placeholder + 2 chunks
    expectCountedOnce("sent");
  });

  it("no placeholder, the fresh send works: sent", async () => {
    const { bot, edits } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("placeholder down"));
    await reply(bot, "Publicado.");
    expect(edits).toHaveLength(0);
    expectCountedOnce("sent");
  });

  it("no placeholder, a fresh reply of three chunks: sent once, not once per chunk", async () => {
    const { bot, edits } = fakeBot();
    bot.api.sendMessage.mockRejectedValueOnce(new Error("placeholder down"));
    await reply(bot, threeChunks);
    expect(edits).toHaveLength(0);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(4); // placeholder + 3 chunks
    expectCountedOnce("sent");
  });

  it("no placeholder and every send rejects: rejects, failed", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage.mockRejectedValue(new Error("network down"));
    await undelivered(bot, "Publicado.");
    expectCountedOnce("failed");
  });

  it("no placeholder, the second of three chunks rejects both ways: rejects, failed, the first chunk sent once", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage
      .mockRejectedValueOnce(new Error("placeholder down"))
      .mockResolvedValueOnce({ message_id: 778 }) // first chunk
      .mockRejectedValueOnce(new Error("400 can't parse entities"))
      .mockRejectedValueOnce(new Error("429 Too Many Requests"));
    await undelivered(bot, threeChunks);
    // placeholder + first chunk + second chunk both ways; the third never goes out
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(4);
    const sent = bot.api.sendMessage.mock.calls.map((c) => String(c[1]));
    expect(sent.filter((t) => t.includes("Línea 0:"))).toHaveLength(1);
    expectCountedOnce("failed");
  });

  it("the final edit rejects twice, the last-resort send works: sent", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    await reply(bot, "Publicado.");
    expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2); // placeholder + last resort
    expectCountedOnce("sent");
  });

  it("the final edit and the last-resort send reject: rejects, failed", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(new Error("network down"));
    await undelivered(bot, "Publicado.");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
    expectCountedOnce("failed");
  });

  it("the rejection carries no part of the underlying error", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("MARKER edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(new Error("MARKER network down"));
    const { error } = await undelivered(bot, "Publicado.");
    expect(String(error)).not.toContain("MARKER");
    expect((error as Error).cause).toBeUndefined();
  });

  it("a failed last-resort send is logged once with its reason", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(new Error("network down"));
    await undelivered(bot, "Publicado.");
    expect(logWarn).toHaveBeenCalledTimes(1);
    const args: unknown[] = logWarn.mock.calls[0];
    expect(args).toHaveLength(1);
    expect(args[0]).toBeTypeOf("string");
    expect(args[0]).toContain("Last-resort send failed");
    expect(args[0]).toContain("network down");
  });

  it("the logged reason is cleaned of a request address's credential", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(
        new Error(
          "request to https://api.telegram.org/bot111:MADEUP/sendMessage failed",
        ),
      );
    await undelivered(bot, "Publicado.");
    expect(logWarn).toHaveBeenCalledTimes(1);
    const line = String(logWarn.mock.calls[0][0]);
    expect(line).toContain("bot[REDACTED]/sendMessage");
    expect(line).not.toContain("111:MADEUP");
  });

  it("a last-resort send that rejects with no error object is logged and rejects the same way", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(undefined);
    await undelivered(bot, "Publicado.");
    expect(logWarn).toHaveBeenCalledTimes(1);
    expect(String(logWarn.mock.calls[0][0])).toContain(
      "Last-resort send failed: undefined",
    );
  });

  it("a last-resort send that works logs nothing", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    await reply(bot, "Publicado.");
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2); // placeholder + last resort
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("a reply delivered by the edit logs nothing", async () => {
    const { bot } = fakeBot();
    await reply(bot, "Publicado.");
    expect(logWarn).not.toHaveBeenCalled();
  });

  it("a caller's catch handler runs once when the reply was not delivered in full", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(new Error("network down"));
    const ctl = controller(bot);
    await ctl.sendPlaceholder("⏳");
    const handler = vi.fn();
    await ctl.finalize("Publicado.").catch(handler);
    expect(handler).toHaveBeenCalledTimes(1);
    const error: unknown = handler.mock.calls[0][0];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(NOT_DELIVERED);
  });

  it("after a rejected finalize() a second one resolves, sends nothing and counts nothing", async () => {
    const { bot } = fakeBot();
    bot.api.sendMessage.mockRejectedValue(new Error("network down"));
    const { ctl } = await undelivered(bot, "uno");
    const calls = bot.api.sendMessage.mock.calls.length;
    await expect(ctl.finalize("dos")).resolves.toBeUndefined();
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(calls);
    expect(bot.api.editMessageText).not.toHaveBeenCalled();
    expectCountedOnce("failed");
  });

  it("over a placeholder, after a rejected finalize() a second one resolves, sends nothing and counts nothing", async () => {
    const { bot } = fakeBot();
    bot.api.editMessageText.mockRejectedValue(new Error("edit refused"));
    bot.api.sendMessage
      .mockResolvedValueOnce({ message_id: 777 })
      .mockRejectedValue(new Error("network down"));
    const { ctl } = await undelivered(bot, "uno");
    expect(bot.api.editMessageText).toHaveBeenCalledTimes(2); // HTML + plain
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2); // placeholder + last resort
    await expect(ctl.finalize("dos")).resolves.toBeUndefined();
    expect(bot.api.editMessageText).toHaveBeenCalledTimes(2);
    expect(bot.api.sendMessage).toHaveBeenCalledTimes(2);
    expectCountedOnce("failed");
  });

  it("the formatted edit rejects, the plain edit works: sent", async () => {
    const { bot, edits } = fakeBot();
    bot.api.editMessageText.mockRejectedValueOnce(
      new Error("400 can't parse entities"),
    );
    await reply(bot, "Publicado.");
    expect(edits).toHaveLength(1);
    expectCountedOnce("sent");
  });

  it.each([
    { lastResort: "works", outcome: "sent" },
    { lastResort: "rejects", outcome: "failed" },
  ] as const)(
    "the last chunk rejects both ways and the last-resort send $lastResort: $outcome",
    async ({ lastResort, outcome }) => {
      const { bot } = fakeBot();
      bot.api.sendMessage
        .mockResolvedValueOnce({ message_id: 777 }) // placeholder
        .mockResolvedValueOnce({ message_id: 778 }) // second chunk
        .mockRejectedValueOnce(new Error("400 can't parse entities"))
        .mockRejectedValueOnce(new Error("429 Too Many Requests"));
      if (lastResort === "rejects")
        bot.api.sendMessage.mockRejectedValueOnce(new Error("network down"));
      if (outcome === "failed") await undelivered(bot, threeChunks);
      else await reply(bot, threeChunks);
      expect(bot.api.sendMessage).toHaveBeenCalledTimes(5);
      expectCountedOnce(outcome);
    },
  );

  it("a second finalize() adds nothing to the first one's count", async () => {
    const { bot } = fakeBot();
    const ctl = controller(bot);
    await ctl.sendPlaceholder("⏳");
    await ctl.finalize("uno");
    await ctl.finalize("dos");
    expectCountedOnce("sent");
  });

  it("placeholder, progressive edits and reset() without finalize(): nothing counted", async () => {
    const { bot, edits } = fakeBot();
    const ctl = controller(bot);
    await ctl.sendPlaceholder("⏳");
    ctl.appendChunk("uno ");
    ctl.appendChunk("dos ");
    ctl.appendChunk("tres");
    ctl.reset("⏳");
    await Promise.resolve();
    expect(edits.at(-1)).toBe("⏳");
    expect(recordOutboundSend).not.toHaveBeenCalled();
  });
});
