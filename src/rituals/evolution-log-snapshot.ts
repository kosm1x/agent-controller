/**
 * Evolution-log weekly copy — MECHANICAL (no LLM, no git, no child process).
 *
 * The daily `evolution-log` ritual APPENDS a day entry to docs/EVOLUTION-LOG.md.
 * Once a week this module writes a dated copy of the log to
 * data/evolution-log-snapshots/ under the repository root, so that a truncated
 * log can be restored from the newest copy (motivating incident: the
 * 2026-06-17 truncation). The nightly state bundle carries the folder off the
 * server. Scheduled from scheduler.ts as a direct cron.
 *
 * The file copied is the REAL file behind docs/EVOLUTION-LOG.md: the path
 * itself when it is a regular file, or docs/evolution-log/EVOLUTION-LOG.md
 * when the path is a link to it. Any other real path, a missing path or a
 * dangling link throws before anything is written.
 *
 * The copy is written to a temporary name in the destination folder (mode
 * 0600; the folder is created 0700 when missing) and renamed onto
 * EVOLUTION-LOG-<YYYY-MM-DD>.md, the date in Mexico City time; a copy of the
 * same date is replaced. Then the newest dated copies are kept (12 by default)
 * and older dated copies are deleted; no other file in the folder is touched.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "fs";
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from "fs/promises";
import { join, relative } from "path";
import { fileURLToPath } from "node:url";
import { nowMexIsoDate, USER_TIMEZONE } from "../lib/timezone.js";

/** Repository root: two levels above this module in both `src/rituals/` and `dist/rituals/`. */
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Repository-relative folder of the dated copies. */
export const EVOLUTION_LOG_SNAPSHOT_DIR = "data/evolution-log-snapshots";
/** How many dated copies stay by default (about three months of weeks). */
const KEEP_NEWEST = 12;
/** The name of a dated copy; retention deletes only regular files with this name. */
const SNAPSHOT_NAME_RE = /^EVOLUTION-LOG-\d{4}-\d{2}-\d{2}\.md$/;

/** The path the ritual appends to. */
const LOG_REL = "docs/EVOLUTION-LOG.md";
/** The repository-relative paths the real log file may have. */
const LOG_REAL_RELS: readonly string[] = [
  LOG_REL,
  "docs/evolution-log/EVOLUTION-LOG.md",
];

/**
 * The repository-relative path of the real file behind docs/EVOLUTION-LOG.md
 * in `mcDir`. Throws when the path is missing, a link on it dangles, or the
 * real file is not one of LOG_REAL_RELS.
 */
export function resolveEvolutionLogRel(mcDir: string): string {
  const root = realpathSync(mcDir);
  const rel = relative(root, realpathSync(join(root, LOG_REL)));
  if (!LOG_REAL_RELS.includes(rel)) {
    throw new Error(
      `${LOG_REL} resolves to ${rel}, which is not one of: ${LOG_REAL_RELS.join(", ")}`,
    );
  }
  return rel;
}

export interface EvolutionLogSnapshotResult {
  /** File name of the copy in the destination folder (no folder part). */
  file: string;
  /** Bytes written to the copy. */
  bytes: number;
  /** How many older dated copies retention deleted. */
  pruned: number;
}

/**
 * Write today's dated copy of the real file behind docs/EVOLUTION-LOG.md in
 * `mcDir` (default: this repository) into `destDir` (default:
 * data/evolution-log-snapshots under the repository root), then keep the
 * `keep` newest dated copies. Throws on any failure so the caller can record
 * the ritual failure; a temporary file is never left behind.
 */
export async function snapshotEvolutionLog(
  opts: { mcDir?: string; destDir?: string; now?: Date; keep?: number } = {},
): Promise<EvolutionLogSnapshotResult> {
  const mcDir = opts.mcDir ?? REPO_ROOT;
  const destDir = opts.destDir ?? join(REPO_ROOT, EVOLUTION_LOG_SNAPSHOT_DIR);
  const keep = opts.keep ?? KEEP_NEWEST;
  if (!Number.isInteger(keep) || keep < 1) {
    throw new RangeError(`keep must be a whole number of at least 1, got ${keep}`);
  }
  const source = join(realpathSync(mcDir), resolveEvolutionLogRel(mcDir));
  const date =
    opts.now === undefined
      ? nowMexIsoDate()
      : opts.now.toLocaleDateString("en-CA", { timeZone: USER_TIMEZONE });
  const file = `EVOLUTION-LOG-${date}.md`;
  const content = await readFile(source);

  await mkdir(destDir, { recursive: true, mode: 0o700 });
  const final = join(destDir, file);
  const tmp = `${final}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, final);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {
      // best-effort: the failure that led here is the one thrown
    });
    throw err;
  }

  // Only regular files are copies: a folder or a link with a matching name is left alone.
  const dated = (await readdir(destDir, { withFileTypes: true }))
    .filter((e) => e.isFile() && SNAPSHOT_NAME_RE.test(e.name))
    .map((e) => e.name)
    .sort();
  const older = dated.slice(0, Math.max(0, dated.length - keep));
  for (const name of older) await rm(join(destDir, name));
  return { file, bytes: content.length, pruned: older.length };
}
