/**
 * scripts/private-settings.ts — the operator's check. Each test builds a
 * throwaway repository root holding data/private/settings.json and runs the
 * check's logic against it; the real repository is never read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPrivateSettings } from "./private-settings.js";
import { PRIVATE_SETTINGS_CATALOGUE } from "../src/lib/private-settings.js";

const NAME = "Quillonmadeup";
const MAIL = "made-up-check@example.com";
const UNKNOWN = "unknowncheckmadeup";
const feature = (key: string): string => PRIVATE_SETTINGS_CATALOGUE.find((e) => e.key === key)!.feature;

let root = "";
const folder = (): string => join(root, "data/private");
const file = (): string => join(folder(), "settings.json");

function writeSettings(values: Record<string, unknown>, fileMode = 0o600, folderMode = 0o700): void {
  mkdirSync(folder(), { recursive: true });
  chmodSync(folder(), folderMode);
  writeFileSync(file(), JSON.stringify({ version: 1, values }));
  chmodSync(file(), fileMode);
}

function expectNoValue(lines: string[]): void {
  for (const line of lines) for (const v of [NAME, MAIL, UNKNOWN]) expect(line).not.toContain(v);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "private-settings-check-"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe("private-settings check", () => {
  it("passes with exit 0 when every key is present and the bits are right", () => {
    writeSettings({ "operator.name": NAME, "operator.mail": MAIL, "extra.key": UNKNOWN });
    const r = checkPrivateSettings(root);
    expect(r.lines).toEqual([
      `[private-settings] operator.name: present (${feature("operator.name")})`,
      `[private-settings] operator.mail: present (${feature("operator.mail")})`,
      "[private-settings] folder data/private: mode 0700 ok",
      "[private-settings] file data/private/settings.json: mode 0600 ok",
      "[private-settings] summary: 2 of 2 keys present; permissions ok",
    ]);
    expect(r.status).toBe(0);
    expectNoValue(r.lines);
  });

  it("names an absent and a malformed key and exits 1", () => {
    writeSettings({ "operator.mail": "", "extra.key": UNKNOWN });
    const r = checkPrivateSettings(root);
    expect(r.lines.slice(0, 2)).toEqual([
      `[private-settings] operator.name: absent (${feature("operator.name")})`,
      `[private-settings] operator.mail: malformed (${feature("operator.mail")})`,
    ]);
    expect(r.lines[4]).toBe("[private-settings] summary: 0 of 2 keys present; permissions ok");
    expect(r.status).toBe(1);
    expectNoValue(r.lines);
  });

  it("refuses a file open to group or others: every key absent, exit 1", () => {
    writeSettings({ "operator.name": NAME, "operator.mail": MAIL }, 0o640);
    const r = checkPrivateSettings(root);
    expect(r.lines.slice(0, 2).every((l) => l.includes(": absent ("))).toBe(true);
    expect(r.lines[3]).toBe(
      "[private-settings] file data/private/settings.json: mode 0640, open to group or others (chmod 600)",
    );
    expect(r.lines[4]).toBe(
      "[private-settings] summary: 0 of 2 keys present; permissions wrong; file not used: open to group or others (mode 0640; chmod 600)",
    );
    expect(r.status).toBe(1);
    expectNoValue(r.lines);
  });

  it("flags a folder open to group or others even when the file is good, exit 1", () => {
    writeSettings({ "operator.name": NAME, "operator.mail": MAIL }, 0o600, 0o755);
    const r = checkPrivateSettings(root);
    expect(r.lines[2]).toBe("[private-settings] folder data/private: mode 0755, open to group or others (chmod 700)");
    expect(r.lines[4]).toBe("[private-settings] summary: 2 of 2 keys present; permissions wrong");
    expect(r.status).toBe(1);
    expectNoValue(r.lines);
  });

  it("reports a missing folder and file, exit 1", () => {
    const r = checkPrivateSettings(root);
    expect(r.lines.slice(2)).toEqual([
      "[private-settings] folder data/private: missing",
      "[private-settings] file data/private/settings.json: missing",
      "[private-settings] summary: 0 of 2 keys present; permissions wrong; file not used: missing",
    ]);
    expect(r.status).toBe(1);
  });
});
