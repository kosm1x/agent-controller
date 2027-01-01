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
const dbHolder = vi.hoisted(() => {
  // The operator's zone is read at import time: pin it, whatever the machine has.
  process.env.RITUALS_TIMEZONE = "America/Mexico_City";
  return { db: undefined as unknown };
});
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
  "🟢 La sesión de Jarvis con su modelo de IA se renovó y dura hasta el vie 13 de nov 03:45 (tu hora local). No tienes que renovarla ahora: te llegará un aviso cuando falten 3 días o menos, o si termina antes.";
const DEAD =
  "🔴 La sesión de Jarvis con su modelo de IA terminó. Jarvis puede no responder o responder peor hasta que la renueves. Hazlo cuanto antes, aunque siga respondiendo: en la terminal del servidor escribe `claude /login` y sigue los pasos que aparecen.";

// A renewal that ends inside the warning window: 19 h after NOW.
const SHORT_END = NOW + 19 * HOUR;
const RENEWED_SHORT =
  "🟢 La sesión de Jarvis con su modelo de IA se renovó, pero solo dura hasta el vie 16 de oct 04:30 (tu hora local). Después, Jarvis puede no responder. Renuévala otra vez antes de esa hora: escribe `claude /login` en la terminal del servidor y sigue los pasos que aparecen.";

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
      "🟡 La sesión de Jarvis con su modelo de IA termina el dom 18 de oct 09:30 (tu hora local). Después, Jarvis puede no responder o responder peor hasta que la renueves. Hazlo antes de esa hora: escribe `claude /login` en la terminal del servidor y sigue los pasos que aparecen.",
    );
    expect(send.mock.calls[1][0]).toContain("termina el dom 18 de oct 09:30 (");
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
    expect(send.mock.calls[1][0]).toBe(DEAD);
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

  it("the renewal text names the end date in the operator's zone and no time left", () => {
    expect(formatRenewedMessage(NEW_END, NOW)).toBe(RENEWED);
  });

  it("a renewal that ends inside the warning window says so and carries the step", () => {
    expect(formatRenewedMessage(SHORT_END, NOW)).toBe(RENEWED_SHORT);
  });

  it("the two renewal texts change over exactly where the expiry warning starts", () => {
    for (const ms of [HOUR / 2, 19 * HOUR, 71 * HOUR, 72 * HOUR]) {
      expect(classifyLogin(creds(NOW + ms), NOW).kind).toBe("expiring");
      const text = formatRenewedMessage(NOW + ms, NOW);
      expect(text).toContain("Renuévala otra vez antes de esa hora");
      expect(text).not.toMatch(/No tienes que|con normalidad/);
    }
    for (const ms of [72 * HOUR + 1, 73 * HOUR, 29 * 24 * HOUR]) {
      expect(classifyLogin(creds(NOW + ms), NOW).kind).toBe("ok");
      const text = formatRenewedMessage(NOW + ms, NOW);
      expect(text).toContain("No tienes que renovarla ahora");
      expect(text).not.toMatch(/solo dura|Renuévala/);
    }
  });

  it("the days promised in the renewal text are the days the warning really starts at", () => {
    // Measured through classifyLogin, so the sentence has to follow the window.
    let hours = 0;
    while (classifyLogin(creds(NOW + (hours + 1) * HOUR), NOW).kind === "expiring") hours++;
    expect(formatRenewedMessage(NEW_END, NOW)).toContain(
      `cuando falten ${hours / 24} días o menos, `,
    );
  });

  it("the end time follows the configured zone, not the default one", async () => {
    vi.stubEnv("RITUALS_TIMEZONE", "Asia/Tokyo");
    vi.resetModules();
    try {
      const tokyo = await import("./model-login-watch.js");
      // 2026-10-16 10:30 UTC is 19:30 in Tokyo and 04:30 in Mexico City.
      expect(
        tokyo.formatLoginMessage({ kind: "expiring", expiresAt: SHORT_END }, NOW),
      ).toContain("termina el vie 16 de oct 19:30 (tu hora local)");
      expect(tokyo.formatRenewedMessage(SHORT_END, NOW)).toContain(
        "hasta el vie 16 de oct 19:30 (tu hora local)",
      );
      // 2026-11-13 09:45 UTC is 18:45 in Tokyo.
      expect(tokyo.formatRenewedMessage(NEW_END, NOW)).toContain(
        "hasta el vie 13 de nov 18:45 (tu hora local)",
      );
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("no text states as certain that Jarvis stops answering (another provider line may answer)", () => {
    const texts = [
      formatLoginMessage({ kind: "dead" }, NOW),
      formatLoginMessage({ kind: "expiring", expiresAt: SHORT_END }, NOW),
      formatRenewedMessage(SHORT_END, NOW),
    ];
    for (const text of texts) {
      expect(text).toContain("Jarvis puede no responder");
      expect(text).not.toMatch(/no puede responder|dejará de|no responderá/);
    }
  });

  const expiring = (ms: number, now = NOW) =>
    formatLoginMessage({ kind: "expiring", expiresAt: now + ms }, now);

  const MINUTE = 60_000;
  // A count of hours or days anywhere: cut down, it contradicts the date beside it.
  const DURATION = /\d+ (horas?|días?)|menos de un/;

  it.each([
    [HOUR / 2, "jue 15 de oct 10:00"],
    [2 * HOUR - MINUTE, "jue 15 de oct 11:29"],
    [2 * HOUR, "jue 15 de oct 11:30"],
    [72 * HOUR, "dom 18 de oct 09:30"],
  ])("the expiry text says when it ends and no time left: %d ms is %s", (ms, when) => {
    const text = expiring(ms);
    expect(text).toContain(` termina el ${when} (tu hora local). `);
    expect(text).not.toMatch(DURATION);
  });

  it.each([
    [48 * HOUR - MINUTE, "sáb 17 de oct 09:29"],
    [72 * HOUR - MINUTE, "dom 18 de oct 09:29"],
  ])("the short renewal text says when it ends and no time left: %d ms is %s", (ms, when) => {
    const text = formatRenewedMessage(NOW + ms, NOW);
    expect(text).toContain(` solo dura hasta el ${when} (tu hora local). `);
    expect(text).not.toMatch(DURATION);
    expect(text.split(" (tu hora local)")[0]).not.toMatch(/\b(días?|horas?)\b/);
  });

  it.each([
    [96 * HOUR - MINUTE, "lun 19 de oct 09:29"],
    [29 * 24 * HOUR, "vie 13 de nov 09:30"],
  ])("the full renewal text says when it ends; its only days are the window's: %d ms is %s", (ms, when) => {
    const text = formatRenewedMessage(NOW + ms, NOW);
    expect(text).toContain(` se renovó y dura hasta el ${when} (tu hora local). `);
    expect(text.split("hasta el")[0]).not.toMatch(/\d|\b(días?|horas?)\b/);
    expect(text.match(/\d+ (horas?|días?)/g)).toEqual(["3 días"]);
  });

  it("the full renewal text speaks only of renewing, and of an earlier end too", () => {
    for (const ms of [72 * HOUR + 1, 29 * 24 * HOUR]) {
      const text = formatRenewedMessage(NOW + ms, NOW);
      expect(text).not.toMatch(/responde|normalidad|hacer nada/);
      expect(text).toContain("No tienes que renovarla ahora: ");
      expect(text).toMatch(/ días o menos, o si termina antes\.$/);
    }
  });

  it("the end time is the operator's: its local date, not the UTC one", () => {
    // 2026-10-17 04:30 UTC is still Friday the 16th, 22:30, in Mexico City.
    const end = Date.UTC(2026, 9, 17, 4, 30);
    expect(formatLoginMessage({ kind: "expiring", expiresAt: end }, NOW)).toContain(
      "termina el vie 16 de oct 22:30 (tu hora local)",
    );
    expect(formatRenewedMessage(end, NOW)).toContain(
      "hasta el vie 16 de oct 22:30 (tu hora local)",
    );
    // Local midnight belongs to the day that starts.
    const midnight = Date.UTC(2026, 9, 17, 6, 0);
    expect(formatRenewedMessage(midnight, NOW)).toContain("sáb 17 de oct 00:00");
  });

  it("every text is short plain Spanish with its what-to-do; a command is there once and never last", () => {
    const dead = formatLoginMessage({ kind: "dead" }, NOW);
    const soon = expiring(71 * HOUR);
    const soonest = expiring(HOUR / 2);
    const renewed = formatRenewedMessage(NEW_END, NOW);
    const short = formatRenewedMessage(SHORT_END, NOW);
    expect(dead).toMatch(/^🔴 .*terminó.*Hazlo cuanto antes, /);
    expect(soon).toMatch(/^🟡 .*termina el .*Hazlo antes de esa hora: /);
    expect(short).toMatch(/^🟢 .*se renovó, pero solo dura .*Renuévala otra vez antes de esa hora: /);
    expect(renewed).toMatch(/^🟢 .*se renovó.*No tienes que renovarla ahora/);
    for (const text of [dead, soon, soonest, short]) {
      expect(text.split("claude /login")).toHaveLength(2);
      expect(text).toMatch(/`claude \/login`.* sigue los pasos que aparecen\.$/);
    }
    // Nothing to do after a full renewal, so nothing to type.
    expect(renewed).not.toMatch(/claude|`|\//);
    for (const text of [dead, soon, soonest, renewed, short]) {
      expect(text.length).toBeLessThan(300);
      expect(text.replace("claude /login", "")).not.toMatch(
        /\b(model|login|dead|expires?|renewed|good|until|days?|h|run|on|the|VPS|before|then|after|every|call|fails|UTC)\b/i,
      );
      expect(text).not.toMatch(/[*_[<&]/);
    }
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
    expect(send.mock.calls[0][0]).toBe(DEAD);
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
    expect(send.mock.calls[0][0]).toContain("termina el sáb 17 de oct 01:30 (");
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

  it("a short renewal right after an expiry warning: the one text that goes out carries the step", async () => {
    const { store } = fakeStore({ end_seen: NOW + 10 * HOUR });
    const send = vi.fn(async (_text: string) => {});
    await runModelLoginWatch({
      readCreds: async () => creds(NOW + 10 * HOUR),
      send,
      store,
      now: () => NOW - HOUR,
    });
    const renewed = await runModelLoginWatch({
      readCreds: async () => creds(SHORT_END),
      send,
      store,
      now: () => NOW,
    });
    expect(renewed).toEqual({ state: "expiring", sent: true });
    // The expiry warning is throttled here, so only the renewal text went out.
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toBe(RENEWED_SHORT);
  });

  it("a short renewal with no recent warning: both texts go out and neither says nothing is needed", async () => {
    const { store } = fakeStore({ end_seen: NOW + 10 * HOUR });
    const send = vi.fn(async (_text: string) => {});
    await runModelLoginWatch({
      readCreds: async () => creds(SHORT_END),
      send,
      store,
      now: () => NOW,
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toContain("🟡 ");
    expect(send.mock.calls[1][0]).toBe(RENEWED_SHORT);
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
    expect(send.mock.calls[0][0]).toBe(DEAD);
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
    expect(send.mock.calls[0][0]).toBe(DEAD);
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
