/**
 * The safety point before an autonomous-improvement cycle: one JSON line per
 * Mexico-City day naming the commit the operator's copy of the repository was
 * on (`{"date":"YYYY-MM-DD","commit":"<id>"}`), in
 * `data/pre-cycle-commits.jsonl` under the repository root.
 *
 * The commit is read with one `git rev-parse HEAD` and nothing else: no other
 * git call, and nothing is written inside a git folder. Retention matches the
 * old pre-cycle tags: the 10 newest lines stay, an older line goes once its
 * date is more than 30 days old, and an unparseable line goes. The file is
 * written whole to a temporary name in the same folder and renamed over the
 * old one (mode 0600; the folder is created 0700 when missing).
 *
 * Never throws: a failure is one error line with the error's code, or its
 * message when it has no code (a git failure is logged as `git failed`).
 */
import { execFile } from "child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { errMsg } from "../lib/err-msg.js";
import { mechanicalGitEnv } from "../lib/github-authority.js";
import { nowMexIsoDate, USER_TIMEZONE } from "../lib/timezone.js";

const execFileAsync = promisify(execFile);

/** The operator's copy of the repository, whose commit is recorded. */
const OPERATOR_REPO_DIR = "/root/claude/mission-control";

/** Repository root: two levels above this module in both `src/rituals/` and `dist/rituals/`. */
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Repository-relative path of the record file. */
export const PRE_CYCLE_RECORD_PATH = "data/pre-cycle-commits.jsonl";

const KEEP_NEWEST = 10;
const MAX_AGE_DAYS = 30;
const DAY_MS = 86_400_000;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface PreCycleEntry {
  date: string;
  commit: string;
}

function parseLine(line: string): PreCycleEntry | null {
  try {
    const v = JSON.parse(line) as { date?: unknown; commit?: unknown } | null;
    if (typeof v !== "object" || v === null) return null;
    const { date, commit } = v;
    if (typeof date !== "string" || !DATE_RE.test(date)) return null;
    if (Number.isNaN(Date.parse(date))) return null;
    if (typeof commit !== "string" || !COMMIT_RE.test(commit)) return null;
    return { date, commit };
  } catch {
    return null;
  }
}

async function readEntries(file: string): Promise<PreCycleEntry[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "ENOENT") return [];
    throw err;
  }
  return text
    .split("\n")
    .map(parseLine)
    .filter((e): e is PreCycleEntry => e !== null);
}

async function headCommit(repoDir: string): Promise<string> {
  let out: string;
  try {
    const p = execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      timeout: 5000,
      encoding: "utf-8",
      env: { ...mechanicalGitEnv(), GIT_OPTIONAL_LOCKS: "0" },
    });
    p.child.stdin?.end();
    out = (await p).stdout.trim();
  } catch {
    // git's own text can carry paths: the failure line names only the step.
    throw new Error("git failed");
  }
  if (!COMMIT_RE.test(out)) {
    throw new Error("git rev-parse HEAD did not give a commit id");
  }
  return out;
}

/** The 10 newest entries, plus any older one whose date is at most 30 days before `today`. */
function retain(entries: PreCycleEntry[], today: string): PreCycleEntry[] {
  const todayMs = Date.parse(today);
  const firstKept = entries.length - KEEP_NEWEST;
  return entries.filter(
    (e, i) =>
      i >= firstKept || (todayMs - Date.parse(e.date)) / DAY_MS <= MAX_AGE_DAYS,
  );
}

async function writeWhole(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, text, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {
      // best-effort: the failure that led here is the one that is logged
    });
    throw err;
  }
}

/**
 * Record which commit the operator's copy is on before a self-improvement
 * cycle. Writes nothing when the newest line already has today's date.
 */
export async function recordPreCycleCommit(
  opts: { repoDir?: string; file?: string; now?: Date } = {},
): Promise<void> {
  try {
    const file = opts.file ?? join(REPO_ROOT, PRE_CYCLE_RECORD_PATH);
    const today =
      opts.now === undefined
        ? nowMexIsoDate()
        : opts.now.toLocaleDateString("en-CA", { timeZone: USER_TIMEZONE });
    const entries = await readEntries(file);
    if (entries.at(-1)?.date === today) return;

    const commit = await headCommit(opts.repoDir ?? OPERATOR_REPO_DIR);
    const kept = retain([...entries, { date: today, commit }], today);
    await writeWhole(file, kept.map((e) => JSON.stringify(e) + "\n").join(""));
    console.log(`[rituals] pre-cycle record: ${commit.slice(0, 12)}`);
  } catch (err) {
    // A file-system error's message carries paths: its code alone is logged.
    const code = (err as { code?: unknown } | null)?.code;
    const reason = typeof code === "string" ? code : errMsg(err);
    console.error(`[rituals] pre-cycle record failed: ${reason}`);
  }
}
