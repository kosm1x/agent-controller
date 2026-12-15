/**
 * Private settings: contact details and private names kept out of the code
 * and out of instruction text, in `data/private/settings.json` under the
 * repository root (git-ignored with the rest of `data/`; only the operator
 * writes it, by hand; `npx tsx scripts/private-settings.ts check` reports on it).
 *
 * Format: `{ "version": 1, "values": { "<key>": "<string>", ... } }`. Only the
 * keys of {@link PRIVATE_SETTINGS_CATALOGUE} are read; others are ignored.
 *
 * The file is read once, at the first {@link getPrivateSetting} call, and kept
 * for the life of the process. A file that is missing, unreadable, not a
 * regular file, larger than {@link PRIVATE_SETTINGS_MAX_BYTES}, not owned by
 * the process user, open to group or others, not valid JSON or of another
 * version gives no values and one warning line; nothing here throws or waits,
 * so the service always starts. No line written here carries a value from the
 * file.
 *
 * Under the test runner the file is never read: the getter answers only from
 * {@link setPrivateSettingsForTest} (empty until a test sets values; the
 * stand-in set for tests is src/test-utils/private-settings-fixture.ts).
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Every key the service reads, with what stops working without it. */
export const PRIVATE_SETTINGS_CATALOGUE = [
  { key: "operator.name", feature: "the operator's name in instruction text" },
  { key: "operator.mail", feature: "routine mail to the operator" },
] as const;

export type PrivateSettingKey = (typeof PRIVATE_SETTINGS_CATALOGUE)[number]["key"];
export type PrivateSettingValues = Partial<Record<PrivateSettingKey, string>>;

/** Repository-relative path of the settings file. */
export const PRIVATE_SETTINGS_PATH = "data/private/settings.json";

/** A larger file is refused without being read. */
export const PRIVATE_SETTINGS_MAX_BYTES = 64 * 1024;

/** Repository root: two levels above this module in both `src/lib/` and `dist/lib/`. */
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** What {@link readPrivateSettingsFile} found. `failure` never quotes the file's text. */
export type PrivateSettingsRead =
  | { ok: true; values: PrivateSettingValues; malformed: PrivateSettingKey[] }
  | { ok: false; failure: string };

function unreadable(err: unknown): { ok: false; failure: string } {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === "ENOENT") return { ok: false, failure: "missing" };
  return { ok: false, failure: `unreadable (${typeof code === "string" ? code : "error"})` };
}

/**
 * Read and check one settings file. Opened without following a link and
 * without waiting (a pipe or device never blocks the caller); the type, size,
 * owner and permission bits come from the open file and are checked before
 * any content is read. A catalogue value that is not a non-empty string is
 * left out and listed in `malformed`.
 */
export function readPrivateSettingsFile(file: string): PrivateSettingsRead {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    return unreadable(err);
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, failure: "not a regular file" };
    if (st.size > PRIVATE_SETTINGS_MAX_BYTES) {
      return { ok: false, failure: `larger than ${PRIVATE_SETTINGS_MAX_BYTES} bytes` };
    }
    const processUid = process.getuid?.();
    if (processUid !== undefined && st.uid !== processUid) {
      return { ok: false, failure: "not owned by the process user" };
    }
    if ((st.mode & 0o077) !== 0) {
      return {
        ok: false,
        failure: `open to group or others (mode ${(st.mode & 0o777).toString(8).padStart(4, "0")}; chmod 600)`,
      };
    }
    text = readFileSync(fd, "utf8");
  } catch (err) {
    return unreadable(err);
  } finally {
    closeSync(fd);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, failure: "not valid JSON" };
  }
  const doc = parsed as { version?: unknown; values?: unknown } | null;
  if (typeof doc !== "object" || doc === null || doc.version !== 1) {
    return { ok: false, failure: "not version 1" };
  }
  const raw = doc.values;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, failure: "without a values object" };
  }
  const values: PrivateSettingValues = {};
  const malformed: PrivateSettingKey[] = [];
  for (const { key } of PRIVATE_SETTINGS_CATALOGUE) {
    if (!Object.hasOwn(raw, key)) continue;
    const v = (raw as Record<string, unknown>)[key];
    if (typeof v === "string" && v !== "") values[key] = v;
    else malformed.push(key);
  }
  return { ok: true, values, malformed };
}

/**
 * A getter over one settings file: the file is read at the first call and
 * remembered. That read writes at most two warning lines (the failure, then
 * the absent keys with their feature words); neither carries a value.
 */
export function privateSettingsFrom(file: string): (key: PrivateSettingKey) => string | undefined {
  let values: PrivateSettingValues | null = null;
  return (key) => {
    if (values === null) {
      const read = readPrivateSettingsFile(file);
      if (!read.ok) console.warn(`[private-settings] ${file} not used: ${read.failure}`);
      const found: PrivateSettingValues = read.ok ? read.values : {};
      values = found;
      const absent = PRIVATE_SETTINGS_CATALOGUE.filter((e) => found[e.key] === undefined);
      if (absent.length > 0) {
        console.warn(
          `[private-settings] absent: ${absent.map((e) => `${e.key} (${e.feature})`).join("; ")}`,
        );
      }
    }
    return values[key];
  };
}

const underTestRunner = process.env.VITEST === "true";
const fromHostFile = privateSettingsFrom(join(REPO_ROOT, PRIVATE_SETTINGS_PATH));
let testValues: PrivateSettingValues = {};

/** A private setting, or undefined when the file does not hold a usable value for it. */
export function getPrivateSetting(key: PrivateSettingKey): string | undefined {
  return underTestRunner ? testValues[key] : fromHostFile(key);
}

/** Tests only: the values the getter answers with; `null` empties them again. */
export function setPrivateSettingsForTest(values: PrivateSettingValues | null): void {
  testValues = values === null ? {} : { ...values };
}
