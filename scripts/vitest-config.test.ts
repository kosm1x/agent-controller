/**
 * vitest.config.ts — the runner's cache folder (Vite's cacheDir, where the
 * results and durations cache is kept) is an absolute path in the system temp
 * folder, outside the checkout and outside any node_modules folder.
 */
import { describe, it, expect } from "vitest";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../vitest.config.js";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = (config as { cacheDir?: unknown }).cacheDir;

describe("vitest.config.ts — cacheDir", () => {
  it("is set to an absolute path", () => {
    expect(typeof cacheDir).toBe("string");
    expect(isAbsolute(cacheDir as string)).toBe(true);
  });

  it("is outside the repository", () => {
    const rel = relative(REPO, resolve(REPO, cacheDir as string));
    const outside =
      rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    expect(outside).toBe(true);
  });

  it("is a folder inside the system temp folder", () => {
    expect((cacheDir as string).startsWith(`${tmpdir()}${sep}`)).toBe(true);
  });

  it("names no node_modules folder", () => {
    expect((cacheDir as string).split(sep)).not.toContain("node_modules");
  });
});
