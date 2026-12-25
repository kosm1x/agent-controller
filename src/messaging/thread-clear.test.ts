/**
 * The stored time of a thread's clear and the first stored time a thread may
 * read. The store is the real schema in memory in every case.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logWarnings = vi.hoisted(() => [] as unknown[][]);
vi.mock("../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      if (module === "thread-clear") {
        vi.spyOn(child, "warn").mockImplementation((...args: unknown[]) => {
          logWarnings.push(args);
        });
      }
      return child;
    },
  };
});

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { readThreadClears } from "../db/thread-clears.js";
import {
  _resetWriteFailureThrottle,
  writeFailuresTotal,
} from "../observability/failure-counters.js";
import type { ConversationTurn } from "../runners/types.js";
import {
  THREAD_CLEAR_KEY_PREFIX,
  firstTimeAfterClear,
  liveThreadStart,
  readThreadClear,
  rememberThreadClear,
  threadWindowStart,
} from "./thread-clear.js";

const NOW = Date.parse("2026-01-20T12:00:00Z");
const DAY = 86_400_000;
const WINDOW_START = "2026-01-06 12:00:00";
const TK = "telegram:zz-1";

const storedRows = () =>
  getDatabase().prepare("SELECT key, value FROM safeguard_state").all();

const storeValue = (value: string) =>
  getDatabase()
    .prepare("INSERT INTO safeguard_state (key, value) VALUES (?, ?)")
    .run(THREAD_CLEAR_KEY_PREFIX + TK, value);

const writeFailures = async (): Promise<number> =>
  (await writeFailuresTotal.get()).values.find(
    (v) => v.labels.site === "thread_clear",
  )?.value ?? 0;

beforeEach(() => {
  logWarnings.length = 0;
  _resetWriteFailureThrottle();
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
});

describe("threadWindowStart", () => {
  it("is the start of the 14-day window when the thread was never cleared", () => {
    expect(threadWindowStart(TK, NOW)).toBe(WINDOW_START);
    expect(logWarnings).toEqual([]);
  });

  it.each([
    ["at the start of a second", 0],
    ["at the end of a second", 999],
  ])("is the second after a clear %s", (_name, ms) => {
    rememberThreadClear(TK, Date.parse("2026-01-19T08:30:15Z") + ms);
    expect(threadWindowStart(TK, NOW)).toBe("2026-01-19 08:30:16");
  });

  it("is the start of the window when the clear is older than it", () => {
    rememberThreadClear(TK, NOW - 15 * DAY);
    expect(threadWindowStart(TK, NOW)).toBe(WINDOW_START);
  });

  it("follows the clear of its own thread key only", () => {
    rememberThreadClear(TK, NOW - DAY);
    expect(threadWindowStart("telegram:zz-2", NOW)).toBe(WINDOW_START);
    expect(threadWindowStart("telegram", NOW)).toBe(WINDOW_START);
  });

  it("follows a clear the clock is a moment behind", () => {
    rememberThreadClear(TK, NOW + 30_000);
    expect(threadWindowStart(TK, NOW)).toBe("2026-01-20 12:00:31");
  });

  it.each([
    ["a text", "zz-text"],
    ["empty", ""],
    ["negative", "-1768000000000"],
    ["a date text", "2026-01-19 08:30:15"],
    ["a day ahead", String(NOW + DAY)],
    ["beyond any date", "9".repeat(30)],
    ["beyond any number", "9".repeat(400)],
  ])("is the start of the window when the stored value is %s", (_name, value) => {
    storeValue(value);
    expect(threadWindowStart(TK, NOW)).toBe(WINDOW_START);
    expect(logWarnings).toHaveLength(1);
    expect(JSON.stringify(logWarnings)).not.toContain("zz-");
  });

  it("is the start of the window when the store cannot be read, with a warning", () => {
    rememberThreadClear(TK, NOW - DAY);
    getDatabase().exec("DROP TABLE safeguard_state");
    expect(threadWindowStart(TK, NOW)).toBe(WINDOW_START);
    expect(logWarnings).toHaveLength(1);
    expect(JSON.stringify(logWarnings)).not.toContain("zz-1");
  });
});

describe("firstTimeAfterClear", () => {
  it.each([0, 999])("is the second after the clear's own (at %i ms)", (ms) => {
    expect(firstTimeAfterClear(NOW + ms)).toBe("2026-01-20 12:00:01");
  });
});

describe("liveThreadStart", () => {
  const turn = (exchangeAt?: number): ConversationTurn => ({
    role: "user",
    content: "zz",
    ...(exchangeAt !== undefined && { exchangeAt }),
  });

  it("is the second of the oldest timed turn; turns without a time are skipped", () => {
    expect(liveThreadStart([turn(), turn(NOW + 999), turn(NOW + 5000), turn(NOW + 999), turn()])).toBe(
      "2026-01-20 12:00:00",
    );
    expect(liveThreadStart([turn(NOW + 5000), turn(NOW)])).toBe("2026-01-20 12:00:00");
  });

  it("has the format of a stored created_at", () => {
    const db = getDatabase();
    db.prepare("INSERT INTO conversations (bank, tags, content) VALUES ('mc-jarvis', '[]', 'zz')").run();
    const { created_at } = db.prepare("SELECT created_at FROM conversations").get() as { created_at: string };
    expect(liveThreadStart([turn(Date.parse(created_at.replace(" ", "T") + "Z") + 400)])).toBe(created_at);
  });

  it("is undefined when no turn has a time", () => {
    expect(liveThreadStart([])).toBeUndefined();
    expect(liveThreadStart([turn(), turn(Number.NaN)])).toBeUndefined();
  });
});

describe("readThreadClear and readThreadClears", () => {
  it("give the clear's own time however old it is, the second of them by thread key", () => {
    expect(readThreadClear(TK, NOW)).toBeNull();
    expect(readThreadClears(NOW)).toEqual({});
    rememberThreadClear(TK, NOW - 40 * DAY + 999);
    rememberThreadClear("telegram", NOW);
    getDatabase().prepare("INSERT INTO safeguard_state (key, value) VALUES ('zz-other', '1')").run();
    expect(readThreadClear(TK, NOW)).toBe(NOW - 40 * DAY + 999);
    expect(readThreadClears(NOW)).toEqual({ [TK]: NOW - 40 * DAY + 999, telegram: NOW });
    expect(logWarnings).toEqual([]);
  });

  it("the second of them takes the key prefix literally: a key that only resembles it is no clear", () => {
    rememberThreadClear("telegram", NOW);
    getDatabase()
      .prepare("INSERT INTO safeguard_state (key, value) VALUES ('thread-clear-at:zz-like', ?)")
      .run(String(NOW - DAY));
    expect(readThreadClears(NOW)).toEqual({ telegram: NOW });
  });

  it.each([
    ["a text", "zz-text"],
    ["a day ahead", String(NOW + DAY)],
  ])("take %s for no clear, with a warning each, and keep the other threads", (_name, value) => {
    storeValue(value);
    rememberThreadClear("telegram", NOW);
    expect(readThreadClear(TK, NOW)).toBeNull();
    expect(readThreadClears(NOW)).toEqual({ telegram: NOW });
    expect(logWarnings).toHaveLength(2);
    expect(JSON.stringify(logWarnings)).not.toContain("zz-");
  });

  it("give none, with a warning each, when the store cannot be read", () => {
    getDatabase().exec("DROP TABLE safeguard_state");
    expect(readThreadClear(TK, NOW)).toBeNull();
    expect(readThreadClears(NOW)).toEqual({});
    expect(logWarnings).toHaveLength(2);
  });
});

describe("rememberThreadClear", () => {
  it("keeps one row per thread key, replaced by a later clear", () => {
    rememberThreadClear(TK, NOW - 2 * DAY);
    rememberThreadClear(TK, NOW - DAY);
    expect(storedRows()).toEqual([
      { key: "thread_clear_at:telegram:zz-1", value: String(NOW - DAY) },
    ]);
    expect(threadWindowStart(TK, NOW)).toBe("2026-01-19 12:00:01");
  });

  it("counts and logs a failed write without the thread key, and does not throw", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await writeFailures();
    getDatabase().pragma("query_only = ON");
    expect(() => rememberThreadClear(TK, NOW)).not.toThrow();
    const lines = error.mock.calls.map(([line]) => String(line));
    // Not restoreAllMocks: it would also undo the logger's spy above.
    error.mockRestore();
    expect(await writeFailures()).toBe(before + 1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[write-failure\] thread_clear: /);
    expect(lines[0]).not.toContain("zz-1");
    expect(storedRows()).toEqual([]);
  });
});
