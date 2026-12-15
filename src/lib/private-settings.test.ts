/**
 * src/lib/private-settings.ts — the private settings reader. Every file row
 * writes its own settings file in a throwaway folder; the host file is never
 * read (under the runner the getter answers only from the test hook).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PRIVATE_SETTINGS_CATALOGUE,
  PRIVATE_SETTINGS_MAX_BYTES,
  getPrivateSetting,
  privateSettingsFrom,
  readPrivateSettingsFile,
  setPrivateSettingsForTest,
} from "./private-settings.js";
import { PRIVATE_SETTINGS_FIXTURE } from "../test-utils/private-settings-fixture.js";

// At most 10 characters: a parser message quotes about 10 characters after
// the bad token's start, so this name appears in it whole (no-value row).
const NAME = "Zebmadeup";
const MAIL = "made-up-box@example.com";
const UNKNOWN = "unknownmadeuptoken";

let dir = "";
let file = "";
let warn: MockInstance<typeof console.warn>;

function writeSettings(doc: unknown, mode = 0o600): void {
  writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
  chmodSync(file, mode);
}

const warnLines = (): string[] => warn.mock.calls.map((c) => c.map(String).join(" "));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "private-settings-"));
  file = join(dir, "settings.json");
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  setPrivateSettingsForTest(null);
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("readPrivateSettingsFile", () => {
  it("reads every catalogue value from a good file", () => {
    writeSettings({ version: 1, values: { "operator.name": NAME, "operator.mail": MAIL } });
    expect(readPrivateSettingsFile(file)).toEqual({
      ok: true,
      values: { "operator.name": NAME, "operator.mail": MAIL },
      malformed: [],
    });
  });

  it("names a missing file", () => {
    expect(readPrivateSettingsFile(file)).toEqual({ ok: false, failure: "missing" });
  });

  it("names a file that is not valid JSON", () => {
    writeSettings("{ not json");
    expect(readPrivateSettingsFile(file)).toEqual({ ok: false, failure: "not valid JSON" });
  });

  it("names a file of another version", () => {
    writeSettings({ version: 2, values: { "operator.name": NAME } });
    expect(readPrivateSettingsFile(file)).toEqual({ ok: false, failure: "not version 1" });
  });

  it("names a file without a values object", () => {
    writeSettings({ version: 1, values: [NAME] });
    expect(readPrivateSettingsFile(file)).toEqual({ ok: false, failure: "without a values object" });
  });

  it.each([0o040, 0o020, 0o010, 0o004, 0o002, 0o001])(
    "refuses a file with the group or other bit %o set",
    (bit) => {
      writeSettings({ version: 1, values: { "operator.name": NAME } }, 0o600 | bit);
      const read = readPrivateSettingsFile(file);
      expect(read.ok).toBe(false);
      expect(read.ok ? "" : read.failure).toMatch(/^open to group or others \(mode 06\d\d; chmod 600\)$/);
    },
  );

  it.skipIf(process.getuid?.() !== 0)("refuses a file owned by another user", () => {
    writeSettings({ version: 1, values: { "operator.name": NAME } });
    chownSync(file, 54321, 54321);
    expect(readPrivateSettingsFile(file)).toEqual({ ok: false, failure: "not owned by the process user" });
  });

  it("does not follow a link and refuses a folder as not a regular file", () => {
    const real = join(dir, "real.json");
    writeFileSync(real, JSON.stringify({ version: 1, values: { "operator.name": NAME } }));
    chmodSync(real, 0o600);
    symlinkSync(real, file);
    expect(readPrivateSettingsFile(file)).toEqual({ ok: false, failure: "unreadable (ELOOP)" });

    const folder = join(dir, "folder.json");
    mkdirSync(folder, { mode: 0o700 });
    expect(readPrivateSettingsFile(folder)).toEqual({ ok: false, failure: "not a regular file" });
  });

  it("refuses a file over the size cap without parsing it", () => {
    // Not JSON at all: a parse would name it "not valid JSON".
    writeSettings("x".repeat(PRIVATE_SETTINGS_MAX_BYTES + 1));
    expect(readPrivateSettingsFile(file)).toEqual({
      ok: false,
      failure: `larger than ${PRIVATE_SETTINGS_MAX_BYTES} bytes`,
    });
  });

  it("leaves out an absent key, a number and an empty string; ignores unknown keys", () => {
    writeSettings({ version: 1, values: { "operator.name": 42, "operator.mail": "", "extra.key": UNKNOWN } });
    expect(readPrivateSettingsFile(file)).toEqual({
      ok: true,
      values: {},
      malformed: ["operator.name", "operator.mail"],
    });

    writeSettings({ version: 1, values: { "operator.mail": MAIL, "extra.key": UNKNOWN } });
    expect(readPrivateSettingsFile(file)).toEqual({
      ok: true,
      values: { "operator.mail": MAIL },
      malformed: [],
    });
  });
});

describe("privateSettingsFrom — the getter over one file", () => {
  it("writes no line when every key is present", () => {
    writeSettings({ version: 1, values: { "operator.name": NAME, "operator.mail": MAIL } });
    const get = privateSettingsFrom(file);
    expect(get("operator.name")).toBe(NAME);
    expect(get("operator.mail")).toBe(MAIL);
    expect(warnLines()).toEqual([]);
  });

  it("lists each absent key with its feature words in one line", () => {
    writeSettings({ version: 1, values: { "operator.mail": MAIL } });
    const get = privateSettingsFrom(file);
    expect(get("operator.name")).toBeUndefined();
    expect(get("operator.mail")).toBe(MAIL);
    const feature = PRIVATE_SETTINGS_CATALOGUE.find((e) => e.key === "operator.name")!.feature;
    expect(warnLines()).toEqual([`[private-settings] absent: operator.name (${feature})`]);
  });

  it("gives no values for a refused file: one failure line, then every key as absent", () => {
    writeSettings({ version: 1, values: { "operator.name": NAME, "operator.mail": MAIL } }, 0o644);
    const get = privateSettingsFrom(file);
    expect(get("operator.name")).toBeUndefined();
    expect(get("operator.mail")).toBeUndefined();
    const lines = warnLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(`[private-settings] ${file} not used: open to group or others (mode 0644; chmod 600)`);
    for (const { key, feature } of PRIVATE_SETTINGS_CATALOGUE) expect(lines[1]).toContain(`${key} (${feature})`);
  });

  it("never writes a value from the file in any line", () => {
    const values = { "operator.name": NAME, "operator.mail": "", "extra.key": UNKNOWN };
    writeSettings({ version: 1, values });
    privateSettingsFrom(file)("operator.name");
    writeSettings({ version: 1, values: { "operator.name": NAME, "operator.mail": MAIL } }, 0o640);
    privateSettingsFrom(file)("operator.mail");
    // Bad JSON whose bad token is the made-up name itself (unquoted), so a
    // line that quoted the parser's message would carry it.
    writeSettings(`{ "version": 1, "values": { "operator.name": ${NAME} } }`);
    privateSettingsFrom(file)("operator.name");

    const lines = warnLines();
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const v of [NAME, MAIL, UNKNOWN]) {
      for (const line of lines) expect(line).not.toContain(v);
    }
  });

  it("reads the file once: a later call answers without touching the disk", () => {
    writeSettings({ version: 1, values: { "operator.name": NAME, "operator.mail": MAIL } });
    const get = privateSettingsFrom(file);
    expect(get("operator.name")).toBe(NAME);
    rmSync(file);
    expect(get("operator.mail")).toBe(MAIL);
    writeSettings({ version: 1, values: { "operator.name": "Othermadeup" } });
    expect(get("operator.name")).toBe(NAME);
    expect(warnLines()).toEqual([]);
  });
});

describe("getPrivateSetting under the test runner", () => {
  it("answers only from the hook: empty by default, set values, null empties again", () => {
    // The switch compares this exact value; checked before any getter call.
    expect(process.env.VITEST).toBe("true");
    for (const { key } of PRIVATE_SETTINGS_CATALOGUE) expect(getPrivateSetting(key)).toBeUndefined();

    setPrivateSettingsForTest(PRIVATE_SETTINGS_FIXTURE);
    for (const { key } of PRIVATE_SETTINGS_CATALOGUE) {
      expect(getPrivateSetting(key)).toBe(PRIVATE_SETTINGS_FIXTURE[key]);
    }
    setPrivateSettingsForTest({ "operator.name": "Replacedmadeup" });
    expect(getPrivateSetting("operator.name")).toBe("Replacedmadeup");
    expect(getPrivateSetting("operator.mail")).toBeUndefined();

    setPrivateSettingsForTest(null);
    for (const { key } of PRIVATE_SETTINGS_CATALOGUE) expect(getPrivateSetting(key)).toBeUndefined();
    expect(warnLines()).toEqual([]);
  });
});
