/**
 * A message of a kind the chat adapter cannot read, and an edited message, get
 * one fixed line to the owner and go nowhere else. The bot library is the real
 * one, so its own filters decide which handler takes an update; every request
 * it would make is answered here, and nothing opens a connection or a store.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The adapter reads both values at import. Forced, so no real value is used.
const OWNER = vi.hoisted(() => {
  process.env.TELEGRAM_OWNER_CHAT_ID = "4242";
  process.env.TELEGRAM_BOT_TOKEN = "made-up";
  return 4242;
});
vi.mock("./handled-updates.js", () => ({
  createHandledUpdates: () => {
    const seen = new Set<number>();
    return { firstSight: (id: number) => !seen.has(id) && !!seen.add(id) };
  },
}));
vi.mock("../../inference/transcription.js", () => ({
  isTranscriptionConfigured: () => true,
  transcribeBuffer: async () => ({ text: "zz-spoken", confidence: 1 }),
}));
vi.mock("fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs/promises")>()),
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
}));
vi.mock("../../observability/prometheus.js", () => ({
  recordTelegramInboundLag: vi.fn(),
  recordTelegramPollSuccess: vi.fn(),
  recordTelegramPollFailure: vi.fn(),
  startTelegramPollClock: vi.fn(),
}));
const logLines = vi.hoisted(() => ({ info: [] as string[], warn: [] as string[] }));
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      for (const level of ["info", "warn"] as const) {
        vi.spyOn(child, level).mockImplementation((...args: unknown[]) => {
          logLines[level].push(JSON.stringify(args));
        });
      }
      return child;
    },
  };
});

import { Bot } from "grammy";
import type { IncomingMessage } from "../types.js";
import { TelegramAdapter } from "./telegram.js";

const UNREAD =
  "Hay algo que mandaste y no leí: no puedo abrir cosas como videos, stickers, ubicaciones, contactos o encuestas. Escríbemelo o mándame una foto o una nota de voz, por favor.";
const EDIT =
  "No leí tu edición: no puedo ver los cambios en mensajes ya enviados. Manda la corrección en un mensaje nuevo, por favor.";
const LATE =
  "Uno o más mensajes tuyos me llegaron con más de diez minutos de retraso porque el servicio no estaba disponible, y no los atendí. Reenvía lo que todavía necesites, por favor.";
const PRIVATE = "palabras privadas";
const QUIET_MS = 120_000;
const BOT_ID = 77;

const VIDEO = { video: { file_id: "f" }, caption: PRIVATE };
const PLACE = { latitude: 1, longitude: 2 };
type Fields = Record<string, unknown>;

/** Lets a line that nobody waits for come to its end, unless it is held open. */
const settle = () => new Promise<void>((done) => setImmediate(done));

function wire() {
  const adapter = new TelegramAdapter();
  const inner = adapter as unknown as {
    bot: Bot;
    setupHandlers(): void;
    admit: Parameters<Bot["use"]>[0] & ((...args: unknown[]) => Promise<void>);
  };
  const bot = new Bot("made-up", {
    botInfo: { id: BOT_ID, is_bot: true, first_name: "zz", username: "zz_bot" } as never,
  });
  const sent: string[] = [];
  const service = {
    down: false,
    takesMs: 0,
    /** What every request waits for before it is answered. */
    wait: null as null | (() => Promise<void>),
  };
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "getFile") {
      return { ok: true, result: { file_path: "p" } } as never;
    }
    const { chat_id, text } = payload as { chat_id: unknown; text: string };
    // Recorded, not asserted: the adapter would swallow a failure thrown here.
    const toOwner = method === "sendMessage" && String(chat_id) === String(OWNER);
    sent.push(toOwner ? text : `${method} to ${String(chat_id)}`);
    vi.advanceTimersByTime(service.takesMs);
    if (service.wait) await service.wait();
    if (service.down) throw new Error("send down");
    return { ok: true, result: { message_id: 99 } } as never;
  });
  inner.bot = bot;
  // As start() does it, without its requests.
  bot.use((ctx, next) => inner.admit(ctx, next));
  inner.setupHandlers();
  const received: IncomingMessage[] = [];
  adapter.onMessage((m) => received.push(m));

  let updateId = 0;
  const nowS = () => Math.floor(Date.now() / 1000);
  const update = async (fields: Fields) => {
    await bot.handleUpdate({ update_id: ++updateId, ...fields } as never);
    await settle();
  };
  const base = (chat: number, ageS: number) => ({
    message_id: 7,
    date: nowS() - ageS,
    chat: { id: chat, type: "private", first_name: "zz" },
    from: { id: chat, is_bot: false, first_name: "zz" },
  });
  const message = (fields: Fields, { chat = OWNER, ageS = 0 } = {}) =>
    update({ message: { ...base(chat, ageS), ...fields } });
  /** `ageS` is the age of the original, `editAgeS` that of the edit. */
  const edit = (fields: Fields, { chat = OWNER, ageS = 5, editAgeS = 0 } = {}) =>
    update({
      edited_message: { ...base(chat, ageS), edit_date: nowS() - editAgeS, ...fields },
    });
  /** Holds every request open until the returned function is called. */
  const holdSends = () => {
    let open = () => {};
    const held = new Promise<void>((done) => (open = done));
    service.wait = () => held;
    return async () => {
      open();
      await settle();
    };
  };
  return { adapter, base, edit, holdSends, message, received, sent, service, update };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-05T12:00:00.000Z"));
  logLines.info.length = 0;
  logLines.warn.length = 0;
  for (const m of ["log", "warn", "error"] as const) {
    vi.spyOn(console, m).mockImplementation(() => {});
  }
  vi.stubGlobal("fetch", vi.fn(async () => new Response("zz-file")));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.warn).mockRestore();
  vi.mocked(console.error).mockRestore();
  // No log line of any case holds message text.
  expect(JSON.stringify(logLines)).not.toContain(PRIVATE);
});

describe("a kind the adapter cannot read", () => {
  const KINDS: Array<[string, Fields]> = [
    ["video", VIDEO],
    ["round video", { video_note: { file_id: "f" } }],
    ["sticker", { sticker: { file_id: "f" } }],
    ["location", { location: PLACE }],
    ["venue", { venue: { location: PLACE, title: "zz" }, location: PLACE }],
    ["contact", { contact: { phone_number: "0", first_name: "zz" } }],
    ["poll", { poll: { id: "1", question: "zz" } }],
    ["dice", { dice: { emoji: "zz", value: 1 } }],
    ["game", { game: { title: "zz" } }],
    ["story", { story: { id: 1 } }],
    ["paid media", { paid_media: { star_count: 1 } }],
    ["checklist", { checklist: { title: "zz" } }],
    ["rich message", { rich_message: {} }],
    ["invoice", { invoice: { title: "zz" } }],
    ["giveaway", { giveaway: { winner_count: 1 } }],
    ["giveaway winners", { giveaway_winners: { winner_count: 1 } }],
  ];

  it.each(KINDS)("%s: one line, nothing handed on", async (_name, fields) => {
    const w = wire();
    await w.message(fields);
    expect(w.sent).toEqual([UNREAD]);
    expect(w.received).toEqual([]);
  });

  it.each(KINDS)("%s from another chat: nothing", async (_name, fields) => {
    const w = wire();
    await w.message(fields, { chat: 777 });
    expect(w.sent).toEqual([]);
    expect(w.received).toEqual([]);
  });

  it("an album of four videos gets one line", async () => {
    const w = wire();
    for (let i = 0; i < 4; i++) await w.message({ ...VIDEO, media_group_id: "g" });
    expect(w.sent).toEqual([UNREAD]);
    expect(w.received).toEqual([]);
  });

  it("a line comes again two minutes after the last one sent, whatever came between", async () => {
    const w = wire();
    await w.message(VIDEO);
    vi.advanceTimersByTime(QUIET_MS - 1);
    await w.message({ sticker: { file_id: "f" } });
    expect(w.sent).toEqual([UNREAD]);
    vi.advanceTimersByTime(1);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD, UNREAD]);
  });

  it("a steady stream is answered again and again, never twice inside two minutes", async () => {
    const w = wire();
    const toldAtS: number[] = [];
    for (let i = 0; i < 20; i++) {
      const before = w.sent.length;
      await w.message(VIDEO);
      if (w.sent.length > before) toldAtS.push(i * 90);
      vi.advanceTimersByTime(90_000);
    }
    // Items come every 90 s, so the first one past two minutes is at 180 s.
    expect(toldAtS).toEqual([0, 180, 360, 540, 720, 900, 1080, 1260, 1440, 1620]);
    expect(w.sent).toEqual(toldAtS.map(() => UNREAD));
  });

  it("the two minutes start when the line is out, not when the item came", async () => {
    const w = wire();
    w.service.takesMs = 60_000;
    await w.message(VIDEO);
    w.service.takesMs = 0;
    vi.advanceTimersByTime(QUIET_MS - 1);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD]);
  });

  it("an old one that waited gets the late line only", async () => {
    const w = wire();
    await w.message(VIDEO, { ageS: 601 });
    expect(w.sent).toEqual([LATE]);
  });

  it("a waiting message is judged by its own date, also when it holds an edit date", async () => {
    const w = wire();
    const edit_date = Math.floor(Date.now() / 1000);
    await w.message({ text: PRIVATE, edit_date }, { ageS: 601 });
    expect(w.sent).toEqual([LATE]);
    expect(w.received).toEqual([]);
  });

  it("a line that cannot be sent leaves one warning and no error", async () => {
    const w = wire();
    w.service.down = true;
    await expect(w.message(VIDEO)).resolves.toBeUndefined();
    // send() tries HTML, then plain text: the same line both times.
    expect(w.sent).toEqual([UNREAD, UNREAD]);
    expect(logLines.warn).toEqual([
      '["[telegram] Could not tell the sender that a message was not processed"]',
    ]);
  });

  it("a line that failed does not silence the next item", async () => {
    const w = wire();
    w.service.down = true;
    await w.message(VIDEO);
    w.service.down = false;
    w.sent.length = 0;
    vi.advanceTimersByTime(1_000);
    await w.message(VIDEO);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD]);
  });

  it("a line that failed leaves the two minutes of the last sent line over", async () => {
    const w = wire();
    await w.message(VIDEO);
    vi.advanceTimersByTime(QUIET_MS);
    w.service.down = true;
    await w.message(VIDEO);
    w.service.down = false;
    w.sent.length = 0;
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD]);
  });

  it("ten items whose line times out do not age the text behind them", async () => {
    const now = Date.now();
    vi.useRealTimers(); // Time that is already faked cannot be faked further.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now });
    const w = wire();
    w.service.down = true;
    // The adapter's own limit for one request.
    w.service.wait = () => new Promise((done) => setTimeout(done, 45_000));
    const date = Math.floor(now / 1000);
    let handled = false;
    // One batch, each update after the one before, as the library does it.
    const batch = (async () => {
      for (let i = 0; i < 10; i++) await w.message({ ...VIDEO, date });
      await w.message({ text: "zz", date });
      // The line is still on its way: nothing waited for it.
      expect(Date.now()).toBe(now);
    })().finally(() => (handled = true));
    batch.catch(() => {});
    for (let i = 0; i < 50; i++) await settle();
    while (!handled) await vi.advanceTimersByTimeAsync(1_000);
    expect(w.received).toHaveLength(1);
    await batch;
    await vi.advanceTimersByTimeAsync(90_000);
    await settle();
    // One attempt for all ten: HTML, then plain text.
    expect(w.sent).toEqual([UNREAD, UNREAD]);
    expect(logLines.warn).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("items that come while the line is on its way get no second one", async () => {
    const w = wire();
    const release = w.holdSends();
    for (let i = 0; i < 4; i++) await w.message({ ...VIDEO, media_group_id: "g" });
    vi.advanceTimersByTime(QUIET_MS * 2);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD]);
    // The other sort does not wait for it.
    await w.edit({ text: PRIVATE });
    await w.edit({ text: PRIVATE });
    expect(w.sent).toEqual([UNREAD, EDIT]);
    await release();
    // Out late: the two minutes start now.
    vi.advanceTimersByTime(QUIET_MS - 1);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD, EDIT]);
    vi.advanceTimersByTime(1);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD, EDIT, UNREAD]);
  });

  it("a line that fails late lets the next item try again", async () => {
    const w = wire();
    const release = w.holdSends();
    w.service.down = true;
    await w.message(VIDEO);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD]);
    await release();
    expect(w.sent).toEqual([UNREAD, UNREAD]);
    w.service.down = false;
    await w.message(VIDEO);
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD, UNREAD, UNREAD]);
  });

  it("a line still on its way when the adapter stops ends in one warning", async () => {
    const w = wire();
    const release = w.holdSends();
    w.service.down = true;
    await w.message(VIDEO);
    await w.adapter.stop();
    await release();
    expect(w.sent).toEqual([UNREAD]);
    expect(logLines.warn).toHaveLength(1);
  });
});

describe("an edited message", () => {
  const EDITS: Array<[string, Fields]> = [
    ["text", { text: PRIVATE }],
    ["one-word answer", { text: "sí" }],
    ["command", { text: "/ping", entities: [{ type: "bot_command", offset: 0, length: 5 }] }],
    ["caption", { photo: [{ file_id: "f" }], caption: PRIVATE }],
    ["replaced photo", { photo: [{ file_id: "f" }] }],
  ];

  it.each(EDITS)("%s: the edit line, nothing handed on", async (_name, fields) => {
    const w = wire();
    await w.edit(fields);
    expect(w.sent).toEqual([EDIT]);
    expect(w.received).toEqual([]);
  });

  it.each(EDITS)("%s from another chat: nothing", async (_name, fields) => {
    const w = wire();
    await w.edit(fields, { chat: 777 });
    expect(w.sent).toEqual([]);
    expect(w.received).toEqual([]);
  });

  it("several quick edits get one line", async () => {
    const w = wire();
    for (let i = 0; i < 5; i++) await w.edit({ text: PRIVATE });
    expect(w.sent).toEqual([EDIT]);
  });

  it("a later edit inside two minutes gets no line, the next one after them does", async () => {
    const w = wire();
    await w.edit({ text: PRIVATE });
    vi.advanceTimersByTime(110_000);
    await w.edit({ text: PRIVATE, message_id: 8 });
    expect(w.sent).toEqual([EDIT]);
    vi.advanceTimersByTime(15_000);
    await w.edit({ text: PRIVATE, message_id: 9 });
    expect(w.sent).toEqual([EDIT, EDIT]);
  });

  it("each sort keeps its own two minutes", async () => {
    const w = wire();
    await w.message(VIDEO);
    vi.advanceTimersByTime(60_000);
    await w.edit({ text: PRIVATE });
    vi.advanceTimersByTime(60_000);
    await w.edit({ text: PRIVATE });
    await w.message(VIDEO);
    expect(w.sent).toEqual([UNREAD, EDIT, UNREAD]);
  });

  it("an unread message just before does not hide the edit line", async () => {
    const w = wire();
    await w.message(VIDEO);
    await w.edit({ text: PRIVATE });
    expect(w.sent).toEqual([UNREAD, EDIT]);
  });

  it("a fresh edit of an old message gets the edit line", async () => {
    const w = wire();
    await w.edit({ text: PRIVATE }, { ageS: 86_400, editAgeS: 1 });
    expect(w.sent).toEqual([EDIT]);
  });

  it("an edit that waited over ten minutes shares the late line", async () => {
    const w = wire();
    await w.message({ text: PRIVATE }, { ageS: 700 });
    await w.edit({ text: PRIVATE }, { ageS: 700, editAgeS: 601 });
    expect(w.sent).toEqual([LATE]);
    expect(w.received).toEqual([]);
  });

  it("an edit alone that waited over ten minutes gets the late line", async () => {
    const w = wire();
    await w.edit({ text: PRIVATE }, { ageS: 700, editAgeS: 601 });
    expect(w.sent).toEqual([LATE]);
  });

  it("a live location gets one line in all, however long it runs", async () => {
    const w = wire();
    await w.message({ location: { ...PLACE, live_period: 3600 } });
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(QUIET_MS * 2);
      await w.edit({ location: PLACE }, { ageS: 240 * (i + 1) });
    }
    await w.edit({ location: PLACE }, { ageS: 5_000, editAgeS: 700 });
    expect(w.sent).toEqual([UNREAD]);
    expect(w.received).toEqual([]);
  });
});

describe("no line", () => {
  it.each<[string, Fields]>([
    ["pinned message", { pinned_message: { message_id: 3, date: 1, ...VIDEO } }],
    ["title change", { new_chat_title: "zz" }],
    ["members joining", { new_chat_members: [{ id: 5, is_bot: false }] }],
    ["member leaving", { left_chat_member: { id: 5, is_bot: false } }],
    ["timer change", { message_auto_delete_timer_changed: {} }],
    ["finished giveaway", { giveaway_completed: { winner_count: 1 } }],
  ])("service message: %s", async (_name, fields) => {
    const w = wire();
    await w.message(fields);
    expect(w.sent).toEqual([]);
    expect(w.received).toEqual([]);
  });

  it("the bot's own messages", async () => {
    const w = wire();
    const from = { id: BOT_ID, is_bot: true, first_name: "zz" };
    await w.message({ ...VIDEO, from });
    await w.edit({ text: PRIVATE, from });
    expect(w.sent).toEqual([]);
  });

  it("an update that is no message", async () => {
    const w = wire();
    const { chat, from, ...rest } = w.base(OWNER, 0);
    await w.update({
      callback_query: { id: "1", from, data: "zz", message: { ...rest, chat, ...VIDEO } },
    });
    await w.update({ message_reaction: { ...rest, chat, user: from, new_reaction: [] } });
    await w.update({ poll_answer: { poll_id: "1", user: from, option_ids: [0] } });
    await w.update({ poll: { id: "1", question: "zz" } });
    await w.update({ my_chat_member: { ...rest, chat, from, new_chat_member: {} } });
    expect(w.sent).toEqual([]);
    expect(w.received).toEqual([]);
  });

  it("a command gets its own answer only", async () => {
    const w = wire();
    await w.message({
      text: "/ping",
      entities: [{ type: "bot_command", offset: 0, length: 5 }],
    });
    expect(w.sent).toEqual(["Mission Control online."]);
  });

  it.each<[string, Fields]>([
    ["text", { text: "zz" }],
    ["photo", { photo: [{ file_id: "f" }] }],
    ["document", { document: { file_id: "f", file_name: "zz.txt" } }],
    ["voice", { voice: { file_id: "f", duration: 1 } }],
    ["audio", { audio: { file_id: "f", duration: 1 } }],
    // The chat service sets `document` on every animation, `photo` on a live photo.
    ["animation", { animation: { file_id: "f" }, document: { file_id: "f" } }],
    ["live photo", { live_photo: {}, photo: [{ file_id: "f" }] }],
  ])("handled kind: %s is handed on", async (_name, fields) => {
    const w = wire();
    await w.message(fields);
    expect(w.received).toHaveLength(1);
    expect(w.sent).toEqual([]);
  });
});
