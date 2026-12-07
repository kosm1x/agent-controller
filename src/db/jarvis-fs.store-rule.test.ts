/**
 * The notes store installs the mailbox-password store rule itself: a process
 * that writes a note through jarvis-fs withholds a value whose fingerprint is
 * in the seen table of its open database. This file loads the rule only
 * through jarvis-fs. In-memory database, temp mirror folder, synthetic values.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "./index.js";
import { getFile, upsertFile } from "./jarvis-fs.js";
import {
  PASSWORD_WITHHELD_PLACEHOLDER,
  passwordFingerprint,
} from "../lib/v8-4/password-gate.js";

// The vector and Drive copies stay off (no key, no folder); put back in afterAll.
const saved = vi.hoisted(() => {
  const s = {
    COMMIT_DB_KEY: process.env.COMMIT_DB_KEY,
    DRIVE_KB_FOLDER_ID: process.env.DRIVE_KB_FOLDER_ID,
    JARVIS_KB_MIRROR_DIR: process.env.JARVIS_KB_MIRROR_DIR,
  };
  delete process.env.COMMIT_DB_KEY;
  delete process.env.DRIVE_KB_FOLDER_ID;
  return s;
});

const PW = "FakeTestPassWordXYZ2345";
const P = PASSWORD_WITHHELD_PLACEHOLDER;
let kbDir: string;

beforeEach(() => {
  kbDir = mkdtempSync(join(tmpdir(), "mc-jarvis-fs-store-rule-"));
  process.env.JARVIS_KB_MIRROR_DIR = kbDir;
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
  vi.restoreAllMocks();
  rmSync(kbDir, { recursive: true, force: true });
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** The stored row's texts and the mirror file's text for one note. */
function stored(path: string) {
  const row = getFile(path)!;
  return {
    content: row.content,
    title: row.title,
    condition: row.condition,
    mirror: readFileSync(join(kbDir, path), "utf-8"),
  };
}

describe("store rule installed by the notes store", () => {
  it("a seen value is withheld in the stored content, title, condition and mirror file", () => {
    getDatabase()
      .prepare("INSERT INTO mailbox_password_seen (fingerprint) VALUES (?)")
      .run(passwordFingerprint(PW));
    const path = "workspace/notes/store-rule.md";
    upsertFile(path, `Buzón ${PW}`, `la contraseña es ${PW}`, [], "conditional", 50, `coding ${PW}`);
    expect(stored(path)).toEqual({
      content: `la contraseña es ${P}`,
      title: `Buzón ${P}`,
      condition: `coding ${P}`,
      mirror: `la contraseña es ${P}`,
    });
  });

  it("with nothing seen, the note is stored as given and nothing is warned", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const path = "workspace/notes/nothing-seen.md";
    upsertFile(path, `Buzón ${PW}`, `la contraseña es ${PW}`, [], "conditional", 50, `coding ${PW}`);
    expect({ ...stored(path), warned: warn.mock.calls.length }).toEqual({
      content: `la contraseña es ${PW}`,
      title: `Buzón ${PW}`,
      condition: `coding ${PW}`,
      mirror: `la contraseña es ${PW}`,
      warned: 0,
    });
  });
});
