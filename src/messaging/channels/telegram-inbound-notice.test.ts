/**
 * The owner gets one fixed line when a voice, audio, document or photo message
 * cannot be fetched or processed; every message that reaches the model, and
 * every chat that is not the owner's, gets none.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The adapter reads both values at import. Forced, so no real value is used.
const OWNER = vi.hoisted(() => {
  process.env.TELEGRAM_OWNER_CHAT_ID = "4242";
  return "4242";
});
// Token-shaped fixture assembled at runtime: never a literal in a public repo.
const FAKE_TOKEN = vi.hoisted(() => {
  const t = ["4815162342", ["Zq", "x".repeat(31), "-9"].join("")].join(":");
  process.env.TELEGRAM_BOT_TOKEN = t;
  return t;
});
const transcription = vi.hoisted(() => ({
  configured: true,
  run: async (): Promise<{ text: string; confidence: number } | null> => null,
}));
vi.mock("../../inference/transcription.js", () => ({
  isTranscriptionConfigured: () => transcription.configured,
  transcribeBuffer: () => transcription.run(),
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
// The real module loggers, kept by module name so a case can spy on one.
const moduleLogs = vi.hoisted(
  () =>
    new Map<
      string,
      ReturnType<typeof import("../../lib/logger.js").createLogger>
    >(),
);
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      moduleLogs.set(module, child);
      return child;
    },
  };
});

import type { IncomingMessage } from "../types.js";
import { TelegramAdapter } from "./telegram.js";

const NOT_SET_UP =
  "No puedo procesar audios en este momento. Escríbeme el mensaje, por favor.";
const VOICE_FAILED =
  "No pude procesar tu audio. Reenvíalo o escríbeme el mensaje, por favor.";
const FILE_FAILED = "No pude procesar tu archivo. Reenvíalo, por favor.";

const MEDIA = {
  voice: { voice: { file_id: "v", duration: 3 } },
  audio: { audio: { file_id: "a", duration: 3, mime_type: "audio/mpeg" } },
  document: {
    document: { file_id: "d", file_name: "n.txt", mime_type: "text/plain" },
  },
  photo: { photo: [{ file_id: "p" }] },
};
type Kind = keyof typeof MEDIA;

/** Every console and `log.warn` line of a case, in the order written. */
let lines: string[];
let logWarn: ReturnType<typeof vi.fn>;

beforeEach(() => {
  transcription.configured = true;
  transcription.run = async () => null;
  lines = [];
  const capture = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(capture);
  vi.spyOn(console, "warn").mockImplementation(capture);
  vi.spyOn(console, "error").mockImplementation(capture);
  logWarn = vi.fn(capture);
  vi.spyOn(moduleLogs.get("telegram")!, "warn").mockImplementation(
    logWarn as never,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function wire({ withHandler = true } = {}) {
  const handlers = new Map<string, (ctx: unknown) => Promise<void>>();
  const sendMessage = vi.fn(
    async (_to: string, _text: string, _opts?: unknown) => ({ message_id: 99 }),
  );
  const reply = vi.fn();
  const getFile = vi.fn(async () => ({ file_path: "d/f.bin" }));
  const adapter = new TelegramAdapter();
  (adapter as unknown as { bot: unknown }).bot = {
    command: vi.fn(),
    catch: vi.fn(),
    on: vi.fn((ev: string | string[], fn: (ctx: unknown) => Promise<void>) => {
      for (const e of [ev].flat()) handlers.set(e, fn);
    }),
    api: { sendMessage },
  };
  (adapter as unknown as { setupHandlers(): void }).setupHandlers();
  const received: IncomingMessage[] = [];
  if (withHandler) adapter.onMessage((m) => received.push(m));
  const deliver = (kind: Kind, chat = OWNER) =>
    handlers.get(`message:${kind}`)!({
      chat: { id: Number(chat) },
      message: {
        date: Math.floor(Date.now() / 1000),
        message_id: 7,
        ...MEDIA[kind],
      },
      api: { getFile, sendMessage },
      reply,
    });
  /** The whole outbound traffic of the case is this one line, to the owner. */
  const expectOnlyLine = (line: string) => {
    expect(sendMessage.mock.calls).toEqual([
      [OWNER, line, { parse_mode: "HTML" }],
    ]);
    expect(reply.mock.calls).toEqual([]);
  };
  const expectNothingSent = () => {
    expect(sendMessage.mock.calls).toEqual([]);
    expect(reply.mock.calls).toEqual([]);
  };
  return {
    adapter,
    deliver,
    expectNothingSent,
    expectOnlyLine,
    getFile,
    received,
    sendMessage,
  };
}

function stubFetch(impl: () => Promise<Response>) {
  const fetchMock = vi.fn(impl);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const fetchDown = () =>
  stubFetch(async () => {
    throw new Error("network down");
  });
const fetchOk = () => stubFetch(async () => new Response("bytes"));

describe("voice and audio that cannot be processed", () => {
  it("transcription not set up: says so, and still writes the warn line", async () => {
    transcription.configured = false;
    const fetchMock = fetchDown();
    const w = wire();
    await w.deliver("voice");
    w.expectOnlyLine(NOT_SET_UP);
    expect(w.received).toEqual([]);
    expect(fetchMock.mock.calls).toEqual([]);
    expect(lines.join("\n")).toContain("Voice message received but");
  });

  it("transcription not set up: the handler waits for the fixed line", async () => {
    transcription.configured = false;
    fetchDown();
    const w = wire();
    let finishSend = () => {};
    w.sendMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSend = () => resolve({ message_id: 99 });
        }),
    );
    let settled = false;
    const handled = w.deliver("voice").then(() => {
      settled = true;
    });
    // A full turn of the event loop: anything not waiting has settled by then.
    await new Promise((resolve) => setImmediate(resolve));
    w.expectOnlyLine(NOT_SET_UP);
    expect(settled).toBe(false);
    finishSend();
    await handled;
    expect(settled).toBe(true);
  });

  it("the file lookup rejects", async () => {
    fetchOk();
    const w = wire();
    w.getFile.mockRejectedValue(new Error("lookup down"));
    await w.deliver("voice");
    w.expectOnlyLine(VOICE_FAILED);
    expect(w.received).toEqual([]);
    expect(lines).toContain("[telegram] Voice handler error: lookup down");
  });

  it("the download answers 500", async () => {
    stubFetch(async () => new Response("no", { status: 500 }));
    const w = wire();
    await w.deliver("voice");
    w.expectOnlyLine(VOICE_FAILED);
    expect(w.received).toEqual([]);
    expect(lines).toContain("[telegram] Voice download failed: HTTP 500");
  });

  it("the download itself rejects", async () => {
    fetchDown();
    const w = wire();
    await w.deliver("voice");
    w.expectOnlyLine(VOICE_FAILED);
    expect(w.received).toEqual([]);
  });

  it("audio whose transcription throws", async () => {
    fetchOk();
    transcription.run = async () => {
      throw new Error("transcriber down");
    };
    const w = wire();
    await w.deliver("audio");
    w.expectOnlyLine(VOICE_FAILED);
    expect(w.received).toEqual([]);
  });
});

describe("voice that reaches the model gets no fixed line", () => {
  it("a transcription that returns nothing arrives with its note", async () => {
    fetchOk();
    const w = wire();
    await w.deliver("voice");
    expect(w.received.map((m) => [m.from, m.text])).toEqual([
      [OWNER, "[Audio: 3s — no se pudo transcribir]"],
    ]);
    w.expectNothingSent();
  });

  it("a transcribed voice note arrives with its text", async () => {
    fetchOk();
    transcription.run = async () => ({ text: "hola equipo", confidence: 0.9 });
    const w = wire();
    await w.deliver("voice");
    expect(w.received).toHaveLength(1);
    expect(w.received[0].text).toContain("Transcripción:\nhola equipo");
    w.expectNothingSent();
  });
});

describe("documents and photos", () => {
  it.each(["document", "photo"] as const)(
    "%s whose file lookup rejects",
    async (kind) => {
      fetchOk();
      const w = wire();
      w.getFile.mockRejectedValue(new Error("lookup down"));
      await w.deliver(kind);
      w.expectOnlyLine(FILE_FAILED);
      expect(w.received).toEqual([]);
      expect(lines).toContain("[telegram] File handler error: lookup down");
    },
  );

  it("a document whose save fails still arrives, with no fixed line", async () => {
    const fetchMock = stubFetch(async () => new Response("contenido leído"));
    fetchMock.mockRejectedValueOnce(new Error("save down"));
    const w = wire();
    await w.deliver("document");
    expect(lines.join("\n")).toContain("Attachment save failed");
    expect(w.received).toHaveLength(1);
    expect(w.received[0].text).toContain("contenido leído");
    w.expectNothingSent();
  });

  it("a photo that downloads arrives as an image, with no fixed line", async () => {
    stubFetch(
      async () =>
        new Response("bytes", { headers: { "content-type": "image/jpeg" } }),
    );
    const w = wire();
    await w.deliver("photo");
    expect(w.received).toHaveLength(1);
    expect(w.received[0].imageUrl).toMatch(/^data:image\//);
    w.expectNothingSent();
  });

  it("a photo whose download fails still arrives with its note, with no fixed line", async () => {
    fetchDown();
    const w = wire();
    await w.deliver("photo");
    expect(w.received).toHaveLength(1);
    expect(w.received[0].text).toContain(
      "[Imagen recibida pero no se pudo descargar para análisis.]",
    );
    w.expectNothingSent();
  });
});

describe("silent early returns", () => {
  const cases = [
    ["voice", true],
    ["voice", false],
    ["document", true],
  ] as const;

  it.each(cases)(
    "%s from a chat that is not the owner's (transcription set up: %s)",
    async (kind, configured) => {
      transcription.configured = configured;
      const fetchMock = fetchDown();
      const w = wire();
      w.getFile.mockRejectedValue(new Error("lookup down"));
      await w.deliver(kind, "777");
      w.expectNothingSent();
      expect(w.getFile.mock.calls).toEqual([]);
      expect(fetchMock.mock.calls).toEqual([]);
      expect(w.received).toEqual([]);
    },
  );

  it.each(cases)(
    "%s with no message handler set (transcription set up: %s)",
    async (kind, configured) => {
      transcription.configured = configured;
      fetchDown();
      const w = wire({ withHandler: false });
      w.getFile.mockRejectedValue(new Error("lookup down"));
      await w.deliver(kind);
      w.expectNothingSent();
    },
  );
});

describe("how the fixed line is sent", () => {
  it.each([
    ["voice", VOICE_FAILED, "[telegram] Voice handler error: lookup down"],
    ["document", FILE_FAILED, "[telegram] File handler error: lookup down"],
  ] as const)(
    "%s: a fixed line that cannot be sent is logged and never escapes",
    async (kind, line, errorLine) => {
      fetchDown();
      const w = wire();
      w.getFile.mockRejectedValue(new Error("lookup down"));
      w.sendMessage.mockRejectedValue(new Error("send down"));
      await expect(w.deliver(kind)).resolves.toBeUndefined();
      // send() tries HTML, then plain text: the same line both times.
      expect(w.sendMessage.mock.calls).toEqual([
        [OWNER, line, { parse_mode: "HTML" }],
        [OWNER, line],
      ]);
      const warning =
        "[telegram] Could not tell the sender that a message was not processed";
      expect(logWarn.mock.calls).toEqual([[warning]]);
      expect(lines).toContain(errorLine);
      expect(lines.indexOf(errorLine)).toBeLessThan(lines.indexOf(warning));
    },
  );

  it("goes through the instance's own send, not the client", async () => {
    fetchDown();
    const w = wire();
    w.getFile.mockRejectedValue(new Error("lookup down"));
    const send = vi.fn(async () => "1");
    w.adapter.send = send;
    await w.deliver("voice");
    expect(send.mock.calls).toEqual([
      [{ channel: "telegram", to: OWNER, text: VOICE_FAILED }],
    ]);
    w.expectNothingSent();
  });

  it.each([
    ["voice", VOICE_FAILED],
    ["document", FILE_FAILED],
  ] as const)("%s: the error's text is not sent", async (kind, line) => {
    fetchDown();
    const w = wire();
    w.getFile.mockRejectedValue(new Error(`lookup of ${FAKE_TOKEN} failed`));
    await w.deliver(kind);
    w.expectOnlyLine(line);
    expect(lines.join("\n")).not.toContain(FAKE_TOKEN);
  });
});
