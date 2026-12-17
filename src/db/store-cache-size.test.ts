/**
 * The store connection's page-cache ceiling follows the size of the store
 * file: a floor for small or unknown sizes, the file size plus a quarter
 * above it, and a fixed ceiling for very large files.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { closeDatabase, initDatabase, storeCacheKib } from "./index.js";

const FLOOR = 64000;
const CEILING = 1572864;
const MiB = 1024 * 1024;

describe("storeCacheKib", () => {
  it("returns the floor for 0, negative, NaN and infinite sizes", () => {
    for (const bytes of [0, -1, -5 * MiB, Number.NaN, Infinity, -Infinity]) {
      expect(storeCacheKib(bytes), String(bytes)).toBe(FLOOR);
    }
  });

  it("returns the floor for a small file", () => {
    expect(storeCacheKib(1 * MiB)).toBe(FLOOR);
  });

  it("leaves the floor exactly where the file plus a quarter passes it", () => {
    // 52428800 bytes * 1.25 / 1024 = 64000 KiB exactly.
    expect(storeCacheKib(52428800)).toBe(FLOOR);
    expect(storeCacheKib(52428801)).toBe(FLOOR + 1);
  });

  it("covers a 543 MB file with a quarter of headroom", () => {
    expect(storeCacheKib(543 * MiB)).toBe(Math.ceil((543 * 1024 * 1024 * 1.25) / 1024));
    expect(storeCacheKib(1024 * MiB)).toBe(1310720);
  });

  it("stops at the ceiling for a file whose computed value passes it", () => {
    // 1288490188 bytes * 1.25 / 1024 rounds up to the ceiling itself.
    expect(storeCacheKib(1288490188)).toBe(CEILING);
    expect(storeCacheKib(1288490189)).toBe(CEILING);
    expect(storeCacheKib(2 * 1024 * MiB)).toBe(CEILING);
    expect(storeCacheKib(2 ** 40)).toBe(CEILING);
  });

  it("always returns an integer", () => {
    for (const bytes of [1, 1023, 52428801, 100 * MiB + 7, 543 * MiB + 3, 1288490189, 2 ** 40 + 1]) {
      expect(Number.isInteger(storeCacheKib(bytes)), String(bytes)).toBe(true);
    }
  });
});

describe("the opened store's cache_size", () => {
  let dir: string | null = null;

  afterEach(() => {
    closeDatabase();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  /** A database file in the test's own temp folder, padded with one blob of `padBytes`. */
  function makeStore(padBytes: number): string {
    dir = mkdtempSync(join(tmpdir(), "store-cache-"));
    const path = join(dir, "store.db");
    const raw = new BetterSqlite3(path);
    raw.exec("CREATE TABLE pad (b BLOB)");
    if (padBytes > 0) raw.prepare("INSERT INTO pad VALUES (zeroblob(?))").run(padBytes);
    raw.close();
    return path;
  }

  it("a small file opens with the floor", () => {
    const path = makeStore(0);
    const before = statSync(path).size;
    expect(storeCacheKib(before)).toBe(FLOOR);
    const db = initDatabase(path);
    expect(db.pragma("cache_size", { simple: true })).toBe(-FLOOR);
  });

  it("a file above the floor opens with the ceiling computed from its size before the open", () => {
    const path = makeStore(56 * MiB);
    const before = statSync(path).size;
    // The file is large enough that the computed value is above the floor.
    expect(storeCacheKib(before)).toBeGreaterThan(FLOOR);
    const db = initDatabase(path);
    expect(db.pragma("cache_size", { simple: true })).toBe(-storeCacheKib(before));
  });

  it("an in-memory store opens with the floor", () => {
    const db = initDatabase(":memory:");
    expect(db.pragma("cache_size", { simple: true })).toBe(-FLOOR);
  });
});
