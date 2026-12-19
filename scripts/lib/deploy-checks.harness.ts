/**
 * The stub harness shared by deploy-checks.test.ts and deploy-rollback.test.ts
 * (not a test file). Importing it registers the per-file hooks: one throwaway
 * git repo built once, copied for each case, with stub commands and a PATH-first
 * deny directory; see deploy-checks.test.ts for what the harness guarantees.
 */
import { beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LIB = resolve(HERE, "lib/deploy-checks.sh");
export const DEPLOY = resolve(HERE, "deploy.sh");

let template: string;
export let root: string;
export let repo: string;
export let stub: string;
export let env: NodeJS.ProcessEnv;

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

const BASE_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && !k.startsWith("DEPLOY_") && !k.startsWith("MC_")),
);

export function write(path: string, body: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
  if (mode !== undefined) chmodSync(path, mode);
}

/** Writes a stub state file (sequences end in a newline so wc -l counts every entry). */
export function state(name: string, body: string): void {
  write(join(stub, name), body.endsWith("\n") ? body : `${body}\n`);
}

export const calls = (): string[] =>
  existsSync(join(stub, "calls")) ? readFileSync(join(stub, "calls"), "utf8").trim().split("\n") : [];
export const syslog = (): string[] =>
  existsSync(join(stub, "syslog")) ? readFileSync(join(stub, "syslog"), "utf8").trim().split("\n") : [];

// Nth call returns the Nth line of <name>.seq; past the end, the last line repeats.
// Builtins only: the stubs run hundreds of times per file.
const SEQ = `seq_next() {
  local f="$STUB/$1.seq" nf="$STUB/$1.n" n=0 lines
  if [ -f "$nf" ]; then read -r n < "$nf"; fi
  n=$((n + 1)); echo "$n" > "$nf"
  mapfile -t lines < "$f"
  if [ "$n" -gt "\${#lines[@]}" ]; then n=\${#lines[@]}; fi
  printf '%s\\n' "\${lines[n - 1]}"
}
`;

const STUBS: Record<string, string> = {
  systemctl: `#!/bin/bash
. "$STUB/seq.sh"
echo "systemctl $*" >> "$STUB/calls"
if [ "$1" = show ] && [ "$3" = MainPID ]; then seq_next mainpid; fi
if [ "$1" = show ] && [ "$3" = NRestarts ]; then seq_next nrestarts; fi
if [ "$1" = is-active ]; then seq_next active; fi
if [ "$1" = restart ]; then exit "$(cat "$STUB/restart.rc" 2>/dev/null || echo 0)"; fi
exit 0
`,
  // journal-new.txt holding only FAIL is a failed read of the new process's lines: exit 1.
  // The new process's read at priority err answers from journal-prio.txt (no file: no lines; FAIL: exit 1);
  // without -q it first prints the "-- No entries --" line some journal versions print, which would be counted.
  journalctl: `#!/bin/bash
echo "journalctl $*" >> "$STUB/calls"
case "$*" in
  *_PID=200*"-p err"*) case " $* " in *" -q "*) ;; *) echo "-- No entries --" ;; esac; if [ -f "$STUB/journal-prio.txt" ]; then if [ "$(cat "$STUB/journal-prio.txt")" = FAIL ]; then exit 1; fi; cat "$STUB/journal-prio.txt"; fi ;;
  *_PID=200*) if [ "$(cat "$STUB/journal-new.txt")" = FAIL ]; then exit 1; fi; cat "$STUB/journal-new.txt" ;;
  *_PID=100*) cat "$STUB/journal-old.txt" ;;
  # Without a PID filter the unit's journal holds the old process's lines too.
  *) cat "$STUB/journal-old.txt" "$STUB/journal-new.txt"; echo '{"level":"fatal","msg":"old process shutting down"}' ;;
esac
`,
  curl: `#!/bin/bash
. "$STUB/seq.sh"
echo "curl $*" >> "$STUB/calls"
l=$(seq_next health)
code=\${l%% *}
body=\${l#"$code"}; body=\${body# }
printf '%s\\n%s' "$body" "$code"
`,
  // A count sequence entry FAIL is a failed read: nothing printed, exit 1.
  // EMPTY prints nothing and exits 0; any other entry is printed as it is, exit 0.
  sqlite3: `#!/bin/bash
. "$STUB/seq.sh"
echo "sqlite3 $*" >> "$STUB/calls"
count() { local l; l=$(seq_next "$1"); if [ "$l" = FAIL ]; then exit 1; fi; if [ "$l" = EMPTY ]; then exit 0; fi; echo "$l"; }
case "$*" in
  *"PRAGMA user_version"*)
    case "$*" in
      *backups/*) cat "$STUB/snap_version" ;;
      *) cat "$STUB/live_version" ;;
    esac ;;
  *"COUNT(*)"*"status='running'"*) count running ;;
  *"COUNT(*)"*"status='queued'"*) count queued ;;
  *task_id*) echo "t-1  nanoclaw  a running task" ;;
esac
`,
  logger: `#!/bin/bash
echo "$*" >> "$STUB/syslog"
`,
  // The checks query: prints gh.out (the rows a case prepared), gh.err to its error stream, and exits gh.rc (default 0).
  gh: `#!/bin/bash
echo "gh $*" >> "$STUB/calls"
if [ -f "$STUB/gh.err" ]; then cat "$STUB/gh.err" >&2; fi
if [ -f "$STUB/gh.out" ]; then cat "$STUB/gh.out"; fi
exit "$(cat "$STUB/gh.rc" 2>/dev/null || echo 0)"
`,
  // The time bound: records its call; with timeout.rc it exits that code without
  // running the command (as when the bound ran out); otherwise it runs the command
  // (after the -k option and the duration).
  timeout: `#!/bin/bash
echo "timeout $*" >> "$STUB/calls"
if [ -f "$STUB/timeout.rc" ]; then exit "$(cat "$STUB/timeout.rc")"; fi
if [ "$1" = -k ]; then shift 2; fi
shift
exec "$@"
`,
};

// Anything reached by bare name instead of through the command variables.
const DENY = ["systemctl", "journalctl", "logger", "curl", "sqlite3", "npm", "npx", "docker", "gh", "timeout"];

// Step functions replaced with recorders; each one's exit code comes from <step>.rc.
// The operator gate is stubbed BEFORE sourcing (the lib calls it at load time):
// tests and CI run outside any operator context. The gate's own verdicts are
// tested in src/lib/operator-gate.test.ts; its use here in "the lib is gated at load".
const PRELUDE = `require_operator_context() { return 0; }
source "$LIB"
deploy_build() { echo step:build >> "$STUB/calls"; return "$(cat "$STUB/build.rc" 2>/dev/null || echo 0)"; }
deploy_build_info() { echo step:build-info >> "$STUB/calls"; return "$(cat "$STUB/build-info.rc" 2>/dev/null || echo 0)"; }
deploy_image_gate() { echo step:image >> "$STUB/calls"; return "$(cat "$STUB/image.rc" 2>/dev/null || echo 0)"; }
deploy_run_migration_validator() { echo step:validator >> "$STUB/calls"; cat "$STUB/validator.out"; return "$(cat "$STUB/validator.rc" 2>/dev/null || echo 0)"; }
deploy_run_snapshot_helper() {
  echo step:snapshot >> "$STUB/calls"
  if [ -f "$STUB/snapshot.writes" ]; then mkdir -p backups; echo db > "backups/mc-$(date +%Y-%m-%d).db"; fi
  return "$(cat "$STUB/snapshot.rc" 2>/dev/null || echo 0)"
}
`;

// Far above the slowest real run (a few seconds): a run that waits on something (a blocking lock, a
// stdin read) is ended here and fails its case, instead of hanging the whole file, which the test
// timeout cannot interrupt during a synchronous call. The only place a test's process is ended.
const DRIVE_LIMIT_MS = 60_000;

/** `pre` runs before the lib is sourced, as scripts/deploy.sh's own assignments do. */
export function drive(body: string, args: string[] = [], pre = ""): { status: number | null; out: string } {
  const r = spawnSync("bash", ["-c", pre + PRELUDE + body, "driver", ...args], { cwd: repo, env, encoding: "utf8", timeout: DRIVE_LIMIT_MS });
  if (r.error) {
    const why =
      (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? `did not finish within ${DRIVE_LIMIT_MS / 1000} s and was ended` : "could not be run";
    throw new Error(`the bash run ${why} (${r.error.message}); its output:\n${r.stdout ?? ""}${r.stderr ?? ""}`);
  }
  return { status: r.status, out: r.stdout + r.stderr };
}

export const VALIDATOR_OK = [
  "[db] schema migration v1 applied: legacy probes",
  "[db] schema migration v2 applied: drop baseline_history",
  "[db] schema migration v3 applied: add index",
  '{"mode":"fresh","userVersion":3,"tableCount":1,"tables":{"tasks":["id"]},"indexes":[]}',
].join("\n");

export const TOOLS = (n: number) =>
  `{"level":"info","time":"2026-11-10T10:00:00.000Z","pid":1,"hostname":"h","module":"mc","initialized":5,"failed":0,"totalTools":${n},"msg":"tool sources loaded"}`;
export const INFO = '{"level":"info","time":"2026-11-10T10:00:01.000Z","pid":1,"hostname":"h","module":"mc","msg":"Mission Control listening"}';

beforeAll(() => {
  template = mkdtempSync(join(tmpdir(), "deploy-checks-fixture-"));
  const t = join(template, "repo");
  const bin = join(template, "stub/bin");
  mkdirSync(t);
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(template, "deny"));
  mkdirSync(join(template, "proc"));
  for (const [name, body] of Object.entries(STUBS)) write(join(bin, name), body, 0o755);
  for (const name of DENY) write(join(template, "deny", name), `#!/bin/bash\necho "DENIED $0 $*" >> "$STUB/calls"\nexit 99\n`, 0o755);
  write(join(template, "stub/seq.sh"), SEQ);
  const g = (...args: string[]) =>
    execFileSync("git", args, { cwd: t, env: { ...BASE_ENV, ...GIT_ENV, GIT_CEILING_DIRECTORIES: template }, encoding: "utf8" });
  g("init", "-q", "-b", "main");
  write(join(t, "src/x.ts"), "export const x = 1;\n");
  write(join(t, "scripts/s.sh"), "echo s\n");
  write(join(t, "docs/EVOLUTION-LOG.md"), "# log\n");
  write(join(t, "package.json"), "{}\n");
  write(
    join(t, "package-lock.json"),
    JSON.stringify({
      packages: {
        "": { name: "x" },
        "node_modules/a": { version: "1.0.0" },
        "node_modules/b": { version: "2.0.0", dev: true },
        "node_modules/plat": { version: "1.0.0", optional: true },
      },
    }),
  );
  write(join(t, ".gitignore"), "node_modules/\ndist/\ndata/\nbackups/\n");
  g("add", "-A");
  g("commit", "-q", "-m", "init");
  write(
    join(t, "node_modules/.package-lock.json"),
    JSON.stringify({ packages: { "node_modules/a": { version: "1.0.0" }, "node_modules/b": { version: "2.0.0" } } }),
  );
  write(join(t, "data/mc.db"), "");
});

afterAll(() => {
  rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deploy-checks-"));
  execFileSync("cp", ["-a", `${template}/.`, root]);
  repo = join(root, "repo");
  stub = join(root, "stub");
  const bin = join(stub, "bin");

  env = {
    ...BASE_ENV,
    ...GIT_ENV,
    PATH: `${join(root, "deny")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    LIB,
    STUB: stub,
    SYSTEMCTL: join(bin, "systemctl"),
    JOURNALCTL: join(bin, "journalctl"),
    CURL: join(bin, "curl"),
    SQLITE3: join(bin, "sqlite3"),
    LOGGER: join(bin, "logger"),
    GH: join(bin, "gh"),
    TIMEOUT: join(bin, "timeout"),
    GIT: "git",
    NODE: process.execPath,
    PROC_ROOT: join(root, "proc"),
    // The real flock program, on a file inside this case's folder only.
    FLOCK: "flock",
    DEPLOY_SINGLE_RUN_FILE: join(root, "single-run.lock"),
    DEPLOY_POLL_SECS: "0.02",
    // Every wait polls at least once, so 0 is a single poll; the cases that
    // need a longer wait set it themselves.
    DEPLOY_STABLE_SECS: "0",
    DEPLOY_HEALTH_WAIT_SECS: "0",
    MC_DEPLOY_TIMEOUT_SECS: "0",
    GIT_CEILING_DIRECTORIES: root,
  };

  // A healthy deploy: old pid 100 (no /proc entry = gone), new pid 200 that stays.
  state("mainpid.seq", "100\n200");
  state("nrestarts.seq", "0");
  state("active.seq", "active");
  state("health.seq", '200 {"status":"healthy","messaging":{"telegram":true}}');
  state("running.seq", "0");
  state("queued.seq", "0");
  state("live_version", "3");
  state("snap_version", "3");
  state("validator.out", VALIDATOR_OK);
  state("journal-old.txt", TOOLS(150));
  state("journal-new.txt", [TOOLS(150), INFO].join("\n"));
  // The commit's checks: one run of the workflow ci, completed with success.
  state("gh.out", "1\tcompleted\tsuccess\tci");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// These cases only make synchronous process calls: without a turn of the event loop between cases the test
// worker cannot exchange messages with the runner, and a file that runs past 60 s fails with a reporting
// timeout although every case passes.
afterEach(() => new Promise<void>((r) => setImmediate(r)));

/** The ordered step markers a run left in the call log. */
export function order(): string[] {
  return calls().flatMap((c) => {
    if (c.startsWith("step:")) return [c.slice(5)];
    if (/^sqlite3 .*COUNT\(\*\).*status='running'/.test(c)) return ["task-guard"];
    if (c === "systemctl restart mission-control") return ["restart"];
    return [];
  });
}
