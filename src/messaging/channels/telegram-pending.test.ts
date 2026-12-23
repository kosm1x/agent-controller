/**
 * Tests for the check that runs before every handler of the chat adapter: an
 * owner update is handed on once, a message older than ten minutes gets one
 * fixed line instead, and other chats pass through.
 * The bot library and the memory of handled updates are replaced: nothing here
 * opens a connection, sends, or touches a store.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The adapter reads the owner chat at import. Forced, so no real value is used.
const OWNER = vi.hoisted(() => {
  process.env.TELEGRAM_OWNER_CHAT_ID = "4242";
  return "4242";
});
/** What happened, in order: the helper asked, the update handed on. */
const events = vi.hoisted(() => [] as string[]);
const seen = vi.hoisted(() => new Set<number>());
vi.mock("./handled-updates.js", () => ({
  createHandledUpdates: () => ({
    firstSight: (id: number): boolean => {
      events.push(`asked ${id}`);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    },
  }),
}));
vi.mock("grammy", () => ({ Bot: vi.fn() }));
vi.mock("../../inference/transcription.js", () => ({
  isTranscriptionConfigured: () => false,
  transcribeBuffer: vi.fn(async () => null),
}));
vi.mock("../../observability/prometheus.js", () => ({
  recordTelegramInboundLag: vi.fn(),
  recordTelegramPollSuccess: vi.fn(),
  recordTelegramPollFailure: vi.fn(),
  startTelegramPollClock: vi.fn(),
}));
const logLines = vi.hoisted(() => [] as string[]);
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      for (const level of ["info", "warn"] as const) {
        vi.spyOn(child, level).mockImplementation((...args: unknown[]) => {
          logLines.push(`${level}: ${JSON.stringify(args)}`);
        });
      }
      return child;
    },
  };
});

import { TelegramAdapter } from "./telegram.js";

const LATE_LINE =
  "Uno o más mensajes tuyos me llegaron con más de diez minutos de retraso porque el servicio no estaba disponible, y no los atendí. Reenvía lo que todavía necesites, por favor.";
const TEXT = "palabras privadas";
const TEN_MINUTES = 600_000;

type Next = () => Promise<void>;
type Admit = (ctx: unknown, next: Next) => Promise<void>;

function wire() {
  const adapter = new TelegramAdapter();
  const send = vi.spyOn(adapter, "send").mockResolvedValue("99");
  const next = vi.fn(async () => {
    events.push("handed on");
  });
  const admit: Admit = (ctx, nextFn) =>
    (adapter as unknown as { admit: Admit }).admit(ctx, nextFn);
  /** Delivers one text message of the given age. */
  const deliver = (id: number, ageS: number, chat = OWNER, nextFn: Next = next) =>
    admit(
      {
        chat: { id: Number(chat) },
        update: { update_id: id },
        message: {
          date: Date.now() / 1000 - ageS,
          message_id: 7,
          text: TEXT,
        },
      },
      nextFn,
    );
  return { send, next, admit, deliver };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-05T12:00:00.000Z"));
  events.length = 0;
  logLines.length = 0;
  seen.clear();
});

afterEach(() => {
  vi.useRealTimers();
  // No log line of any case holds message text.
  expect(logLines.join("\n")).not.toContain(TEXT);
});

describe("TelegramAdapter check before the handlers", () => {
  it("1: a fresh owner message is handed on once and nothing is sent", async () => {
    const { send, next, deliver } = wire();
    await deliver(1, 5);
    expect(next).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(logLines).toEqual([]);
  });

  it("2: the same update again is not handed on and nothing is sent", async () => {
    const { send, next, deliver } = wire();
    await deliver(1, 5);
    await deliver(1, 5);
    expect(next).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(logLines).toEqual([
      'info: ["[telegram] Update 1 is already taken on: skipped"]',
    ]);
  });

  it("3: a message 601 seconds old gets the fixed line and is not handed on", async () => {
    const { send, next, deliver } = wire();
    await deliver(1, 601);
    expect(next).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual([
      [{ channel: "telegram", to: OWNER, text: LATE_LINE }],
    ]);
    expect(logLines).toEqual([
      'warn: ["[telegram] Late message not acted on: msgId=7 age_s=601"]',
    ]);
  });

  it("4: a message exactly 600 seconds old is handed on", async () => {
    const { send, next, deliver } = wire();
    await deliver(1, 600);
    expect(next).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("5: old messages get one line per ten minutes", async () => {
    const { send, next, deliver } = wire();
    await deliver(1, 700);
    await vi.advanceTimersByTimeAsync(TEN_MINUTES - 1);
    await deliver(2, 700);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await deliver(3, 700);
    expect(send).toHaveBeenCalledTimes(2);
    expect(next).not.toHaveBeenCalled();
  });

  it("6: an old message delivered again gets nothing, also ten minutes later", async () => {
    const { send, next, deliver } = wire();
    await deliver(1, 700);
    await vi.advanceTimersByTimeAsync(2 * TEN_MINUTES);
    await deliver(1, 1_900);
    expect(send).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });

  it("7: another chat passes through, fresh and old, without the helper or a line", async () => {
    const { send, next, admit, deliver } = wire();
    await deliver(1, 5, "777");
    await deliver(2, 700, "777");
    await deliver(2, 700, "777");
    await admit({ chat: undefined, update: { update_id: 3 } }, next);
    expect(events).toEqual(Array(4).fill("handed on"));
    expect(send).not.toHaveBeenCalled();
  });

  it("8: an owner update without a message is handed on once, not twice", async () => {
    const { send, next, admit } = wire();
    const ctx = { chat: { id: Number(OWNER) }, update: { update_id: 1 } };
    await admit(ctx, next);
    expect(next).toHaveBeenCalledTimes(1);
    await admit(ctx, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("9: a fixed line that cannot be sent throws nothing and hands nothing on", async () => {
    const { send, next, deliver } = wire();
    send.mockRejectedValue(new Error("network away"));
    await expect(deliver(1, 700)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
  });

  it("10: the id is remembered before the update is handed on, and a failing handler keeps it", async () => {
    const { next, deliver } = wire();
    const failing = async (): Promise<void> => {
      events.push("handler fails");
      throw new Error("handler broke");
    };
    await expect(deliver(1, 5, OWNER, failing)).rejects.toThrow("handler broke");
    expect(events).toEqual(["asked 1", "handler fails"]);
    await deliver(1, 5);
    expect(next).not.toHaveBeenCalled();
  });
});
