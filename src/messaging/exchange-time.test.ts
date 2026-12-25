import { afterEach, describe, expect, it, vi } from "vitest";
import { storedExchangeMs } from "./exchange-time.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

/** 20,454 days (2026-01-01) + 03:04:05. */
const BASE = 1_767_236_645_000;

describe("storedExchangeMs", () => {
  it.each([
    ["the store's own form", "2026-01-01 03:04:05", BASE],
    ["fractional seconds", "2026-01-01 03:04:05.250", BASE + 250],
    ["a T separator without a zone", "2026-01-01T03:04:05", BASE],
    ["an ISO string with Z", "2026-01-01T03:04:05.250Z", BASE + 250],
    // 19,782 days (2024-02-29) + 03:04:05.
    ["a leap day in a leap year", "2024-02-29 03:04:05", 1_709_175_845_000],
    // 20,454 days + 23:59:59.
    ["the last second of a day", "2026-01-01 23:59:59", 1_767_311_999_000],
  ])("reads %s as UTC", (_name, stored, ms) => {
    expect(storedExchangeMs(stored)).toBe(ms);
  });

  it.each(["America/Mexico_City", "Asia/Tokyo"])(
    "gives the same time when the process runs in %s",
    (zone) => {
      vi.stubEnv("TZ", zone);
      expect(new Date(BASE).getTimezoneOffset()).not.toBe(0);
      expect(storedExchangeMs("2026-01-01 03:04:05")).toBe(BASE);
      expect(storedExchangeMs("2026-01-01T03:04:05")).toBe(BASE);
    },
  );

  it.each([
    [undefined],
    [null],
    [""],
    ["zz"],
    ["zz 1"],
    ["2026-01-01"],
    ["2026-13-01 03:04:05"],
    ["2026-01-01 03:04:05 zz"],
    ["2026-02-30 03:04:05"],
    ["2026-04-31 03:04:05"],
    ["2026-02-29 03:04:05"],
    ["2026-12-24 24:00:00"],
    ["2026-12-24 23:59:60"],
  ])("gives nothing for %j", (stored) => {
    expect(storedExchangeMs(stored)).toBeUndefined();
  });
});
