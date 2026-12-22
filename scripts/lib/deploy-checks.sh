#!/usr/bin/env bash
# This file can only be loaded in an operator context: every function below
# builds, snapshots or restarts the service. The gate runs before any of them
# is defined; outside an operator context it ends the sourcing shell (exit 2),
# and a gate that returns instead of exiting still stops the load here.
if ! declare -F require_operator_context >/dev/null; then
  # shellcheck source=scripts/lib/operator-gate.sh
  source "$(dirname "${BASH_SOURCE[0]}")/operator-gate.sh"
fi
require_operator_context || return 2 2>/dev/null || exit 2

# The decisions behind scripts/deploy.sh. deploy_run is the ordered sequence;
# every other function is one decision, testable on its own with stub commands
# (scripts/deploy-checks.test.ts; the kept build and --rollback in scripts/deploy-rollback.test.ts).
#
# What a deploy guarantees, and why:
# - Every refusal (dirty tree, checks, host dependencies, running tasks, migration
#   gate, snapshot) happens before the build writes dist/. The service and
#   every unattended restart path boot whatever dist/ holds, so a refused
#   deploy must leave dist/ as the running process last saw it.
# - A deploy that will migrate the live database snapshots it first, so the
#   migration can be undone from a known copy.
# - The commit deployed has green checks on the code-hosting site (a run of the
#   workflow ci among them), read through gh within 30 s; checks it cannot read
#   refuse. --skip-ci deploys without reading them (ci=skipped in the provenance line).
# - "OK" means the new process kept one PID for the stability window, answered
#   loopback health with its messaging channels connected, and logged no fatal,
#   uncaught or error-level line since the restart. A crash loop or a dead
#   channel is FAILED.
# - Every attempt leaves one provenance line (tag mc-deploy) in the system log,
#   so a refused, blocked or failed deploy stays answerable afterwards.
# - The build in dist/ before a deploy is kept (one copy, dist-kept/kept) when
#   its record says the deploy that made it ended OK or WARNING, and at the
#   first deploy with this layout, which keeps the live build without a record.
#   A build made by hand over dist/ keeps the record an older deploy left there,
#   so it is kept too, under that record's lockfile. --rollback exchanges
#   dist/ and the kept copy in one system call, after every one of its refusals.
# - Journal lines can carry message text: only counts are printed, never lines.
# - Liveness is read from /proc; nothing here signals the service or a task (the
#   only signals are the time bound's, to the checks query it started: one at
#   30 s, and a forced one 5 s later if the query is still running).
#
# Sourced from the repository root. External commands are variables so tests
# substitute stubs; scripts/deploy.sh assigns their real values before sourcing.

_DEPLOY_LIB_DIR="$(dirname "${BASH_SOURCE[0]}")"
# shellcheck source=scripts/lib/code-paths.sh
source "$_DEPLOY_LIB_DIR/code-paths.sh"

: "${SYSTEMCTL:=systemctl}" "${JOURNALCTL:=journalctl}" "${CURL:=curl}"
: "${SQLITE3:=sqlite3}" "${LOGGER:=logger}" "${GIT:=git}" "${NODE:=node}" "${PYTHON3:=python3}" "${FLOCK:=flock}"
: "${GH:=gh}" "${TIMEOUT:=timeout}"
# The repository whose checks are read: its own home, never the caller's GH_REPO/GH_HOST or gh's pick among the remotes.
: "${DEPLOY_CI_REPO:=github.com/kosm1x/agent-controller}"
: "${PROC_ROOT:=/proc}"
# deploy_single_run's file: a root-only memory folder, emptied at boot, outside dist/ and dist-kept/.
: "${DEPLOY_SINGLE_RUN_FILE:=/run/mission-control-deploy.lock}"
: "${DEPLOY_SERVICE:=mission-control}"
: "${DEPLOY_DB:=data/mc.db}"
# scripts/backup-db.sh writes <repo>/backups/mc-<local date>.db.
: "${DEPLOY_BACKUP_DIR:=backups}"
# Loopback peers get the detailed payload (messaging channel state); port = config.port default.
: "${DEPLOY_HEALTH_URL:=http://127.0.0.1:8080/health}"
: "${DEPLOY_STABLE_SECS:=15}"
: "${DEPLOY_HEALTH_WAIT_SECS:=60}"
: "${DEPLOY_POLL_SECS:=2}"
: "${MC_DEPLOY_TIMEOUT_SECS:=300}"

# Fatal: the logger's fatal level, uncaught exceptions, and Node's own crash
# print (an Error class name at line start; logger lines start with "{").
_DEPLOY_FATAL_RE='"level":"fatal"|[Uu]ncaught|UnhandledPromiseRejection|^[A-Z][A-Za-z]*Error: '
# Error: the logger's error level (the unhandled-rejection handler logs here).
_DEPLOY_ERROR_RE='"level":"error"'

_deploy_say() { echo "[deploy] $*"; }

# ---------------------------------------------------------------- provenance

# One line per attempt to the system log and to stdout. $1 = verdict word
# (OK, WARNING, REFUSED, BLOCKED, FAILED), $2 = the step that decided it.
deploy_provenance() {
  local line
  line="commit=${DEPLOY_COMMIT:-unknown} dirty=${DEPLOY_DIRTY:-unknown} allow_dirty=${DEPLOY_ALLOW_DIRTY:-no} ci=${DEPLOY_CI:-none}"
  line+=" old_pid=${DEPLOY_OLD_PID:-none} new_pid=${DEPLOY_NEW_PID:-none} verdict=$1 step=$2"
  if ! "$LOGGER" -t mc-deploy -- "$line" 2>/dev/null; then
    _deploy_say "note: the provenance line could not be written to the system log"
  fi
  _deploy_say "provenance: $line"
}

# Logs provenance and returns $3, so a caller can `{ _deploy_end …; return; }`.
_deploy_end() {
  deploy_provenance "$1" "$2"
  return "$3"
}

# ----------------------------------------------------------------- arguments

deploy_usage() {
  echo "Usage: ./scripts/deploy.sh [--force] [--drain <seconds>] [--allow-dirty] [--skip-ci]"
  echo "  --force         restart even while tasks are running (they are killed) or unknown"
  echo "  --drain <secs>  wait up to <secs> for running tasks to finish (default 0 = no wait)"
  echo "  --allow-dirty   deploy uncommitted code changes (recorded in the provenance line)"
  echo "  --skip-ci       deploy without reading the commit's checks (emergencies only; recorded as ci=skipped)"
  echo "  --rollback      switch dist/ back to the kept build of the previous deploy and restart (only --force may go with it)"
}

# Sets FORCE, DRAIN_SECS, DEPLOY_ALLOW_DIRTY, DEPLOY_SKIP_CI, DEPLOY_ROLLBACK. Returns 2 on a
# bad argument: a --drain typo must be loud, never a silent 0.
deploy_parse_args() {
  FORCE="no"; DRAIN_SECS=0; DEPLOY_ALLOW_DIRTY="no"; DEPLOY_SKIP_CI="no"; DEPLOY_ROLLBACK="no"
  local other=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --force) FORCE="yes"; shift ;;
      --rollback) DEPLOY_ROLLBACK="yes"; shift ;;
      --allow-dirty) DEPLOY_ALLOW_DIRTY="yes"; other="$1"; shift ;;
      --skip-ci) DEPLOY_SKIP_CI="yes"; other="$1"; shift ;;
      --drain)
        if [[ -z "${2:-}" ]] || [[ ! "$2" =~ ^[0-9]+$ ]]; then
          _deploy_say "--drain requires a non-negative integer (seconds). Got: '${2:-<missing>}'"
          return 2
        fi
        DRAIN_SECS="$2"; other="$1"; shift 2 ;;
      *) _deploy_say "unknown arg: $1"; deploy_usage; return 2 ;;
    esac
  done
  if [[ "$DEPLOY_ROLLBACK" == "yes" && -n "$other" ]]; then
    _deploy_say "--rollback takes no other flag except --force. Got: $other"
    deploy_usage
    return 2
  fi
}

# ---------------------------------------------------------------- dirty tree

# Refuses when code paths (scripts/lib/code-paths.sh) differ from HEAD, unless
# --allow-dirty: what runs must be a commit. Sets DEPLOY_DIRTY.
deploy_check_dirty() {
  local files n
  if ! files=$(code_dirty_files); then
    _deploy_say "REFUSED — git could not report the working tree state."
    return 1
  fi
  if [[ -z "$files" ]]; then
    DEPLOY_DIRTY="no"
    _deploy_say "Working tree clean on the build paths (commit ${DEPLOY_COMMIT:-unknown})."
    return 0
  fi
  DEPLOY_DIRTY="yes"
  n=$(grep -c '' <<<"$files")
  if [[ "${DEPLOY_ALLOW_DIRTY:-no}" == "yes" ]]; then
    _deploy_say "WARNING — ${n} code file(s) differ from ${DEPLOY_COMMIT:-HEAD}; --allow-dirty given, deploying them:"
  else
    _deploy_say "REFUSED — ${n} code file(s) differ from ${DEPLOY_COMMIT:-HEAD} (modified or untracked):"
  fi
  head -n 10 <<<"$files" | sed 's/^/[deploy]     /'
  if [[ "$n" -gt 10 ]]; then _deploy_say "    … and $((n - 10)) more"; fi
  if [[ "${DEPLOY_ALLOW_DIRTY:-no}" == "yes" ]]; then return 0; fi
  _deploy_say "Commit them first, or pass --allow-dirty to deploy the working tree as it is."
  return 1
}

# -------------------------------------------------------------------- checks

# One row per workflow run of the commit: id, status, conclusion, name, tab-separated.
_DEPLOY_CI_JQ='.[] | [.databaseId, .status, .conclusion, .name] | @tsv'

# Refuses unless the code-hosting site reports the checks of the commit being
# deployed as green. The query asks gh for the runs of the FULL HEAD sha (a short
# one finds nothing) in DEPLOY_CI_REPO, bounded to 30 s (forced 5 s later), with
# no terminal to prompt on. Per workflow name the newest run (highest id)
# decides; green needs a run of the workflow named ci and every deciding run
# completed with conclusion success. Anything it cannot read refuses, and so
# does a row that repeats the id of the run now deciding its name with another status or conclusion. The rows are data: compared as strings,
# printed with control characters replaced, never run. --skip-ci makes no
# query. Sets DEPLOY_CI (green, skipped or refused).
deploy_check_ci() {
  local sha out rc line tabs id st con name i found waiting="" failed="" has_ci="no"
  local -a names=() ids=() sts=() cons=()
  local skip="To deploy without this check (emergencies only): pass --skip-ci."
  if [[ "${DEPLOY_SKIP_CI:-no}" == "yes" ]]; then
    DEPLOY_CI="skipped"
    _deploy_say "WARNING — --skip-ci given: the checks of commit ${DEPLOY_COMMIT:-unknown} were not read."
    return 0
  fi
  DEPLOY_CI="refused"
  local unread="REFUSED — could not read the checks of commit ${DEPLOY_COMMIT:-unknown}"
  local retry="Check that gh is installed and logged in and that the network is up, then run the deploy again."
  if ! sha=$("$GIT" rev-parse HEAD 2>/dev/null) || [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
    _deploy_say "$unread: git did not name the full commit. $retry"
    _deploy_say "$skip"
    return 1
  fi
  out=$("$TIMEOUT" -k 5 30 "$GH" run list -R "$DEPLOY_CI_REPO" --commit "$sha" --limit 50 --json name,status,conclusion,databaseId --jq "$_DEPLOY_CI_JQ" </dev/null 2>/dev/null)
  rc=$?
  if [[ "$rc" -ne 0 ]]; then
    # 124: ended at 30 s; 137: forced end 5 s later.
    if [[ "$rc" -eq 124 || "$rc" -eq 137 ]]; then
      _deploy_say "$unread: no answer within 30 s. $retry"
    else
      _deploy_say "$unread: the query exited $rc. $retry"
    fi
    _deploy_say "$skip"
    return 1
  fi
  if [[ -n "$out" ]]; then
    while IFS= read -r line; do
      tabs=${line//[!$'\t']/}
      id=${line%%$'\t'*}; line=${line#*$'\t'}
      st=${line%%$'\t'*}; line=${line#*$'\t'}
      con=${line%%$'\t'*}; name=${line#*$'\t'}
      if [[ "${#tabs}" != 3 || ! "$id" =~ ^[1-9][0-9]{0,17}$ || ! "$st" =~ ^[a-z_]+$ || ! "$con" =~ ^[a-z_]*$ ]]; then
        _deploy_say "$unread: the answer was not in the expected shape. $retry"
        _deploy_say "$skip"
        return 1
      fi
      found=""
      for i in "${!names[@]}"; do
        if [[ "${names[i]}" == "$name" ]]; then found="$i"; break; fi
      done
      if [[ -z "$found" ]]; then
        names+=("$name"); ids+=("$id"); sts+=("$st"); cons+=("$con")
      elif [[ "$id" == "${ids[found]}" ]]; then
        if [[ "$st" != "${sts[found]}" || "$con" != "${cons[found]}" ]]; then
          _deploy_say "$unread: the answer was not in the expected shape. $retry"
          _deploy_say "$skip"
          return 1
        fi
      elif [[ "$id" -gt "${ids[found]}" ]]; then
        ids[found]="$id"; sts[found]="$st"; cons[found]="$con"
      fi
    done <<<"$out"
  fi
  for i in "${!names[@]}"; do
    name="'${names[i]//[![:print:]]/?}'"
    if [[ "${names[i]}" == "ci" ]]; then has_ci="yes"; fi
    if [[ "${sts[i]}" != "completed" ]]; then
      waiting+="${waiting:+, }$name"
    elif [[ "${cons[i]}" != "success" ]]; then
      failed+="${failed:+, }$name ended ${cons[i]:-without a conclusion}"
    fi
  done
  if [[ "$has_ci" != "yes" ]]; then
    _deploy_say "REFUSED — no checks found for this commit (${DEPLOY_COMMIT:-unknown}) — push it, checks start a few seconds after the push; then run the deploy again."
    _deploy_say "$skip"
    return 1
  fi
  if [[ -n "$waiting" || -n "$failed" ]]; then
    if [[ -n "$waiting" ]]; then
      _deploy_say "REFUSED — checks still running for commit ${DEPLOY_COMMIT:-unknown}: $waiting — wait and run the deploy again."
    fi
    if [[ -n "$failed" ]]; then
      _deploy_say "REFUSED — the checks of commit ${DEPLOY_COMMIT:-unknown} did not pass: $failed. Fix the commit and push it (or re-run its checks), then run the deploy again."
    fi
    _deploy_say "$skip"
    return 1
  fi
  DEPLOY_CI="green"
  _deploy_say "Checks green for commit ${DEPLOY_COMMIT:-unknown} (${#names[@]} workflow(s), ci among them)."
  if [[ "${DEPLOY_ALLOW_DIRTY:-no}" == "yes" && "${DEPLOY_DIRTY:-no}" == "yes" ]]; then
    _deploy_say "WARNING — the checks are of the commit only: the uncommitted files deployed with --allow-dirty were checked by nobody."
  fi
  return 0
}

# ---------------------------------------------------------------- single run

# One deploy or --rollback at a time: two runs would move and delete the same
# folders of dist-kept/. The file is opened on a descriptor of this shell and
# locked without waiting; the kernel releases the lock when this process ends
# (no trap, no cleanup, nothing to go stale). Any outcome but a lock refuses.
# The commands started here inherit the descriptor; none outlives the deploy,
# as neither this file nor its scripts background anything (systemd starts the service).
deploy_single_run() {
  local f="$DEPLOY_SINGLE_RUN_FILE" fd rc
  if ! { exec {fd}>>"$f"; } 2>/dev/null; then
    _deploy_say "REFUSED — the single-run check could not be made: $f could not be opened; nothing was changed."
    return 1
  fi
  "$FLOCK" -n -E 3 "$fd"
  rc=$?
  [[ "$rc" -eq 0 ]] && return 0
  if [[ "$rc" -eq 3 ]]; then
    _deploy_say "REFUSED — another deploy or switch back is running ($f); nothing was changed. Wait for it to end and read its result before running this command again."
  else
    _deploy_say "REFUSED — the single-run check could not be made: $FLOCK on $f exited $rc; nothing was changed."
  fi
  return 1
}

# --------------------------------------------------------- host dependencies

# Compares npm's own install record (node_modules/.package-lock.json) with
# package-lock.json, package by package. Read-only, no network.
_DEPLOY_DEPS_JS='
const fs = require("fs");
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8")).packages || {};
let want, have;
try { want = read("package-lock.json"); } catch (e) { console.log("package-lock.json unreadable"); process.exit(1); }
try { have = read("node_modules/.package-lock.json"); } catch (e) { console.log("node_modules/.package-lock.json missing or unreadable (no install record)"); process.exit(1); }
const out = [];
for (const [k, v] of Object.entries(want)) {
  if (!k.startsWith("node_modules/") || v.link) continue;
  const h = have[k];
  if (!h) { if (!v.optional && !v.devOptional && !v.peer) out.push("missing " + k.slice(13) + "@" + v.version); continue; }
  if (h.version !== v.version) out.push(k.slice(13) + " installed " + h.version + ", lockfile " + v.version);
}
for (const k of Object.keys(have)) if (k.startsWith("node_modules/") && !want[k]) out.push("not in lockfile " + k.slice(13));
for (const l of out.slice(0, 10)) console.log(l);
if (out.length > 10) console.log("… and " + (out.length - 10) + " more");
process.exit(out.length ? 1 : 0);
'

deploy_check_host_deps() {
  local out
  if out=$("$NODE" -e "$_DEPLOY_DEPS_JS" 2>&1); then
    _deploy_say "Host node_modules matches package-lock.json."
    return 0
  fi
  _deploy_say "REFUSED — host node_modules does not match package-lock.json:"
  sed 's/^/[deploy]     /' <<<"$out"
  _deploy_say "Fix (operator, one step at a time; step 3 needs the service STOPPED — never install under it; the hold of step 1 lasts 30 minutes and keeps the outside probes from starting it meanwhile):"
  _deploy_say "  1. echo 30 > /var/lib/mc-maintenance-hold"
  _deploy_say "  2. systemctl stop ${DEPLOY_SERVICE}"
  _deploy_say "  3. cd $(pwd) && npm_config_allow_git=all npm ci"
  _deploy_say "  4. systemctl start ${DEPLOY_SERVICE}"
  _deploy_say "  5. rm -f /var/lib/mc-maintenance-hold"
  _deploy_say "  6. ./scripts/deploy.sh"
  _deploy_say "  If step 3 fails: do not go on. Run step 1 again (30 more minutes), fix the cause, then run step 3 again."
  return 1
}

# ----------------------------------------------------------- running tasks

# Prints the number of tasks with status $1. A failed read (the tool missing,
# the store locked or unreadable, the table gone) prints nothing and returns 1:
# an unread count is never taken as 0.
_deploy_task_count() {
  local n
  if ! n=$("$SQLITE3" -readonly "$DEPLOY_DB" "SELECT COUNT(*) FROM tasks WHERE status='$1';" 2>/dev/null) \
    || [[ ! "$n" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  echo "$n"
}

# The guard cannot tell whether a task is running. $1 = phase, $2 = what went
# wrong, $3 = what to do next. BLOCKED (1) unless --force, which warns (0).
_deploy_task_store_unknown() {
  if [[ "${FORCE:-no}" == "yes" ]]; then
    _deploy_say "WARN: $2, --force given — restarting without knowing what is running."
    return 0
  fi
  _deploy_say "BLOCKED — $2, so the check cannot tell whether a task is running."
  if [[ "$1" == "pre-restart" ]]; then
    _deploy_say "The NEW BUILD IS ALREADY ON DISK under the old process: re-run the deploy to the end"
    _deploy_say "now, before anything else restarts the service. $3"
  elif [[ "$1" == "rollback" ]]; then
    _deploy_say "Nothing was moved. $3"
  else
    _deploy_say "Nothing was built. $3"
  fi
  return 1
}

# Blocks while tasks are `running` (mid-execution, with side effects) unless
# --force; --drain waits for them first. `queued` tasks are listed, never
# blocking. A missing store file or an unreadable `running` count blocks too
# (unless --force): the guard never reads "unknown" as "none". An unreadable
# `queued` count only drops the note. $1 = pre-build | pre-restart: the second
# run catches a task that started during the build, when the new build is
# already on disk. rollback: before --rollback moves anything.
deploy_task_guard() {
  local phase="$1" running queued qnote="" t0 last=0 d
  local unread="the task store ($DEPLOY_DB) could not be read"
  local retry="Run the same line again; if it refuses again, pass --force only when you know nothing is running."
  if [[ ! -f "$DEPLOY_DB" ]]; then
    _deploy_task_store_unknown "$phase" "the task store file is not at $DEPLOY_DB" \
      "If this is a first install (no task store yet), pass --force."
    return
  fi
  if ! running=$(_deploy_task_count running); then
    _deploy_task_store_unknown "$phase" "$unread" "$retry"
    return
  fi
  queued=$(_deploy_task_count queued) || queued=""
  if [[ -n "$queued" ]]; then qnote=" (queued=$queued)"; fi
  if [[ "$running" -gt 0 ]] && [[ "${DRAIN_SECS:-0}" -gt 0 ]]; then
    _deploy_say "$running task(s) running — draining for up to ${DRAIN_SECS}s..."
    t0=$SECONDS
    while :; do
      sleep "$DEPLOY_POLL_SECS"
      if ! running=$(_deploy_task_count running); then
        _deploy_task_store_unknown "$phase" "$unread" "$retry"
        return
      fi
      [[ "$running" -eq 0 ]] && break
      d=$((SECONDS - t0))
      (( d >= DRAIN_SECS )) && break
      if (( d / 10 > last )); then last=$((d / 10)); _deploy_say "  drained ${d}s — still running=$running"; fi
    done
  fi
  if [[ "$running" -gt 0 ]] && [[ "${FORCE:-no}" != "yes" ]]; then
    _deploy_say "BLOCKED — $running task(s) currently running${qnote}:"
    "$SQLITE3" -readonly -separator '  ' "$DEPLOY_DB" \
      "SELECT task_id, agent_type, substr(title,1,60) FROM tasks WHERE status='running' ORDER BY started_at LIMIT 10;" \
      2>/dev/null | sed 's/^/  /'
    if [[ "$phase" == "pre-restart" ]]; then
      _deploy_say "The NEW BUILD IS ALREADY ON DISK under the old process: re-run the deploy to the end"
      _deploy_say "now (--drain <secs> or --force), before anything else restarts the service."
    elif [[ "$phase" == "rollback" ]]; then
      _deploy_say "Nothing was moved. Pass --force to switch back anyway (the restart kills the running tasks)."
    else
      _deploy_say "Nothing was built. Pass --drain <secs> to wait, or --force to restart anyway. See feedback_check_inflight_tasks_before_restart."
    fi
    return 1
  fi
  if [[ "$running" -gt 0 ]]; then
    _deploy_say "WARN: $running task(s) still running, --force given — restart will kill them."
  elif [[ -n "$queued" ]] && [[ "$queued" -gt 0 ]]; then
    _deploy_say "note: $queued queued task(s) will be re-failed by boot-time reconciler."
  fi
  return 0
}

# --------------------------------------------------------- migration gate

deploy_run_migration_validator() {
  npx tsx scripts/validate-migration-runner.ts fresh "$1"
}

# Boots a FRESH throwaway database through initDatabase. The head version is
# read from the runner's own "[db] schema migration vN applied" lines: on a
# fresh database every SCHEMA_MIGRATIONS entry must apply, in order, from v1,
# and user_version must end at the highest one; baseline_history must be
# absent as a table key. Sets DEPLOY_EXPECTED_VERSION (empty when skipped).
deploy_migration_preflight() {
  local tmp json applied head="" uv i=0 v ok="yes"
  DEPLOY_EXPECTED_VERSION=""
  if [[ "${MC_SKIP_MIGRATION_GATE:-0}" == "1" ]]; then
    _deploy_say "Migration preflight SKIPPED (MC_SKIP_MIGRATION_GATE=1)."
    return 0
  fi
  _deploy_say "Migration preflight (fresh-boot schema gate)..."
  tmp="$(mktemp -d)"
  if ! deploy_run_migration_validator "$tmp/fresh.db" > "$tmp/out.json" 2> "$tmp/err.log"; then
    _deploy_say "REFUSED — migration validator errored:"
    cat "$tmp/err.log"
    rm -rf "$tmp"; return 1
  fi
  applied=$(grep -oE '^\[db\] schema migration v[0-9]+ applied' "$tmp/out.json" | grep -oE '[0-9]+' || true)
  for v in $applied; do
    i=$((i + 1))
    if [[ "$v" -ne "$i" ]]; then ok="no"; fi
    head="$v"
  done
  # The validator prints migration log lines ahead of the JSON signature, and
  # one of them says "drop baseline_history": test the table KEY on the JSON line only.
  json=$(grep '"mode":"fresh"' "$tmp/out.json" | tail -1)
  uv=$(grep -oE '"userVersion": *[0-9]+' <<<"$json" | grep -oE '[0-9]+$' || true)
  if [[ "$ok" == "yes" && -n "$head" && -n "$json" && "$uv" == "$head" ]] \
    && ! grep -q '"baseline_history":' <<<"$json"; then
    DEPLOY_EXPECTED_VERSION="$head"
    _deploy_say "Migration gate OK — fresh boot applied v1..v${head} in order, user_version=${uv}, baseline_history absent."
    rm -rf "$tmp"; return 0
  fi
  _deploy_say "REFUSED — fresh-boot schema signature unexpected (want v1..vN applied in order, user_version=N, no baseline_history table; got applied='$(tr '\n' ' ' <<<"$applied")' user_version='${uv}'):"
  cat "$tmp/out.json"
  rm -rf "$tmp"; return 1
}

# --------------------------------------------------------------- snapshot

deploy_run_snapshot_helper() {
  bash scripts/backup-db.sh
}

# Runs scripts/backup-db.sh and proves its output independently: the helper's
# exit status is its last echo, so the snapshot file itself is checked (fresh
# mtime, non-empty, same user_version as the live database).
deploy_take_snapshot() {
  local live="$1" start path snap_v mtime final
  start=$(date +%s)
  if ! deploy_run_snapshot_helper; then
    _deploy_say "REFUSED — the snapshot helper failed; nothing was built."
    return 1
  fi
  path="${DEPLOY_BACKUP_DIR}/mc-$(date +%Y-%m-%d).db"
  mtime=$(stat -c %Y "$path" 2>/dev/null || echo 0)
  if [[ ! -s "$path" ]] || [[ "$mtime" -lt "$start" ]]; then
    _deploy_say "REFUSED — no fresh snapshot at $path; nothing was built."
    return 1
  fi
  snap_v=$("$SQLITE3" -readonly "$path" 'PRAGMA user_version;' 2>/dev/null)
  if [[ "$snap_v" != "$live" ]]; then
    _deploy_say "REFUSED — snapshot $path reports schema v${snap_v:-?}, live is v${live}; nothing was built."
    return 1
  fi
  # Out of the helper's mc-*.db rotation and its same-day overwrite.
  final="${DEPLOY_BACKUP_DIR}/pre-migrate-v${live}-${DEPLOY_COMMIT:-unknown}-$(date +%s).db"
  if ! mv -- "$path" "$final" || [[ ! -s "$final" ]]; then
    _deploy_say "REFUSED — could not keep the snapshot as $final; nothing was built."
    return 1
  fi
  _deploy_say "Snapshot taken before the build (the migration runs at the restart): $final (schema v${live}); it replaces today's date-named mc-*.db and is kept until removed by hand."
}

# Snapshot only when the new code will migrate the live database (live
# user_version below the fresh-boot head), or when the gate was skipped and
# the head is unknown.
deploy_snapshot_decision() {
  local live expected="${DEPLOY_EXPECTED_VERSION:-}"
  if [[ ! -f "$DEPLOY_DB" ]]; then
    _deploy_say "No live database at $DEPLOY_DB — no snapshot."
    return 0
  fi
  live=$("$SQLITE3" -readonly "$DEPLOY_DB" 'PRAGMA user_version;' 2>/dev/null)
  if [[ ! "$live" =~ ^[0-9]+$ ]]; then
    _deploy_say "REFUSED — could not read the live schema version (sqlite3 -readonly); nothing was built."
    return 1
  fi
  if [[ -z "$expected" ]]; then
    _deploy_say "Expected schema version unknown (migration gate skipped) — taking a snapshot of live v${live}."
  elif [[ "$live" -lt "$expected" ]]; then
    _deploy_say "Live schema v${live} < v${expected}: this deploy runs a migration — taking a snapshot first."
  else
    if [[ "$live" -gt "$expected" ]]; then
      _deploy_say "WARNING — live schema v${live} is AHEAD of the new code's head v${expected} (an older build?); the runner skips versions above its head."
    fi
    _deploy_say "Live schema v${live}, new code head v${expected}: no migration will run, no snapshot taken."
    return 0
  fi
  deploy_take_snapshot "$live"
}

# ------------------------------------------------------------ build steps

deploy_build() {
  npm run build
}

deploy_build_info() {
  bash scripts/build-info.sh
}

# The sandbox executes the HOST dist/ (read-only mount) on top of the IMAGE's
# node_modules, so the image must come from the same package-lock.json; the
# runners refuse to spawn on drift (imageLockDrift). Rebuilding here keeps
# that state transient.
deploy_image_gate() {
  local image="mission-control:latest" host_lock image_lock
  host_lock=$(sha256sum package-lock.json | cut -d' ' -f1)
  image_lock=$(docker image inspect "$image" --format '{{ index .Config.Labels "mc.lock-sha256" }}' 2>/dev/null || echo "")
  if [[ "$image_lock" != "$host_lock" ]]; then
    _deploy_say "Sandbox image lockfile drift (image=${image_lock:-<none>} host=${host_lock:0:12}…) — rebuilding $image..."
    bash scripts/build-mc-image.sh
  else
    _deploy_say "Sandbox image lockfile matches host (${host_lock:0:12}…)."
  fi
}

# ---------------------------------------------------------------- kept build

# One kept copy of an earlier build, for --rollback. It sits in the
# repository folder next to dist/ (same filesystem), where neither the
# service, the compiler, the test runner nor build-info.sh reads or writes:
#   dist-kept/kept/         the kept build, a whole build folder like dist/
#   dist-kept/.incoming.N/  the keep step's copy before its exchange, then the
#                           kept build it replaced: safe to delete, as only one
#                           deploy or --rollback runs at a time (deploy_single_run)
#   dist-kept/first-keep-done  empty; written once the keep step has completed
#                           its decision (never removed): until then a deploy is
#                           the first with this code and keeps dist/ without a record
# A build's state travels inside its folder, in its record (_DEPLOY_RECORD,
# next to build-info.json): lock = sha256 of the package-lock.json it was made
# with ("unknown" when not known), schema = the live schema version when it
# was last live, finished = yes. The deploy removes the record from dist/
# right before the build and writes it only when the deploy ends OK or
# WARNING: a build without one never finished and is never kept or switched
# to. Two builds change places by one exchange (_deploy_exchange).
_DEPLOY_KEPT_DIR=dist-kept
_DEPLOY_RECORD=deploy-record

# Exchanges folders $1 and $2 in one system call (renameat2 with
# RENAME_EXCHANGE): both are swapped or, on any error, nothing changed.
_deploy_exchange() {
  "$PYTHON3" -I -c 'import ctypes,os,sys; l=ctypes.CDLL(None,use_errno=True); sys.exit(0 if l.renameat2(-100,os.fsencode(sys.argv[1]),-100,os.fsencode(sys.argv[2]),2)==0 else 1)' "$1" "$2"
}

# Prints field $2 (commit or dirty) of build-info.json in build folder $1;
# "unknown" when it is missing or unreadable. Values keep a safe charset.
_DEPLOY_BUILD_INFO_JS='
const clean = (v) => String(v).replace(/[^A-Za-z0-9:._+-]/g, "?") || "unknown";
let b = {};
try { b = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")) || {}; } catch {}
const commit = typeof b.commitShort === "string" ? b.commitShort : typeof b.commit === "string" ? b.commit.slice(0, 8) : "unknown";
console.log(process.argv[2] === "dirty" ? (b.dirty === true ? "yes" : b.dirty === false ? "no" : "unknown") : clean(commit));
'
_deploy_build_field() {
  local v
  v=$("$NODE" -e "$_DEPLOY_BUILD_INFO_JS" "$1/build-info.json" "$2" 2>/dev/null)
  echo "${v:-unknown}"
}

# The live schema version, read as deploy_snapshot_decision reads it; "none"
# when there is no database file, "unreadable" when it cannot be read.
_deploy_live_schema() {
  local v
  if [[ ! -f "$DEPLOY_DB" ]]; then echo none; return 0; fi
  v=$("$SQLITE3" -readonly "$DEPLOY_DB" 'PRAGMA user_version;' 2>/dev/null)
  if [[ "$v" =~ ^[0-9]+$ ]]; then echo "$v"; else echo unreadable; fi
}

# The sha256 of package-lock.json now; "unknown" when it cannot be read.
_deploy_lock_now() {
  local h
  h=$(sha256sum package-lock.json 2>/dev/null) || h="unknown"
  echo "${h%% *}"
}

# Prints the sha256 of package-lock.json as committed in commit $1 (a hex
# id); returns 1 when git cannot give that file.
_deploy_commit_lock() {
  local h
  [[ "$1" =~ ^[0-9a-f]{7,40}$ ]] || return 1
  "$GIT" cat-file -e "$1:package-lock.json" 2>/dev/null || return 1
  h=$("$GIT" cat-file blob "$1:package-lock.json" 2>/dev/null | sha256sum) || return 1
  echo "${h%% *}"
}

# The lockfile of a build that has no record, kept at the first deploy with
# this code: the package-lock.json of its own commit when its build-info.json
# says the build was clean and git can give that file, else "unknown".
_deploy_first_lock() {
  local lock=""
  if [[ "$(_deploy_build_field "$1" dirty)" == "no" ]]; then
    lock=$(_deploy_commit_lock "$(_deploy_build_field "$1" commit)") || lock=""
  fi
  echo "${lock:-unknown}"
}

# A schema value of a record or of _deploy_live_schema, in words.
_deploy_schema_words() {
  case "$1" in
    none) echo "absent (no database file)" ;;
    unreadable) echo "unreadable" ;;
    *) echo "v$1" ;;
  esac
}

# Prints the value of key $2 in record file $1; returns 1 when it is absent.
_deploy_record_get() {
  local k v
  [[ -f "$1" ]] || return 1
  while IFS='=' read -r k v; do
    if [[ "$k" == "$2" ]]; then echo "$v"; return 0; fi
  done < "$1"
  return 1
}

# Writes the record of build folder $1: lock $2, schema $3, finished $4. The
# new file is renamed over the old one, so a record is whole or absent.
_deploy_record_put() {
  { printf 'lock=%s\nschema=%s\nfinished=%s\n' "$2" "$3" "$4" > "$1/$_DEPLOY_RECORD.new"; } 2>/dev/null \
    && mv -f -- "$1/$_DEPLOY_RECORD.new" "$1/$_DEPLOY_RECORD"
}

# Sets the schema in the record of build folder $1 to the live version now;
# the other values stay, and a build without a record still has none.
_deploy_record_schema() {
  local r="$1/$_DEPLOY_RECORD"
  [[ -f "$r" ]] || return 0
  _deploy_record_put "$1" "$(_deploy_record_get "$r" lock)" "$(_deploy_live_schema)" "$(_deploy_record_get "$r" finished)"
}

# Would --rollback refuse now, and why: the one answer, for the build in the
# kept slot. Sets RB_REASON (none, unfinished, lockfile-unknown, lockfile or
# schema; empty when it would switch), RB_WHY (the reason in words), RB_NEXT
# (the next step in words), RB_KEPT (the kept commit) and, for schema, RB_NOW
# and RB_WAS. Returns 0 when it would switch. The task guard runs later and is
# not part of this answer.
_deploy_rollback_refusal() {
  local k="$_DEPLOY_KEPT_DIR/kept" r="$_DEPLOY_KEPT_DIR/kept/$_DEPLOY_RECORD" lock
  RB_REASON=""; RB_WHY=""; RB_NEXT=""; RB_KEPT=""; RB_NOW=""; RB_WAS=""
  if [[ ! -d "$k" ]]; then
    RB_REASON="none"; RB_WHY="no build is kept"
    RB_NEXT="the way back is a re-deploy of the earlier commit from a clean checkout of it"
    return 1
  fi
  RB_KEPT=$(_deploy_build_field "$k" commit)
  lock=$(_deploy_record_get "$r" lock) || lock=""
  if [[ "$(_deploy_record_get "$r" finished)" != "yes" ]]; then
    RB_REASON="unfinished"; RB_WHY="its deploy did not finish"
    RB_NEXT="the way back is a re-deploy of the earlier commit from a clean checkout of it"
  elif [[ -z "$lock" || "$lock" == "unknown" ]]; then
    RB_REASON="lockfile-unknown"; RB_WHY="the package-lock.json it was made with is not known"
    RB_NEXT="the way back is a re-deploy of commit ${RB_KEPT} from a clean checkout of it"
  elif [[ "$lock" != "$(_deploy_lock_now)" ]]; then
    RB_REASON="lockfile"; RB_WHY="the package-lock.json in the checkout now differs from the one it was made with"
    RB_NEXT="the way back is a re-deploy of commit ${RB_KEPT} from a clean checkout of it"
  else
    RB_WAS=$(_deploy_record_get "$r" schema) || RB_WAS=""
    RB_WAS="${RB_WAS:-unreadable}"
    RB_NOW=$(_deploy_live_schema)
    # An unreadable version, then or now, is never a match.
    if [[ "$RB_NOW" != "$RB_WAS" || "$RB_NOW" == "unreadable" ]]; then
      RB_REASON="schema"
      RB_WHY="the database schema is $(_deploy_schema_words "$RB_NOW") now and was $(_deploy_schema_words "$RB_WAS") when it was kept"
      RB_NEXT="pass --force to switch anyway"
    fi
  fi
  [[ -z "$RB_REASON" ]]
}

# The way back after a failed step, as --rollback would answer now: the
# --rollback hint when it would switch, else why it would refuse the kept
# build. Prints nothing and returns 1 when no build is kept.
_deploy_way_back() {
  if _deploy_rollback_refusal; then
    _deploy_say "To put the kept build live: ./scripts/deploy.sh --rollback switches dist/ to build ${RB_KEPT} and restarts (the database is not switched back)."
  elif [[ "$RB_REASON" == "none" ]]; then
    return 1
  else
    _deploy_say "--rollback would refuse the kept build ${RB_KEPT}: ${RB_WHY}; ${RB_NEXT}."
  fi
}

# After a switch: sets RB_FORWARD to what the kept slot holds and whether a
# second --rollback would switch to it, as _deploy_rollback_refusal answers now.
_deploy_forward() {
  if _deploy_rollback_refusal; then
    RB_FORWARD="build ${RB_KEPT} is kept in $_DEPLOY_KEPT_DIR/kept, and a second --rollback switches forward to it again"
  elif [[ "$RB_REASON" == "none" ]]; then
    RB_FORWARD="no other build is kept"
  else
    RB_FORWARD="build ${RB_KEPT} is kept in $_DEPLOY_KEPT_DIR/kept, but --rollback would refuse it: ${RB_WHY}"
  fi
}

# Keeps the build now in dist/ as the one kept copy, then removes dist/'s
# record (the build comes next). dist/ is kept when it has a record, or at the
# first deploy with this code (no first-keep-done latch yet: the live build is
# kept as finished although it has no record; a failed or interrupted first
# keep leaves no latch, so the next deploy is the first again). The copy goes
# to a temporary folder, gets its record (schema = the live version now), and
# is exchanged with the kept slot in one call; what is left in the temporary
# folder is deleted. The latch is written once that decision is complete.
deploy_keep_build() {
  local k="$_DEPLOY_KEPT_DIR" tmp="$_DEPLOY_KEPT_DIR/.incoming.$$" first="no" kept="none"
  [[ -f "$k/first-keep-done" ]] || first="yes"
  if ! mkdir -p -- "$k" || ! rm -rf -- "$k"/.incoming.*; then
    _deploy_say "REFUSED — could not prepare $k/ for the copy of dist/; nothing was built, the kept build is unchanged."
    return 1
  fi
  if [[ ! -d dist ]]; then
    _deploy_say "No build in dist/ to keep."
  elif [[ ! -f "dist/$_DEPLOY_RECORD" && "$first" == "no" ]]; then
    if [[ -d "$k/kept" ]]; then kept=$(_deploy_build_field "$k/kept" commit); fi
    _deploy_say "Not keeping dist/: it has no record of a finished deploy. Kept build: ${kept}."
  else
    if [[ ! -f "dist/$_DEPLOY_RECORD" ]]; then
      _deploy_say "First deploy that keeps builds: the build now in dist/ has no record and is kept as finished."
    fi
    if ! cp -a -- dist "$tmp" || ! _deploy_complete_copy "$tmp"; then
      rm -rf -- "$tmp"
      _deploy_say "REFUSED — could not keep a copy of the build now in dist/; nothing was built, the kept build is unchanged."
      return 1
    fi
    if [[ -d "$k/kept" ]]; then _deploy_exchange "$tmp" "$k/kept"; else mv -- "$tmp" "$k/kept"; fi || {
      rm -rf -- "$tmp"
      _deploy_say "REFUSED — could not put the copy of dist/ in $k/kept; nothing was built, the kept build is unchanged."
      return 1
    }
    rm -rf -- "$tmp"
    _deploy_say "Kept the build now in dist/ (commit $(_deploy_build_field "$k/kept" commit)) in $k/kept."
  fi
  if [[ "$first" == "yes" ]] && ! { : > "$k/first-keep-done"; } 2>/dev/null; then
    _deploy_say "REFUSED — could not write $k/first-keep-done; nothing was built."
    return 1
  fi
  if ! rm -f -- "dist/$_DEPLOY_RECORD" || [[ -e "dist/$_DEPLOY_RECORD" ]]; then
    _deploy_say "REFUSED — could not remove dist/$_DEPLOY_RECORD before the build; nothing was built."
    return 1
  fi
}

# The record of the copy in $1 gets the live schema version now; a copy with
# no record (the first deploy with this code) gets one, finished.
_deploy_complete_copy() {
  if [[ -f "$1/$_DEPLOY_RECORD" ]]; then
    _deploy_record_schema "$1"
  else
    _deploy_record_put "$1" "$(_deploy_first_lock "$1")" "$(_deploy_live_schema)" yes
  fi
}

# The deploy ended OK or WARNING: dist/ gets its record, so a later deploy
# keeps it. DEPLOY_LOCK is the lockfile hash taken right before the build.
_deploy_mark_finished() {
  _deploy_record_put dist "${DEPLOY_LOCK:-unknown}" "$(_deploy_live_schema)" yes \
    || _deploy_say "note: dist/$_DEPLOY_RECORD could not be written, so this build counts as not finished."
}

# Newest snapshot a migrating deploy took of schema v$1 (deploy_take_snapshot's
# name); prints nothing when there is none.
_deploy_snapshot_of() {
  local f best=""
  for f in "$DEPLOY_BACKUP_DIR"/pre-migrate-v"$1"-*.db; do
    [[ -f "$f" ]] || continue
    if [[ -z "$best" || "$f" -nt "$best" ]]; then best="$f"; fi
  done
  echo "$best"
}

# Puts the kept build in dist/ and the build in dist/ in the kept slot by one
# exchange (one rename when dist/ is missing). Right before it, dist/'s record
# takes the live schema version: that build was live until now.
deploy_switch_kept() {
  local k="$_DEPLOY_KEPT_DIR/kept"
  if [[ ! -d dist ]]; then
    mv -- "$k" dist && return 0
    _deploy_say "FAILED — could not rename $k to dist/; nothing was moved."
    return 1
  fi
  if ! _deploy_record_schema dist; then
    _deploy_say "FAILED — could not write dist/$_DEPLOY_RECORD; nothing was moved."
    return 1
  fi
  _deploy_exchange dist "$k" && return 0
  _deploy_say "FAILED — could not exchange dist/ and $k; nothing was moved."
  return 1
}

# ---------------------------------------------------------- service state

_deploy_main_pid() {
  local p
  p=$("$SYSTEMCTL" show -p MainPID --value "$DEPLOY_SERVICE" 2>/dev/null)
  if [[ "$p" =~ ^[0-9]+$ ]]; then echo "$p"; else echo 0; fi
}

_deploy_nrestarts() {
  local n
  n=$("$SYSTEMCTL" show -p NRestarts --value "$DEPLOY_SERVICE" 2>/dev/null)
  if [[ "$n" =~ ^[0-9]+$ ]]; then echo "$n"; else echo 0; fi
}

# True when $1 is a numeric pid > 1 with a /proc entry. No signal is sent.
deploy_pid_alive() {
  [[ "${1:-}" =~ ^[0-9]+$ ]] && [[ "$1" -gt 1 ]] && [[ -d "$PROC_ROOT/$1" ]]
}

# Last totalTools value logged by the unit, for the journal match in "$@".
_deploy_tool_count() {
  "$JOURNALCTL" "$@" -o cat --no-pager 2>/dev/null \
    | grep -oE '"totalTools":[0-9]+' | tail -1 | grep -oE '[0-9]+$' || true
}

# Reads loopback health. Sets DEPLOY_HEALTH_CODE and DEPLOY_HEALTH_CHANNELS
# ("name=true|false" per channel from the payload's `messaging` map).
_DEPLOY_CHANNELS_JS='
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let m;
  try { m = JSON.parse(s).messaging; } catch { return; }
  if (!m || typeof m !== "object") return;
  for (const [k, v] of Object.entries(m)) console.log(k.replace(/[^A-Za-z0-9:_.-]/g, "?") + "=" + (v === true));
});
'
deploy_read_health() {
  local resp body=""
  resp=$("$CURL" -s -m 5 -w '\n%{http_code}' "$DEPLOY_HEALTH_URL" 2>/dev/null)
  DEPLOY_HEALTH_CODE="${resp##*$'\n'}"
  [[ "$DEPLOY_HEALTH_CODE" =~ ^[0-9]{3}$ ]] || DEPLOY_HEALTH_CODE="000"
  if [[ "$resp" == *$'\n'* ]]; then body="${resp%$'\n'*}"; fi
  DEPLOY_HEALTH_CHANNELS=$(printf '%s' "$body" | "$NODE" -e "$_DEPLOY_CHANNELS_JS" 2>/dev/null || true)
}

# Counts fatal and error lines on stdin. Prints "<fatal> <error>".
deploy_count_log_levels() {
  local text fatal error
  text=$(cat)
  fatal=$(grep -cE "$_DEPLOY_FATAL_RE" <<<"$text" || true)
  error=$(grep -cE "$_DEPLOY_ERROR_RE" <<<"$text" || true)
  echo "${fatal:-0} ${error:-0}"
}

# Before the restart: old PID, its tool count, its connected channels, the
# restart counter, and the timestamp every after-restart journal read starts at.
deploy_capture_baseline() {
  DEPLOY_OLD_PID=$(_deploy_main_pid)
  DEPLOY_NRESTARTS_PRE=$(_deploy_nrestarts)
  DEPLOY_PREV_TOOLS=""
  if [[ "$DEPLOY_OLD_PID" =~ ^[1-9][0-9]*$ ]]; then
    DEPLOY_PREV_TOOLS=$(_deploy_tool_count "_SYSTEMD_UNIT=${DEPLOY_SERVICE}.service" "_PID=${DEPLOY_OLD_PID}")
  fi
  deploy_read_health
  DEPLOY_PREV_CHANNELS="$DEPLOY_HEALTH_CHANNELS"
  DEPLOY_SINCE=$(date '+%Y-%m-%d %H:%M:%S')
}

deploy_restart() {
  "$SYSTEMCTL" daemon-reload && "$SYSTEMCTL" restart "$DEPLOY_SERVICE"
}

# Waits until MainPID changed AND the old PID is gone: MainPID can move to the
# new process while the old one is still draining. Polls at least once.
deploy_wait_old_exit() {
  local t0=$SECONDS last=0 new="$DEPLOY_OLD_PID" old_dead="no" elapsed
  DEPLOY_NEW_PID="$DEPLOY_OLD_PID"
  _deploy_say "Waiting for old PID to exit..."
  while :; do
    sleep "$DEPLOY_POLL_SECS"
    new=$(_deploy_main_pid)
    old_dead="yes"
    if [[ "$DEPLOY_OLD_PID" != "0" ]] && deploy_pid_alive "$DEPLOY_OLD_PID"; then old_dead="no"; fi
    if [[ "$new" != "0" && "$new" != "$DEPLOY_OLD_PID" && "$old_dead" == "yes" ]]; then
      DEPLOY_NEW_PID="$new"
      _deploy_say "Old PID gone, new MainPID=$new after $((SECONDS - t0))s."
      return 0
    fi
    elapsed=$((SECONDS - t0))
    (( elapsed >= MC_DEPLOY_TIMEOUT_SECS )) && break
    if (( elapsed / 10 > last )); then
      last=$((elapsed / 10))
      _deploy_say "  ${elapsed}s — newPid=$new oldDead=$old_dead"
    fi
  done
  if [[ "$old_dead" == "no" ]]; then
    _deploy_say "FAILED — old PID $DEPLOY_OLD_PID still alive after ${MC_DEPLOY_TIMEOUT_SECS}s (MainPID=$new)."
  else
    _deploy_say "FAILED — MainPID did not change within ${MC_DEPLOY_TIMEOUT_SECS}s (oldPid=$DEPLOY_OLD_PID, current=$new)."
  fi
  DEPLOY_NEW_PID="$new"
  return 1
}

# After the old PID is gone. Returns 0 = OK, 1 = FAILED, 3 = up with warnings.
deploy_post_restart_check() {
  local t0 pid active nr_start nr_end failed=0 warned=0 tools journal counts fatal errors
  local want line name ok got_any boot_pid="$DEPLOY_NEW_PID" prio prio_failed=0
  # (1)+(2) one PID, unit active, no automatic restart for the whole window.
  # Polls at least once, whatever the window length.
  nr_start=$(_deploy_nrestarts)
  t0=$SECONDS
  while :; do
    sleep "$DEPLOY_POLL_SECS"
    pid=$(_deploy_main_pid)
    active=$("$SYSTEMCTL" is-active "$DEPLOY_SERVICE" 2>/dev/null)
    if [[ "$pid" != "$DEPLOY_NEW_PID" || "$active" != "active" ]]; then
      _deploy_say "FAILED — restart loop: MainPID ${DEPLOY_NEW_PID} → ${pid}, unit ${active:-unknown}, within ${DEPLOY_STABLE_SECS}s."
      DEPLOY_NEW_PID="$pid"
      failed=1
      break
    fi
    (( SECONDS - t0 >= DEPLOY_STABLE_SECS )) && break
  done
  # A rise inside the window is an automatic restart; so is a counter above 0
  # at the window's start when it was 0 before the restart. The pre-restart
  # value is not compared otherwise: whether a manual restart resets it is
  # systemd's business, not this check's.
  nr_end=$(_deploy_nrestarts)
  if [[ "$nr_end" -gt "$nr_start" ]]; then
    _deploy_say "FAILED — restart loop: NRestarts rose ${nr_start} → ${nr_end} during the window."
    failed=1
  elif [[ "$nr_start" -gt 0 && "${DEPLOY_NRESTARTS_PRE:-}" == "0" ]]; then
    _deploy_say "FAILED — restart loop: NRestarts 0 before the restart, ${nr_start} at the window's start."
    failed=1
  fi
  if [[ "$failed" -eq 0 ]]; then
    _deploy_say "Stable — MainPID ${DEPLOY_NEW_PID} active for ${DEPLOY_STABLE_SECS}s, NRestarts unchanged."
  fi

  # (3) loopback health 200, and every channel connected before the restart
  # connected again (with no baseline: at least one channel connected).
  if [[ "$failed" -eq 0 ]]; then
    t0=$SECONDS
    while :; do
      deploy_read_health
      ok="no"
      if [[ "$DEPLOY_HEALTH_CODE" == "200" ]]; then
        ok="yes"; got_any="no"
        while IFS= read -r line; do
          [[ "$line" == *=true ]] && got_any="yes"
        done <<<"$DEPLOY_HEALTH_CHANNELS"
        want=$(grep '=true$' <<<"${DEPLOY_PREV_CHANNELS:-}" | sed 's/=true$//' || true)
        if [[ -n "$want" ]]; then
          while IFS= read -r name; do
            grep -qxF "${name}=true" <<<"$DEPLOY_HEALTH_CHANNELS" || ok="no"
          done <<<"$want"
        elif [[ "$got_any" != "yes" ]]; then
          ok="no"
        fi
      fi
      [[ "$ok" == "yes" ]] && break
      (( SECONDS - t0 >= DEPLOY_HEALTH_WAIT_SECS )) && break
      sleep "$DEPLOY_POLL_SECS"
    done
    if [[ "$DEPLOY_HEALTH_CODE" != "200" ]]; then
      _deploy_say "FAILED — loopback health answered ${DEPLOY_HEALTH_CODE} (want 200) for ${DEPLOY_HEALTH_WAIT_SECS}s."
      failed=1
    elif [[ "$ok" != "yes" ]]; then
      if [[ -n "$want" ]]; then
        while IFS= read -r name; do
          grep -qxF "${name}=true" <<<"$DEPLOY_HEALTH_CHANNELS" \
            || _deploy_say "FAILED — channel ${name} was connected before the restart and is not now."
        done <<<"$want"
      else
        _deploy_say "FAILED — no messaging channel connected (loopback health 'messaging' map)."
      fi
      failed=1
    else
      _deploy_say "Health 200; channels: $(tr '\n' ' ' <<<"$DEPLOY_HEALTH_CHANNELS")"
    fi
  fi

  # (4) tool count vs the previous boot: fewer tools is a warning (removal is legitimate).
  # (4) and (5) read only the new process's lines (one PID, proven above).
  tools=$(_deploy_tool_count "_SYSTEMD_UNIT=${DEPLOY_SERVICE}.service" "_PID=${boot_pid}" --since "$DEPLOY_SINCE")
  if [[ -z "$tools" ]]; then
    _deploy_say "WARNING — no tool count line from this boot."
    warned=1
  elif [[ -n "${DEPLOY_PREV_TOOLS:-}" && "$tools" -lt "$DEPLOY_PREV_TOOLS" ]]; then
    _deploy_say "WARNING — tool count dropped: ${DEPLOY_PREV_TOOLS} before, ${tools} now."
    warned=1
  else
    _deploy_say "Tools: ${tools} (previous boot: ${DEPLOY_PREV_TOOLS:-unknown})."
  fi

  # (5) fatal / error lines since the restart. Counts only. A journal that
  # cannot be read is FAILED: an unread journal is never "no lines".
  if journal=$("$JOURNALCTL" "_SYSTEMD_UNIT=${DEPLOY_SERVICE}.service" "_PID=${boot_pid}" --since "$DEPLOY_SINCE" -o cat --no-pager 2>/dev/null); then
    counts=$(deploy_count_log_levels <<<"$journal")
    fatal=${counts% *}; errors=${counts#* }
    if [[ "$fatal" -gt 0 ]]; then
      _deploy_say "FAILED — ${fatal} fatal/uncaught line(s) in the journal since the restart."
      failed=1
    fi
    if [[ "$errors" -gt 0 ]]; then
      _deploy_say "FAILED — ${errors} error-level line(s) in the journal since the restart."
      failed=1
    fi
  else
    _deploy_say "FAILED — the journal of the new process could not be read, so the check cannot tell whether it logged errors."
    failed=1
  fi
  # (5b) the same lines filtered by journal priority: console.error is stored
  # at "err", which the plain text does not show. Counts only; unread is FAILED.
  if journal=$("$JOURNALCTL" "_SYSTEMD_UNIT=${DEPLOY_SERVICE}.service" "_PID=${boot_pid}" --since "$DEPLOY_SINCE" -p err -q -o cat --no-pager 2>/dev/null); then
    prio=$(grep -c . <<<"$journal" || true)
    if [[ "$prio" -gt 0 ]]; then
      _deploy_say "FAILED — ${prio} line(s) at error priority in the journal since the restart."
      failed=1; prio_failed=1
    fi
  else
    _deploy_say "FAILED — the error-priority lines of the new process could not be read, so the check cannot tell whether it logged errors."
    failed=1; prio_failed=1
  fi
  if [[ "$failed" -eq 0 && "$warned" -eq 0 ]]; then
    _deploy_say "No fatal or error-level lines since the restart."
  fi

  if [[ "$failed" -ne 0 || "$warned" -ne 0 ]]; then
    _deploy_say "Inspect: journalctl _SYSTEMD_UNIT=${DEPLOY_SERVICE}.service _PID=${boot_pid} --since '${DEPLOY_SINCE}'$([[ "$prio_failed" -eq 1 ]] && echo " (error priority: add -p err)")"
    if ! _deploy_way_back; then
      _deploy_say "To roll back: re-deploy the previous commit from a clean checkout."
    fi
  fi
  if [[ "$failed" -ne 0 ]]; then return 1; fi
  if [[ "$warned" -ne 0 ]]; then return 3; fi
  return 0
}

# ------------------------------------------------------------- sequence

# The deploy, in order. Each refusal comes before the build; each exit logs
# provenance. Runs with errexit off: every step's status is checked here, so
# the same code paths run under deploy.sh and under the tests.
deploy_run() {
  declare -F require_operator_context >/dev/null && require_operator_context \
    || { echo "[deploy] REFUSED — operator gate unavailable or refused; nothing ran." >&2; return 2; }
  set +e
  DEPLOY_COMMIT=$("$GIT" rev-parse --short HEAD 2>/dev/null) || DEPLOY_COMMIT="unknown"
  DEPLOY_DIRTY=""; DEPLOY_CI=""; DEPLOY_OLD_PID=""; DEPLOY_NEW_PID=""
  deploy_parse_args "$@" || { _deploy_end REFUSED args 2; return; }
  deploy_single_run || { _deploy_end REFUSED single-run 1; return; }
  # --rollback reads no checks: the kept build was deployed under its own check.
  if [[ "$DEPLOY_ROLLBACK" == "yes" ]]; then deploy_rollback; return; fi
  deploy_check_dirty || { _deploy_end REFUSED dirty-tree 1; return; }
  deploy_check_ci || { _deploy_end REFUSED ci 1; return; }
  deploy_check_host_deps || { _deploy_end REFUSED host-deps 1; return; }
  deploy_task_guard pre-build || { _deploy_end BLOCKED task-guard 1; return; }
  deploy_migration_preflight || { _deploy_end REFUSED migration-gate 1; return; }
  deploy_snapshot_decision || { _deploy_end REFUSED snapshot 1; return; }
  deploy_keep_build || { _deploy_end REFUSED keep 1; return; }

  DEPLOY_LOCK=$(_deploy_lock_now)
  _deploy_say "Building..."
  local half="dist/ may now hold part of the new build under the old process: fix it and re-run the deploy to the end."
  deploy_build || { _deploy_say "FAILED — build. $half"; _deploy_way_back; _deploy_end FAILED build 1; return; }
  deploy_build_info || { _deploy_say "FAILED — build-info. $half"; _deploy_way_back; _deploy_end FAILED build-info 1; return; }
  deploy_image_gate || { _deploy_say "FAILED — sandbox image rebuild. $half"; _deploy_way_back; _deploy_end FAILED image 1; return; }
  deploy_task_guard pre-restart || { _deploy_way_back; _deploy_end BLOCKED task-guard-pre-restart 1; return; }

  deploy_capture_baseline
  _deploy_say "Old MainPID=$DEPLOY_OLD_PID. Reloading systemd + restarting..."
  deploy_restart || { _deploy_say "FAILED — systemctl restart. $half"; _deploy_way_back; _deploy_end FAILED restart 1; return; }
  deploy_wait_old_exit || { _deploy_way_back; _deploy_end FAILED old-pid 1; return; }

  deploy_post_restart_check
  case $? in
    0) _deploy_say "OK — commit=${DEPLOY_COMMIT} dirty=${DEPLOY_DIRTY} newPid=${DEPLOY_NEW_PID} (was ${DEPLOY_OLD_PID})."
       _deploy_mark_finished
       _deploy_end OK post-restart 0 ;;
    3) _deploy_say "WARNING — deployed and up, see the warnings above (newPid=${DEPLOY_NEW_PID})."
       _deploy_mark_finished
       _deploy_end WARNING post-restart 0 ;;
    *) _deploy_end FAILED post-restart 1 ;;
  esac
}

# Prints the refusal _deploy_rollback_refusal gives and sets RB_STEP (the
# provenance step); with --force the schema reason only warns. Returns 0 when
# --rollback may go on. Sets DEPLOY_COMMIT to the kept commit once a finished
# kept build exists.
_deploy_rollback_gate() {
  local kept snap
  _deploy_rollback_refusal && { DEPLOY_COMMIT="$RB_KEPT"; return 0; }
  kept="$RB_KEPT"
  case "$RB_REASON" in
    none|unfinished)
      _deploy_say "REFUSED — there is no complete kept build to switch back to (nothing in $_DEPLOY_KEPT_DIR/kept, or it is a build whose deploy did not finish). ${RB_NEXT^}; nothing was moved."
      RB_STEP="rollback-kept"; return 1 ;;
  esac
  DEPLOY_COMMIT="$kept"
  case "$RB_REASON" in
    lockfile-unknown)
      _deploy_say "REFUSED — the package-lock.json the kept build ${kept} was made with is not known. ${RB_NEXT^}; nothing was moved."
      RB_STEP="rollback-lockfile-unknown" ;;
    lockfile)
      _deploy_say "REFUSED — the package-lock.json in the checkout now differs from the one the kept build ${kept} was made with. ${RB_NEXT^}; nothing was moved."
      RB_STEP="rollback-lockfile" ;;
    schema)
      snap=$(_deploy_snapshot_of "$RB_WAS")
      if [[ "${FORCE:-no}" == "yes" ]]; then
        _deploy_say "WARNING — the database schema is $(_deploy_schema_words "$RB_NOW") now and was $(_deploy_schema_words "$RB_WAS") when build ${kept} was kept; --force given, switching without changing the database (snapshot before that change: ${snap:-none found})."
        return 0
      fi
      _deploy_say "REFUSED — the database schema is $(_deploy_schema_words "$RB_NOW") now and was $(_deploy_schema_words "$RB_WAS") when build ${kept} was kept: the database may have changed since, and switching does not undo that."
      _deploy_say "The snapshot the deploy took before that change: ${snap:-none found in ${DEPLOY_BACKUP_DIR}/}. ${RB_NEXT^}; nothing was moved."
      RB_STEP="rollback-schema" ;;
  esac
  return 1
}

# --rollback: switches dist/ and the kept build and restarts. Every refusal
# comes before anything is moved; the restart and its checks are the deploy's
# own. The database is not switched back. The provenance line names the
# commit this attempt puts live.
deploy_rollback() {
  local kept aside="no other build is kept"
  DEPLOY_COMMIT="none"
  _deploy_rollback_gate || { _deploy_end REFUSED "$RB_STEP" 1; return; }
  kept="$RB_KEPT"
  DEPLOY_DIRTY=$(_deploy_build_field "$_DEPLOY_KEPT_DIR/kept" dirty)
  deploy_task_guard rollback || { _deploy_end BLOCKED rollback-task-guard 1; return; }

  deploy_switch_kept || { _deploy_end FAILED rollback-swap 1; return; }
  _deploy_forward
  if [[ "$RB_REASON" != "none" ]]; then aside="build ${RB_KEPT} is kept"; fi
  _deploy_say "Switched: build ${kept} is now in dist/; ${RB_FORWARD}."
  deploy_capture_baseline
  _deploy_say "Old MainPID=$DEPLOY_OLD_PID. Reloading systemd + restarting..."
  deploy_restart || {
    _deploy_forward
    _deploy_say "FAILED — systemctl restart. dist/ already holds build ${kept} under the old process: restart the service; ${RB_FORWARD}."
    _deploy_end FAILED rollback-restart 1; return
  }
  deploy_wait_old_exit || { _deploy_end FAILED rollback-old-pid 1; return; }

  deploy_post_restart_check
  case $? in
    0) _deploy_say "OK — switched back to commit=${kept} newPid=${DEPLOY_NEW_PID} (was ${DEPLOY_OLD_PID}); ${aside}."
       _deploy_end OK rollback 0 ;;
    3) _deploy_say "WARNING — switched back to commit=${kept} and up, see the warnings above (newPid=${DEPLOY_NEW_PID})."
       _deploy_end WARNING rollback 0 ;;
    *) _deploy_end FAILED rollback 1 ;;
  esac
}
