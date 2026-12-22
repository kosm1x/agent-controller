/**
 * scripts/lib/deploy-checks.sh — the deploy's decisions, driven through small
 * bash snippets that source the lib. Every external command the deploy uses
 * (systemctl, journalctl, curl, sqlite3, logger, gh, timeout) is a stub that records its
 * call; the build, image, migration validator and snapshot helper are stubbed
 * as functions. A PATH-first directory makes any command that slips past the
 * variables fail loudly instead of reaching the host. Each case runs inside a
 * copy of one throwaway git repo (built once) under the OS temp dir: no test
 * touches the service, the journal, the live database, the system log or the
 * network. The harness is shared with deploy-rollback.test.ts (the kept build
 * and --rollback) through lib/deploy-checks.harness.ts.
 */
import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEPLOY,
  HERE,
  INFO,
  LIB,
  TOOLS,
  VALIDATOR_OK,
  calls,
  drive,
  env,
  order,
  repo,
  root,
  state,
  stub,
  syslog,
  write,
} from "./lib/deploy-checks.harness.js";

const deploy = (...args: string[]) => drive(`deploy_run "$@"`, args);

/** A bash child with no prelude: the gate is whatever the body sets up. */
function child(body: string, args: string[] = []): { status: number | null; out: string } {
  const r = spawnSync("bash", ["-c", body, "child", ...args], { cwd: repo, env, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
}

// The real gate reads /proc/self/cgroup through `cat`; a shell function of that
// name hands it a chosen cgroup line, so the verdict never depends on the host.
const CGROUP_SHIM = `cat() { if [ "\${1:-}" = /proc/self/cgroup ]; then printf '%s' "$CG"; else command cat "$@"; fi; }`;
const TASK_CGROUP = "0::/system.slice/mission-control.service\n";
const SESSION_CGROUP = "0::/user.slice/user-0.slice/session-29815.scope\n";
const REFUSING_GATE = `require_operator_context() { echo "[operator-gate] not an operator login session or operator unit" >&2; exit 2; }`;

describe("deploy_run carries the operator gate", () => {
  it("a refusing gate stops deploy_run before any other step", () => {
    const r = drive('require_operator_context() { echo "refused: not an operator context" >&2; return 1; }; deploy_run');
    expect(r.status).not.toBe(0);
    expect(r.out).toContain("operator gate unavailable or refused; nothing ran");
    expect(calls()).toEqual([]);
    expect(syslog()).toEqual([]);
  });

  it("refuses when the gate function is not defined", () => {
    const r = drive("unset -f require_operator_context; deploy_run --force");
    expect(r.status).not.toBe(0);
    expect(calls()).toEqual([]);
    expect(syslog()).toEqual([]);
  });


  it("the first command of deploy_run is the gate call", () => {
    const lib = readFileSync(LIB, "utf8").split("\n");
    const at = lib.indexOf("deploy_run() {");
    expect(at).toBeGreaterThan(-1);
    const first = lib.slice(at + 1).find((l) => l.trim() && !l.trim().startsWith("#"));
    expect(first?.trim()).toBe("declare -F require_operator_context >/dev/null && require_operator_context \\");
  });
});

describe("the lib is gated at load: no step function exists outside an operator context", () => {
  const FNS = ["deploy_build", "deploy_restart", "deploy_take_snapshot", "deploy_run"];

  it("a refusing gate (exit 2, as the real one) ends the sourcing shell before anything is defined", () => {
    const r = child(`${REFUSING_GATE}\nsource "$LIB"\necho REACHED-AFTER-SOURCE\ndeclare -F ${FNS.join(" ")}`);
    expect(r.status).toBe(2);
    expect(r.out).not.toContain("REACHED-AFTER-SOURCE");
    for (const f of FNS) expect(r.out).not.toContain(f);
  });

  it("a gate that returns non-zero instead of exiting still stops the load", () => {
    const r = child(`require_operator_context() { return 1; }\nsource "$LIB"; echo "source rc=$?"\ndeclare -F ${FNS.join(" ")}; echo "declared rc=$?"`);
    expect(r.out).toContain("source rc=2");
    expect(r.out).toContain("declared rc=1");
    for (const f of FNS) expect(r.out).not.toContain(f);
  });

  it("through the real gate file: a task (service) cgroup is refused and nothing is defined", () => {
    env.CG = TASK_CGROUP;
    const r = child(`${CGROUP_SHIM}\ndeclare -F require_operator_context && echo PREDEFINED\nsource "$LIB"\necho REACHED-AFTER-SOURCE\ndeclare -F ${FNS.join(" ")}`);
    expect(r.status).toBe(2);
    expect(r.out).not.toContain("PREDEFINED");
    expect(r.out).toContain("[operator-gate] running inside mission-control.service (a task)");
    expect(r.out).not.toContain("REACHED-AFTER-SOURCE");
    for (const f of FNS) expect(r.out).not.toContain(f);
  });

  it("through the real gate file: an operator login-session cgroup loads every function", () => {
    env.CG = SESSION_CGROUP;
    const r = child(`${CGROUP_SHIM}\nsource "$LIB"\necho REACHED-AFTER-SOURCE\ndeclare -F ${FNS.join(" ")}`);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("REACHED-AFTER-SOURCE");
    expect(r.out.trim().split("\n").slice(1)).toEqual(FNS);
  });

  it("the gate block is the first code in the file, above every default and function", () => {
    const lines = readFileSync(LIB, "utf8").split("\n");
    const code = lines.map((l, i) => [l.trim(), i] as const).filter(([l]) => l && !l.startsWith("#"));
    expect(code.slice(0, 4).map(([l]) => l)).toEqual([
      "if ! declare -F require_operator_context >/dev/null; then",
      'source "$(dirname "${BASH_SOURCE[0]}")/operator-gate.sh"',
      "fi",
      "require_operator_context || return 2 2>/dev/null || exit 2",
    ]);
    const gateAt = code[3][1];
    const firstFn = lines.findIndex((l) => /^deploy_[a-z_]*\(\)/.test(l));
    const firstDefault = lines.findIndex((l) => l.startsWith(': "${'));
    expect(firstFn).toBeGreaterThan(gateAt);
    expect(firstDefault).toBeGreaterThan(gateAt);
  });

  it.each([
    "deploy_build",
    "deploy_build_info",
    "deploy_image_gate",
    "deploy_run_snapshot_helper",
    "deploy_take_snapshot",
    "deploy_snapshot_decision",
    "deploy_restart",
  ])("%s is unreachable without the gate", (fn) => {
    const r = child(`${REFUSING_GATE}\nsource "$LIB"\necho REACHED-AFTER-SOURCE\n${fn} 3\necho "called ${fn} rc=$?" >> "$STUB/calls"`);
    expect(r.status).toBe(2);
    expect(r.out).not.toContain("REACHED-AFTER-SOURCE");
    expect(calls()).toEqual([]);
    expect(syslog()).toEqual([]);
  });
});

describe("deploy_run order: every refusal before the build", () => {
  it("a clean, healthy deploy runs guard → validator → build → build-info → image → guard → restart, verdict OK", () => {
    const r = deploy();
    expect(r.out).toContain("[deploy] OK");
    expect(r.status).toBe(0);
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard", "restart"]);
    expect(calls().filter((c) => c.startsWith("DENIED"))).toEqual([]);
  });

  it("BLOCKED by running tasks never invokes the build, the image or the restart", () => {
    state("running.seq", "2");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain("BLOCKED — 2 task(s) currently running");
    expect(r.out).toContain("Nothing was built");
    expect(order()).toEqual(["task-guard"]);
    expect(calls()).not.toContain("step:build");
    expect(calls().some((c) => c.startsWith("systemctl restart"))).toBe(false);
  });

  it("--force proceeds past running tasks with a warning", () => {
    state("running.seq", "2");
    const r = deploy("--force");
    expect(r.status).toBe(0);
    expect(r.out).toContain("--force given — restart will kill them");
    expect(order()).toContain("restart");
  });

  it("--drain waits for running tasks to finish, then proceeds", () => {
    state("running.seq", "2\n1\n0");
    const r = deploy("--drain", "5");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("2 task(s) running — draining for up to 5s");
    expect(order()).toContain("restart");
  });

  it("--drain that times out is BLOCKED before the build", () => {
    state("running.seq", "2");
    const r = deploy("--drain", "1");
    expect(r.status).toBe(1);
    expect(r.out).toContain("BLOCKED — 2 task(s) currently running");
    expect(calls()).not.toContain("step:build");
    expect(order().filter((s) => s === "task-guard").length).toBeGreaterThan(1);
  });

  it("--drain with --force proceeds after the timeout", () => {
    state("running.seq", "2");
    const r = deploy("--drain", "1", "--force");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("--force given — restart will kill them");
    expect(order()).toContain("restart");
  });

  it("the guard runs again before the restart and says the new build is already on disk", () => {
    state("running.seq", "0\n1");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard"]);
    expect(r.out).toContain("NEW BUILD IS ALREADY ON DISK");
    expect(r.out).toContain("re-run the deploy to the end");
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard-pre-restart$/);
  });

  it("a migration-gate refusal comes before the build", () => {
    state("validator.rc", "1");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(order()).toEqual(["task-guard", "validator"]);
  });

  it("a build failure says dist/ may be half-written and never restarts", () => {
    state("build.rc", "2");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain("re-run the deploy to the end");
    expect(order()).toEqual(["task-guard", "validator", "build"]);
  });
});

describe("the task guard fails closed when it cannot read the task store", () => {
  const UNREAD = "BLOCKED — the task store (data/mc.db) could not be read, so the check cannot tell whether a task is running.";
  const RETRY = "Run the same line again; if it refuses again, pass --force only when you know nothing is running.";

  it("a failed count read before the build is BLOCKED and nothing is built", () => {
    state("running.seq", "FAIL");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain(UNREAD);
    expect(r.out).toContain(`Nothing was built. ${RETRY}`);
    expect(order()).toEqual(["task-guard"]);
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard$/);
  });

  it("a failed count read at the second guard is BLOCKED before the restart", () => {
    state("running.seq", "0\nFAIL");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain(UNREAD);
    expect(r.out).toContain("NEW BUILD IS ALREADY ON DISK");
    expect(r.out).toContain(`now, before anything else restarts the service. ${RETRY}`);
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard"]);
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard-pre-restart$/);
  });

  it("a failed count read during --drain is BLOCKED and nothing is built", () => {
    state("running.seq", "2\nFAIL");
    const r = deploy("--drain", "5");
    expect(r.status).toBe(1);
    expect(r.out).toContain("2 task(s) running — draining for up to 5s");
    expect(r.out).toContain(UNREAD);
    expect(r.out).toContain(`Nothing was built. ${RETRY}`);
    expect(order()).toEqual(["task-guard", "task-guard"]);
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard$/);
  });

  it("a failed count read with --force proceeds with a warning", () => {
    state("running.seq", "FAIL");
    const r = deploy("--force");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(
      "WARN: the task store (data/mc.db) could not be read, --force given — restarting without knowing what is running.",
    );
    expect(r.out).not.toContain("BLOCKED");
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard", "restart"]);
    expect(syslog().at(-1)).toMatch(/verdict=OK step=post-restart$/);
  });

  it("a missing store file is BLOCKED; with --force it proceeds with a warning", () => {
    rmSync(join(repo, "data/mc.db"));
    let r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain(
      "BLOCKED — the task store file is not at data/mc.db, so the check cannot tell whether a task is running.",
    );
    expect(r.out).toContain("Nothing was built. If this is a first install (no task store yet), pass --force.");
    expect(order()).toEqual([]);
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(/verdict=BLOCKED step=task-guard$/);

    rmSync(join(stub, "calls"), { force: true });
    rmSync(join(stub, "syslog"));
    r = deploy("--force");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(
      "WARN: the task store file is not at data/mc.db, --force given — restarting without knowing what is running.",
    );
    expect(order()).toEqual(["validator", "build", "build-info", "image", "restart"]);
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(/verdict=OK step=post-restart$/);
  });

  it("only the queued count unreadable: the deploy proceeds and prints no queued note", () => {
    state("queued.seq", "FAIL");
    const r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(r.out).not.toContain("queued");
    expect(r.out).not.toContain("BLOCKED");
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard", "restart"]);
    expect(syslog().at(-1)).toMatch(/verdict=OK step=post-restart$/);
  });

  it("running tasks with the queued count unreadable: BLOCKED without a queued number", () => {
    state("running.seq", "2");
    state("queued.seq", "FAIL");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain("BLOCKED — 2 task(s) currently running:");
    expect(r.out).not.toContain("queued=");
    expect(order()).toEqual(["task-guard"]);
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard$/);
  });

  it("a count read that exits 0 with no output is BLOCKED before the build", () => {
    state("running.seq", "EMPTY");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain(UNREAD);
    expect(r.out).toContain(`Nothing was built. ${RETRY}`);
    expect(order()).toEqual(["task-guard"]);
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard$/);
  });

  it("a count read that exits 0 with a non-number is BLOCKED before the build", () => {
    state("running.seq", "Error: database is locked");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain(UNREAD);
    expect(r.out).toContain(`Nothing was built. ${RETRY}`);
    expect(r.out).not.toContain("database is locked");
    expect(order()).toEqual(["task-guard"]);
    expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=task-guard$/);
  });

  it("a readable queued count still prints its note and its number", () => {
    state("queued.seq", "4");
    let r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("note: 4 queued task(s)");

    rmSync(join(stub, "running.n"), { force: true });
    state("running.seq", "2");
    r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain("BLOCKED — 2 task(s) currently running (queued=4):");
  });
});

describe("dirty tree (ruling 5)", () => {
  it("refuses a modified code file and names it; nothing runs after", () => {
    write(join(repo, "src/x.ts"), "export const x = 2;\n");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain("REFUSED — 1 code file(s) differ");
    expect(r.out).toContain("[deploy]     src/x.ts");
    expect(r.out).toContain("--allow-dirty");
    expect(order()).toEqual([]);
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(/dirty=yes allow_dirty=no .*verdict=REFUSED step=dirty-tree$/);
  });

  it("refuses an untracked file under src/ too", () => {
    write(join(repo, "src/new.ts"), "export {};\n");
    const r = drive("deploy_check_dirty");
    expect(r.status).toBe(1);
    expect(r.out).toContain("src/new.ts");
  });

  it("lists the first 10 files and counts the rest", () => {
    for (let i = 0; i < 12; i++) write(join(repo, `src/n${String(i).padStart(2, "0")}.ts`), "export {};\n");
    const r = drive("deploy_check_dirty");
    expect(r.status).toBe(1);
    expect(r.out).toContain("REFUSED — 12 code file(s)");
    expect(r.out.match(/\[deploy\] {5}src\//g)).toHaveLength(10);
    expect(r.out).toContain("… and 2 more");
  });

  it("a documentation-only change does not block", () => {
    write(join(repo, "docs/EVOLUTION-LOG.md"), "# log\n- new entry\n");
    const r = deploy();
    expect(r.status).toBe(0);
    expect(syslog()[0]).toMatch(/dirty=no /);
  });

  it("--allow-dirty deploys and records dirty=yes allow_dirty=yes in provenance", () => {
    write(join(repo, "src/x.ts"), "export const x = 2;\n");
    const r = deploy("--allow-dirty");
    expect(r.status).toBe(0);
    expect(r.out).toContain("--allow-dirty given, deploying them");
    expect(syslog()[0]).toMatch(/dirty=yes allow_dirty=yes .*verdict=OK/);
  });

  it("build-info.sh and the deploy read one path list (no forked copy)", () => {
    const buildInfo = readFileSync(resolve(HERE, "build-info.sh"), "utf8");
    const lib = readFileSync(LIB, "utf8");
    for (const text of [buildInfo, lib]) {
      expect(text).toMatch(/source "(\$\(dirname "\$\{BASH_SOURCE\[0\]\}"\)|\$_DEPLOY_LIB_DIR)\/(lib\/)?code-paths\.sh"/);
      expect(text).not.toContain("--porcelain");
    }
  });
});

describe("the checks of the commit (ruling 2026-12-19): green on the code-hosting site, or refused", () => {
  const JQ = ".[] | [.databaseId, .status, .conclusion, .name] | @tsv";
  const row = (id: number, status: string, conclusion: string, name: string) => [id, status, conclusion, name].join("\t");
  const rows = (...r: string[]) => state("gh.out", r.join("\n"));
  const ghCalls = () => calls().filter((c) => c.startsWith("gh "));
  const boundCalls = () => calls().filter((c) => c.startsWith("timeout "));
  const rev = (...args: string[]) => execFileSync("git", ["rev-parse", ...args, "HEAD"], { cwd: repo, env, encoding: "utf8" }).trim();
  const REPO = "github.com/kosm1x/agent-controller";
  const QUERY = (sha: string) => `run list -R ${REPO} --commit ${sha} --limit 50 --json name,status,conclusion,databaseId --jq ${JQ}`;
  const BOUND = (sha: string) => `timeout -k 5 30 ${env.GH} ${QUERY(sha)}`;
  // The repository scripts/deploy.sh pins, as its own assignment word.
  const ENTRY_PIN = readFileSync(DEPLOY, "utf8")
    .split("\n")
    .filter((l) => /^[A-Z_]+=\S/.test(l))
    .flatMap((l) => l.split(" "))
    .filter((kv) => kv.startsWith("DEPLOY_CI_REPO="));
  const SKIP = "[deploy] To deploy without this check (emergencies only): pass --skip-ci.";
  const RETRY = "Check that gh is installed and logged in and that the network is up, then run the deploy again.";
  const UNREAD = (c: string, why: string) => `[deploy] REFUSED — could not read the checks of commit ${c}: ${why}. ${RETRY}`;
  const NONE = (c: string) =>
    `[deploy] REFUSED — no checks found for this commit (${c}) — push it, checks start a few seconds after the push; then run the deploy again.`;
  const RUNNING = (c: string, names: string) => `[deploy] REFUSED — checks still running for commit ${c}: ${names} — wait and run the deploy again.`;
  const FAILED = (c: string, what: string) =>
    `[deploy] REFUSED — the checks of commit ${c} did not pass: ${what}. Fix the commit and push it (or re-run its checks), then run the deploy again.`;
  const GREEN = (c: string, n: number) => `[deploy] Checks green for commit ${c} (${n} workflow(s), ci among them).`;

  /** Refused at the checks step: the message, the override as the last line before the provenance line, and nothing after the step. */
  const expectRefused = (r: { status: number | null; out: string }, message: string) => {
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(message);
    const lines = r.out.trim().split("\n");
    expect(lines.at(-1)).toMatch(/^\[deploy\] provenance: /);
    expect(lines.at(-2)).toBe(SKIP);
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(/ allow_dirty=(yes|no) ci=refused old_pid=none new_pid=none verdict=REFUSED step=ci$/);
    expect(order()).toEqual([]);
    expect(calls().filter((c) => !c.startsWith("gh ") && !c.startsWith("timeout "))).toEqual([]);
    expect(r.out).not.toContain("Checks green");
  };

  it("green: one ci run completed with success — one query with the full 40-character sha, through the 30 s bound; the deploy goes on with ci=green", () => {
    const r = deploy();
    expect(r.status, r.out).toBe(0);
    const sha = rev();
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(ghCalls()).toEqual([`gh ${QUERY(sha)}`]);
    expect(boundCalls()).toEqual([BOUND(sha)]);
    expect(r.out).toContain(GREEN(rev("--short"), 1));
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard", "restart"]);
    expect(calls().findIndex((c) => c.startsWith("gh "))).toBeLessThan(calls().findIndex((c) => c.startsWith("sqlite3 ")));
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(/ allow_dirty=no ci=green old_pid=100 new_pid=200 verdict=OK step=post-restart$/);
  });

  it("green with several workflows, each newest run completed with success", () => {
    rows(row(3, "completed", "success", "lint-scripts"), row(2, "completed", "success", "ci"), row(4, "completed", "success", "protected-mark"));
    const r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(GREEN(rev("--short"), 3));
  });

  const REFUSALS: Array<[string, () => void, (c: string) => string]> = [
    ["the query exits non-zero", () => state("gh.rc", "1"), (c) => UNREAD(c, "the query exited 1")],
    ["the query prints nothing", () => write(join(stub, "gh.out"), ""), NONE],
    ["runs, but none named ci", () => rows(row(5, "completed", "success", "lint-scripts"), row(6, "completed", "success", "cii")), NONE],
    ["ci in progress", () => rows(row(5, "in_progress", "", "ci")), (c) => RUNNING(c, "'ci'")],
    ["ci queued", () => rows(row(5, "queued", "", "ci")), (c) => RUNNING(c, "'ci'")],
    ["ci failure", () => rows(row(5, "completed", "failure", "ci")), (c) => FAILED(c, "'ci' ended failure")],
    ["ci cancelled", () => rows(row(5, "completed", "cancelled", "ci")), (c) => FAILED(c, "'ci' ended cancelled")],
    [
      "ci success plus another workflow failure",
      () => rows(row(5, "completed", "success", "ci"), row(6, "completed", "failure", "lint-scripts")),
      (c) => FAILED(c, "'lint-scripts' ended failure"),
    ],
    ["a conclusion that only begins with success", () => rows(row(5, "completed", "success_partly", "ci")), (c) => FAILED(c, "'ci' ended success_partly")],
    ["ci completed without a conclusion", () => rows(row(5, "completed", "", "ci")), (c) => FAILED(c, "'ci' ended without a conclusion")],
    ["output in another shape (json)", () => state("gh.out", '[{"name":"ci","status":"completed","conclusion":"success","databaseId":5}]'), (c) => UNREAD(c, "the answer was not in the expected shape")],
    ["a row with three fields", () => rows("5\tcompleted\tsuccess"), (c) => UNREAD(c, "the answer was not in the expected shape")],
    ["a row with five fields", () => rows("5\tcompleted\tsuccess\tci\textra"), (c) => UNREAD(c, "the answer was not in the expected shape")],
    ["a row whose id is not a number", () => rows("5x\tcompleted\tsuccess\tci"), (c) => UNREAD(c, "the answer was not in the expected shape")],
    [
      "a good ci row followed by a row in another shape",
      () => rows(row(5, "completed", "success", "ci"), "no runs found"),
      (c) => UNREAD(c, "the answer was not in the expected shape"),
    ],
  ];

  it.each(REFUSALS)("refused: %s", (_name, arrange, message) => {
    arrange();
    const r = deploy();
    expectRefused(r, message(rev("--short")));
    expect(ghCalls()).toHaveLength(1);
  });

  it.each([
    ["124", "ended at 30 s"],
    ["137", "forced to end 5 s after the first signal"],
  ])("the time bound: a query the bound ends (exit code %s, %s) is refused as unread", (rc) => {
    state("timeout.rc", rc);
    const r = deploy();
    expectRefused(r, UNREAD(rev("--short"), "no answer within 30 s"));
    expect(boundCalls()).toEqual([BOUND(rev())]);
    expect(ghCalls()).toEqual([]);
  });

  it("the time bound wraps the checks query and nothing else in the lib", () => {
    const code = readFileSync(LIB, "utf8")
      .split("\n")
      .filter((l) => !l.trim().startsWith("#"));
    const bound = code.filter((l) => l.includes("$TIMEOUT"));
    expect(bound).toHaveLength(1);
    expect(bound[0]).toContain('"$TIMEOUT" -k 5 30 "$GH" run list -R "$DEPLOY_CI_REPO" --commit "$sha" ');
    expect(code.filter((l) => l.includes("$GH"))).toEqual(bound);
  });

  it("scripts/deploy.sh pins the repository asked to the repository's own home", () => {
    expect(ENTRY_PIN).toEqual([`DEPLOY_CI_REPO=${REPO}`]);
  });

  it.each([
    ["DEPLOY_CI_REPO", "github.com/someone/fork"],
    // The stand-in cannot show what the real gh does with these two; the case asserts only that -R with the pinned value is in the call.
    ["GH_REPO", "someone/fork"],
    ["GH_HOST", "git.example.invalid"],
  ])("a caller's %s cannot change the repository asked: the entry script's pin is in the call", (name, value) => {
    env[name] = value;
    const r = drive('deploy_run "$@"', [], `${ENTRY_PIN.join(" ")}\n`);
    expect(r.status, r.out).toBe(0);
    expect(ghCalls()).toEqual([`gh ${QUERY(rev())}`]);
  });

  it("a DEPLOY_SKIP_CI=yes preset in the caller's environment is not --skip-ci: a red commit is refused after one query", () => {
    env.DEPLOY_SKIP_CI = "yes";
    rows(row(5, "completed", "failure", "ci"));
    expectRefused(deploy(), FAILED(rev("--short"), "'ci' ended failure"));
    expect(ghCalls()).toHaveLength(1);
  });

  it.each([
    ["a dirty tree", () => write(join(repo, "src/x.ts"), "export const x = 2;\n"), [], "dirty-tree"],
    ["--rollback", () => {}, ["--rollback"], "rollback-kept"],
  ])("a DEPLOY_CI=green preset in the caller's environment does not reach the provenance line (%s)", (_n, arrange, args, step) => {
    env.DEPLOY_CI = "green";
    arrange();
    const r = deploy(...args);
    expect(r.status).toBe(1);
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(new RegExp(` ci=none .*verdict=REFUSED step=${step}$`));
    expect(ghCalls()).toEqual([]);
  });

  it("a warning on the query's error stream is not part of the answer: green stays green", () => {
    state("gh.err", "A new release of gh is available: 9.9.9");
    const r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(GREEN(rev("--short"), 1));
    expect(r.out).not.toContain("A new release");
  });

  it.each([
    ["success, then failure", [row(5, "completed", "success", "ci"), row(5, "completed", "failure", "ci")]],
    ["failure, then success", [row(5, "completed", "failure", "ci"), row(5, "completed", "success", "ci")]],
  ])("one run id named twice with different outcomes is not an answer in the expected shape (%s)", (_n, r) => {
    rows(...r);
    expectRefused(deploy(), UNREAD(rev("--short"), "the answer was not in the expected shape"));
  });

  it("one run id named twice with the same conclusion but another status is not an answer in the expected shape", () => {
    rows(row(5, "completed", "success", "ci"), row(5, "in_progress", "success", "ci"));
    expectRefused(deploy(), UNREAD(rev("--short"), "the answer was not in the expected shape"));
  });

  it("one run id named twice with the same outcome stays green", () => {
    rows(row(5, "completed", "success", "ci"), row(5, "completed", "success", "ci"));
    const r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(GREEN(rev("--short"), 1));
  });

  it.each([
    ["ids in rising order", [row(9, "completed", "failure", "ci"), row(10, "completed", "success", "ci")]],
    ["ids in falling order", [row(10, "completed", "success", "ci"), row(9, "completed", "failure", "ci")]],
  ])("newest decides — a later ci success over an earlier failure is green (%s)", (_n, r) => {
    rows(...r);
    const out = deploy();
    expect(out.status, out.out).toBe(0);
    expect(out.out).toContain(GREEN(rev("--short"), 1));
    expect(syslog()[0]).toMatch(/ ci=green .*verdict=OK step=post-restart$/);
  });

  it.each([
    ["ids in rising order", [row(9, "completed", "success", "ci"), row(10, "completed", "failure", "ci")]],
    ["ids in falling order", [row(10, "completed", "failure", "ci"), row(9, "completed", "success", "ci")]],
  ])("newest decides — a later ci failure over an earlier success is refused (%s)", (_n, r) => {
    rows(...r);
    expectRefused(deploy(), FAILED(rev("--short"), "'ci' ended failure"));
  });

  it("--skip-ci makes no query, prints one WARNING line and the deploy goes on with ci=skipped", () => {
    state("gh.rc", "1");
    const r = deploy("--skip-ci");
    expect(r.status, r.out).toBe(0);
    expect(ghCalls()).toEqual([]);
    expect(boundCalls()).toEqual([]);
    expect(r.out.split("\n").filter((l) => l.includes("--skip-ci"))).toEqual([
      `[deploy] WARNING — --skip-ci given: the checks of commit ${rev("--short")} were not read.`,
    ]);
    expect(order()).toEqual(["task-guard", "validator", "build", "build-info", "image", "task-guard", "restart"]);
    expect(syslog()[0]).toMatch(/ allow_dirty=no ci=skipped old_pid=100 new_pid=200 verdict=OK step=post-restart$/);
  });

  it("--rollback makes no query (ci=none); --rollback with --skip-ci is a usage error", () => {
    let r = deploy("--rollback");
    expect(r.status).toBe(1);
    expect(ghCalls()).toEqual([]);
    expect(boundCalls()).toEqual([]);
    expect(syslog()[0]).toMatch(/ ci=none .*verdict=REFUSED step=rollback-kept$/);

    for (const args of [["--rollback", "--skip-ci"], ["--skip-ci", "--rollback"]]) {
      rmSync(join(stub, "syslog"));
      r = deploy(...args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.out).toContain("--rollback takes no other flag except --force. Got: --skip-ci");
      expect(r.out).toContain("  --skip-ci       deploy without reading the commit's checks");
      expect(syslog()).toHaveLength(1);
      expect(syslog()[0]).toMatch(/ ci=none .*verdict=REFUSED step=args$/);
    }
    expect(ghCalls()).toEqual([]);
  });

  it("a refusal before the step (dirty tree) makes no query and records ci=none", () => {
    write(join(repo, "src/x.ts"), "export const x = 2;\n");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(ghCalls()).toEqual([]);
    expect(syslog()[0]).toMatch(/ allow_dirty=no ci=none .*verdict=REFUSED step=dirty-tree$/);
  });

  it("--allow-dirty with a green commit goes on and says the uncommitted files were checked by nobody; a red commit is still refused", () => {
    write(join(repo, "src/x.ts"), "export const x = 2;\n");
    const NOBODY = "[deploy] WARNING — the checks are of the commit only: the uncommitted files deployed with --allow-dirty were checked by nobody.";
    let r = deploy("--allow-dirty");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`${GREEN(rev("--short"), 1)}\n${NOBODY}\n`);
    expect(ghCalls()).toEqual([`gh ${QUERY(rev())}`]);
    expect(syslog()[0]).toMatch(/ dirty=yes allow_dirty=yes ci=green .*verdict=OK step=post-restart$/);

    for (const f of ["calls", "syslog", "mainpid.n", "running.n", "health.n", "active.n", "nrestarts.n", "queued.n"]) rmSync(join(stub, f), { force: true });
    rows(row(5, "completed", "failure", "ci"));
    r = deploy("--allow-dirty");
    expectRefused(r, FAILED(rev("--short"), "'ci' ended failure"));
    expect(r.out).not.toContain("checked by nobody");
  });

  // Text a run could execute if it were evaluated: each command would write PWNED into the call log.
  const HOSTILE = `my "ci" x; $(echo PWNED1 >> "$STUB/calls") \`echo PWNED2 >> "$STUB/calls"\` $HOME`;

  it("hostile workflow names are printed as text and decide nothing; only status and conclusion decide", () => {
    rows(row(1, "completed", "success", "ci"), row(2, "completed", "success", HOSTILE), row(3, "completed", "success", "*"));
    let r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(GREEN(rev("--short"), 3));
    expect(calls().filter((c) => c.includes("PWNED"))).toEqual([]);

    for (const f of ["calls", "syslog", "mainpid.n", "running.n", "health.n", "active.n", "nrestarts.n", "queued.n"]) rmSync(join(stub, f), { force: true });
    rows(row(1, "completed", "success", "ci"), row(2, "completed", "failure", HOSTILE), row(3, "completed", "failure", "*"), row(4, "in_progress", "", "esc\u001b[2Jname"));
    r = deploy();
    expectRefused(r, RUNNING(rev("--short"), "'esc?[2Jname'"));
    expect(r.out).toContain(FAILED(rev("--short"), `'${HOSTILE}' ended failure, '*' ended failure`));
    expect(r.out).not.toContain("\u001b");
    expect(calls().filter((c) => c.includes("PWNED"))).toEqual([]);
  });

  it("a name that is ci only after a glob or with spaces is not ci", () => {
    rows(row(5, "completed", "success", "ci "), row(6, "completed", "success", "c*"), row(7, "completed", "success", " ci"));
    expectRefused(deploy(), NONE(rev("--short")));
  });
});

describe("host dependencies (R6)", () => {
  it("matching install record passes (missing optional packages are fine)", () => {
    const r = drive("deploy_check_host_deps");
    expect(r.status).toBe(0);
    expect(r.out).toContain("matches package-lock.json");
  });

  const HOLD = "/var/lib/mc-maintenance-hold";

  /** An install record whose package a is at another version than the lock file's. */
  const mismatch = () =>
    write(
      join(repo, "node_modules/.package-lock.json"),
      JSON.stringify({ packages: { "node_modules/a": { version: "1.0.1" }, "node_modules/b": { version: "2.0.0" } } }),
    );

  it("a version mismatch is refused with numbered operator steps, none chaining the stop with the deploy", () => {
    mismatch();
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.out).toContain("a installed 1.0.1, lockfile 1.0.0");
    const WORDS = ["systemctl stop", "npm ci", "systemctl start", "deploy.sh"];
    for (const line of r.out.split("\n")) {
      const n = WORDS.filter((w) => line.includes(w)).length;
      expect(n, line).toBeLessThanOrEqual(line.includes("mc-maintenance") ? 0 : 1);
    }
    const lines = r.out.split("\n");
    const from = lines.findIndex((l) => l.startsWith("[deploy] Fix ("));
    const to = lines.findIndex((l) => l.startsWith("[deploy] provenance:"));
    expect(lines.slice(from, to)).toEqual([
      "[deploy] Fix (operator, one step at a time; step 3 needs the service STOPPED — never install under it; the hold of step 1 lasts 30 minutes and keeps the outside probes from starting it meanwhile):",
      `[deploy]   1. echo 30 > ${HOLD}`,
      "[deploy]   2. systemctl stop mission-control",
      `[deploy]   3. cd ${repo} && npm_config_allow_git=all npm ci`,
      "[deploy]   4. systemctl start mission-control",
      `[deploy]   5. rm -f ${HOLD}`,
      "[deploy]   6. ./scripts/deploy.sh",
      "[deploy]   If step 3 fails: do not go on. Run step 1 again (30 more minutes), fix the cause, then run step 3 again.",
    ]);
    expect(order()).toEqual([]);
    expect(syslog()[0]).toMatch(/verdict=REFUSED step=host-deps$/);
  });

  it("the hold is written before the stop, and removed after the start and before the deploy", () => {
    mismatch();
    const { out } = drive("deploy_check_host_deps");
    const at = ["echo 30 > ", "systemctl stop", "systemctl start", "rm -f ", "./scripts/deploy.sh"].map((w) => out.indexOf(w));
    expect(at, out).not.toContain(-1);
    expect(at, out).toEqual([...at].sort((a, b) => a - b));
  });

  it("the install step carries the allow-git prefix directly in front of the install", () => {
    mismatch();
    const { out } = drive("deploy_check_host_deps");
    const installs = out.split("\n").filter((l) => l.includes("npm ci"));
    expect(installs, out).toHaveLength(1);
    expect(installs[0]).toMatch(/ && npm_config_allow_git=all npm ci$/);
  });

  it("the hold file the steps name is the one both outside probes read", () => {
    for (const probe of ["healthcheck.sh", "watchdog.sh"]) {
      const text = readFileSync(resolve(HERE, probe), "utf8");
      expect(text.split(`hold=${HOLD}`).length - 1, probe).toBe(1);
    }
    mismatch();
    const { out } = drive("deploy_check_host_deps");
    expect(out.match(/\/var\/lib\/\S*/g), out).toEqual([HOLD, HOLD]);
  });

  it("a matching install record prints none of the steps and does not name the hold file", () => {
    const { status, out } = drive("deploy_check_host_deps");
    expect(status, out).toBe(0);
    expect(out).toContain("matches package-lock.json");
    for (const w of ["Fix (operator", "echo 30", "systemctl stop", "npm ci", "systemctl start", "rm -f", "deploy.sh", "mc-maintenance"]) {
      expect(out, w).not.toContain(w);
    }
  });

  it("a missing package, an extraneous one and a missing install record are refused", () => {
    write(join(repo, "node_modules/.package-lock.json"), JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0" }, "node_modules/z": { version: "9.0.0" } } }));
    let r = drive("deploy_check_host_deps");
    expect(r.status).toBe(1);
    expect(r.out).toContain("missing b@2.0.0");
    expect(r.out).toContain("not in lockfile z");
    rmSync(join(repo, "node_modules/.package-lock.json"));
    r = drive("deploy_check_host_deps");
    expect(r.status).toBe(1);
    expect(r.out).toContain("no install record");
  });
});

describe("migration preflight", () => {
  it("derives the head version from the applied migrations and the JSON signature", () => {
    const r = drive('deploy_migration_preflight && echo "expected=$DEPLOY_EXPECTED_VERSION"');
    expect(r.status).toBe(0);
    expect(r.out).toContain("applied v1..v3 in order, user_version=3");
    expect(r.out).toContain("expected=3");
  });

  it("refuses a gap in the applied versions, a user_version below the head, and a baseline_history table", () => {
    const cases = [
      VALIDATOR_OK.replace("v2 applied", "v4 applied"),
      VALIDATOR_OK.replace('"userVersion":3', '"userVersion":2'),
      VALIDATOR_OK.replace('"tables":{', '"tables":{"baseline_history":["id"],'),
      "[db] schema migration v1 applied: x", // no JSON line
    ];
    for (const out of cases) {
      state("validator.out", out);
      const r = drive("deploy_migration_preflight");
      expect(r.status, out).toBe(1);
      expect(r.out).toContain("REFUSED — fresh-boot schema signature unexpected");
    }
  });

  it("MC_SKIP_MIGRATION_GATE=1 skips the validator and leaves the head unknown", () => {
    env.MC_SKIP_MIGRATION_GATE = "1";
    const r = drive('deploy_migration_preflight && echo "expected=[$DEPLOY_EXPECTED_VERSION]"');
    expect(r.status).toBe(0);
    expect(r.out).toContain("expected=[]");
    expect(calls()).not.toContain("step:validator");
  });
});

describe("snapshot before a migrating deploy (ruling 6)", () => {
  it("no snapshot when the live version equals the head", () => {
    const r = drive("DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(0);
    expect(r.out).toContain("no migration will run, no snapshot taken");
    expect(calls()).not.toContain("step:snapshot");
    expect(calls().some((c) => c.startsWith("sqlite3 -readonly data/mc.db PRAGMA user_version"))).toBe(true);
  });

  it("live below the head: runs the helper, proves the file and keeps it outside the helper's rotation", () => {
    state("live_version", "2");
    state("snap_version", "2");
    write(join(stub, "snapshot.writes"), "");
    const r = drive("DEPLOY_COMMIT=abc1234; DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(0);
    expect(calls()).toContain("step:snapshot");
    const m = r.out.match(/Snapshot taken before the build \(the migration runs at the restart\): (backups\/pre-migrate-v2-abc1234-\d+\.db) \(schema v2\)/);
    expect(m, r.out).not.toBeNull();
    expect(r.out).toContain("it replaces today's date-named mc-*.db and is kept until removed by hand");
    // The kept name is outside backup-db.sh's mc-*.db rotation and same-day overwrite.
    expect(m![1]).not.toMatch(/(^|\/)mc-[^/]*\.db$/);
    expect(readFileSync(join(repo, m![1]), "utf8")).toBe("db\n");
    expect(existsSync(join(repo, `backups/mc-${new Date().toISOString().slice(0, 10)}.db`))).toBe(false);
  });

  it("the helper's rotation pattern is mc-*.db (the kept snapshot's name must stay outside it)", () => {
    const helper = readFileSync(resolve(HERE, "backup-db.sh"), "utf8");
    expect(helper).toMatch(/mc-\*\.db/);
    expect("pre-migrate-v2-abc1234-1.db").not.toMatch(/^mc-.*\.db$/);
  });

  it("a migrating full deploy names the commit in the kept snapshot and still ends OK", () => {
    state("live_version", "2");
    state("snap_version", "2");
    write(join(stub, "snapshot.writes"), "");
    const r = deploy();
    expect(r.status, r.out).toBe(0);
    expect(order()).toEqual(["task-guard", "validator", "snapshot", "build", "build-info", "image", "task-guard", "restart"]);
    expect(r.out).toMatch(/backups\/pre-migrate-v2-[0-9a-f]{7,}-\d+\.db/);
  });

  it("live AHEAD of the new code's head warns with both numbers and takes no snapshot", () => {
    state("live_version", "4");
    const r = drive("DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(0);
    expect(r.out).toContain("WARNING — live schema v4 is AHEAD of the new code's head v3");
    expect(calls()).not.toContain("step:snapshot");
  });

  it("refuses when the helper fails, writes nothing, or writes a copy at another version", () => {
    state("live_version", "2");
    state("snapshot.rc", "1");
    let r = drive("DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(1);
    expect(r.out).toContain("the snapshot helper failed");

    state("snapshot.rc", "0"); // exit 0 with no file: the helper's status alone is not trusted
    r = drive("DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(1);
    expect(r.out).toContain("no fresh snapshot");

    write(join(stub, "snapshot.writes"), "");
    state("snap_version", "1");
    r = drive("DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(1);
    expect(r.out).toContain("reports schema v1, live is v2");
  });

  it("a snapshot refusal in a full run stops before the build", () => {
    state("live_version", "2");
    state("snapshot.rc", "1");
    const r = deploy();
    expect(r.status).toBe(1);
    expect(order()).toEqual(["task-guard", "validator", "snapshot"]);
    expect(syslog()[0]).toMatch(/verdict=REFUSED step=snapshot$/);
  });

  it("an unknown head (gate skipped) takes the snapshot", () => {
    write(join(stub, "snapshot.writes"), "");
    const r = drive("DEPLOY_EXPECTED_VERSION=; deploy_snapshot_decision");
    expect(r.status).toBe(0);
    expect(calls()).toContain("step:snapshot");
  });

  it("an unreadable live version is refused", () => {
    state("live_version", "Error: database is locked");
    const r = drive("DEPLOY_EXPECTED_VERSION=3; deploy_snapshot_decision");
    expect(r.status).toBe(1);
    expect(r.out).toContain("could not read the live schema version");
  });
});

describe("post-restart check (R3)", () => {
  // Called directly with the state deploy_capture_baseline + deploy_wait_old_exit leave.
  const post = (extra = "") =>
    drive(`DEPLOY_OLD_PID=100; DEPLOY_NEW_PID=200; DEPLOY_NRESTARTS_PRE=0; DEPLOY_PREV_TOOLS=150
DEPLOY_PREV_CHANNELS="telegram=true"; DEPLOY_SINCE="2026-11-10 10:00:00"; ${extra}
deploy_post_restart_check; echo "rc=$?"`);

  it("stable PID, health 200 with the channel connected, same tools, no errors: rc 0", () => {
    state("mainpid.seq", "200");
    const r = post();
    expect(r.out).toContain("rc=0");
    expect(r.out).toContain("Stable — MainPID 200 active");
    expect(r.out).toContain("Health 200; channels: telegram=true");
    expect(calls()).toContain("journalctl _SYSTEMD_UNIT=mission-control.service _PID=200 --since 2026-11-10 10:00:00 -o cat --no-pager");
  });

  it("the tool count and the error counts read only the new process's lines", () => {
    state("mainpid.seq", "200");
    const oldErr = '{"level":"error","msg":"old process error"}';
    state("journal-old.txt", [TOOLS(150), oldErr, oldErr].join("\n"));
    const r = post();
    expect(r.out, r.out).toContain("rc=0");
    expect(r.out).toContain("No fatal or error-level lines since the restart");
    const reads = calls().filter((c) => c.startsWith("journalctl") && c.includes("--since"));
    expect(reads).toHaveLength(3);
    for (const c of reads) expect(c).toContain("_SYSTEMD_UNIT=mission-control.service _PID=200 ");
  });

  it("a PID change inside the window is a restart loop", () => {
    state("mainpid.seq", "300");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — restart loop: MainPID 200 → 300");
  });

  it("the unit leaving active inside the window is a restart loop", () => {
    state("mainpid.seq", "200");
    state("active.seq", "activating");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("unit activating");
  });

  it("a window of 0 still polls once", () => {
    state("mainpid.seq", "300");
    let r = post("DEPLOY_STABLE_SECS=0");
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("MainPID 200 → 300");

    rmSync(join(stub, "mainpid.n"));
    rmSync(join(stub, "calls"));
    state("mainpid.seq", "200");
    r = post("DEPLOY_STABLE_SECS=0");
    expect(r.out).toContain("rc=0");
    expect(calls().filter((c) => c === "systemctl is-active mission-control")).toHaveLength(1);
  });

  it("the window keeps polling for its whole length", () => {
    state("mainpid.seq", "200");
    const r = post("DEPLOY_STABLE_SECS=2");
    expect(r.out).toContain("rc=0");
    // SECONDS ticks on wall-clock boundaries: a 2 s window lasts at least 1 s, so more than one poll.
    expect(calls().filter((c) => c === "systemctl is-active mission-control").length).toBeGreaterThanOrEqual(2);
  });

  it("NRestarts rising between the window's start and end is a restart loop", () => {
    state("mainpid.seq", "200");
    state("nrestarts.seq", "0\n1");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("NRestarts rose 0 → 1 during the window");
  });

  it("NRestarts above 0 at the window's start after 0 before the restart is a restart loop", () => {
    state("mainpid.seq", "200");
    state("nrestarts.seq", "1");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("NRestarts 0 before the restart, 1 at the window's start");
  });

  it("NRestarts steady through the window is not compared with a non-zero pre-restart value", () => {
    state("mainpid.seq", "200");
    for (const seq of ["0", "3"]) {
      rmSync(join(stub, "mainpid.n"), { force: true });
      rmSync(join(stub, "nrestarts.n"), { force: true });
      state("nrestarts.seq", seq);
      const r = post("DEPLOY_NRESTARTS_PRE=2");
      expect(r.out, seq).toContain("rc=0");
    }
  });

  it("health that never answers 200 fails", () => {
    state("mainpid.seq", "200");
    state("health.seq", "503 {}");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("loopback health answered 503");
  });

  it("health recovering within the wait passes", () => {
    state("mainpid.seq", "200");
    state("health.seq", '000\n200 {"messaging":{"telegram":true}}');
    // 2 s on a SECONDS clock is at least 1 s: the second read always happens.
    const r = post("DEPLOY_HEALTH_WAIT_SECS=2");
    expect(r.out).toContain("rc=0");
  });

  it("a channel connected before the restart and not after fails, by name", () => {
    state("mainpid.seq", "200");
    state("health.seq", '200 {"messaging":{"telegram":false,"whatsapp":true}}');
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — channel telegram was connected before the restart and is not now");
  });

  it("a channel missing from the map after the restart fails", () => {
    state("mainpid.seq", "200");
    state("health.seq", '200 {"messaging":{"whatsapp":true}}');
    const r = post('DEPLOY_PREV_CHANNELS="telegram=true\nwhatsapp=true"');
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("channel telegram was connected");
  });

  it("with no baseline, at least one connected channel is required", () => {
    state("mainpid.seq", "200");
    state("health.seq", '200 {"messaging":{}}');
    const r = post('DEPLOY_PREV_CHANNELS=""');
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("no messaging channel connected");
  });

  it("a lower tool count than the previous boot warns with both numbers (rc 3, not a failure)", () => {
    state("mainpid.seq", "200");
    state("journal-new.txt", [TOOLS(140), INFO].join("\n"));
    const r = post();
    expect(r.out).toContain("rc=3");
    expect(r.out).toContain("WARNING — tool count dropped: 150 before, 140 now");
  });

  it("error-level lines fail with a count; fatal and uncaught lines fail", () => {
    state("mainpid.seq", "200");
    const err = '{"level":"error","time":"t","module":"mc","msg":"unhandled rejection"}';
    state("journal-new.txt", [TOOLS(150), err, err].join("\n"));
    let r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — 2 error-level line(s) in the journal since the restart.");
    expect(r.out).not.toContain("WARNING");

    rmSync(join(stub, "mainpid.n"));
    state("journal-new.txt", [TOOLS(150), '{"level":"fatal","time":"t","module":"mc","msg":"cannot open the database — shutting down"}'].join("\n"));
    r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — 1 fatal/uncaught line(s)");
  });

  it("a journal that cannot be read after the restart is FAILED, never 'no lines'", () => {
    state("journal-new.txt", "FAIL");
    const r = deploy();
    expect(r.status, r.out).toBe(1);
    expect(r.out).toContain(
      "FAILED — the journal of the new process could not be read, so the check cannot tell whether it logged errors.",
    );
    expect(r.out).not.toContain("No fatal or error-level lines");
    expect(r.out).not.toMatch(/\d+ (fatal\/uncaught|error-level) line\(s\)/);
    expect(syslog()).toHaveLength(1);
    expect(syslog()[0]).toMatch(/verdict=FAILED step=post-restart$/);
  });

  it("a journal that reads fine with no lines counts 0 and 0 (only the missing tool line warns)", () => {
    state("mainpid.seq", "200");
    write(join(stub, "journal-new.txt"), "");
    const r = post();
    expect(r.out).toContain("rc=3");
    expect(r.out).toContain("WARNING — no tool count line from this boot.");
    expect(r.out).not.toContain("FAILED");
  });

  it("lines at error priority fail with their count when the plain text holds no error lines", () => {
    state("mainpid.seq", "200");
    const marker = "PRIVATE-PRIORITY-TEXT-41c9";
    state("journal-prio.txt", [`[whatsapp] Send failed, queued: ${marker}`, `${marker} second line`].join("\n"));
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — 2 line(s) at error priority in the journal since the restart.");
    expect(r.out).not.toContain("error-level line(s)");
    expect(r.out).not.toContain("No fatal or error-level lines");
    expect(r.out).toContain("--since '2026-11-10 10:00:00' (error priority: add -p err)");
    expect(r.out).not.toContain(marker);
  });

  it("exactly one line at error priority is FAILED with a count of 1", () => {
    state("mainpid.seq", "200");
    state("journal-prio.txt", "one line");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — 1 line(s) at error priority in the journal since the restart.");
    expect(r.out).not.toContain("No fatal or error-level lines");
  });

  it("both reads clean print the unchanged OK line", () => {
    state("mainpid.seq", "200");
    write(join(stub, "journal-prio.txt"), "");
    const r = post();
    expect(r.out).toContain("rc=0");
    expect(r.out).toContain("[deploy] No fatal or error-level lines since the restart.\n");
    expect(r.out).not.toContain("FAILED");
  });

  it("a priority read that fails is FAILED, never 'no lines'", () => {
    state("mainpid.seq", "200");
    state("journal-prio.txt", "FAIL");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain(
      "FAILED — the error-priority lines of the new process could not be read, so the check cannot tell whether it logged errors.",
    );
    expect(r.out).not.toContain("No fatal or error-level lines");
    expect(r.out).not.toMatch(/\d+ line\(s\) at error priority/);
    expect(r.out).toContain("(error priority: add -p err)");
  });

  it("error-level text lines and error-priority lines both above 0 print both lines", () => {
    state("mainpid.seq", "200");
    state("journal-new.txt", [TOOLS(150), '{"level":"error","msg":"x"}'].join("\n"));
    state("journal-prio.txt", "a\nb\nc");
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("FAILED — 1 error-level line(s) in the journal since the restart.");
    expect(r.out).toContain("FAILED — 3 line(s) at error priority in the journal since the restart.");
  });

  it("the priority read carries the unit, the new process's pid and the same since value", () => {
    state("mainpid.seq", "200");
    post();
    expect(calls()).toContain(
      "journalctl _SYSTEMD_UNIT=mission-control.service _PID=200 --since 2026-11-10 10:00:00 -p err -q -o cat --no-pager",
    );
  });

  it("journal lines are never printed, only counted", () => {
    state("mainpid.seq", "200");
    const marker = "PRIVATE-MESSAGE-TEXT-7f3a";
    state(
      "journal-new.txt",
      [TOOLS(150), `{"level":"error","msg":"${marker}"}`, `{"level":"fatal","msg":"${marker}"}`, `SyntaxError: ${marker}`].join("\n"),
    );
    state("journal-old.txt", `${TOOLS(150)}\n{"level":"error","msg":"${marker}"}`);
    const r = post();
    expect(r.out).toContain("rc=1");
    expect(r.out).not.toContain(marker);
  });

  it("failures print the clean-checkout guidance, never a checkout over the tree", () => {
    state("mainpid.seq", "200");
    state("health.seq", "503 {}");
    const r = post();
    expect(r.out).toContain("re-deploy the previous commit from a clean checkout");
    expect(r.out).not.toMatch(/git checkout/);
  });
});

describe("deploy_count_log_levels (the logger writes level labels)", () => {
  it("counts the logger's real error and fatal lines plus uncaught and Node crash shapes", () => {
    const lines = [
      '{"level":"error","time":"2026-11-10T10:00:00.000Z","pid":1,"hostname":"h","module":"mc","msg":"unhandled rejection"}',
      '{"level":"fatal","time":"2026-11-10T10:00:00.000Z","pid":1,"hostname":"h","module":"mc","msg":"fatal error"}',
      "Uncaught TypeError: x is not a function",
      "[UnhandledPromiseRejection: This error originated either by throwing inside of an async function]",
      "SyntaxError: The requested module './x.js' does not provide an export named 'y'",
      '{"level":"info","msg":"no error here, error in text only"}',
      '{"level":"warn","msg":"fatal word in a warning"}',
      '{"level":50,"msg":"numeric levels are not what this logger writes"}',
      "[messaging] Telegram channel active",
    ];
    const r = drive(`printf '%s\\n' "$@" | deploy_count_log_levels`, lines);
    expect(r.out.trim()).toBe("4 1");
  });
});

describe("old PID exit without signals (/proc)", () => {
  it("waits for MainPID to change and the old PID's /proc entry to go", () => {
    mkdirSync(join(root, "proc/100"));
    state("mainpid.seq", "100\n200");
    let r = drive('DEPLOY_OLD_PID=100; deploy_wait_old_exit; echo "rc=$? new=$DEPLOY_NEW_PID"');
    expect(r.out).toContain("rc=1");
    expect(r.out).toContain("old PID 100 still alive");

    rmSync(join(root, "proc/100"), { recursive: true });
    rmSync(join(stub, "mainpid.n"));
    state("mainpid.seq", "200");
    r = drive('DEPLOY_OLD_PID=100; deploy_wait_old_exit; echo "rc=$? new=$DEPLOY_NEW_PID"');
    expect(r.out).toContain("rc=0 new=200");
  });

  it("deploy_pid_alive takes only a numeric pid above 1", () => {
    mkdirSync(join(root, "proc/4242"));
    const r = drive(
      'for p in 4242 4243 1 0 "" "-1" "42 43" "../proc"; do if deploy_pid_alive "$p"; then echo "alive:[$p]"; fi; done',
    );
    expect(r.out.trim()).toBe("alive:[4242]");
  });

  it("neither the lib nor deploy.sh signals the service or a task (the one signal is the time bound of the checks query)", () => {
    for (const file of [LIB, DEPLOY]) {
      const code = readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => !l.trim().startsWith("#"));
      // A signal-sending command in command position (start, after an operator or `$(`).
      expect(code.filter((l) => /(^|[;&|(`]|\$\()\s*(kill|pkill|killall|trap|timeout)\b/.test(l.trim())), file).toEqual([]);
    }
    expect(readFileSync(LIB, "utf8")).toContain('[[ -d "$PROC_ROOT/$1" ]]');
    const lib = readFileSync(LIB, "utf8").split("\n").filter((l) => !l.trim().startsWith("#"));
    expect(lib.filter((l) => l.includes('"$TIMEOUT"'))).toHaveLength(1);
  });
});

describe("provenance (R4): one system-log line at every exit", () => {
  const cases: Array<[string, () => void, string[], string, number]> = [
    ["bad argument", () => {}, ["--drain", "x"], "REFUSED step=args", 2],
    ["dirty tree", () => write(join(repo, "scripts/s.sh"), "echo t\n"), [], "REFUSED step=dirty-tree", 1],
    ["checks not green", () => state("gh.out", "1\tcompleted\tfailure\tci"), [], "REFUSED step=ci", 1],
    ["host deps", () => rmSync(join(repo, "node_modules/.package-lock.json")), [], "REFUSED step=host-deps", 1],
    ["running tasks", () => state("running.seq", "1"), [], "BLOCKED step=task-guard", 1],
    ["migration gate", () => state("validator.rc", "1"), [], "REFUSED step=migration-gate", 1],
    ["snapshot", () => { state("live_version", "1"); state("snapshot.rc", "1"); }, [], "REFUSED step=snapshot", 1],
    ["build", () => state("build.rc", "1"), [], "FAILED step=build", 1],
    ["build-info", () => state("build-info.rc", "1"), [], "FAILED step=build-info", 1],
    ["image", () => state("image.rc", "1"), [], "FAILED step=image", 1],
    ["second guard", () => state("running.seq", "0\n3"), [], "BLOCKED step=task-guard-pre-restart", 1],
    ["restart", () => state("restart.rc", "1"), [], "FAILED step=restart", 1],
    ["old pid never exits", () => state("mainpid.seq", "100"), [], "FAILED step=old-pid", 1],
    ["crash loop", () => state("mainpid.seq", "100\n200\n300"), [], "FAILED step=post-restart", 1],
    ["error-level lines", () => state("journal-new.txt", [TOOLS(150), '{"level":"error","msg":"x"}'].join("\n")), [], "FAILED step=post-restart", 1],
    ["warning", () => state("journal-new.txt", TOOLS(10)), [], "WARNING step=post-restart", 0],
    ["ok", () => {}, [], "OK step=post-restart", 0],
  ];

  for (const [name, arrange, args, verdict, code] of cases) {
    it(`${name} → ${verdict}`, () => {
      arrange();
      const r = deploy(...args);
      expect(r.status, r.out).toBe(code);
      const lines = syslog();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(
        new RegExp(
          `^-t mc-deploy -- commit=[0-9a-f]{7,} dirty=(yes|no|unknown) allow_dirty=(yes|no) ci=(green|skipped|refused|none) old_pid=\\S* new_pid=\\S* verdict=${verdict}$`,
        ),
      );
      expect(r.out).toContain(`provenance: commit=`);
    });
  }

  it("records the old and new PID of a completed restart", () => {
    deploy();
    expect(syslog()[0]).toContain("old_pid=100 new_pid=200 verdict=OK");
    // The previous boot's tool count is read from the old process's own lines, before the restart.
    const c = calls();
    const prev = c.indexOf("journalctl _SYSTEMD_UNIT=mission-control.service _PID=100 -o cat --no-pager");
    expect(prev).toBeGreaterThan(-1);
    expect(prev).toBeLessThan(c.indexOf("systemctl restart mission-control"));
  });
});

describe("scripts/deploy.sh is the thin ordered sequence", () => {
  const text = readFileSync(DEPLOY, "utf8");
  const cmds = text.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));

  it("gates, sources the lib and hands every decision to deploy_run", () => {
    expect(cmds).toEqual([
      "set -e",
      "cd /root/claude/mission-control",
      "source scripts/lib/operator-gate.sh",
      "require_operator_context",
      "SYSTEMCTL=systemctl JOURNALCTL=journalctl CURL=curl SQLITE3=sqlite3 LOGGER=logger GIT=git NODE=node PYTHON3=python3 FLOCK=flock GH=gh TIMEOUT=timeout",
      "PROC_ROOT=/proc DEPLOY_SERVICE=mission-control DEPLOY_DB=data/mc.db DEPLOY_BACKUP_DIR=backups DEPLOY_SINGLE_RUN_FILE=/run/mission-control-deploy.lock DEPLOY_CI_REPO=github.com/kosm1x/agent-controller",
      "DEPLOY_HEALTH_URL=http://127.0.0.1:8080/health DEPLOY_STABLE_SECS=15 DEPLOY_HEALTH_WAIT_SECS=60 DEPLOY_POLL_SECS=2",
      "source scripts/lib/deploy-checks.sh",
      'deploy_run "$@"',
    ]);
  });

  it("assigns every command variable and window value the lib reads, at the lib's own default", () => {
    const assigned = new Map(
      cmds
        .filter((l) => /^[A-Z_]+=\S/.test(l))
        .flatMap((l) => l.split(" "))
        .map((kv) => kv.split("=", 2) as [string, string]),
    );
    const lib = readFileSync(LIB, "utf8");
    const defaults = [...lib.matchAll(/\$\{([A-Z_]+):=([^}]*)\}/g)].map((m) => [m[1], m[2]] as const);
    const knobs = ["MC_DEPLOY_TIMEOUT_SECS"];
    expect(defaults.length).toBeGreaterThan(10);
    for (const [name, value] of defaults) {
      if (knobs.includes(name)) expect(assigned.has(name), name).toBe(false);
      else expect(assigned.get(name), name).toBe(value);
    }
    expect(assigned.has("MC_SKIP_MIGRATION_GATE")).toBe(false);
    expect(lib).toContain(': "${DEPLOY_HEALTH_WAIT_SECS:=60}"');
  });

  it("documents every flag and the two env knobs", () => {
    for (const s of ["--force", "--drain <secs>", "--allow-dirty", "--skip-ci", "MC_SKIP_MIGRATION_GATE", "MC_DEPLOY_TIMEOUT_SECS"]) {
      expect(text).toContain(s);
    }
  });
});
