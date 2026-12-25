/**
 * Timezone helper tests — covers `toIsoUtc` (the A1 briefing fix) and the
 * `nowMexDate`/`nowMexTime` output shapes the LLM's `[Hoy: …]` block depends on.
 */

import { afterEach, describe, it, expect, vi } from "vitest";
import {
  dropCutDayTag,
  toIsoUtc,
  mexDay,
  mexDayTag,
  mexMonth,
  nowMexDate,
  nowMexTime,
} from "./timezone.js";

describe("toIsoUtc", () => {
  it("returns null for empty / null / undefined input", () => {
    expect(toIsoUtc(null)).toBeNull();
    expect(toIsoUtc(undefined)).toBeNull();
    expect(toIsoUtc("")).toBeNull();
  });

  it("normalizes a SQLite datetime('now') string to strict ISO", () => {
    // The exact form that broke the 2026-05-22 morning briefing.
    expect(toIsoUtc("2026-05-22 06:00:00")).toBe("2026-05-22T06:00:00.000Z");
  });

  it("passes an already-ISO Z string through unchanged", () => {
    expect(toIsoUtc("2026-05-22T06:00:00.000Z")).toBe(
      "2026-05-22T06:00:00.000Z",
    );
  });

  it("converts an offset timestamp to UTC", () => {
    expect(toIsoUtc("2026-04-17T16:00:00-04:00")).toBe(
      "2026-04-17T20:00:00.000Z",
    );
  });

  it("returns null for an unparseable timestamp", () => {
    expect(toIsoUtc("garbage")).toBeNull();
    expect(toIsoUtc("2026-13-99 99:99:99")).toBeNull();
  });
});

describe("mexDay / mexMonth / mexDayTag", () => {
  it("a time stored at 03:00 UTC is the previous day in Mexico City", () => {
    expect(mexDay("2026-03-15 03:00:00")).toBe("2026-03-14");
    expect(mexDay(Date.UTC(2026, 2, 15, 3, 0, 0))).toBe("2026-03-14");
    expect(mexDayTag("2026-03-15 03:00:00")).toBe("[2026-03-14] ");
    expect(mexMonth("2026-04-01 03:00:00")).toBe("2026-03");
  });

  it("a time stored at 18:00 UTC is the same day", () => {
    expect(mexDay("2026-03-15 18:00:00")).toBe("2026-03-15");
    expect(mexDay("2026-03-15T18:00:00.000Z")).toBe("2026-03-15");
    expect(mexDay(Date.UTC(2026, 2, 15, 18, 0, 0))).toBe("2026-03-15");
    expect(mexMonth("2026-04-01 18:00:00")).toBe("2026-04");
  });

  it("a missing or unparseable time gives no day, no month and an empty tag", () => {
    for (const stored of [null, undefined, "", "garbage", NaN, Infinity]) {
      expect(mexDay(stored)).toBeNull();
      expect(mexMonth(stored)).toBeNull();
      expect(mexDayTag(stored)).toBe("");
    }
  });

  it("a zero or negative time gives no day, no month and an empty tag", () => {
    for (const stored of [0, -0, -1, -86_400_000, "1970-01-01 00:00:00", "1969-12-31 18:00:00"]) {
      expect(mexDay(stored), String(stored)).toBeNull();
      expect(mexMonth(stored), String(stored)).toBeNull();
      expect(mexDayTag(stored), String(stored)).toBe("");
    }
  });

  it("a date alone is that same day", () => {
    expect(mexDay("2026-03-15")).toBe("2026-03-15");
    expect(mexDayTag("2026-03-15")).toBe("[2026-03-15] ");
    expect(mexMonth("2026-04-01")).toBe("2026-04");
    expect(mexDay("2026-13-99")).toBeNull();
  });

  it("an ISO string with an offset is read at that offset", () => {
    expect(mexDay("2026-03-15T03:00:00+09:00")).toBe("2026-03-14");
    expect(mexDay("2026-03-15T01:00:00-06:00")).toBe("2026-03-15");
    expect(mexDay("2026-03-15T01:00:00-0600")).toBe("2026-03-15");
  });
});

describe("mexDay in a process of another zone", () => {
  /** Minutes behind UTC of the process zone, on the day the cases use. */
  const processOffset = () => new Date(Date.UTC(2026, 2, 15, 3)).getTimezoneOffset();
  const ownOffset = processOffset();
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ["UTC", 0],
    ["America/Mexico_City", 360],
    ["Asia/Tokyo", -540],
  ])("%s: an ISO string without zone or offset is read as UTC, a date alone is that day", (zone, offset) => {
    vi.stubEnv("TZ", zone);
    expect(processOffset()).toBe(offset);
    expect(mexDay("2026-03-15T03:00:00")).toBe("2026-03-14");
    expect(mexDay("2026-03-15T03:00:00.000")).toBe("2026-03-14");
    expect(mexDay("2026-03-15T06:00:00")).toBe("2026-03-15");
    expect(mexDay("2026-03-15 03:00:00")).toBe("2026-03-14");
    expect(mexDay("2026-03-15")).toBe("2026-03-15");
  });

  it("the process is back in its own zone afterwards", () => {
    expect(processOffset()).toBe(ownOffset);
  });
});

describe("dropCutDayTag", () => {
  it("removes an unclosed piece of a bracketed date from the end", () => {
    for (const piece of ["[2", "[2026", "[2026-", "[2026-03", "[2026-03-1", "[2026-03-14"]) {
      expect(dropCutDayTag(`- uno\n- ${piece}`), piece).toBe("- uno\n- ");
    }
  });

  it("leaves every other ending alone", () => {
    for (const text of ["", "- uno", "- [2026-03-14]", "- [2026-03-14] uno", "- [nota 14", "- [", "2026-03-14", "[12345678901"]) {
      expect(dropCutDayTag(text), text).toBe(text);
    }
  });
});

describe("nowMexDate", () => {
  it("emits ISO date + Spanish weekday in parens", () => {
    // e.g. "2026-05-22 (viernes)" — ISO anchor the system prompt expects.
    expect(nowMexDate()).toMatch(/^\d{4}-\d{2}-\d{2} \(\p{L}+\)$/u);
  });
});

describe("nowMexTime", () => {
  it("emits 24-hour HH:MM", () => {
    expect(nowMexTime()).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
  });
});

describe("nowMexDate and nowMexTime of a given moment", () => {
  it("are that moment's date, weekday and time in Mexico City", () => {
    const moment = new Date(Date.UTC(2026, 2, 15, 3, 7));
    expect(nowMexDate(moment)).toBe("2026-03-14 (sábado)");
    expect(nowMexTime(moment)).toBe("21:07");
  });
});
