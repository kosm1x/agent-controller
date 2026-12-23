/**
 * Tests for the memory of handled chat updates: first sight, the restart, the
 * limit, and what happens when the store holds something else or fails.
 * The store is in memory in every case.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logWarnings = vi.hoisted(() => [] as unknown[][]);
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) => {
      const child = actual.createLogger(module);
      if (module === "handled-updates") {
        vi.spyOn(child, "warn").mockImplementation((...args: unknown[]) => {
          logWarnings.push(args);
        });
      }
      return child;
    },
  };
});

import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { createHandledUpdates } from "./handled-updates.js";

const KEY = "chat_handled_update_ids";

function storeValue(value: string): void {
  getDatabase()
    .prepare("INSERT INTO safeguard_state (key, value) VALUES (?, ?)")
    .run(KEY, value);
}

function storedRows(): { key: string; value: string }[] {
  return getDatabase()
    .prepare("SELECT key, value FROM safeguard_state")
    .all() as { key: string; value: string }[];
}

beforeEach(() => {
  logWarnings.length = 0;
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
});

describe("createHandledUpdates", () => {
  it("1: answers true at the first sight of an id and false after it", () => {
    const handled = createHandledUpdates();
    expect(handled.firstSight(501)).toBe(true);
    expect(handled.firstSight(501)).toBe(false);
    expect(logWarnings).toEqual([]);
  });

  it("2: a second instance on the same store still knows the id", () => {
    createHandledUpdates().firstSight(501);
    const afterRestart = createHandledUpdates();
    expect(afterRestart.firstSight(501)).toBe(false);
    expect(afterRestart.firstSight(502)).toBe(true);
  });

  it("3: an unknown id below the newest one is a first sight", () => {
    const handled = createHandledUpdates();
    expect(handled.firstSight(9_000)).toBe(true);
    expect(handled.firstSight(12)).toBe(true);
    expect(handled.firstSight(12)).toBe(false);
    expect(handled.firstSight(9_000)).toBe(false);
  });

  it("4: only the newest ids up to the limit are known", () => {
    const handled = createHandledUpdates(3);
    for (const id of [1, 2, 3, 4]) expect(handled.firstSight(id)).toBe(true);
    for (const id of [2, 3, 4]) expect(handled.firstSight(id)).toBe(false);
    expect(handled.firstSight(1)).toBe(true);
  });

  it("5: keeps one row under one key, a JSON array of the newest 200 numbers", () => {
    const handled = createHandledUpdates();
    const ids = Array.from({ length: 205 }, (_, i) => 700 + i);
    for (const id of ids) handled.firstSight(id);
    const rows = storedRows();
    expect(rows.map((row) => row.key)).toEqual([KEY]);
    expect(JSON.parse(rows[0]!.value)).toEqual(ids.slice(-200));
  });

  it.each([
    // The parser's own error text quotes this value.
    ["not valid JSON", "x501, 502"],
    ["not an array", '{"501":true}'],
    ["an array with a text in it", '[501, "502"]'],
  ])(
    "6: a stored value that is %s starts empty with one warning",
    (_name, value) => {
      storeValue(value);
      const handled = createHandledUpdates();
      expect(handled.firstSight(501)).toBe(true);
      expect(handled.firstSight(501)).toBe(false);
      expect(JSON.parse(storedRows()[0]!.value)).toEqual([501]);
      expect(logWarnings).toHaveLength(1);
      expect(JSON.stringify(logWarnings)).not.toMatch(/50[12]/);
    },
  );

  it("7: without a store it still tells first from second, with one warning", () => {
    closeDatabase();
    const handled = createHandledUpdates();
    expect(handled.firstSight(501)).toBe(true);
    expect(handled.firstSight(501)).toBe(false);
    expect(handled.firstSight(502)).toBe(true);
    expect(logWarnings).toHaveLength(1);
    expect(JSON.stringify(logWarnings)).not.toMatch(/50[12]/);
  });

  it("8: failing writes leave one warning and the ids stay known in memory", () => {
    getDatabase().pragma("query_only = ON");
    const handled = createHandledUpdates();
    for (const id of [501, 502, 503]) {
      expect(handled.firstSight(id)).toBe(true);
    }
    for (const id of [501, 502, 503]) {
      expect(handled.firstSight(id)).toBe(false);
    }
    expect(storedRows()).toEqual([]);
    expect(logWarnings).toHaveLength(1);
    expect(JSON.stringify(logWarnings)).not.toMatch(/50[123]/);
  });
});
