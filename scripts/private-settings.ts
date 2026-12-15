/**
 * The operator's check of the private settings file (src/lib/private-settings.ts).
 *
 *   npx tsx scripts/private-settings.ts check
 *
 * Prints, for each catalogue key, `present`, `absent` or `malformed` with its
 * feature words, then the permission bits of `data/private/` and of the
 * settings file, then one summary line. Key names and feature words only,
 * never a value. Exit 0 when every key is present and both permissions are
 * right (no group or other bit; the file owned by this user), 1 otherwise.
 * It never writes the file: the operator edits it by hand.
 */
import { lstatSync, type Stats } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PRIVATE_SETTINGS_CATALOGUE,
  PRIVATE_SETTINGS_PATH,
  readPrivateSettingsFile,
} from "../src/lib/private-settings.js";

const TAG = "[private-settings]";

/** One permission line and whether the bits are right. */
function permissionLine(label: string, path: string, wantDir: boolean): { line: string; ok: boolean } {
  let st: Stats;
  try {
    st = lstatSync(path);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    return { line: `${TAG} ${label}: ${code === "ENOENT" ? "missing" : "unreadable"}`, ok: false };
  }
  const mode = (st.mode & 0o777).toString(8).padStart(4, "0");
  if (st.isSymbolicLink()) return { line: `${TAG} ${label}: a link (never followed)`, ok: false };
  if (wantDir ? !st.isDirectory() : !st.isFile()) {
    return { line: `${TAG} ${label}: not a ${wantDir ? "folder" : "file"}`, ok: false };
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    return { line: `${TAG} ${label}: mode ${mode}, not owned by this user`, ok: false };
  }
  if ((st.mode & 0o077) !== 0) {
    return { line: `${TAG} ${label}: mode ${mode}, open to group or others (chmod ${wantDir ? 700 : 600})`, ok: false };
  }
  return { line: `${TAG} ${label}: mode ${mode} ok`, ok: true };
}

/** The check against the repository at `root`: the lines it prints and its exit status. */
export function checkPrivateSettings(root: string): { lines: string[]; status: 0 | 1 } {
  const file = join(root, PRIVATE_SETTINGS_PATH);
  const read = readPrivateSettingsFile(file);
  const lines: string[] = [];
  let present = 0;
  for (const { key, feature } of PRIVATE_SETTINGS_CATALOGUE) {
    const state = !read.ok
      ? "absent"
      : read.values[key] !== undefined
        ? "present"
        : read.malformed.includes(key)
          ? "malformed"
          : "absent";
    if (state === "present") present++;
    lines.push(`${TAG} ${key}: ${state} (${feature})`);
  }
  const folder = permissionLine(`folder ${dirname(PRIVATE_SETTINGS_PATH)}`, dirname(file), true);
  const fileBits = permissionLine(`file ${PRIVATE_SETTINGS_PATH}`, file, false);
  lines.push(folder.line, fileBits.line);
  const total = PRIVATE_SETTINGS_CATALOGUE.length;
  const permsOk = folder.ok && fileBits.ok;
  lines.push(
    `${TAG} summary: ${present} of ${total} keys present; permissions ${permsOk ? "ok" : "wrong"}` +
      (read.ok ? "" : `; file not used: ${read.failure}`),
  );
  return { lines, status: present === total && permsOk && read.ok ? 0 : 1 };
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  if (process.argv.length !== 3 || process.argv[2] !== "check") {
    console.error("usage: npx tsx scripts/private-settings.ts check");
    process.exit(2);
  }
  const { lines, status } = checkPrivateSettings(fileURLToPath(new URL("..", import.meta.url)));
  for (const line of lines) console.log(line);
  process.exit(status);
}
