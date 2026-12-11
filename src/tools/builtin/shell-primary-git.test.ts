/**
 * Ref-changing git in the shell gate, in the primary checkout and in the jarvis worktree (which shares refs, tags and
 * objects with it). Both directions are pinned: update-ref, gc, tag writes, notes writes, `maintenance run`, fetch
 * forms that write local refs or run a command, a `-c` / `--config-env` key under remote, fetch, gc or maintenance,
 * and branch writes are refused there; their listing forms are
 * allowed; in the jarvis worktree a branch form that names only `jarvis/` branches is allowed; another repository is
 * unchanged.
 */

import { describe, it, expect } from "vitest";
import { validateShellCommand } from "./shell.js";

const MAIN = "/root/claude/mission-control";
const WORK = "/root/claude/mission-control-jarvis";
const OTHER = "/root/claude/proj-a";
const MAIN_REASON = "on the primary mission-control checkout is blocked";
const WORK_REASON = `on the jarvis worktree (${WORK}) is blocked`;
const MAINTENANCE_REASON = "`git maintenance` is run from shell_exec only as `git maintenance run`";

const inMain = (words: string): string[] => [`git ${words}`, `git -C ${MAIN} ${words}`, `cd ${MAIN} && git ${words}`];
const inWork = (words: string): string[] => [`git -C ${WORK} ${words}`, `cd ${WORK} && git ${words}`];
const inOther = (words: string): string[] => [`git -C ${OTHER} ${words}`, `cd ${OTHER} && git ${words}`];

function refused(cmd: string, reason: string, label: string): void {
  const r = validateShellCommand(cmd);
  expect(r.allowed, cmd).toBe(false);
  expect(r.reason, cmd).toContain(`mutating git (\`${label}\`) ${reason}`);
}
function allowed(cmd: string): void {
  expect(validateShellCommand(cmd), cmd).toEqual({ allowed: true });
}

/** [git words, the form the refusal names]: refused in the primary checkout and in the jarvis worktree. */
const REFUSED_IN_BOTH: [string, string][] = [
  ["update-ref refs/heads/main HEAD~1", "update-ref"],
  ["update-ref -d refs/tags/v1", "update-ref"],
  ["gc", "gc"],
  ["gc --prune=now", "gc"],
  ["tag v9", "tag v9"],
  ["tag v9 HEAD~1", "tag v9"],
  ["tag jarvis/v9", "tag jarvis/v9"],
  ["tag -d v1", "tag -d"],
  ["tag --delete v1", "tag --delete"],
  ["tag --del v1", "tag --del"],
  ["tag -f v1", "tag -f"],
  ["tag --force v1 HEAD", "tag --force"],
  ["tag -a v1 -m x", "tag -a"],
  ["tag --annotate v1", "tag --annotate"],
  ["tag -s v1", "tag -s"],
  ["tag --sign v1", "tag --sign"],
  ["tag -u k v1", "tag -u"],
  ["tag --local-user=k v1", "tag --local-user"],
  ["tag -m x v1", "tag -m"],
  ["tag -mx v1", "tag -m"],
  ["tag --message=x v1", "tag --message"],
  ["tag -F /tmp/m v1", "tag -F"],
  ["tag --file /tmp/m v1", "tag --file"],
  ["tag -fa v1", "tag -f"],
  ["tag -l -d v1", "tag -d"],
  ["tag --sort=refname v1", "tag v1"],
  ["notes append -m x HEAD", "notes append"],
  ["notes copy a b", "notes copy"],
  ["notes edit", "notes edit"],
  ["notes merge x", "notes merge"],
  ["notes remove HEAD", "notes remove"],
  ["notes prune", "notes prune"],
  ["notes --ref=x remove HEAD", "notes remove"],
  ["notes --ref x prune", "notes prune"],
  ["maintenance run", "maintenance run"],
  ["maintenance run --task=gc --quiet", "maintenance run"],
  ["fetch origin main:main", "fetch main:main"],
  ["fetch origin :main", "fetch :main"],
  ["fetch origin +main", "fetch +main"],
  ["fetch origin refs/heads/main:refs/heads/x", "fetch refs/heads/main:refs/heads/x"],
  ["fetch --depth 1 origin main:main", "fetch main:main"],
  ["fetch -o x origin main:main", "fetch main:main"],
  ["fetch --filter blob:none origin +main", "fetch +main"],
  ["fetch --depth 1 --upload-pack /tmp/p origin", "fetch --upload-pack"],
  ["fetch -- origin main:main", "fetch main:main"],
  ["fetch -u origin main", "fetch -u"],
  ["fetch -pu origin", "fetch -u"],
  ["fetch --update-head-ok origin", "fetch --update-head-ok"],
  ["fetch --set-upstream origin main", "fetch --set-upstream"],
  ["fetch --upload-pack /tmp/p origin", "fetch --upload-pack"],
  ["fetch --upload-pack=/tmp/p origin", "fetch --upload-pack"],
  ["fetch --upload origin", "fetch --upload"],
  ["fetch --refmap x origin", "fetch --refmap"],
  ["fetch --refmap= origin main", "fetch --refmap"],
  ["fetch --stdin origin", "fetch --stdin"],
  ["fetch -P origin", "fetch -P"],
  ["fetch -pP origin", "fetch -P"],
  ["fetch --prune-tags origin", "fetch --prune-tags"],
  ["fetch -f --tags origin", "fetch -f"],
  ["fetch --force origin", "fetch --force"],
  ["-c remote.origin.fetch=+refs/heads/x:refs/heads/main fetch origin", "-c remote.origin.fetch"],
  ["-c GC.pruneExpire=now status", "-c GC.pruneExpire"],
  ["-c fetch.prune=true log", "-c fetch.prune"],
  ["-c maintenance.auto=true status", "-c maintenance.auto"],
  ["-c core.pager=cat -c gc.auto=1 log", "-c gc.auto"],
  ["--config-env=remote.origin.url=ENV_X status", "-c remote.origin.url"],
  ["--config-env remote.origin.url=ENV_X status", "-c remote.origin.url"],
  ["-c 'remote.origin.fetch=+a:b' fetch origin", "-c remote.origin.fetch"],
  ['-c "gc.auto=1" status', "-c gc.auto"],
  ["-c include.path=/tmp/x status", "-c include.path"],
  ["-c includeIf.gitdir:/x.path=/tmp/x status", "-c includeIf.gitdir:/x.path"],
  ["branch -v other", "branch other"],
  ["branch --verbose other", "branch other"],
  ["branch -m jarvis/x", "branch -m"],
  ["branch -M jarvis/a", "branch -M"],
  ["branch --move jarvis/x", "branch --move"],
  ["branch -c jarvis/x", "branch -c"],
  ["branch -C jarvis/x", "branch -C"],
  ["branch jarvis/../main", "branch jarvis/../main"],
  ["branch -D jarvis/..x", "branch -D"],
  ["branch -m jarvis/a jarvis/b..c", "branch -m"],
  ["branch other", "branch other"],
  ["branch other jarvis/x", "branch other"],
  ["branch -d other", "branch -d"],
  ["branch -D other", "branch -D"],
  ["branch --delete other", "branch --delete"],
  ["branch --del other", "branch --del"],
  ["branch -m other", "branch -m"],
  ["branch -M a b", "branch -M"],
  ["branch --move a b", "branch --move"],
  ["branch -c a b", "branch -c"],
  ["branch -C a b", "branch -C"],
  ["branch --copy a b", "branch --copy"],
  ["branch -f other HEAD", "branch -f"],
  ["branch --force other", "branch --force"],
  ["branch -u origin/main other", "branch -u"],
  ["branch --set-upstream-to=origin/main other", "branch --set-upstream-to"],
  ["branch --set-upstream-to origin/jarvis/x other", "branch --set-upstream-to"],
  ["branch --unset-upstream other", "branch --unset-upstream"],
  ["branch --edit-description other", "branch --edit-description"],
  ["branch -D jarvis/x other", "branch -D"],
  ["branch -m jarvis/x main", "branch -m"],
  ["branch -r -d origin/x", "branch -d"],
  ["branch -D", "branch -D"],
  ["branch --unset-upstream", "branch --unset-upstream"],
  ["branch -u origin/jarvis/x", "branch -u"],
];

/** Branch forms that name only `jarvis/` branches: refused in the primary checkout, allowed in the jarvis worktree. */
const JARVIS_BRANCH: [string, string][] = [
  ["branch jarvis/feat/x", "branch jarvis/feat/x"],
  ["branch jarvis/feat/x origin/main", "branch jarvis/feat/x"],
  ["branch -f jarvis/x HEAD", "branch -f"],
  ["branch -d jarvis/x", "branch -d"],
  ["branch -D jarvis/a jarvis/b", "branch -D"],
  ["branch --delete jarvis/x", "branch --delete"],
  ["branch -m jarvis/a jarvis/b", "branch -m"],
  ["branch -M jarvis/a jarvis/b", "branch -M"],
  ["branch -c jarvis/a jarvis/b", "branch -c"],
  ["branch --copy jarvis/a jarvis/b", "branch --copy"],
  ["branch -u origin/jarvis/x jarvis/x", "branch -u"],
  ["branch --set-upstream-to=origin/jarvis/x jarvis/x", "branch --set-upstream-to"],
  ["branch --unset-upstream jarvis/x", "branch --unset-upstream"],
  ["branch -D jarvis/x 2>/dev/null", "branch -D"],
];

/** Listing and plain fetch forms: allowed in every repository. */
const READS = [
  "tag",
  "tag -l",
  "tag --list",
  "tag -l v1",
  "tag --list v1",
  "tag --contains HEAD",
  "tag --contains",
  "tag --no-contains HEAD",
  "tag --points-at HEAD",
  "tag --merged main",
  "tag --no-merged main",
  "tag -n",
  "tag -n5",
  "tag -n5 -l v1",
  "tag --sort=-creatordate",
  "tag --sort -creatordate",
  "tag -l --sort=refname",
  "tag --column",
  "tag --format=x",
  "tag --format x -l",
  "tag -l 2>/dev/null",
  "tag -l -- -d",
  "tag -v v1",
  "tag --verify v1",
  "tag --cleanup verbatim",
  "-c core.pager=cat log",
  '-c "core.pager=cat" log',
  "-c core.pager=cat tag -l",
  "--config-env=core.pager=ENV_X log",
  "--config-env core.pager=ENV_X status",
  "notes",
  "notes list",
  "notes list HEAD",
  "notes show HEAD",
  "notes get-ref",
  "notes --ref=x list",
  "notes --ref x show HEAD",
  "fetch",
  "fetch origin",
  "fetch origin main",
  "fetch --prune",
  "fetch --all",
  "fetch --tags",
  "fetch --dry-run",
  "fetch -p origin",
  "fetch --prune origin main",
  "fetch --depth 1 origin main",
  "fetch https://site.example/r.git main",
  "fetch --depth 1 https://site.example/r.git",
  "fetch --deepen 1 origin",
  "fetch --shallow-since 2026-01-01 origin main",
  "fetch --shallow-exclude v1 origin",
  "fetch -o a:b origin",
  "fetch origin -o a:b",
  "fetch origin main --server-option a:b",
  "fetch -j 4 origin",
  "fetch --jobs 4 https://site.example/r.git main",
  "fetch --negotiation-tip refs/heads/main origin",
  "fetch --recurse-submodules-default on-demand origin",
  "fetch --filter blob:none origin main",
  "fetch origin --filter blob:none",
  "fetch origin main 2>&1",
  "branch",
  "branch --show-current",
  "branch -a",
  "branch -r",
  "branch -v",
  "branch -vv",
  "branch -avv",
  "branch --list",
  "branch --list other",
  "branch -l other",
  "branch --contains HEAD",
  "branch --merged main",
  "branch --no-merged main",
  "branch --merged",
  "branch --format=x",
  "branch --sort=-committerdate",
  "branch --sort -committerdate",
  "branch -r 2>&1",
];

describe("ref-changing git is refused in the primary checkout", () => {
  for (const [words, label] of [...REFUSED_IN_BOTH, ...JARVIS_BRANCH]) {
    it.each(inMain(words))("%s", (cmd) => refused(cmd, MAIN_REASON, label));
  }
  it("notes add gets this refusal before the push/commit/add pattern", () => {
    for (const cmd of inMain("notes add -m x")) refused(cmd, MAIN_REASON, "notes add");
  });
  it("the refusal text names the form and the primary checkout", () => {
    expect(validateShellCommand("git branch -D other")).toEqual({
      allowed: false,
      reason:
        "mutating git (`branch -D`) on the primary mission-control checkout is blocked — " +
        "it changes refs, tags or objects shared with operator sessions; no tool offers it.",
    });
  });
  it("the worktree-state refusal text is unchanged", () => {
    expect(validateShellCommand("git reset --hard HEAD")).toEqual({
      allowed: false,
      reason:
        "mutating git (`reset`) on the primary mission-control checkout is blocked — it is shared with operator sessions. " +
        "Use the jarvis worktree (/root/claude/mission-control-jarvis, jarvis_dev bootstraps it) or the git_* tools.",
    });
  });
});

describe("ref-changing git is refused in the jarvis worktree", () => {
  for (const [words, label] of REFUSED_IN_BOTH) {
    it.each(inWork(words))("%s", (cmd) => refused(cmd, WORK_REASON, label));
  }
  it("notes add gets this refusal before the push/commit/add pattern", () => {
    for (const cmd of inWork("notes add -m x")) refused(cmd, WORK_REASON, "notes add");
  });
  it("a subfolder of the jarvis worktree is the jarvis worktree", () =>
    refused(`git -C ${WORK}/src tag -d v1`, WORK_REASON, "tag -d"));
  it("the refusal text names the form and the jarvis worktree", () => {
    expect(validateShellCommand(`git -C ${WORK} update-ref refs/heads/main HEAD~1`)).toEqual({
      allowed: false,
      reason:
        "mutating git (`update-ref`) on the jarvis worktree (/root/claude/mission-control-jarvis) is blocked — " +
        "it changes refs, tags or objects shared with operator sessions; no tool offers it.",
    });
  });
});

describe("in the jarvis worktree a branch form that names only jarvis/ branches is allowed", () => {
  for (const [words] of JARVIS_BRANCH) {
    it.each(inWork(words))("%s", allowed);
  }
  it("worktree-state git stays allowed there", () => allowed(`git -C ${WORK} reset --hard HEAD`));
});

describe("listing and plain fetch forms are allowed in both", () => {
  for (const words of READS) {
    it.each([...inMain(words), ...inWork(words)])("%s", allowed);
  }
});

describe("another repository is unchanged", () => {
  for (const [words] of [...REFUSED_IN_BOTH, ...JARVIS_BRANCH]) {
    it.each(inOther(words))("%s", allowed);
  }
  for (const words of READS) {
    it.each(inOther(words))("%s", allowed);
  }
});

describe("the other maintenance forms keep the maintenance refusal", () => {
  it.each(["git maintenance start", `git -C ${MAIN} maintenance stop`, `git -C ${WORK} maintenance register`])("%s", (cmd) => {
    const r = validateShellCommand(cmd);
    expect(r.allowed, cmd).toBe(false);
    expect(r.reason, cmd).toContain(MAINTENANCE_REASON);
  });
});
