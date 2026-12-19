/**
 * The kept build (dist-kept/kept) and `deploy.sh --rollback` in
 * scripts/lib/deploy-checks.sh, through the stub harness shared with
 * deploy-checks.test.ts (lib/deploy-checks.harness.ts): stub commands, a PATH-first
 * deny directory and a throwaway git repo per case; no test touches the service,
 * the journal, the live database, the system log or the network. Builds change
 * places through the real folder exchange, except where a case points the
 * interpreter at a failing stub.
 */
import { describe, it, expect } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEPLOY, HERE, INFO, LIB, TOOLS, calls, drive, env, order, repo, state, stub, syslog, write } from "./lib/deploy-checks.harness.js";

describe("the kept build and --rollback", () => {
  const REC = "deploy-record";
  const DIST = () => join(repo, "dist");
  const KEPT = () => join(repo, "dist-kept/kept");
  const kd = (name: string) => join(repo, "dist-kept", name);
  const LATCH = () => kd("first-keep-done");
  /** dist-kept/ without the first-deploy latch, which tests check on their own. */
  const keptDir = () => readdirSync(join(repo, "dist-kept")).filter((n) => n !== "first-keep-done").sort();
  const which = (dir: string) => readFileSync(join(dir, "which"), "utf8").trim();
  /** The record inside build folder `dir`, or null when it has none. */
  const recordOf = (dir: string): Record<string, string> | null =>
    existsSync(join(dir, REC))
      ? Object.fromEntries(
          readFileSync(join(dir, REC), "utf8")
            .trim()
            .split("\n")
            .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
        )
      : null;
  const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
  const lockSha = () => sha(readFileSync(join(repo, "package-lock.json")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  /** The hash of package-lock.json as committed in `commit`. */
  const lockAt = (commit: string) => sha(execFileSync("git", ["cat-file", "blob", `${commit}:package-lock.json`], { cwd: repo, env }));

  // Each build label gets its own commit (empty unless the test staged a
  // change), so a build's build-info.json names a commit git knows.
  const commits: Record<string, string> = {};
  const C = (label: string) => commits[label];
  const commitFor = (label: string) => {
    git("commit", "-q", "--allow-empty", "-m", label);
    commits[label] = git("rev-parse", "--short", "HEAD");
    return commits[label];
  };

  type Rec = { lock?: string; schema?: string; finished?: string };
  /** A whole build folder `dir` labelled `label`, from its own commit; with a record unless `rec` is null. */
  const build = (dir: string, label: string, rec: Rec | null, info: { commitShort?: string; dirty?: boolean } = {}) => {
    const commit = info.commitShort ?? commitFor(label);
    rmSync(dir, { recursive: true, force: true });
    write(join(dir, "which"), `${label}\n`);
    write(
      join(dir, "build-info.json"),
      JSON.stringify({ commitShort: commit, builtAt: "2026-12-01T00:00:00Z", dirty: info.dirty ?? false }),
    );
    if (rec) write(join(dir, REC), `lock=${rec.lock ?? lockAt(commit)}\nschema=${rec.schema ?? "3"}\nfinished=${rec.finished ?? "yes"}\n`);
  };
  /** dist/ as a live build from before this code leaves it: no record. */
  const seedDist = (label: string, info: { commitShort?: string; dirty?: boolean } = {}) => build(DIST(), label, null, info);

  // The build stub writes a build labelled by $STUB/label, from the commit in
  // $STUB/commit, over dist/ before it returns its code, so a failing build
  // leaves its part in dist/. Like tsc it does not clear dist/ first: a file
  // it does not write (such as the record) stays.
  const BUILDS = `deploy_build() {
  echo step:build >> "$STUB/calls"
  mkdir -p dist; cat "$STUB/label" > dist/which
  printf '{"commitShort":"%s","builtAt":"2026-12-02T00:00:00Z","dirty":false}\\n' "$(cat "$STUB/commit")" > dist/build-info.json
  return "$(cat "$STUB/build.rc" 2>/dev/null || echo 0)"
}
`;
  /** Points the exchange's interpreter at a stub that records the call and fails. */
  const EXCHANGE_FAILS = () => {
    write(join(stub, "bin/exchange-fails"), '#!/bin/bash\necho "exchange ${@: -2}" >> "$STUB/calls"\nexit 1\n', 0o755);
    return 'PYTHON3="$STUB/bin/exchange-fails"\n';
  };
  /** The restart also moves the live schema to `v` (the new code's migration). */
  const MIGRATES = (v: string) =>
    `deploy_restart() { echo '${v}' > "$STUB/live_version"; "$SYSTEMCTL" daemon-reload && "$SYSTEMCTL" restart "$DEPLOY_SERVICE"; }\n`;
  const JOURNAL_ERROR = () => state("journal-new.txt", [TOOLS(150), '{"level":"error","msg":"x"}'].join("\n"));
  const JOURNAL_OK = () => state("journal-new.txt", [TOOLS(150), INFO].join("\n"));

  /** Each run starts its stub sequences, call log and system log afresh. */
  const fresh = () => {
    for (const f of ["mainpid.n", "nrestarts.n", "active.n", "health.n", "running.n", "queued.n", "calls", "syslog"]) {
      rmSync(join(stub, f), { force: true });
    }
  };
  /** A deploy of a new commit labelled `label`, with shell code `prefix` defined first. */
  const runWith = (prefix: string, label: string, ...args: string[]) => {
    state("label", label);
    state("commit", commitFor(label));
    fresh();
    return drive(`${BUILDS}${prefix}deploy_run "$@"`, args);
  };
  const run = (label: string, ...args: string[]) => runWith("", label, ...args);
  const rollbackWith = (prefix: string, ...args: string[]) => {
    fresh();
    return drive(`${prefix}deploy_run "$@"`, ["--rollback", ...args]);
  };
  const rollback = (...args: string[]) => rollbackWith("", ...args);

  const A = "aaaa111";
  const B = "bbbb222";
  const FIRST = "First deploy that keeps builds: the build now in dist/ has no record and is kept as finished.";
  const HINT = (c: string) =>
    `To put the kept build live: ./scripts/deploy.sh --rollback switches dist/ to build ${c} and restarts (the database is not switched back).`;
  const OLD = "To roll back: re-deploy the previous commit from a clean checkout.";
  const WHY = {
    unfinished: "its deploy did not finish",
    lockUnknown: "the package-lock.json it was made with is not known",
    lock: "the package-lock.json in the checkout now differs from the one it was made with",
    schema: (now: string, was: string) => `the database schema is ${now} now and was ${was} when it was kept`,
  };
  const NEXT = {
    earlier: "the way back is a re-deploy of the earlier commit from a clean checkout of it",
    commit: (c: string) => `the way back is a re-deploy of commit ${c} from a clean checkout of it`,
    force: "pass --force to switch anyway",
  };
  const WOULD = (c: string, why: string, next: string) => `--rollback would refuse the kept build ${c}: ${why}; ${next}.`;
  const FORWARD = (a: string, b: string) =>
    `Switched: build ${a} is now in dist/; build ${b} is kept in dist-kept/kept, and a second --rollback switches forward to it again.`;
  const NOT_FORWARD = (a: string, b: string, why: string) =>
    `Switched: build ${a} is now in dist/; build ${b} is kept in dist-kept/kept, but --rollback would refuse it: ${why}.`;
  const UNKNOWN_LOCK = (c: string) =>
    `REFUSED — the package-lock.json the kept build ${c} was made with is not known. The way back is a re-deploy of commit ${c} from a clean checkout of it; nothing was moved.`;
  const NO_KEPT =
    "REFUSED — there is no complete kept build to switch back to (nothing in dist-kept/kept, or it is a build whose deploy did not finish). The way back is a re-deploy of the earlier commit from a clean checkout of it; nothing was moved.";
  /** The first-deploy latch, as any completed keep step leaves it. */
  const latch = () => write(LATCH(), "");
  /** What two finished deploys, A then B, leave (the first case runs them): dist/ is B, the kept slot A, both with their records. */
  const twoDeploys = () => {
    build(KEPT(), A, {});
    build(DIST(), B, {});
    latch();
  };

  describe("the keep step and the record", () => {
    it("a finished deploy writes its record into dist/; the next deploy keeps that build, record and all, after the last refusal and before the build", () => {
      let r = run(A);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("No build in dist/ to keep.");
      expect(recordOf(DIST())).toEqual({ lock: lockSha(), schema: "3", finished: "yes" });
      expect(existsSync(KEPT())).toBe(false);
      expect(existsSync(LATCH())).toBe(true);

      r = run(B);
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(B);
      expect(which(KEPT())).toBe(A);
      expect(recordOf(KEPT())).toEqual({ lock: lockAt(C(A)), schema: "3", finished: "yes" });
      expect(recordOf(DIST())).toEqual({ lock: lockSha(), schema: "3", finished: "yes" });
      expect(r.out).not.toContain(FIRST);
      const snap = r.out.indexOf("no migration will run, no snapshot taken");
      const kept = r.out.indexOf(`Kept the build now in dist/ (commit ${C(A)}) in dist-kept/kept.`);
      const building = r.out.indexOf("Building...");
      expect(snap).toBeGreaterThan(-1);
      expect(kept).toBeGreaterThan(snap);
      expect(building).toBeGreaterThan(kept);
      expect(keptDir()).toEqual(["kept"]);
    });

    it("a deploy refused at the last gate leaves the kept build and dist/'s record as they were", () => {
      twoDeploys();
      const before = readFileSync(join(DIST(), REC), "utf8");
      state("live_version", "2");
      state("snapshot.rc", "1");
      const r = run("cccc333");
      expect(r.status).toBe(1);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=snapshot$/);
      expect(which(KEPT())).toBe(A);
      expect(which(DIST())).toBe(B);
      expect(readFileSync(join(DIST(), REC), "utf8")).toBe(before);
    });

    it("first deploy with this code (no latch): the live build is kept as finished with its commit's lockfile, and --rollback switches to it", () => {
      seedDist(A);
      let r = run(B);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(FIRST);
      expect(which(KEPT())).toBe(A);
      expect(recordOf(KEPT())).toEqual({ lock: lockAt(C(A)), schema: "3", finished: "yes" });
      expect(existsSync(LATCH())).toBe(true);

      r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(A);
      expect(which(KEPT())).toBe(B);
      expect(r.out).toContain(FORWARD(C(A), C(B)));
    });

    it("the first-deploy rule applies once: with the latch present a build without a record is not kept", () => {
      seedDist(A);
      latch();
      const r = run(B);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("Not keeping dist/: it has no record of a finished deploy. Kept build: none.");
      expect(r.out).not.toContain(FIRST);
      expect(existsSync(KEPT())).toBe(false);
    });

    it("first deploy on an existing host whose first copy failed: the next deploy is still the first and keeps the live build as finished", () => {
      seedDist(A);
      state("label", B);
      state("commit", commitFor(B));
      fresh();
      let r = drive(`${BUILDS}cp() { echo "cp: No space left on device" >&2; return 1; }\ndeploy_run`);
      expect(r.status).toBe(1);
      expect(r.out).toContain(FIRST);
      expect(r.out).toContain("REFUSED — could not keep a copy of the build now in dist/; nothing was built, the kept build is unchanged.");
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=keep$/);
      expect(existsSync(LATCH())).toBe(false);
      expect(keptDir()).toEqual([]);
      expect(which(DIST())).toBe(A);

      r = run("cccc333");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(FIRST);
      expect(which(KEPT())).toBe(A);
      expect(recordOf(KEPT())).toEqual({ lock: lockAt(C(A)), schema: "3", finished: "yes" });
      expect(existsSync(LATCH())).toBe(true);
    });

    it("first deploy on an existing host whose first copy was interrupted (a temporary folder, no latch): the next deploy is still the first", () => {
      seedDist(A);
      build(kd(".incoming.31"), "zzzz111", null);
      rmSync(join(kd(".incoming.31"), "build-info.json"));
      const r = run(B);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(FIRST);
      expect(which(KEPT())).toBe(A);
      expect(recordOf(KEPT())).toEqual({ lock: lockAt(C(A)), schema: "3", finished: "yes" });
      expect(keptDir()).toEqual(["kept"]);
      expect(existsSync(LATCH())).toBe(true);
    });

    it("fresh machine: no dist/ at the first deploy writes the latch; a build that then fails leaves a dist/ without a record that the next deploy does not keep", () => {
      state("build.rc", "1");
      let r = run(A);
      expect(r.status).toBe(1);
      expect(r.out).toContain("No build in dist/ to keep.");
      expect(existsSync(LATCH())).toBe(true);
      expect(keptDir()).toEqual([]);
      expect(recordOf(DIST())).toBeNull();
      state("build.rc", "0");

      r = run(B);
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain("Not keeping dist/: it has no record of a finished deploy. Kept build: none.");
      expect(r.out).not.toContain(FIRST);
      expect(existsSync(KEPT())).toBe(false);
    });

    it("a latch that cannot be written refuses before the build", () => {
      seedDist(A);
      mkdirSync(LATCH(), { recursive: true });
      const r = run(B);
      expect(r.status).toBe(1);
      expect(r.out).toContain("REFUSED — could not write dist-kept/first-keep-done; nothing was built.");
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=keep$/);
      expect(order()).toEqual(["task-guard", "validator"]);
      expect(which(DIST())).toBe(A);
      expect(which(KEPT())).toBe(A);
    });

    // T4: the hint after each failing step, read from the kept build as --rollback would judge it.
    const FAILURES: Array<[string, string, () => void, () => void]> = [
      ["build", "FAILED step=build", () => state("build.rc", "1"), () => state("build.rc", "0")],
      ["build-info", "FAILED step=build-info", () => state("build-info.rc", "1"), () => state("build-info.rc", "0")],
      ["image", "FAILED step=image", () => state("image.rc", "1"), () => state("image.rc", "0")],
      ["restart", "FAILED step=restart", () => state("restart.rc", "1"), () => state("restart.rc", "0")],
      ["after-restart check", "FAILED step=post-restart", JOURNAL_ERROR, JOURNAL_OK],
      ["task guard before the restart", "BLOCKED step=task-guard-pre-restart", () => state("running.seq", "0\n2"), () => state("running.seq", "0")],
      ["wait for the old process", "FAILED step=old-pid", () => state("mainpid.seq", "100"), () => state("mainpid.seq", "100\n200")],
    ];
    for (const [step, verdict, arrange, undo] of FAILURES) {
      it(`a failed ${step} prints the --rollback hint for the kept build and leaves dist/ without a record`, () => {
        twoDeploys();
        arrange();
        const failed = run("cccc333");
        expect(failed.status).toBe(1);
        expect(syslog().at(-1)).toMatch(new RegExp(`verdict=${verdict}$`));
        expect(failed.out).toContain(HINT(C(B)));
        expect(failed.out).not.toContain("would refuse");
        expect(failed.out).not.toContain(OLD);
        expect(which(KEPT())).toBe(B);
        expect(recordOf(KEPT())).toMatchObject({ finished: "yes" });
        expect(recordOf(DIST())).toBeNull();
        undo();
      });
    }

    it("after a failed deploy the next deploy does not keep the failed build, and the one after keeps the finished one", () => {
      twoDeploys();
      state("build.rc", "1");
      expect(run("cccc333").status).toBe(1);
      state("build.rc", "0");
      const again = run("dddd444");
      expect(again.status, again.out).toBe(0);
      expect(again.out).toContain(`Not keeping dist/: it has no record of a finished deploy. Kept build: ${C(B)}.`);
      expect(which(KEPT())).toBe(B);
      expect(which(DIST())).toBe("dddd444");

      expect(run("eeee555").status).toBe(0);
      expect(which(KEPT())).toBe("dddd444");
    });

    it("a copy that fails refuses before the build and leaves the kept build and dist/'s record", () => {
      twoDeploys();
      state("label", "cccc333");
      fresh();
      const r = drive(`${BUILDS}cp() { command cp "$@"; echo "cp: No space left on device" >&2; return 1; }\ndeploy_run`);
      expect(r.status).toBe(1);
      expect(r.out).toContain("REFUSED — could not keep a copy of the build now in dist/; nothing was built, the kept build is unchanged.");
      expect(order()).toEqual(["task-guard", "validator"]);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=keep$/);
      expect(which(KEPT())).toBe(A);
      expect(which(DIST())).toBe(B);
      expect(recordOf(DIST())).toMatchObject({ finished: "yes" });
      expect(keptDir()).toEqual(["kept"]);
    });

    it("a migration since dist/'s deploy finished: the kept copy's record takes the live schema version, and --rollback is judged against it", () => {
      twoDeploys();
      state("live_version", "4");
      fresh();
      const k = drive("deploy_keep_build");
      expect(k.status, k.out).toBe(0);
      expect(which(KEPT())).toBe(B);
      expect(recordOf(KEPT())).toEqual({ lock: lockAt(C(B)), schema: "4", finished: "yes" });
      expect(recordOf(DIST())).toBeNull();

      const r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(r.out).not.toContain("database schema");
      expect(which(DIST())).toBe(B);
      expect(syslog().at(-1)).toMatch(/verdict=OK step=rollback$/);
    });

    it("a record that cannot be removed from dist/ refuses before the build", () => {
      twoDeploys();
      const r = runWith(
        `rm() { if [[ "$1" == -f && "$3" == dist/${REC} ]]; then echo "rm: cannot remove" >&2; return 1; fi; command rm "$@"; }\n`,
        "cccc333",
      );
      expect(r.status).toBe(1);
      expect(r.out).toContain(`REFUSED — could not remove dist/${REC} before the build; nothing was built.`);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=keep$/);
      expect(order()).toEqual(["task-guard", "validator"]);
      expect(which(DIST())).toBe(B);
      expect(recordOf(DIST())).toMatchObject({ finished: "yes" });
    });

    it("an unreadable schema version at keep time is recorded as unreadable, and --rollback from it is the schema refusal", () => {
      seedDist(A);
      state("live_version", "Error: database is locked");
      fresh();
      const k = drive("deploy_keep_build");
      expect(k.status, k.out).toBe(0);
      expect(k.out).not.toContain("REFUSED");
      expect(recordOf(KEPT())).toMatchObject({ schema: "unreadable", finished: "yes" });

      state("live_version", "3");
      const r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(`REFUSED — the database schema is v3 now and was unreadable when build ${C(A)} was kept`);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-schema$/);
    });
  });

  describe("--rollback", () => {
    it("with no kept build is refused and moves nothing", () => {
      seedDist(A);
      const r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(NO_KEPT);
      expect(syslog()).toHaveLength(1);
      expect(syslog()[0]).toMatch(/commit=none .*verdict=REFUSED step=rollback-kept$/);
      expect(which(DIST())).toBe(A);
      expect(order()).toEqual([]);
    });

    it("is refused when package-lock.json changed after the deploys", () => {
      twoDeploys();
      write(join(repo, "package-lock.json"), JSON.stringify({ packages: { "": { name: "x" } } }));
      const r = rollback();
      expect(r.status).toBe(1);
      const a = C(A);
      expect(r.out).toContain(
        `REFUSED — the package-lock.json in the checkout now differs from the one the kept build ${a} was made with. The way back is a re-deploy of commit ${a} from a clean checkout of it; nothing was moved.`,
      );
      expect(syslog().at(-1)).toMatch(new RegExp(`commit=${a} .*verdict=REFUSED step=rollback-lockfile$`));
      expect(which(DIST())).toBe(B);
      expect(which(KEPT())).toBe(A);
      expect(order()).toEqual([]);
    });

    it("the same lockfile in both builds switches", () => {
      twoDeploys();
      expect(recordOf(KEPT())?.lock).toBe(lockSha());
      const r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(A);
    });

    it("a kept build whose commit git cannot give has an unknown lockfile and is refused", () => {
      seedDist(A, { commitShort: "0000000" });
      expect(run(B).status).toBe(0);
      expect(recordOf(KEPT())).toMatchObject({ lock: "unknown" });
      const r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(UNKNOWN_LOCK("0000000"));
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-lockfile-unknown$/);
      expect(which(DIST())).toBe(B);
    });

    it("is refused when the schema changed since the keep, names the snapshot, and passes with --force", () => {
      twoDeploys();
      state("live_version", "4");
      write(join(repo, "backups/pre-migrate-v3-bbbb222-1700000000.db"), "db\n");
      let r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(`REFUSED — the database schema is v4 now and was v3 when build ${C(A)} was kept`);
      expect(r.out).toContain(
        "The snapshot the deploy took before that change: backups/pre-migrate-v3-bbbb222-1700000000.db. Pass --force to switch anyway; nothing was moved.",
      );
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-schema$/);
      expect(which(DIST())).toBe(B);
      expect(order()).toEqual([]);

      r = rollback("--force");
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(`WARNING — the database schema is v4 now and was v3 when build ${C(A)} was kept; --force given`);
      expect(which(DIST())).toBe(A);
      expect(recordOf(KEPT())).toMatchObject({ schema: "4", finished: "yes" });
      expect(syslog().at(-1)).toMatch(/verdict=OK step=rollback$/);
    });

    it("an unreadable schema version both when kept and now is a mismatch: refused without --force", () => {
      seedDist(A);
      state("live_version", "Error: database is locked");
      fresh();
      expect(drive("deploy_keep_build").status).toBe(0);
      const r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(`REFUSED — the database schema is unreadable now and was unreadable when build ${C(A)} was kept`);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-schema$/);
      expect(order()).toEqual([]);
    });

    it("blocked by the task guard moves nothing", () => {
      twoDeploys();
      state("running.seq", "2");
      const r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain("BLOCKED — 2 task(s) currently running");
      expect(r.out).toContain("Nothing was moved. Pass --force to switch back anyway");
      expect(syslog().at(-1)).toMatch(/verdict=BLOCKED step=rollback-task-guard$/);
      expect(which(DIST())).toBe(B);
      expect(which(KEPT())).toBe(A);
      expect(order()).toEqual(["task-guard"]);
    });

    it("exchanges dist/ and the kept build, then restarts and runs the post-restart check; the build switched away from keeps its record", () => {
      twoDeploys();
      const r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(A);
      expect(which(KEPT())).toBe(B);
      const [a, b] = [C(A), C(B)];
      expect(recordOf(KEPT())).toEqual({ lock: lockSha(), schema: "3", finished: "yes" });
      expect(recordOf(DIST())).toEqual({ lock: lockAt(a), schema: "3", finished: "yes" });
      expect(r.out).toContain(FORWARD(a, b));
      expect(order()).toEqual(["task-guard", "restart"]);
      expect(calls().some((c) => c.startsWith("journalctl _SYSTEMD_UNIT=mission-control.service _PID=200 --since "))).toBe(true);
      expect(r.out).toContain("Stable — MainPID 200 active");
      expect(r.out).toContain(`OK — switched back to commit=${a} newPid=200 (was 100); build ${b} is kept.`);
      expect(syslog()).toHaveLength(1);
      expect(syslog()[0]).toMatch(new RegExp(`commit=${a} dirty=no .*ci=none old_pid=100 new_pid=200 verdict=OK step=rollback$`));
      // The kept build was deployed under its own check: --rollback reads none.
      expect(calls().filter((c) => c.startsWith("gh ") || c.startsWith("timeout "))).toEqual([]);
      expect(calls().filter((c) => c.startsWith("DENIED"))).toEqual([]);
      expect(keptDir()).toEqual(["kept"]);
    });

    it("with no dist/ at all renames the kept build into place and does not claim a build is kept", () => {
      twoDeploys();
      rmSync(DIST(), { recursive: true });
      const r = rollback();
      expect(r.status, r.out).toBe(0);
      const a = C(A);
      expect(which(DIST())).toBe(A);
      expect(existsSync(KEPT())).toBe(false);
      expect(r.out).toContain(`Switched: build ${a} is now in dist/; no other build is kept.`);
      expect(r.out).toContain(`OK — switched back to commit=${a} newPid=200 (was 100); no other build is kept.`);
      expect(r.out).not.toContain("is kept in");
      expect(r.out).not.toContain("build unknown");
    });

    it.each([
      [["--rollback", "--drain", "5"], "--drain"],
      [["--allow-dirty", "--rollback"], "--allow-dirty"],
      [["--rollback", "--force", "--allow-dirty"], "--allow-dirty"],
      [["--rollback", "--skip-ci"], "--skip-ci"],
    ])("%j is a usage error", (args, flag) => {
      seedDist(A);
      const r = run(B, ...args);
      expect(r.status).toBe(2);
      expect(r.out).toContain(`--rollback takes no other flag except --force. Got: ${flag}`);
      expect(r.out).toContain("  --rollback      switch dist/ back to the kept build");
      expect(syslog()).toHaveLength(1);
      expect(syslog()[0]).toMatch(/verdict=REFUSED step=args$/);
      expect(order()).toEqual([]);
      expect(which(DIST())).toBe(A);
    });
  });

  it("T2: deploy A, deploy B fails after the restart, --rollback puts A live with B kept as not finished; a second --rollback refuses; the next deploy keeps A", () => {
    let r = run(A);
    expect(r.status, r.out).toBe(0);
    JOURNAL_ERROR();
    r = run(B);
    expect(r.status).toBe(1);
    expect(syslog().at(-1)).toMatch(/verdict=FAILED step=post-restart$/);
    expect(r.out).toContain(HINT(C(A)));
    JOURNAL_OK();

    r = rollback();
    expect(r.status, r.out).toBe(0);
    expect(which(DIST())).toBe(A);
    expect(which(KEPT())).toBe(B);
    expect(recordOf(KEPT())).toBeNull();
    expect(recordOf(DIST())).toMatchObject({ finished: "yes" });
    expect(r.out).toContain(NOT_FORWARD(C(A), C(B), WHY.unfinished));
    expect(r.out).not.toContain("switches forward");
    expect(syslog().at(-1)).toMatch(/verdict=OK step=rollback$/);

    r = rollback();
    expect(r.status).toBe(1);
    expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-kept$/);
    expect(which(DIST())).toBe(A);
    expect(which(KEPT())).toBe(B);

    r = run("cccc333");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain(`Kept the build now in dist/ (commit ${C(A)}) in dist-kept/kept.`);
    expect(r.out).not.toContain("partial");
    expect(r.out).not.toContain("Not keeping");
    expect(which(KEPT())).toBe(A);
    expect(which(DIST())).toBe("cccc333");
    expect(keptDir()).toEqual(["kept"]);
  });

  describe("T3: what --rollback, the hint and the closing line say come from one answer", () => {
    it("no refusal: the hint names the switch, the closing line says it switches forward, and a second --rollback really does", () => {
      twoDeploys();
      let r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(FORWARD(C(A), C(B)));
      r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(B);
      expect(which(KEPT())).toBe(A);
      expect(r.out).toContain(FORWARD(C(B), C(A)));
      expect(syslog()[0]).toMatch(new RegExp(`commit=${C(B)} .*verdict=OK step=rollback$`));
    });

    it("not finished: the hint names the reason, --rollback refuses, the closing line does not promise", () => {
      build(DIST(), "xxxx000", null);
      build(KEPT(), B, null);
      latch();
      state("build.rc", "1");
      let r = run("cccc333");
      expect(r.status).toBe(1);
      expect(r.out).toContain(WOULD(C(B), WHY.unfinished, NEXT.earlier));
      expect(r.out).not.toContain("To put the kept build live");
      state("build.rc", "0");

      r = rollback("--force");
      expect(r.status).toBe(1);
      expect(r.out).toContain(NO_KEPT);
      expect(syslog().at(-1)).toMatch(/commit=none .*verdict=REFUSED step=rollback-kept$/);
      // The closing line onto an unfinished build: T2.
    });

    it("lockfile unknown (first deploy, dirty build): the hint names the reason, --rollback refuses even with --force, the closing line does not promise", () => {
      seedDist(A, { dirty: true });
      state("build.rc", "1");
      let r = run(B);
      expect(r.status).toBe(1);
      expect(r.out).toContain(FIRST);
      expect(recordOf(KEPT())).toMatchObject({ lock: "unknown", finished: "yes" });
      expect(r.out).toContain(WOULD(C(A), WHY.lockUnknown, NEXT.commit(C(A))));
      expect(r.out).not.toContain("To put the kept build live");
      state("build.rc", "0");

      r = rollback("--force");
      expect(r.status).toBe(1);
      expect(r.out).toContain(UNKNOWN_LOCK(C(A)));
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-lockfile-unknown$/);
      expect(order()).toEqual([]);
      expect(which(DIST())).toBe(B);

      // The build switched away from has an unknown lockfile: no promise, also when the restart fails.
      build(DIST(), "dddd444", { lock: "unknown" });
      build(KEPT(), "eeee555", {});
      state("restart.rc", "1");
      r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(NOT_FORWARD(C("eeee555"), C("dddd444"), WHY.lockUnknown));
      expect(r.out).toContain(
        `FAILED — systemctl restart. dist/ already holds build ${C("eeee555")} under the old process: restart the service; build ${C("dddd444")} is kept in dist-kept/kept, but --rollback would refuse it: ${WHY.lockUnknown}.`,
      );
      expect(r.out).not.toContain("switches forward");
      expect(syslog().at(-1)).toMatch(/verdict=FAILED step=rollback-restart$/);
    });

    it("lockfile differs because the failing deploy changed package-lock.json: the hint names it, --rollback refuses, the closing line does not promise", () => {
      build(DIST(), A, {});
      write(
        join(repo, "package-lock.json"),
        JSON.stringify({
          packages: {
            "": { name: "x" },
            "node_modules/a": { version: "1.0.0" },
            "node_modules/b": { version: "2.0.0", dev: true },
            "node_modules/plat": { version: "1.0.0", optional: true },
            "node_modules/plat2": { version: "1.0.0", optional: true },
          },
        }),
      );
      git("add", "package-lock.json");
      state("build.rc", "1");
      let r = run(B);
      expect(r.status).toBe(1);
      expect(r.out).toContain(WOULD(C(A), WHY.lock, NEXT.commit(C(A))));
      expect(r.out).not.toContain("To put the kept build live");
      state("build.rc", "0");

      r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(
        `REFUSED — the package-lock.json in the checkout now differs from the one the kept build ${C(A)} was made with. ${NEXT.commit(C(A)).replace("the way", "The way")}; nothing was moved.`,
      );
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-lockfile$/);
      expect(order()).toEqual([]);

      // A switch onto a kept build whose dist/ partner was made with another lockfile.
      build(DIST(), "dddd444", { lock: "f".repeat(64) });
      build(KEPT(), "eeee555", { lock: lockSha() });
      r = rollback();
      expect(r.status, r.out).toBe(0);
      expect(r.out).toContain(NOT_FORWARD(C("eeee555"), C("dddd444"), WHY.lock));
      expect(r.out).not.toContain("switches forward");
      r = rollback();
      expect(r.status).toBe(1);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-lockfile$/);
    });

    it("schema changed by the failed deploy's migration: the hint names it with --force, --rollback refuses, --force switches without promising", () => {
      build(DIST(), A, {});
      JOURNAL_ERROR();
      let r = runWith(MIGRATES("4"), B);
      expect(r.status).toBe(1);
      expect(r.out).toContain(WOULD(C(A), WHY.schema("v4", "v3"), NEXT.force));
      expect(r.out).not.toContain("To put the kept build live");
      expect(r.out).not.toContain(OLD);
      JOURNAL_OK();

      r = rollback();
      expect(r.status).toBe(1);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-schema$/);
      expect(which(DIST())).toBe(B);

      r = rollback("--force");
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(A);
      expect(r.out).toContain(NOT_FORWARD(C(A), C(B), WHY.unfinished));
      expect(r.out).not.toContain("switches forward");
    });

    it("schema unreadable: the hint names it, --rollback refuses, and after a forced switch the closing line does not promise", () => {
      build(DIST(), A, {});
      JOURNAL_ERROR();
      let r = runWith(MIGRATES("Error: database is locked"), B);
      expect(r.status).toBe(1);
      expect(r.out).toContain(WOULD(C(A), WHY.schema("unreadable", "v3"), NEXT.force));
      expect(r.out).not.toContain("To put the kept build live");
      JOURNAL_OK();

      r = rollback();
      expect(r.status).toBe(1);
      expect(r.out).toContain(`REFUSED — the database schema is unreadable now and was v3 when build ${C(A)} was kept`);
      expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-schema$/);

      build(DIST(), "dddd444", {});
      build(KEPT(), "eeee555", {});
      r = rollback("--force");
      expect(r.status, r.out).toBe(0);
      expect(recordOf(KEPT())).toMatchObject({ schema: "unreadable", finished: "yes" });
      expect(r.out).toContain(NOT_FORWARD(C("eeee555"), C("dddd444"), WHY.schema("unreadable", "unreadable")));
      expect(r.out).not.toContain("switches forward");
    });

    it("the hint after a FAILED post-restart check follows the same answer; with no kept build it is the clean-checkout line", () => {
      state("mainpid.seq", "200");
      state("health.seq", "503 {}");
      const post = () => {
        fresh();
        return drive(`DEPLOY_OLD_PID=100; DEPLOY_NEW_PID=200; DEPLOY_NRESTARTS_PRE=0; DEPLOY_PREV_TOOLS=150
DEPLOY_PREV_CHANNELS="telegram=true"; DEPLOY_SINCE="2026-11-10 10:00:00"
deploy_post_restart_check; echo "rc=$?"`);
      };
      const kept = (rec: Rec | null) => build(KEPT(), "aaaa111", rec, { commitShort: "aaaa111" });

      let r = post();
      expect(r.out).toContain("rc=1");
      expect(r.out).toContain(OLD);
      expect(r.out).not.toContain("--rollback");

      kept({ lock: lockSha() });
      r = post();
      expect(r.out).toContain("rc=1");
      expect(r.out).toContain(HINT("aaaa111"));
      expect(r.out).not.toContain(OLD);

      const rows: Array<[Rec | null, string, string]> = [
        [null, WHY.unfinished, NEXT.earlier],
        [{ lock: "unknown" }, WHY.lockUnknown, NEXT.commit("aaaa111")],
        [{ lock: "f".repeat(64) }, WHY.lock, NEXT.commit("aaaa111")],
        [{ lock: lockSha(), schema: "2" }, WHY.schema("v3", "v2"), NEXT.force],
      ];
      for (const [rec, why, next] of rows) {
        kept(rec);
        r = post();
        expect(r.out).toContain(WOULD("aaaa111", why, next));
        expect(r.out).not.toContain("To put the kept build live");
        expect(r.out).not.toContain(OLD);
      }
    });

    it("a failed build with no kept build prints no --rollback hint", () => {
      state("build.rc", "1");
      const r = run(A);
      expect(r.status).toBe(1);
      expect(r.out).toContain("FAILED — build. dist/ may now hold part of the new build under the old process");
      expect(r.out).not.toContain("--rollback");
      expect(syslog().at(-1)).toMatch(/verdict=FAILED step=build$/);
    });
  });

  describe("T1: at every step boundary of the keep step and of --rollback, both builds are whole and the next command needs no manual move", () => {
    const base = twoDeploys;
    /** dist/ holds one whole build; the kept slot holds one whole build whose record is its own, or nothing. */
    const invariant = () => {
      for (const d of [DIST(), KEPT()]) {
        if (d === KEPT() && !existsSync(d)) continue;
        expect(existsSync(join(d, "which"))).toBe(true);
        const commit = JSON.parse(readFileSync(join(d, "build-info.json"), "utf8")).commitShort as string;
        const rec = recordOf(d);
        if (rec) expect(rec.lock).toBe(lockAt(commit));
      }
    };
    const copy = (to: string) => cpSync(DIST(), to, { recursive: true });

    type After = { status: number; dist: string; kept: string | null };
    const STATES: Array<[string, () => void, string, After]> = [
      [
        "keep: stale temporary folders from an interrupted keep step (a part copy, a replaced kept build)",
        () => {
          base();
          build(kd(".incoming.11"), "zzzz111", null);
          rmSync(join(kd(".incoming.11"), "build-info.json"));
          build(kd(".incoming.12"), "zzzz222", {});
        },
        B,
        { status: 0, dist: A, kept: B },
      ],
      [
        "keep: copy made, its record not yet completed",
        () => {
          base();
          copy(kd(".incoming.21"));
          write(join(kd(".incoming.21"), REC), `lock=${lockAt(C(B))}\nschema=2\nfinished=yes\n`);
        },
        B,
        { status: 0, dist: A, kept: B },
      ],
      [
        "keep: copy completed, not yet exchanged",
        () => {
          base();
          copy(kd(".incoming.22"));
        },
        B,
        { status: 0, dist: A, kept: B },
      ],
      [
        "keep: the exchange call failed",
        () => {
          base();
          const r = runWith(EXCHANGE_FAILS(), "cccc333");
          expect(r.status).toBe(1);
          expect(r.out).toContain("REFUSED — could not put the copy of dist/ in dist-kept/kept; nothing was built, the kept build is unchanged.");
          const ex = calls().filter((c) => c.startsWith("exchange "));
          expect(ex).toHaveLength(1);
          expect(ex[0]).toMatch(/^exchange dist-kept\/\.incoming\.\d+ dist-kept\/kept$/);
          expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=keep$/);
          expect(order()).toEqual(["task-guard", "validator"]);
          expect(keptDir()).toEqual(["kept"]);
          expect(which(DIST())).toBe(B);
          expect(which(KEPT())).toBe(A);
          expect(recordOf(DIST())).toMatchObject({ finished: "yes" });
        },
        B,
        { status: 0, dist: A, kept: B },
      ],
      [
        "keep: exchanged, the replaced kept build not yet deleted",
        () => {
          base();
          renameSync(KEPT(), kd(".incoming.23"));
          copy(KEPT());
        },
        B,
        { status: 0, dist: B, kept: B },
      ],
      [
        "keep: temporary folder deleted, dist/'s record not yet removed",
        () => {
          base();
          rmSync(KEPT(), { recursive: true });
          copy(KEPT());
        },
        B,
        { status: 0, dist: B, kept: B },
      ],
      [
        "keep: dist/'s record removed (the build comes next)",
        () => {
          base();
          rmSync(KEPT(), { recursive: true });
          copy(KEPT());
          rmSync(join(DIST(), REC));
        },
        B,
        { status: 0, dist: B, kept: B },
      ],
      ["--rollback: refusals passed, dist/'s record refreshed, not yet exchanged", base, B, { status: 0, dist: A, kept: B }],
      [
        "--rollback: the exchange call failed",
        () => {
          base();
          const r = rollbackWith(EXCHANGE_FAILS());
          expect(r.status).toBe(1);
          expect(r.out).toContain("FAILED — could not exchange dist/ and dist-kept/kept; nothing was moved.");
          expect(calls().filter((c) => c.startsWith("exchange "))).toEqual(["exchange dist dist-kept/kept"]);
          expect(syslog().at(-1)).toMatch(/verdict=FAILED step=rollback-swap$/);
          expect(order()).toEqual(["task-guard"]);
          expect(which(DIST())).toBe(B);
          expect(which(KEPT())).toBe(A);
          expect(keptDir()).toEqual(["kept"]);
        },
        B,
        { status: 0, dist: A, kept: B },
      ],
      [
        "--rollback: exchanged, not yet restarted",
        () => {
          build(DIST(), A, {});
          build(KEPT(), B, {});
        },
        A,
        { status: 0, dist: B, kept: A },
      ],
      [
        "--rollback: the kept build renamed into a missing dist/",
        () => {
          build(DIST(), A, {});
          mkdirSync(join(repo, "dist-kept"));
        },
        A,
        { status: 1, dist: A, kept: null },
      ],
      [
        "--rollback: exchanged, the build switched away from not finished",
        () => {
          build(DIST(), A, {});
          build(KEPT(), B, null);
        },
        A,
        { status: 1, dist: A, kept: B },
      ],
    ];

    for (const [name, arrange, keptAfterDeploy, after] of STATES) {
      it(`${name}: the next deploy keeps a finished build and leaves no temporary folder`, () => {
        arrange();
        invariant();
        const r = run("dddd444");
        expect(r.status, r.out).toBe(0);
        expect(r.out).not.toContain("REFUSED");
        expect(r.out).not.toMatch(/\bmv /);
        expect(which(DIST())).toBe("dddd444");
        expect(which(KEPT())).toBe(keptAfterDeploy);
        expect(recordOf(KEPT())).toMatchObject({ finished: "yes" });
        expect(keptDir()).toEqual(["kept"]);
        invariant();
      });

      it(`${name}: the next --rollback ends as the record says, with no build lost`, () => {
        arrange();
        const r = rollback();
        expect(r.status, r.out).toBe(after.status);
        expect(r.out).not.toMatch(/\bmv /);
        expect(which(DIST())).toBe(after.dist);
        if (after.kept === null) expect(existsSync(KEPT())).toBe(false);
        else expect(which(KEPT())).toBe(after.kept);
        if (after.status === 0) expect(syslog().at(-1)).toMatch(/verdict=OK step=rollback$/);
        else expect(syslog().at(-1)).toMatch(/verdict=REFUSED step=rollback-kept$/);
        invariant();
      });
    }
  });

  describe("one deploy or --rollback at a time", () => {
    const FILE = () => env.DEPLOY_SINGLE_RUN_FILE as string;
    const HELD = (f: string) =>
      `REFUSED — another deploy or switch back is running (${f}); nothing was changed. Wait for it to end and read its result before running this command again.`;
    /** Every path under `dir` with its content hash, sorted. */
    const tree = (dir: string, at = ""): string[] =>
      readdirSync(join(dir, at), { withFileTypes: true })
        .flatMap((e) => {
          const p = join(at, e.name);
          return e.isDirectory() ? [`${p}/`, ...tree(dir, p)] : [`${p} ${sha(readFileSync(join(dir, p)))}`];
        })
        .sort();
    const builds = () => [tree(DIST()), tree(join(repo, "dist-kept"))];
    /** flock's answer for the file now, without waiting: 0 = free (taken and let go at once), 3 = held. */
    const probe = () => spawnSync("flock", ["-n", "-E", "3", FILE(), "true"], { env }).status;
    /** Runs `fn` while another process holds the lock; the holder ends when its standard input is closed. */
    const whileHeld = async <T>(fn: () => T): Promise<T> => {
      const holder = spawn("flock", [FILE(), "cat"], { env, stdio: ["pipe", "ignore", "ignore"] });
      let failed: Error | undefined;
      const ended = new Promise<void>((r) => {
        holder.on("close", () => r());
        holder.on("error", (e) => {
          failed = e;
          r();
        });
      });
      try {
        const until = Date.now() + 5000;
        while (probe() !== 3) {
          if (failed) throw new Error(`the lock holder (flock) could not be started: ${failed.message}`);
          if (Date.now() > until) throw new Error("the holder did not take the lock");
          await new Promise((r) => setTimeout(r, 10));
        }
        return fn();
      } finally {
        if (!failed) holder.stdin.end();
        await ended;
      }
    };
    /** deploy_restart that first records flock's answer for the lock file, asked from another process mid-run. */
    const PROBES = `deploy_restart() { flock -n -E 3 "$DEPLOY_SINGLE_RUN_FILE" true; echo $? > "$STUB/lock-during"; "$SYSTEMCTL" daemon-reload && "$SYSTEMCTL" restart "$DEPLOY_SERVICE"; }\n`;
    const during = () => readFileSync(join(stub, "lock-during"), "utf8").trim();
    /** Refused at the single-run check: one REFUSED provenance line, no stub called, both builds unchanged. */
    const nothingDone = (r: { status: number | null; out: string }, before: string[][], line: string) => {
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain(line);
      expect(r.out).toContain("provenance: commit=");
      expect(syslog()).toHaveLength(1);
      expect(syslog()[0]).toMatch(/verdict=REFUSED step=single-run$/);
      expect(calls().filter((c) => !c.startsWith("flock "))).toEqual([]);
      expect(builds()).toEqual(before);
    };

    it("a deploy is refused while another run holds the lock, and does nothing", async () => {
      twoDeploys();
      const before = builds();
      const r = await whileHeld(() => run("cccc333"));
      nothingDone(r, before, HELD(FILE()));
      expect(probe()).toBe(0);
    });

    it("a --rollback is refused while another run holds the lock, and does nothing", async () => {
      twoDeploys();
      const before = builds();
      const r = await whileHeld(() => rollback());
      nothingDone(r, before, HELD(FILE()));
      expect(which(DIST())).toBe(B);
    });

    it("with the lock free a deploy passes, and a second one right after it passes too", () => {
      twoDeploys();
      let r = run("cccc333");
      expect(r.status, r.out).toBe(0);
      r = run("dddd444");
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe("dddd444");
      expect(which(KEPT())).toBe("cccc333");
      expect(existsSync(FILE())).toBe(true);
      expect(probe()).toBe(0);
    });

    it("a running deploy and a running --rollback hold the lock until they end", () => {
      twoDeploys();
      let r = runWith(PROBES, "cccc333");
      expect(r.status, r.out).toBe(0);
      expect(during()).toBe("3");
      expect(probe()).toBe(0);
      rmSync(join(stub, "lock-during"));
      r = rollbackWith(PROBES);
      expect(r.status, r.out).toBe(0);
      expect(which(DIST())).toBe(B);
      expect(during()).toBe("3");
      expect(probe()).toBe(0);
    });

    it("a lock file that cannot be opened refuses (fail closed) and does nothing", () => {
      twoDeploys();
      const before = builds();
      env.DEPLOY_SINGLE_RUN_FILE = join(repo, "..", "no-such-folder", "single-run.lock");
      nothingDone(run("cccc333"), before, `REFUSED — the single-run check could not be made: ${FILE()} could not be opened; nothing was changed.`);
      expect(existsSync(join(repo, "..", "no-such-folder"))).toBe(false);
    });

    it("a flock that fails otherwise refuses (fail closed) and does nothing", () => {
      twoDeploys();
      const before = builds();
      write(join(stub, "bin/flock-fails"), '#!/bin/bash\necho "flock $*" >> "$STUB/calls"\nexit 1\n', 0o755);
      env.FLOCK = join(stub, "bin/flock-fails");
      const r = rollback();
      nothingDone(r, before, `REFUSED — the single-run check could not be made: ${env.FLOCK} on ${FILE()} exited 1; nothing was changed.`);
      expect(calls()).toHaveLength(1);
      expect(calls()[0]).toMatch(/^flock -n -E 3 \d+$/);
    });
  });

  it("the kept folder is ignored by git and outside every path the build, the tests and the dirty check read", () => {
    const repoRoot = resolve(HERE, "..");
    expect(readFileSync(join(repoRoot, ".gitignore"), "utf8").split("\n")).toContain("/dist-kept/");
    const dockerignore = readFileSync(join(repoRoot, ".dockerignore"), "utf8").split("\n");
    expect(dockerignore.indexOf("dist")).toBeGreaterThan(-1);
    expect(dockerignore.indexOf("dist-kept")).toBe(dockerignore.indexOf("dist") + 1);
    expect(readFileSync(LIB, "utf8")).toContain("_DEPLOY_KEPT_DIR=dist-kept\n");
    expect(readFileSync(resolve(HERE, "lib/code-paths.sh"), "utf8")).not.toContain("dist-kept");
    expect(readFileSync(DEPLOY, "utf8")).toContain("--rollback");
  });
});
