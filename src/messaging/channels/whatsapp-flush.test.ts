/**
 * The WhatsApp adapter's queue flush records each message it sends as an
 * outbound "sent": after that message's own send, and after it leaves the
 * queue, so a failing record never leaves a sent message queued. Failed sends
 * and stale items are not recorded. The socket library, transcription and the
 * metrics modules are replaced by stand-ins, and the flush is driven directly
 * on a stand-in socket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  recordOutboundSend: vi.fn(),
}));

vi.mock("@whiskeysockets/baileys", () => ({
  default: vi.fn(),
  DisconnectReason: {},
  downloadMediaMessage: vi.fn(),
  fetchLatestWaWebVersion: vi.fn(),
  makeCacheableSignalKeyStore: vi.fn(),
  useMultiFileAuthState: vi.fn(),
}));
vi.mock("../../inference/transcription.js", () => ({
  isTranscriptionConfigured: () => false,
  transcribeBuffer: vi.fn(),
}));
vi.mock("../../observability/prometheus.js", () => ({
  recordWhatsappDisconnect: vi.fn(),
}));
vi.mock("../../observability/outcome-counters.js", () => ({
  recordOutboundSend: mocks.recordOutboundSend,
}));

import { WhatsAppAdapter } from "./whatsapp.js";

interface QueuedItem {
  to: string;
  text: string;
  queuedAt: number;
}
interface FlushInternals {
  sock: { sendMessage: (to: string, msg: { text: string }) => Promise<unknown> } | null;
  outgoingQueue: QueuedItem[];
  flushing: boolean;
  flushOutgoingQueue(): Promise<void>;
}

const NOW = new Date("2026-11-10T10:00:00.000Z").getTime();
const HOUR = 60 * 60 * 1000;

/** An adapter with a stand-in socket whose send fails for the recipients in `failFor`. */
function adapterWith(items: QueuedItem[], failFor: string[] = []) {
  const adapter = new WhatsAppAdapter();
  const internals = adapter as unknown as FlushInternals;
  const sendMessage = vi.fn(async (to: string) => {
    mocks.events.push(`send:${to}`);
    if (failFor.includes(to)) throw new Error("send refused");
    return { key: { id: `id-${to}` } };
  });
  internals.sock = { sendMessage };
  internals.outgoingQueue = items.map((i) => ({ ...i }));
  return { adapter, internals, sendMessage };
}

async function flush(internals: FlushInternals): Promise<void> {
  const done = internals.flushOutgoingQueue();
  await vi.runAllTimersAsync();
  await done;
}

const item = (to: string, ageMs = 0): QueuedItem => ({ to, text: `text for ${to}`, queuedAt: NOW - ageMs });

describe("WhatsApp queue flush records what it sends", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    mocks.events.length = 0;
    mocks.recordOutboundSend.mockImplementation((channel: string, outcome: string) => {
      mocks.events.push(`record:${channel}:${outcome}`);
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    mocks.recordOutboundSend.mockReset();
  });

  it("three queued items flushed record three sends for the whatsapp channel, each after its own send", async () => {
    const { adapter, internals, sendMessage } = adapterWith([item("a"), item("b"), item("c")]);
    await flush(internals);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(mocks.events).toEqual([
      "send:a",
      "record:whatsapp:sent",
      "send:b",
      "record:whatsapp:sent",
      "send:c",
      "record:whatsapp:sent",
    ]);
    expect(mocks.recordOutboundSend.mock.calls).toEqual([
      [adapter.name, "sent"],
      [adapter.name, "sent"],
      [adapter.name, "sent"],
    ]);
    expect(adapter.name).toBe("whatsapp");
    expect(internals.outgoingQueue).toEqual([]);
  });

  it("a send that throws mid-flush: the items before it are recorded, it and the ones after are not and stay queued", async () => {
    const { internals } = adapterWith([item("a"), item("b"), item("c")], ["b"]);
    await flush(internals);
    expect(mocks.events).toEqual(["send:a", "record:whatsapp:sent", "send:b"]);
    expect(mocks.recordOutboundSend).toHaveBeenCalledTimes(1);
    expect(internals.outgoingQueue.map((i) => i.to)).toEqual(["b", "c"]);
  });

  it("a record that throws on the first item leaves that sent item out of the queue; the flush stops and keeps the rest queued", async () => {
    mocks.recordOutboundSend.mockImplementationOnce(() => {
      mocks.events.push("record-throws");
      throw new Error("counter failed");
    });
    const { internals, sendMessage } = adapterWith([item("a"), item("b"), item("c")]);
    await flush(internals);
    expect(mocks.events).toEqual(["send:a", "record-throws"]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(internals.outgoingQueue.map((i) => i.to)).toEqual(["b", "c"]);
    expect(internals.flushing).toBe(false);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("stale items dropped by the cutoff are not recorded; the fresh ones are", async () => {
    const { internals, sendMessage } = adapterWith([item("old", 25 * HOUR), item("new", HOUR)]);
    await flush(internals);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(mocks.events).toEqual(["send:new", "record:whatsapp:sent"]);
    expect(internals.outgoingQueue).toEqual([]);
  });
});
