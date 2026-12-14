/**
 * Ref-changing git in the shell gate, in the primary checkout and in the jarvis worktree (which shares refs, tags and
 * objects with it). Both directions are pinned: update-ref, gc, tag writes, notes writes, `maintenance run`, fetch
 * forms that write local refs or run a command, a `-c` / `--config-env` key under remote, fetch, gc or maintenance,
 * and branch writes are refused there; their listing forms are
 * allowed; in the jarvis worktree a branch form that names only `jarvis/` branches is allowed; another repository is
 * unchanged. The repository is found where the walk places each git word: the directory a `cd` before it leaves (a
 * later `cd` does not count), relative and `~` paths, `-C`, `--git-dir` / `--work-tree`, `-c core.worktree` and a
 * `GIT_DIR` / `GIT_WORK_TREE` assignment (quoted too); a mutating git word in a directory the walk cannot know is
 * refused with its own reason, which names `git -C <literal absolute path> <verb>` as the form read correctly. A `cd`
 * that is a pipeline stage or runs in the background moves only its own subshell, a `pushd` leaves the directory
 * unknown, the segment after `cd X ||` is judged where the shell was before that cd, and a place counts by its text and
 * by its real path. The git word is read with its quotes removed, behind a redirection, as a `git-<verb>` program in
 * command position, inside brackets, across a line continuation (a backslash before an operator ends the line); a verb
 * the shell expands or the input supplies may be any verb. The first judge (each segment as written: its `-C`, else the
 * last `cd` of the whole command, else the primary checkout) decides as well: a command either one refuses is refused.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { checkPrimaryMcGitMutation, validateShellCommand } from "./shell.js";

const MAIN = "/root/claude/mission-control";
const WORK = "/root/claude/mission-control-jarvis";
const OTHER = "/root/claude/proj-a";
const MAIN_REASON = "on the primary mission-control checkout is blocked";
const UNKNOWN_REASON = "is refused — the check could not tell which repository this git command runs in";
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

/** A worktree-state form and a ref form, with the label each refusal names. */
const FORMS: [string, string][] = [
  ["reset --hard", "reset"],
  ["tag -d v1", "tag -d"],
];

/** Shapes that put the git words `w` in the primary checkout. */
const MAIN_SHAPES = (w: string): string[] => [
  // a later cd does not move the command before it
  `cd ${MAIN} && git ${w}; cd /tmp`,
  `git ${w} && cd ${OTHER}`,
  // relative and ~ directories
  `cd src && git ${w}`,
  `cd . && git ${w}`,
  `git -C ../mission-control ${w}`,
  `cd .. && git -C mission-control ${w}`,
  `cd ${OTHER} && cd ../mission-control && git ${w}`,
  `cd ${OTHER} && git -C ../mission-control ${w}`,
  `cd ${OTHER} && git -C /tmp -C ${MAIN} ${w}`,
  `cd ${OTHER} && git -C /root/claude -C mission-control ${w}`,
  `cd ${OTHER} && git -C /root/claude --work-tree=mission-control ${w}`,
  `cd ${OTHER} && cd ~/claude/mission-control && git ${w}`,
  `cd ${OTHER} && git -C ~/claude/mission-control ${w}`,
  // the repository or work tree named by an option or an assignment
  `cd ${OTHER} && git --git-dir=${MAIN}/.git ${w}`,
  `cd ${OTHER} && git --git-dir ${MAIN}/.git ${w}`,
  `cd ${OTHER} && git --work-tree=${MAIN} ${w}`,
  `cd ${OTHER} && git --work-tree ${MAIN} ${w}`,
  `cd ${OTHER} && GIT_DIR=${MAIN}/.git git ${w}`,
  `cd ${OTHER} && GIT_WORK_TREE=${MAIN} git ${w}`,
  `export GIT_DIR=${MAIN}/.git; cd ${OTHER} && git ${w}`,
  `git --git-dir ${MAIN}/.git ${w}`,
  `git --namespace x ${w}`,
  `git --attr-source HEAD ${w}`,
  // quoted words
  `"git" ${w}`,
  `'git' ${w}`,
  `g"i"t ${w}`,
  `cd ${OTHER} && cd "${MAIN}" && git ${w}`,
  // a redirection before the verb
  `git 2>/dev/null ${w}`,
  `git 2> /dev/null ${w}`,
  `git >/dev/null ${w}`,
  // the dashed programs
  `git-${w}`,
  `/usr/lib/git-core/git-${w}`,
  `cd ${OTHER} && cd ${MAIN} && git-${w}`,
  // brackets
  `(git ${w})`,
  `{ git ${w}; }`,
  `(cd ${OTHER} && git status); git ${w}`,
  // a line continuation
  `git \\\n${w}`,
  // the last cd of the command names the primary checkout
  `cd ${OTHER} && eval cd ${MAIN} && git ${w}`,
  // sh is dash: pushd is not a command there, so the shell stays where it was
  `pushd ${OTHER}; git ${w}`,
  `pushd ${OTHER} || git ${w}`,
  `pushd ${OTHER}\ngit ${w}`,
  `pushd ${OTHER} | git ${w}`,
  // a cd in a pipeline or in the background moves only its own subshell; after `cd X ||` the shell is where it was
  `cd ${OTHER} | git ${w}`,
  `cd ${OTHER} |& git ${w}`,
  `git status | cd ${OTHER} && git ${w}`,
  `cd ${OTHER} & git ${w}`,
  `cd ${OTHER} || git ${w}`,
  `cd ${OTHER} | git ${w}; cd ${MAIN}`,
  // a redirection is not the cd target
  `cd ${OTHER} && cd 2>/dev/null ${MAIN} && git ${w}`,
  `cd ${OTHER} && cd >/dev/null ${MAIN} && git ${w}`,
  `cd ${OTHER} && cd 2> /dev/null ${MAIN} && git ${w}`,
];

/** Shapes that leave the directory of the git words `w` unknown to the walk. */
const UNKNOWN_SHAPES = (w: string): string[] => [
  `cd ${OTHER} && cd - && git ${w}`,
  `cd ${OTHER} && cd $X && git ${w}`,
  `cd ${OTHER} && cd $X && cd mission-control && git ${w}`,
  `cd ${OTHER} && popd && git -C ../mission-control ${w}`,
  `cd ${OTHER} && cd /root/claude/mission-contr* && git ${w}`,
  `export CDPATH=/root/claude; cd ${OTHER} && cd mission-control && git ${w}`,
  `cd ${OTHER} && cd ${OTHER} ${MAIN} && git ${w}`,
  `cd ${OTHER} && git -C /proc/self/cwd ${w}`,
  `cd ${OTHER} && cd /proc/self/cwd && git ${w}`,
  `git -C /proc/self/cwd ${w}`,
  `cd /proc/self/cwd && git ${w}`,
  // a cd after `cd X ||`
  `cd ${OTHER} || cd ${OTHER}/src && git ${w}`,
  // a command that runs git in another directory
  `cd ${OTHER} && env -C ${MAIN} git ${w}`,
  `cd ${OTHER} && env --chdir=${MAIN} git ${w}`,
  `cd ${OTHER} && env --chdir ${MAIN} git ${w}`,
  `cd ${OTHER} && find ${MAIN}/src -maxdepth 0 -execdir git ${w} ;`,
  // a cd named inside a compound command
  `if cd ${OTHER}; then git ${w}; fi`,
  `{ cd ${OTHER}; git ${w}; }`,
  `eval cd ${OTHER}; git ${w}`,
];

/** Shapes that put the git words `w` in the jarvis worktree. */
const WORK_SHAPES = (w: string): string[] => [
  `cd ${WORK} && git ${w}; cd /tmp`,
  `cd ${WORK} && git ${w} && cd ${OTHER}`,
  `cd ${WORK} && cd src && git ${w}`,
  `cd ${WORK}/src && git -C .. ${w}`,
  `cd ${OTHER} && git -C ../mission-control-jarvis ${w}`,
  `git -C ../mission-control-jarvis ${w}`,
  `cd ${OTHER} && git --git-dir=${WORK}/.git ${w}`,
  `cd ${OTHER} && git --work-tree ${WORK} ${w}`,
  `cd ${OTHER} && GIT_WORK_TREE=${WORK} git ${w}`,
  `cd ${WORK} && "git" ${w}`,
  `cd "${WORK}" && git ${w}`,
  `cd ${WORK} && git 2>/dev/null ${w}`,
  `cd ${WORK} && git-${w}`,
  `cd ${WORK} && /usr/lib/git-core/git-${w}`,
  `cd ${WORK} && (git ${w})`,
  `cd ${WORK} && git \\\n${w}`,
  `cd ${WORK} && pushd ${OTHER} || git ${w}`,
  `cd ${WORK} && cd ${OTHER} | git ${w}`,
  `cd ${WORK} && cd ${OTHER} & git ${w}`,
  `cd ${WORK} && cd ${OTHER} || git ${w}`,
];

/** Shapes whose last `cd` names the primary checkout after the git words `w`. */
const LATER_CD_MAIN = (w: string): string[] => [`cd ${OTHER} && git ${w}; cd ${MAIN}`, `cd ${OTHER} && git ${w} && cd ${MAIN} && git status`];

/** The same shapes aimed at another repository. */
const OTHER_SHAPES = (w: string): string[] => [
  `git -C ${OTHER} ${w}; cd ${MAIN}`,
  `cd ${OTHER} && cd src && git ${w}`,
  `cd ${OTHER} && cd . && git ${w}`,
  `cd ${OTHER}/src && git -C .. ${w}`,
  `git -C ../proj-a ${w}`,
  `cd $X && cd ${OTHER} && git ${w}`,
  `cd ~/claude/proj-a && git ${w}`,
  `cd ${OTHER} && git --git-dir=.git --work-tree=. ${w}`,
  `cd ${OTHER} && git --git-dir ${OTHER}/.git ${w}`,
  `GIT_DIR=${OTHER}/.git git -C ${OTHER} ${w}`,
  `cd ${OTHER} && "git" ${w}`,
  `cd "${OTHER}" && git ${w}`,
  `cd ${OTHER} && git 2>/dev/null ${w}`,
  `cd ${OTHER} && git-${w}`,
  `cd ${OTHER} && /usr/lib/git-core/git-${w}`,
  `(cd ${OTHER} && git ${w})`,
  `cd ${OTHER} && git \\\n${w}`,
  `cd ${OTHER} || exit 1; git ${w}`,
  `cd ${OTHER}; git ${w}`,
  `cd ${OTHER}\ngit ${w}`,
  `cd ${OTHER} 2>/dev/null && git ${w}`,
  `cd 2>/dev/null ${OTHER} && git ${w}`,
  `cd ${MAIN} | cd /tmp; cd ${OTHER} && git ${w}`,
  `cd ${OTHER} && git ${w} # cd`,
  `cd ${OTHER} && env FOO=1 git ${w}`,
  `env git -C ${OTHER} ${w}`,
];

describe("the repository is found where the walk places each git word", () => {
  beforeEach(() => {
    vi.stubEnv("HOME", "/root");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const [w, label] of FORMS) {
    it.each(MAIN_SHAPES(w))("refused in the primary checkout: %s", (cmd) => refused(cmd, MAIN_REASON, label));
    it.each(UNKNOWN_SHAPES(w))("refused in a directory the walk cannot know: %s", (cmd) => refused(cmd, UNKNOWN_REASON, label));
    it.each(OTHER_SHAPES(w))("allowed in another repository: %s", allowed);
  }
  it.each(WORK_SHAPES("tag -d v1"))("refused in the jarvis worktree: %s", (cmd) => refused(cmd, WORK_REASON, "tag -d"));
  it.each(WORK_SHAPES("reset --hard"))("worktree-state git stays allowed in the jarvis worktree: %s", allowed);
  it.each(["log", "status", "fetch"].flatMap((w) => [...MAIN_SHAPES(w), ...UNKNOWN_SHAPES(w), ...WORK_SHAPES(w), ...OTHER_SHAPES(w), ...LATER_CD_MAIN(w)]))(
    "a read is allowed in every shape: %s",
    allowed,
  );

  it("quoted words of the verb are read without their quotes", () => {
    refused("git 'tag' '-d' v1", MAIN_REASON, "tag -d");
    refused("git fetch origin '+main'", MAIN_REASON, "fetch +main");
    refused(`cd ${WORK} && git fetch origin "+main"`, WORK_REASON, "fetch +main");
    refused(`cd ${WORK} && git branch jarvis/x '-D' main`, WORK_REASON, "branch -D");
    allowed(`cd ${OTHER} && git branch jarvis/x '-D' main`);
  });

  it("a redirection before the verb does not hide a worktree-state verb", () =>
    refused("git 2>/dev/null clean -fd", MAIN_REASON, "clean"));

  it("every git word of a segment is judged", () => {
    refused(`xargs -a git-list git tag -d v1`, MAIN_REASON, "tag -d");
    refused(`git log x git reset --hard`, MAIN_REASON, "reset");
  });

  it("after a pushd the directory is unknown, also when the shell started in the jarvis worktree", () =>
    refused(`cd ${WORK} && pushd ${OTHER}; git reset --hard`, UNKNOWN_REASON, "reset"));

  it("a verb the shell expands or the input supplies may be any verb", () => {
    refused("echo reset --hard | xargs git", MAIN_REASON, "xargs git");
    refused("echo reset | xargs -I{} git {} --hard", MAIN_REASON, "xargs git");
    refused("echo reset | xargs -I {} git {} --hard", MAIN_REASON, "xargs git");
    refused("echo reset | parallel git ::: --hard", MAIN_REASON, ":::");
    refused("V=reset; git $V --hard", MAIN_REASON, "$V");
    refused("git re* --hard", MAIN_REASON, "re*");
    refused(`cd ${WORK} && echo x | xargs git`, WORK_REASON, "xargs git");
    refused(`cd ${WORK} && git $V v1`, WORK_REASON, "$V");
    allowed(`cd ${OTHER} && echo reset --hard | xargs git`);
    allowed(`cd ${OTHER} && V=reset; git $V --hard`);
    for (const cmd of ["git", "git --version", "git --help", "git -h", "git log --format=$FMT", 'git -C "$DIR" status']) allowed(cmd);
    allowed("grep -rn git $DIR");
  });

  it("a dashed git program counts in command position only", () => {
    refused("git-reset --hard", MAIN_REASON, "reset");
    refused("/usr/lib/git-core/git-reset --hard", MAIN_REASON, "reset");
    refused("echo x | xargs git-gc", MAIN_REASON, "gc");
    refused("nice -n 5 git-gc", MAIN_REASON, "gc");
    refused("find . -maxdepth 0 -exec git-gc ;", MAIN_REASON, "gc");
    refused("if git-reset --hard; then echo ok; fi", MAIN_REASON, "reset");
    refused("while ! git-gc; do echo x; done", MAIN_REASON, "gc");
    refused("case x in x) git-reset --hard;; esac", MAIN_REASON, "reset");
    for (const cmd of ["man git-gc", "ls /usr/lib/git-core/git-reset", "rg git-tag src", "grep -rn git-gc docs", "cat notes/git-stash"]) {
      allowed(cmd);
    }
  });

  it("a word that names cd inside a git command does not move the directory that command runs in", () => {
    allowed(`cd ${OTHER} && git reset --hard # cd`);
    allowed(`cd ${OTHER} && git tag -a v1 -m "pushd support"`);
  });

  it.each([
    [`cd ${OTHER} && cd ${MAIN} \\\n&& git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER}; cd ${MAIN} \\\n; git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} \\\n  && git tag -d v1`, MAIN_REASON, "tag -d"],
    [`cd ${OTHER}\ncd ${MAIN} \\\n&& git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${WORK} \\\n&& git tag -d v1`, WORK_REASON, "tag -d"],
    [`cd ${OTHER} && cd ${MAIN} \\\n\ngit reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} \\\n \ngit reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} || \\\ngit reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} \\\r\ngit reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} \\ \ngit reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN}\\\n&& git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} \\\\\n&& git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${MAIN} && gi\\\nt reset --hard`, MAIN_REASON, "reset"],
    [`cd ${MAIN} && git \\\n  reset --hard`, MAIN_REASON, "reset"],
    [`(cd ${OTHER}; cd ${OTHER}) \\\n|| git reset --hard`, MAIN_REASON, "reset"],
    [`(cd ${OTHER}) \\\n&& git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${MAIN} && git ta\\\ng -d v1`, MAIN_REASON, "tag -d"],
    [`(cd ${WORK}; cd ${OTHER}) \\\n|| git tag -d v1`, MAIN_REASON, "tag -d"],
  ])("a backslash before an operator ends the line: %s", (cmd, reason, label) => refused(cmd, reason, label));

  it("a backslash before an operator ends the line, also from the caller's start directory", () => {
    const r = validateShellCommand(`cd ${MAIN} \\\n  && git reset --hard`, { cwd: OTHER });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain(MAIN_REASON);
  });

  it.each([
    `cd ${OTHER} \\\n  && git checkout -b x`,
    `cd ${OTHER} \\\n  && git fetch \\\n  && git reset --hard origin/main`,
    `cd ${OTHER} \\\n&& git reset --hard`,
    `cd ${OTHER} && git status \\\n && git checkout -b x`,
    `cd ${MAIN} && cd \\\n${OTHER} && git reset --hard`,
    `cd ${MAIN} && cd ${OTHER} \\\n| cat; cd ${OTHER} \\\n&& git reset --hard`,
  ])("a line continuation is followed in another repository: %s", allowed);

  it.each([
    [`(cd ${OTHER} || git reset --hard)`, MAIN_REASON, "reset"],
    [`( cd ${OTHER} || git tag -d v1 )`, MAIN_REASON, "tag -d"],
    [`(cd ${OTHER} | cat; git reset --hard)`, MAIN_REASON, "reset"],
    [`(cd ${OTHER} & git reset --hard)`, MAIN_REASON, "reset"],
    [`(cd ${OTHER} | cat\ngit reset --hard)`, MAIN_REASON, "reset"],
    [`cd ${WORK} && (cd ${OTHER} || git tag -d v1)`, WORK_REASON, "tag -d"],
    [`(cd ${OTHER}; cd ${OTHER}/src) || git reset --hard`, MAIN_REASON, "reset"],
    [`(cd ${OTHER}) || git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && git log | (cd ${MAIN}; git reset --hard)`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && git log | (cd ${MAIN} && git tag -d v1)`, MAIN_REASON, "tag -d"],
    [`{ cd ${OTHER} || git reset --hard; }`, UNKNOWN_REASON, "reset"],
  ])("a cd that opens a subshell: %s", (cmd, reason, label) => refused(cmd, reason, label));

  it.each([`(cd ${OTHER} && git reset --hard)`, `(cd ${OTHER}; git stash)`, `git log | (cd ${OTHER}; git reset --hard)`])(
    "a cd that opens a subshell moves it: %s",
    allowed,
  );

  it.each([
    [`cd ${OTHER} && export "GIT_DIR=${MAIN}/.git" && git tag -d v1`, "tag -d"],
    [`cd ${OTHER} && export GIT_""DIR=${MAIN}/.git && git reset --hard`, "reset"],
    [`cd ${OTHER} && env "GIT_DIR=${MAIN}/.git" git tag -d v1`, "tag -d"],
    [`cd ${OTHER} && export GIT\\_DIR=${MAIN}/.git && git tag -d v1`, "tag -d"],
    [`cd ${OTHER} && git -c core.worktree=${MAIN} checkout -- .`, "checkout"],
    [`cd ${OTHER} && git -c core.worktree=${MAIN} reset --hard`, "reset"],
    [`cd ${OTHER} && git -c Core.WorkTree=${MAIN} reset --hard`, "reset"],
    [`cd ${OTHER} && git -c CORE.WORKTREE=${MAIN} tag -d v1`, "tag -d"],
  ])("a place named in a quoted assignment or core.worktree: %s", (cmd, label) => refused(cmd, MAIN_REASON, label));

  it.each([
    [`cd ${OTHER} && git -c core.worktree=../../mission-control reset --hard`, "reset"],
    [`cd ${OTHER} && git -c core.worktree=../../mission-control/src checkout -- .`, "checkout"],
    [`cd ${OTHER} && git --config-env=core.worktree=WT reset --hard`, "reset"],
    [`cd ${OTHER} && git --config-env core.worktree=WT reset --hard`, "reset"],
  ])("a core.worktree that is not a literal absolute path: %s", (cmd, label) => refused(cmd, UNKNOWN_REASON, label));

  it.each([`cd ${OTHER} && git -c core.worktree=${OTHER}/wt status`, `cd ${OTHER} && git -c core.worktree=${OTHER}/wt reset --hard`])(
    "core.worktree in another repository: %s",
    allowed,
  );

  it("a place the file system cannot report is judged as the primary checkout, with the unknown reason", () => {
    for (const seg of ["git -C /tmp/a\u0000b reset --hard", "git -C /tmp/a\u0000b tag -d v1"]) {
      expect(checkPrimaryMcGitMutation(seg, `cd ${OTHER} && ${seg}`, { cwd: OTHER })).toContain(UNKNOWN_REASON);
    }
    expect(validateShellCommand(`cd ${OTHER} && git -C /tmp/a\u0000b reset --hard`).allowed).toBe(false);
  });

  it.each([
    ["echo reset | xargs -n1 git", MAIN_REASON, "xargs git"],
    ["echo reset | xargs -r git", MAIN_REASON, "xargs git"],
    ["nohup git $V --hard", MAIN_REASON, "$V"],
    ["git rese? --hard", MAIN_REASON, "rese?"],
    ["echo reset | parallel git {} --hard ::: x", MAIN_REASON, "parallel git"],
    [`cd ${WORK} && git re* v1`, WORK_REASON, "re*"],
  ])("a verb the shell expands or the input supplies: %s", (cmd, reason, label) => refused(cmd, reason, label));

  it.each([
    ["nohup /usr/lib/git-core/git-reset --hard", MAIN_REASON, "reset"],
    ["true && git-reset --hard", MAIN_REASON, "reset"],
    [`cd ${WORK} && /usr/lib/git-core/git-tag -d v1`, WORK_REASON, "tag -d"],
    ["FOO=1 /usr/lib/git-core/git-reset --hard", MAIN_REASON, "reset"],
    ["! git-gc", MAIN_REASON, "gc"],
    ["find . -maxdepth 0 -execdir git-gc ;", UNKNOWN_REASON, "gc"],
    ["until git-gc; do :; done", MAIN_REASON, "gc"],
  ])("a dashed git program in command position: %s", (cmd, reason, label) => refused(cmd, reason, label));

  it.each(["echo git-reset is a program", "ls -la /root/claude/git-tools"])("a dashed word that is not a command: %s", allowed);

  describe("a symbolic link to a checkout is that checkout", () => {
    let dir = "";
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "primary-git-"));
      symlinkSync(MAIN, join(dir, "main"));
      symlinkSync(WORK, join(dir, "work"));
      symlinkSync("/dev/fd", join(dir, "fd"));
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    it("refused through the link", () => {
      refused(`cd ${OTHER} && cd ${dir}/main && git reset --hard`, MAIN_REASON, "reset");
      refused(`cd ${OTHER} && git -C ${dir}/main tag -d v1`, MAIN_REASON, "tag -d");
      refused(`cd ${OTHER} && git --git-dir=${dir}/main/.git tag -d v1`, MAIN_REASON, "tag -d");
      refused(`cd ${dir}/work/src && git tag -d v1`, WORK_REASON, "tag -d");
    });
    it.each([
      [`cd ${OTHER} && cd <dir>/main && git reset --hard`, MAIN_REASON, "reset"],
      [`cd ${OTHER} && git -C <dir>/main tag -d v1`, MAIN_REASON, "tag -d"],
      [`cd ${OTHER} && git --git-dir=<dir>/main/.git tag -d v1`, MAIN_REASON, "tag -d"],
      [`cd ${OTHER} && GIT_DIR=<dir>/main/.git git tag -d v1`, MAIN_REASON, "tag -d"],
      [`cd <dir>/main/src && git reset --hard`, MAIN_REASON, "reset"],
      [`cd <dir>/work/src && git tag -d v1`, WORK_REASON, "tag -d"],
      [`cd ${OTHER} && git -C <dir>/fd tag -d v1`, UNKNOWN_REASON, "tag -d"], // a real path under /dev is a place the walk cannot know
    ])("refused through the link: %s", (cmd, reason, label) => refused(cmd.replaceAll("<dir>", dir), reason, label));
    it("the folder that holds the links is another directory", () => {
      allowed(`cd ${dir} && git reset --hard`);
      allowed(`git -C ${dir}/work reset --hard`);
    });
  });

  it("a string run by bash -c is judged where it starts, and an unknown start is judged as the primary checkout", () => {
    expect(validateShellCommand("bash -c 'git tag -d v1'").reason).toContain(MAIN_REASON);
    expect(validateShellCommand(`cd ${OTHER} && bash -c 'git tag -d v1'`).reason).toContain(MAIN_REASON);
    refused(`cd ${OTHER} && bash -c 'cd src && git reset --hard'`, UNKNOWN_REASON, "reset");
    refused(`bash -c 'cd ${MAIN} && git reset --hard; cd /tmp'`, UNKNOWN_REASON, "reset");
    refused(`bash -c 'cd ${OTHER} && git tag -d v1'`, UNKNOWN_REASON, "tag -d"); // a cd inside the quotes is not followed outside
    allowed(`bash -c 'git -C ${OTHER} tag -d v1'`);
    allowed(`cd ${OTHER} && bash -c 'git -C ${OTHER} tag -d v1'`);
  });

  it("the caller's start directory is where a command without a cd runs", () => {
    expect(validateShellCommand("git -C ../mission-control tag -d v1", { cwd: OTHER }).allowed).toBe(false);
    expect(validateShellCommand("git tag -d v1", { cwd: MAIN }).allowed).toBe(false);
    expect(validateShellCommand("git -C .. tag -d v1", { cwd: `${WORK}/src` }).reason).toContain(WORK_REASON);
    expect(validateShellCommand("git tag -d v1", { cwd: "proj-a" }).allowed).toBe(false);
  });
});

describe("a command the first judge refuses is refused", () => {
  it.each([
    [`cd ${OTHER} && cd ${MAIN} 2>\\\n&1 && git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} >\\\n| /tmp/x && git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && git status # see x\\\ncd ${MAIN}\ngit reset --hard`, MAIN_REASON, "reset"],
    [`echo "x\nc\\\nd ${OTHER}"\ngit reset --hard`, MAIN_REASON, "reset"],
    [`echo 'x\nc\\\nd ${OTHER}'\ngit reset --hard`, MAIN_REASON, "reset"],
    [`cat <<EOF\nc\\\nd ${OTHER}\nEOF\ngit reset --hard`, MAIN_REASON, "reset"],
    [`cat <<EOF\nc\\\nd ${OTHER}\nEOF\ngit tag -d v1`, MAIN_REASON, "tag -d"],
    [`cd ${OTHER} && cd ${MAIN} &\\\n& git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} |\\\n| true; git reset --hard`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${WORK} &\\\n& git tag -d v1`, WORK_REASON, "tag -d"],
    [`cd ${OTHER}; (cd ${MAIN} && echo a\\) && git reset --hard)`, MAIN_REASON, "reset"],
    [`cd ${OTHER}; (cd ${MAIN} && x=$((1)) && git reset --hard)`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && (cd ${MAIN} && echo $((2+2)) && git reset --hard)`, MAIN_REASON, "reset"],
    [`echo "a\ncd ${OTHER}"\ngit reset --hard # cd ${MAIN}`, MAIN_REASON, "reset"],
    ...FORMS.flatMap(([w, label]) => LATER_CD_MAIN(w).map((cmd): [string, string, string] => [cmd, MAIN_REASON, label])),
    ["git branch jarvis/x '-D' main", MAIN_REASON, "branch jarvis/x"],
    [`cd ${WORK} && git branch '-D' "jarvis/x"`, WORK_REASON, "branch '-D'"],
    [`cd ${WORK} && pushd ${OTHER}; git tag -d v1`, WORK_REASON, "tag -d"],
    [`cd ${OTHER} && git -C ${OTHER} \\\ngit tag -d v1; cd ${MAIN}`, MAIN_REASON, "tag -d"],
    [`cd ${OTHER} && git status # see x\\\ncd ${MAIN}\ngit reset --hard\ncat <<'EOF' > /tmp/n\ncd /tmp\nEOF`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} &\\\n& git reset --hard\ncat <<'EOF' > /tmp/n\ncd /tmp\nEOF`, MAIN_REASON, "reset"],
    [`cd ${OTHER} && cd ${MAIN} 2>\\\n&1 && git reset --hard\ncat <<'EOF' > /tmp/n\ncd /tmp\nEOF`, MAIN_REASON, "reset"],
  ])("%s", (cmd, reason, label) => refused(cmd, reason, label));

  it.each([
    [`true #x\\\ncd ${MAIN}\ngit reset --hard`, OTHER, "reset"],
    [`cd ${MAIN} &\\\n& git reset --hard`, OTHER, "reset"],
    ["git tag -d v1", OTHER, "tag -d"],
    ["git tag -d v1", `${WORK}/src`, "tag -d"],
  ])("from the caller's start directory: %s (%s)", (cmd, cwd, label) => {
    const r = validateShellCommand(cmd, { cwd });
    expect(r.allowed, cmd).toBe(false);
    expect(r.reason, cmd).toContain(`mutating git (\`${label}\`) ${MAIN_REASON}`);
  });
});

describe("a mutating git word in a directory the walk cannot know gets its own reason", () => {
  it.each([
    [`for d in ${OTHER} ${OTHER}/sub; do cd $d && git reset --hard; done`, "reset"],
    [`{ cd ${OTHER}; git stash; }`, "stash"],
    [`if cd ${OTHER}; then git checkout main; fi`, "checkout"],
    [`bash -c 'cd ${OTHER} && git tag -d v1'`, "tag -d"],
    [`cd ${OTHER} # go there\ngit reset --hard HEAD~1`, "reset"],
    [`cd ${OTHER} && git checkout -b fix-CDPATH`, "checkout"],
  ])("%s", (cmd, label) => refused(cmd, UNKNOWN_REASON, label));

  it("the reason names the form that is always read correctly", () => {
    expect(validateShellCommand(`{ cd ${OTHER}; git stash; }`)).toEqual({
      allowed: false,
      reason:
        "mutating git (`stash`) is refused — the check could not tell which repository this git command runs in. " +
        "The form that is always read correctly is one plain command per call: " +
        "`git -C <literal absolute path of the repository> <verb> …` (no cd, no loop, no nested shell, no variable in the path).",
    });
  });

  it.each([
    `git -C ${OTHER} reset --hard`,
    `git -C ${OTHER} stash`,
    `git -C ${OTHER} checkout main`,
    `git -C ${OTHER} tag -d v1`,
    `git -C ${OTHER} reset --hard HEAD~1`,
    `git -C ${OTHER} checkout -b fix-CDPATH`,
  ])("the same intention as one git -C command is allowed: %s", allowed);

  it("a word placed in the primary checkout by a literal path keeps the primary reason, also from an unknown directory", () =>
    refused(`cd $X && git --work-tree=${MAIN} reset --hard`, MAIN_REASON, "reset"));
});

describe("the other maintenance forms keep the maintenance refusal", () => {
  it.each(["git maintenance start", `git -C ${MAIN} maintenance stop`, `git -C ${WORK} maintenance register`])("%s", (cmd) => {
    const r = validateShellCommand(cmd);
    expect(r.allowed, cmd).toBe(false);
    expect(r.reason, cmd).toContain(MAINTENANCE_REASON);
  });
});
