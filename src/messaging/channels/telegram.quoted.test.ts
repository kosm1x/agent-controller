/**
 * The message an incoming one answers: each handler of the chat adapter hands
 * its text or caption on in a field of its own. The bot, the file download,
 * the disk and the transcription are stand-ins (as in telegram.test.ts).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncomingMessage } from "../types.js";

// telegram.ts reads the owner chat id at import.
const OWNER = vi.hoisted(() => {
  process.env.TELEGRAM_OWNER_CHAT_ID ??= "4242";
  return process.env.TELEGRAM_OWNER_CHAT_ID;
});
vi.mock("../../inference/transcription.js", () => ({
  isTranscriptionConfigured: () => true,
  transcribeBuffer: vi.fn(async () => ({ text: "zz-spoken", confidence: 1 })),
}));
vi.mock("fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("fs/promises")>()),
  mkdir: vi.fn(async () => undefined),
  writeFile: vi.fn(async () => undefined),
}));
vi.mock("grammy", () => ({ Bot: vi.fn() }));
vi.mock("../../observability/prometheus.js", () => ({
  recordTelegramInboundLag: vi.fn(),
  recordTelegramPollSuccess: vi.fn(),
  recordTelegramPollFailure: vi.fn(),
  startTelegramPollClock: vi.fn(),
}));

import { TelegramAdapter } from "./telegram.js";

const BOT_ID = 77;
const KINDS: Array<[string, Record<string, unknown>]> = [
  ["message:text", { text: "zz-own-text" }],
  [
    "message:document",
    { caption: "zz-own-caption", document: { file_id: "f", file_name: "zz.txt", mime_type: "text/plain" } },
  ],
  ["message:photo", { caption: "zz-own-caption", photo: [{ file_id: "f", width: 1, height: 1 }] }],
  ["message:voice", { voice: { file_id: "f", duration: 3 } }],
];

/** What the router's handler gets for one message of the given kind. */
async function receive(kind: string, fields: Record<string, unknown>, answered?: unknown) {
  const handlers = new Map<string, (ctx: unknown) => unknown>();
  const adapter = new TelegramAdapter();
  (adapter as unknown as { bot: unknown }).bot = {
    command: vi.fn(),
    catch: vi.fn(),
    on: vi.fn((ev: string | string[], fn: (ctx: unknown) => unknown) => {
      for (const e of [ev].flat()) handlers.set(e, fn);
    }),
  };
  (adapter as unknown as { setupHandlers(): void }).setupHandlers();
  const received: IncomingMessage[] = [];
  adapter.onMessage((m) => received.push(m));
  await handlers.get(kind)!({
    me: { id: BOT_ID },
    chat: { id: OWNER },
    message: {
      date: 0,
      message_id: 9,
      ...fields,
      ...(answered !== undefined && { reply_to_message: answered }),
    },
    api: { getFile: vi.fn(async () => ({ file_path: "p" })) },
  });
  expect(received).toHaveLength(1);
  return received[0]!;
}

beforeEach(() => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("zz-file")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(KINDS)("%s: the message it answers", (kind, fields) => {
  const own = { id: BOT_ID };
  const other = { id: 5 };

  it.each([
    ["a text of this bot", { message_id: 4, text: "zz-q", from: own }, { text: "zz-q", own: true }],
    ["a text of someone else", { message_id: 4, text: "zz-q", from: other }, { text: "zz-q", own: false }],
    ["a text without a sender", { message_id: 4, text: "zz-q" }, { text: "zz-q", own: false }],
    [
      "a caption",
      { message_id: 4, caption: "zz-c", photo: [{ file_id: "q" }], from: own },
      { text: "zz-c", own: true },
    ],
  ])("is handed on for %s, and nothing else of the message changes", async (_name, answered, quoted) => {
    const plain = await receive(kind, fields);
    expect(plain.replyTo).toBe("9");
    expect(plain.text).toContain("zz-");
    expect(await receive(kind, fields, answered)).toStrictEqual({ ...plain, quoted });
  });

  it("gives no field when it has neither text nor caption, or there is none", async () => {
    const plain = await receive(kind, fields);
    expect(plain).not.toHaveProperty("quoted");
    const sticker = { message_id: 4, sticker: { file_id: "q" }, from: own };
    expect(await receive(kind, fields, sticker)).toStrictEqual(plain);
  });
});
