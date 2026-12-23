/**
 * Tests for how the Telegram adapter restarts polling after it dies: five quick
 * attempts with growing gaps, then one attempt every five minutes.
 * The bot library is replaced: nothing here opens a connection or sends.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// telegram.ts reads both values at import. The token-shaped fixture is
// assembled at runtime, never a literal, and forced over any real value.
vi.hoisted(() => {
  process.env.TELEGRAM_OWNER_CHAT_ID = "4242";
  process.env.TELEGRAM_BOT_TOKEN = [
    "4815162342",
    ["Zq", "x".repeat(31), "-9"].join(""),
  ].join(":");
});

type StartOptions = { drop_pending_updates?: boolean; onStart?: () => void };
type Check = (ctx: unknown, next: () => Promise<void>) => Promise<void>;

/** What the stand-in library does next, and what the adapter asked of it. */
const lib = vi.hoisted(() => ({
  startError: null as Error | null,
  webhookError: null as Error | null,
  starts: [] as number[],
  startOptions: [] as StartOptions[],
  webhooks: [] as number[],
  webhookOptions: [] as unknown[],
  registered: [] as string[],
  check: null as Check | null,
  endPolling: (_err: Error): void => {},
  handlerErrors: (_err: { message: string }): void => {},
}));
const logWarnings = vi.hoisted(() => [] as unknown[][]);

vi.mock("grammy", () => ({
  Bot: class {
    botInfo = { username: "fixture_bot" };
    use = vi.fn((check: Check) => {
      lib.check = check;
      lib.registered.push("use");
    });
    command = vi.fn(() => lib.registered.push("command"));
    on = vi.fn(() => lib.registered.push("on"));
    init = vi.fn(async () => undefined);
    stop = vi.fn(async () => undefined);
    catch = (handler: (err: { message: string }) => void): void => {
      lib.handlerErrors = handler;
    };
    api = {
      config: { use: vi.fn() },
      deleteWebhook: async (options: unknown): Promise<void> => {
        lib.webhooks.push(Date.now());
        lib.webhookOptions.push(options);
        if (lib.webhookError) throw lib.webhookError;
      },
    };
    start = (options: StartOptions): Promise<void> => {
      lib.starts.push(Date.now());
      lib.startOptions.push(options);
      if (lib.startError) return Promise.reject(lib.startError);
      options.onStart?.();
      return new Promise<void>((_resolve, reject) => {
        lib.endPolling = reject;
      });
    };
  },
}));
vi.mock("../../observability/prometheus.js", () => ({
  recordTelegramInboundLag: vi.fn(),
  recordTelegramPollSuccess: vi.fn(),
  recordTelegramPollFailure: vi.fn(),
  startTelegramPollClock: vi.fn(),
}));
vi.mock("../../inference/transcription.js", () => ({
  isTranscriptionConfigured: () => false,
  transcribeBuffer: vi.fn(async () => null),
}));
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      vi.spyOn(child, "warn").mockImplementation((...args: unknown[]) => {
        logWarnings.push(args);
      });
      return child;
    },
  };
});

import { TelegramAdapter } from "./telegram.js";

const QUICK_GAPS = [5_000, 10_000, 15_000, 20_000, 25_000];
const SLOW_GAP = 300_000;
const HOUR = 3_600_000;
const POLLING_ERROR = "polling broke";

/** Starts an adapter and lets the fixed wait at the end of start() pass. */
async function startAdapter(): Promise<TelegramAdapter> {
  const adapter = new TelegramAdapter();
  const started = adapter.start();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(2_000);
  await started;
  return adapter;
}

/**
 * The next entry of `times` comes exactly `gap` ms after `from` (default: the
 * last entry), and not one millisecond sooner.
 */
async function expectNextAfter(
  times: number[],
  gap: number,
  from = times[times.length - 1]!,
): Promise<void> {
  const before = times.length;
  await vi.advanceTimersByTimeAsync(from + gap - 1 - Date.now());
  expect(times, `nothing before ${gap} ms`).toHaveLength(before);
  await vi.advanceTimersByTimeAsync(1);
  expect(times.slice(before), `one attempt at ${gap} ms`).toEqual([from + gap]);
}

/** Whether the options of a webhook or start call ask to drop pending messages. */
function asksToDrop(options: unknown): boolean {
  return Boolean((options as StartOptions | undefined)?.drop_pending_updates);
}

/** Console lines of one level whose first argument contains `text`. */
function consoleLines(level: "warn" | "error", text: string): unknown[][] {
  return vi
    .mocked(console[level])
    .mock.calls.filter((args) => String(args[0]).includes(text));
}

beforeEach(() => {
  vi.useFakeTimers();
  lib.startError = null;
  lib.webhookError = null;
  lib.starts.length = 0;
  lib.startOptions.length = 0;
  lib.webhooks.length = 0;
  lib.webhookOptions.length = 0;
  lib.registered.length = 0;
  lib.check = null;
  logWarnings.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.warn).mockRestore();
  vi.mocked(console.error).mockRestore();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("TelegramAdapter polling restart", () => {
  it("1: retries after 5, 10, 15, 20 and 25 seconds", async () => {
    lib.startError = new Error(POLLING_ERROR);
    await startAdapter();
    for (const gap of QUICK_GAPS) await expectNextAfter(lib.starts, gap);

    // Each attempt clears the webhook first, at the same moment.
    expect(lib.webhooks).toEqual(lib.starts);
    // No call asks to drop pending messages: the first start and every restart.
    const never = Array(1 + QUICK_GAPS.length).fill(false);
    expect(lib.webhookOptions.map(asksToDrop), "webhook calls").toEqual(never);
    expect(lib.startOptions.map(asksToDrop), "start options").toEqual(never);
  });

  it("2: keeps retrying every 300 seconds once the quick attempts are used up", async () => {
    lib.startError = new Error(POLLING_ERROR);
    await startAdapter();
    for (const gap of QUICK_GAPS) await expectNextAfter(lib.starts, gap);
    await expectNextAfter(lib.starts, SLOW_GAP);
    await expectNextAfter(lib.starts, SLOW_GAP);
  });

  it("3: reports not connected through the quick and the slow phase", async () => {
    const adapter = await startAdapter();
    expect(adapter.isConnected()).toBe(true);
    lib.startError = new Error(POLLING_ERROR);
    lib.endPolling(new Error(POLLING_ERROR));
    await vi.advanceTimersByTimeAsync(0);

    const seconds = (75_000 + 2 * SLOW_GAP) / 1_000;
    for (let second = 0; second <= seconds; second++) {
      expect(adapter.isConnected(), `at ${second} s`).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(lib.starts.length).toBeGreaterThanOrEqual(1 + QUICK_GAPS.length);
  });

  it("4: a slow attempt that succeeds reconnects, and a later death gets the quick gaps again", async () => {
    lib.startError = new Error(POLLING_ERROR);
    const adapter = await startAdapter();
    for (const gap of QUICK_GAPS) await expectNextAfter(lib.starts, gap);
    expect(adapter.isConnected()).toBe(false);

    lib.startError = null;
    await expectNextAfter(lib.starts, SLOW_GAP);
    expect(adapter.isConnected()).toBe(true);

    await vi.advanceTimersByTimeAsync(HOUR);
    lib.startError = new Error(POLLING_ERROR);
    const diedAt = Date.now();
    lib.endPolling(new Error(POLLING_ERROR));
    await vi.advanceTimersByTimeAsync(0);
    expect(adapter.isConnected()).toBe(false);
    await expectNextAfter(lib.starts, 5_000, diedAt);
    await expectNextAfter(lib.starts, 10_000);
  });

  it("5: says once that the slow phase began", async () => {
    lib.startError = new Error(POLLING_ERROR);
    await startAdapter();
    for (const gap of QUICK_GAPS) {
      expect(logWarnings).toEqual([]);
      await expectNextAfter(lib.starts, gap);
    }
    const once = [[expect.stringContaining("every five minutes")]];
    expect(logWarnings).toEqual(once);
    expect(String(logWarnings[0]?.[0])).not.toContain(POLLING_ERROR);

    await expectNextAfter(lib.starts, SLOW_GAP);
    await expectNextAfter(lib.starts, SLOW_GAP);
    expect(logWarnings).toEqual(once);

    // The per-attempt line drops the "/5" part above the limit.
    expect(consoleLines("warn", "Restarting").map((args) => args[0])).toEqual([
      "[telegram] Restarting polling in 5000ms (attempt 1/5)",
      "[telegram] Restarting polling in 10000ms (attempt 2/5)",
      "[telegram] Restarting polling in 15000ms (attempt 3/5)",
      "[telegram] Restarting polling in 20000ms (attempt 4/5)",
      "[telegram] Restarting polling in 25000ms (attempt 5/5)",
      "[telegram] Restarting polling in 300000ms (attempt 6, slow)",
      "[telegram] Restarting polling in 300000ms (attempt 7, slow)",
      "[telegram] Restarting polling in 300000ms (attempt 8, slow)",
    ]);
  });

  it("6: stop() during the slow wait ends the retries", async () => {
    lib.startError = new Error(POLLING_ERROR);
    const adapter = await startAdapter();
    for (const gap of QUICK_GAPS) await expectNextAfter(lib.starts, gap);
    await vi.advanceTimersByTimeAsync(60_000);
    const starts = [...lib.starts];
    const webhooks = [...lib.webhooks];
    const errorLines = vi.mocked(console.error).mock.calls.length;

    await adapter.stop();
    // The pending timer stays registered; when it fires it does nothing.
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(lib.starts).toEqual(starts);
    expect(lib.webhooks).toEqual(webhooks);
    expect(vi.mocked(console.error).mock.calls).toHaveLength(errorLines);
    expect(vi.getTimerCount()).toBe(0);
    expect(adapter.isConnected()).toBe(false);
  });

  it("7: a start() that keeps rejecting with the conflict text is retried slowly too, without the restart line", async () => {
    lib.startError = new Error(
      ["409: Conflict", "terminated by other getUpdates"].join(": "),
    );
    await startAdapter();
    for (const gap of QUICK_GAPS) await expectNextAfter(lib.starts, gap);
    await expectNextAfter(lib.starts, SLOW_GAP);
    await expectNextAfter(lib.starts, SLOW_GAP);
    expect(consoleLines("warn", "Restarting")).toEqual([]);
  });

  it("8: without a bot object nothing is scheduled", () => {
    const adapter = new TelegramAdapter();
    // Only stop() clears the bot, and it also marks the shutdown, so this
    // branch is reachable only by calling the private method directly.
    (adapter as unknown as { restartPolling(): void }).restartPolling();
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["[telegram] Polling is not restarted: the bot object is gone"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    expect(adapter.isConnected()).toBe(false);
  });

  it("9: a restart whose own webhook call keeps failing gets the quick gaps, then the slow one", async () => {
    lib.startError = new Error(POLLING_ERROR);
    await startAdapter();
    lib.webhookError = new Error("network away");
    for (const gap of QUICK_GAPS) await expectNextAfter(lib.webhooks, gap);
    await expectNextAfter(lib.webhooks, SLOW_GAP);
    await expectNextAfter(lib.webhooks, SLOW_GAP);
    expect(lib.starts).toHaveLength(1);
  });

  it("10: a polling rejection that arrives after stop() schedules nothing", async () => {
    const adapter = await startAdapter();
    await adapter.stop();
    lib.endPolling(new Error(POLLING_ERROR));
    await vi.advanceTimersByTimeAsync(0);
    // Only the line of the rejection itself, none from the restart path.
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["[telegram] Polling loop died:", POLLING_ERROR],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(lib.starts).toHaveLength(1);
  });

  it("11: a handler error leaves the channel connected and uses up no attempt", async () => {
    const adapter = await startAdapter();
    lib.handlerErrors({ message: "handler broke" });
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ["[telegram] Bot error:", "handler broke"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    expect(adapter.isConnected()).toBe(true);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(adapter.isConnected()).toBe(true);
    expect(lib.webhooks).toHaveLength(1);

    lib.startError = new Error(POLLING_ERROR);
    const diedAt = Date.now();
    lib.endPolling(new Error(POLLING_ERROR));
    await vi.advanceTimersByTimeAsync(0);
    await expectNextAfter(lib.starts, 5_000, diedAt);
    for (const gap of QUICK_GAPS.slice(1)) {
      await expectNextAfter(lib.starts, gap);
    }
  });

  it("12: a pending restart timer does not hold the process open", async () => {
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      lib.startError = new Error(POLLING_ERROR);
      await startAdapter();
      for (const gap of QUICK_GAPS) await expectNextAfter(lib.starts, gap);
      const holds = timers.mock.calls.flatMap(([, delay], i) => {
        const timer = timers.mock.results[i]?.value as NodeJS.Timeout;
        return delay === 2_000 ? [] : [[delay, timer.hasRef()]];
      });
      expect(holds).toEqual(
        [...QUICK_GAPS, SLOW_GAP].map((delay) => [delay, false]),
      );
    } finally {
      timers.mockRestore();
    }
  });

  it("13: the check that runs before the handlers is registered once, first, and not again by a restart", async () => {
    await startAdapter();
    const registered = [...lib.registered];
    expect(registered[0]).toBe("use");
    expect(registered.filter((name) => name === "use")).toHaveLength(1);
    expect(registered).toContain("command");
    expect(registered).toContain("on");

    const diedAt = Date.now();
    lib.endPolling(new Error(POLLING_ERROR));
    await vi.advanceTimersByTimeAsync(0);
    await expectNextAfter(lib.starts, 5_000, diedAt);
    expect(lib.registered).toEqual(registered);
  });

  it("14: what is registered before the handlers is the check: an old owner message is not handed on, a fresh one is, once", async () => {
    const adapter = await startAdapter();
    const send = vi.spyOn(adapter, "send").mockResolvedValue("99");
    const next = vi.fn(async () => undefined);
    const owner = process.env.TELEGRAM_OWNER_CHAT_ID;
    const deliver = (id: number, ageS: number) =>
      lib.check!(
        {
          chat: { id: owner },
          update: { update_id: id },
          message: { date: Date.now() / 1000 - ageS, message_id: 7 },
        },
        next,
      );

    await deliver(1, 601);
    expect(next).not.toHaveBeenCalled();
    expect(send.mock.calls).toEqual([
      [
        {
          channel: "telegram",
          to: owner,
          text: expect.stringContaining("más de diez minutos de retraso"),
        },
      ],
    ]);

    await deliver(2, 5);
    expect(next).toHaveBeenCalledTimes(1);
    await deliver(2, 5);
    expect(next).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    // No store is set up here: the ids are kept in memory, with one warning.
    expect(logWarnings).toEqual([
      [expect.stringContaining("[handled-updates]")],
      [expect.stringContaining("Late message not acted on")],
    ]);
  });
});
