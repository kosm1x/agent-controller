/**
 * Model-login expiry watch — 2026-09-19 outage: the claude.ai login ended,
 * every SDK call failed, and nothing had read the end date the file states.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

vi.mock("../messaging/index.js", () => ({ getRouter: () => null }));

// No database unless a case sets one: the default store then cannot be read,
// which is the in-memory fallback every older case runs on.
const dbHolder = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock("../db/index.js", () => ({
  getDatabase: () => {
    if (!dbHolder.db) throw new Error("synthetic: no database");
    return dbHolder.db;
  },
}));

import {
  classifyLogin,
  formatLoginMessage,
  formatRenewedMessage,
  runModelLoginWatch,
  _resetLoginWatchState,
  readLoginFile,
  type LoginWatchStore,
} from "./model-login-watch.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 9, 15, 15, 30); // 2026-10-15 15:30 UTC
const creds = (refreshTokenExpiresAt: unknown, refreshToken = "rt-value") => ({
  claudeAiOauth: {
    accessToken: "at-value",
    refreshToken,
    refreshTokenExpiresAt,
  },
});

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  _resetLoginWatchState();
  dbHolder.db = undefined;
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** A synthetic store over a Map, with switches that make it fail. */
function fakeStore(initial: Record<string, number> = {}) {
  const values = new Map(Object.entries(initial));
  const sw = { failLoad: false, failSave: false };
  const store: LoginWatchStore = {
    load: () => {
      if (sw.failLoad) throw new Error("synthetic: store unreadable");
      return Object.fromEntries(values);
    },
    save: (v) => {
      if (sw.failSave) throw new Error("synthetic: store unwritable");
      for (const [k, n] of Object.entries(v)) values.set(k, n);
    },
  };
  return { store, values, sw };
}

// A new login: 28 days 18 h 15 min after NOW.
const NEW_END = Date.UTC(2026, 10, 13, 9, 45); // 2026-11-13 09:45 UTC
const RENEWED =
  "🟢 Model login renewed — good until 2026-11-13 09:45 UTC (28 days).";

describe("classifyLogin", () => {
  it("ok outside the 72 h window, expiring inside it, dead at or past the end", () => {
    expect(classifyLogin(creds(NOW + 73 * HOUR), NOW).kind).toBe("ok");
    expect(classifyLogin(creds(NOW + 72 * HOUR), NOW).kind).toBe("expiring");
    expect(classifyLogin(creds(NOW), NOW).kind).toBe("dead");
  });

  it("a blanked refresh token is dead even with a future end date (the CLI's invalid_grant clear)", () => {
    expect(classifyLogin(creds(NOW + 500 * HOUR, ""), NOW).kind).toBe("dead");
  });

  it("a missing login file reads as {} (unknown), not a thrown ritual failure", async () => {
    const read = await readLoginFile("/nonexistent/model-login-watch/creds.json");
    expect(read).toEqual({});
    expect(classifyLogin(read, NOW).kind).toBe("unknown");
  });

  it("a login file that is not valid JSON is reported with a fixed message, never its text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "model-login-watch-"));
    try {
      const path = join(dir, "creds.json");
      writeFileSync(path, "zebrafog");
      const err = await readLoginFile(path).then(
        () => undefined,
        (e: unknown) => e as Error,
      );
      expect(err?.message).toBe("login file is not valid JSON");
      expect(err?.message).not.toContain("zebrafog");
      expect(err?.cause).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("no claude.ai login, or no end date, is unknown — never a false alarm", () => {
    expect(classifyLogin({}, NOW).kind).toBe("unknown");
    expect(classifyLogin(null, NOW).kind).toBe("unknown");
    expect(classifyLogin(creds(undefined), NOW).kind).toBe("unknown");
  });
});

describe("runModelLoginWatch", () => {
  it("sends the expiry warning once per 24 h and never includes a token value", async () => {
    const send = vi.fn(async (_text: string) => {});
    const readCreds = async () => creds(NOW + 72 * HOUR);
    const first = await runModelLoginWatch({ readCreds, send, now: () => NOW });
    const second = await runModelLoginWatch({
      readCreds,
      send,
      now: () => NOW + 23 * HOUR,
    });
    const third = await runModelLoginWatch({
      readCreds,
      send,
      now: () => NOW + 24 * HOUR,
    });
    expect([first.sent, second.sent, third.sent]).toEqual([true, false, true]);
    expect(send.mock.calls[0][0]).toBe(
      "🟡 Model login expires in 72 h (2026-10-18 15:30 UTC). Run `claude /login` on the VPS before then — after it, every Jarvis model call fails.",
    );
    expect(send.mock.calls[1][0]).toContain("expires in 48 h");
    for (const [text] of send.mock.calls) expect(text).not.toMatch(/-value/);
  });

  it("a dead login is announced at once even if the expiry warning just went out", async () => {
    const send = vi.fn(async (_text: string) => {});
    await runModelLoginWatch({
      readCreds: async () => creds(NOW + HOUR),
      send,
      now: () => NOW,
    });
    const dead = await runModelLoginWatch({
      readCreds: async () => creds(NOW + HOUR, ""),
      send,
      now: () => NOW + HOUR,
    });
    expect(dead).toEqual({ state: "dead", sent: true });
    expect(send.mock.calls[1][0]).toContain("DEAD");
    expect(send.mock.calls[1][0]).toContain("claude /login");
  });

  it("a failed delivery does not stamp the throttle — the next tick retries", async () => {
    const readCreds = async () => creds(NOW + HOUR);
    await expect(
      runModelLoginWatch({
        readCreds,
        send: async () => {
          throw new Error("no channel");
        },
        now: () => NOW,
      }),
    ).rejects.toThrow("no channel");
    const send = vi.fn(async (_text: string) => {});
    const retry = await runModelLoginWatch({
      readCreds,
      send,
      now: () => NOW + HOUR / 2,
    });
    expect(retry.sent).toBe(true);
  });

  it("stays silent on ok, and a fresh /login re-arms the warning", async () => {
    const send = vi.fn(async (_text: string) => {});
    await runModelLoginWatch({
      readCreds: async () => creds(NOW + HOUR),
      send,
      now: () => NOW,
    });
    const ok = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 700 * HOUR),
      send,
      now: () => NOW + HOUR,
    });
    expect(ok).toEqual({ state: "ok", sent: false });
    const again = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 3 * HOUR),
      send,
      now: () => NOW + 2 * HOUR,
    });
    expect(again.sent).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("the default send throws when no router is up (zero delivery is never silent)", async () => {
    await expect(
      runModelLoginWatch({
        readCreds: async () => creds(NOW + HOUR),
        now: () => NOW,
      }),
    ).rejects.toThrow("messaging router unavailable");
  });
});

describe("formatLoginMessage", () => {
  it("is empty for states that need no message", () => {
    expect(
      formatLoginMessage({ kind: "ok", expiresAt: NOW + 900 * HOUR }, NOW),
    ).toBe("");
    expect(formatLoginMessage({ kind: "unknown" }, NOW)).toBe("");
  });

  it("the renewal text names the end date in UTC and the whole days left", () => {
    expect(formatRenewedMessage(NEW_END, NOW)).toBe(RENEWED);
  });
});

describe("runModelLoginWatch — state kept across restarts", () => {
  it("a restart does not repeat the expiry warning inside 24 h", async () => {
    const { store } = fakeStore();
    const send = vi.fn(async (_text: string) => {});
    const readCreds = async () => creds(NOW + 72 * HOUR);
    const first = await runModelLoginWatch({ readCreds, send, store, now: () => NOW });
    _resetLoginWatchState();
    const second = await runModelLoginWatch({
      readCreds,
      send,
      store,
      now: () => NOW + 23 * HOUR,
    });
    _resetLoginWatchState();
    const third = await runModelLoginWatch({
      readCreds,
      send,
      store,
      now: () => NOW + 24 * HOUR,
    });
    expect([first.sent, second.sent, third.sent]).toEqual([true, false, true]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("a restart does not repeat the DEAD warning inside 24 h", async () => {
    const { store } = fakeStore();
    const send = vi.fn(async (_text: string) => {});
    const readCreds = async () => creds(NOW + 500 * HOUR, "");
    await runModelLoginWatch({ readCreds, send, store, now: () => NOW });
    _resetLoginWatchState();
    const again = await runModelLoginWatch({
      readCreds,
      send,
      store,
      now: () => NOW + 23 * HOUR,
    });
    expect(again).toEqual({ state: "dead", sent: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain("DEAD");
  });

  it("a stored send time for another end date never holds a warning back", async () => {
    const { store } = fakeStore({
      expiring_sent_at: NOW,
      expiring_sent_end: NOW + 10 * HOUR,
      end_seen: NOW + 40 * HOUR,
    });
    const send = vi.fn(async (_text: string) => {});
    const result = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 40 * HOUR),
      send,
      store,
      now: () => NOW + HOUR,
    });
    expect(result).toEqual({ state: "expiring", sent: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain("expires in 39 h");
  });

  it("a stored send time from the future never holds a warning back", async () => {
    const { store } = fakeStore({
      expiring_sent_at: NOW + 5 * HOUR,
      expiring_sent_end: NOW + 72 * HOUR,
    });
    const send = vi.fn(async (_text: string) => {});
    const result = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 72 * HOUR),
      send,
      store,
      now: () => NOW,
    });
    expect(result).toEqual({ state: "expiring", sent: true });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("the first run with no stored state stores the end date and sends nothing", async () => {
    const { store, values } = fakeStore();
    const send = vi.fn(async (_text: string) => {});
    const result = await runModelLoginWatch({
      readCreds: async () => creds(NEW_END),
      send,
      store,
      now: () => NOW,
    });
    expect(result).toEqual({ state: "ok", sent: false });
    expect(send).not.toHaveBeenCalled();
    expect(values.get("end_seen")).toBe(NEW_END);
  });

  it("a later end date is confirmed once, with no token value", async () => {
    const { store, values } = fakeStore({ end_seen: NOW + 100 * HOUR });
    const send = vi.fn(async (_text: string) => {});
    const readCreds = async () => creds(NEW_END);
    const first = await runModelLoginWatch({ readCreds, send, store, now: () => NOW });
    const second = await runModelLoginWatch({
      readCreds,
      send,
      store,
      now: () => NOW + HOUR,
    });
    expect(first).toEqual({ state: "ok", sent: true });
    expect(second).toEqual({ state: "ok", sent: false });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(RENEWED);
    expect(send.mock.calls[0][0]).not.toMatch(/-value/);
    expect(values.get("end_seen")).toBe(NEW_END);
  });

  it("an end date that moves back, stays the same or disappears sends nothing", async () => {
    const { store, values } = fakeStore({ end_seen: NOW + 700 * HOUR });
    const send = vi.fn(async (_text: string) => {});
    const back = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 600 * HOUR),
      send,
      store,
      now: () => NOW,
    });
    const same = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 600 * HOUR),
      send,
      store,
      now: () => NOW + HOUR,
    });
    const gone = await runModelLoginWatch({
      readCreds: async () => ({}),
      send,
      store,
      now: () => NOW + 2 * HOUR,
    });
    expect([back.sent, same.sent, gone.sent]).toEqual([false, false, false]);
    expect(send).not.toHaveBeenCalled();
    expect(values.get("end_seen")).toBe(NOW + 600 * HOUR);
  });

  it("a failed confirmation keeps the old end date, and the next tick sends it", async () => {
    const { store, values } = fakeStore({ end_seen: NOW + 100 * HOUR });
    const readCreds = async () => creds(NEW_END);
    await expect(
      runModelLoginWatch({
        readCreds,
        send: async () => {
          throw new Error("no channel");
        },
        store,
        now: () => NOW,
      }),
    ).rejects.toThrow("no channel");
    expect(values.get("end_seen")).toBe(NOW + 100 * HOUR);
    const send = vi.fn(async (_text: string) => {});
    const retry = await runModelLoginWatch({
      readCreds,
      send,
      store,
      now: () => NOW + HOUR,
    });
    expect(retry).toEqual({ state: "ok", sent: true });
    expect(send.mock.calls[0][0]).toBe(RENEWED);
    expect(values.get("end_seen")).toBe(NEW_END);
  });

  it("a dead login followed by a new login is confirmed", async () => {
    const { store } = fakeStore();
    const send = vi.fn(async (_text: string) => {});
    await runModelLoginWatch({
      readCreds: async () => creds(NOW + 2 * HOUR, ""),
      send,
      store,
      now: () => NOW,
    });
    const renewed = await runModelLoginWatch({
      readCreds: async () => creds(NEW_END),
      send,
      store,
      now: () => NOW,
    });
    expect(renewed).toEqual({ state: "ok", sent: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toContain("DEAD");
    expect(send.mock.calls[1][0]).toBe(RENEWED);
  });

  it("a later end date on a dead login sends only the DEAD warning", async () => {
    const { store, values } = fakeStore({ end_seen: NOW + HOUR });
    const send = vi.fn(async (_text: string) => {});
    const result = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 500 * HOUR, ""),
      send,
      store,
      now: () => NOW,
    });
    expect(result).toEqual({ state: "dead", sent: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toContain("DEAD");
    expect(values.get("end_seen")).toBe(NOW + 500 * HOUR);
  });

  it("an unreadable store: warnings as before, no throw, no confirmation", async () => {
    const { store, sw } = fakeStore({ end_seen: NOW + 100 * HOUR });
    sw.failLoad = true;
    const send = vi.fn(async (_text: string) => {});
    const warned = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 72 * HOUR),
      send,
      store,
      now: () => NOW,
    });
    const throttled = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 72 * HOUR),
      send,
      store,
      now: () => NOW + 23 * HOUR,
    });
    const renewed = await runModelLoginWatch({
      readCreds: async () => creds(NEW_END),
      send,
      store,
      now: () => NOW + 24 * HOUR,
    });
    expect([warned.sent, throttled.sent, renewed.sent]).toEqual([true, false, false]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "[model-login-watch] state not read: synthetic: store unreadable",
    );
  });

  it("an unwritable store: the warning goes out, no throw, one confirmation per process", async () => {
    const { store, sw } = fakeStore({ end_seen: NOW + 100 * HOUR });
    sw.failSave = true;
    const send = vi.fn(async (_text: string) => {});
    const warned = await runModelLoginWatch({
      readCreds: async () => creds(NOW + 72 * HOUR),
      send,
      store,
      now: () => NOW,
    });
    expect(warned).toEqual({ state: "expiring", sent: true });
    const first = await runModelLoginWatch({
      readCreds: async () => creds(NEW_END),
      send,
      store,
      now: () => NOW + HOUR,
    });
    const second = await runModelLoginWatch({
      readCreds: async () => creds(NEW_END),
      send,
      store,
      now: () => NOW + 2 * HOUR,
    });
    expect([first.sent, second.sent]).toEqual([true, false]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toBe(RENEWED);
    expect(warn).toHaveBeenCalledWith(
      "[model-login-watch] state not saved: synthetic: store unwritable",
    );
  });

  it("the default store keeps the throttle across a restart and holds numbers only", async () => {
    const db = new Database(":memory:");
    dbHolder.db = db;
    try {
      const send = vi.fn(async (_text: string) => {});
      const readCreds = async () => creds(NOW + 72 * HOUR);
      await runModelLoginWatch({ readCreds, send, now: () => NOW });
      _resetLoginWatchState();
      const again = await runModelLoginWatch({
        readCreds,
        send,
        now: () => NOW + 23 * HOUR,
      });
      expect(again.sent).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      const rows = db
        .prepare(
          "SELECT name, typeof(value) AS kind FROM model_login_watch ORDER BY name",
        )
        .all();
      expect(rows).toEqual([
        { name: "end_seen", kind: "integer" },
        { name: "expiring_sent_at", kind: "integer" },
        { name: "expiring_sent_end", kind: "integer" },
      ]);
    } finally {
      db.close();
    }
  });
});
