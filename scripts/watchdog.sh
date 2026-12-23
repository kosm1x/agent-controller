#!/bin/bash
# Self-healing watchdog — checks for known failure modes, auto-remediates.
# Runs every 5 minutes via cron. Alerts via Telegram ONLY when it intervenes.
# Cron: */5 * * * * /root/claude/mission-control/scripts/watchdog.sh >> /var/log/watchdog.log 2>&1

# Lock to prevent concurrent instances
exec 200>/var/lock/watchdog.lock
flock -n 200 || exit 0

set -uo pipefail
# NOTE: not using set -e — we want all checks to run even if one fails

# Load Telegram credentials (grep || true prevents set -u abort on missing pattern)
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TELEGRAM_OWNER_CHAT_ID="${TELEGRAM_OWNER_CHAT_ID:-}"
if [ -f /root/claude/mission-control/.env ]; then
  eval "$(grep -E '^TELEGRAM_BOT_TOKEN=|^TELEGRAM_OWNER_CHAT_ID=' /root/claude/mission-control/.env 2>/dev/null || true)"
fi

LOG_PREFIX="[$(date '+%Y-%m-%d %H:%M:%S')]"
ACTIONS=()
# 1 after a send that got no answer at all: the rest of this run's repeatable notices are
# skipped, and the next run tries them again if they are still due; a one-time notice is
# always tried.
NOTICE_UNANSWERED=0

# Returns 1 only when delivery of a notice was not confirmed; without credentials there is
# nothing to deliver. Plain calls ignore the status, so a failed send never stops the run.
alert() {
  local msg="$1"
  ACTIONS+=("$msg")
  echo "$LOG_PREFIX ACTION: $msg"
  if [ -n "${TELEGRAM_BOT_TOKEN}" ] && [ -n "${TELEGRAM_OWNER_CHAT_ID}" ]; then
    if [ "$NOTICE_UNANSWERED" = 1 ] && [ "${2:-}" = again ]; then
      echo "$LOG_PREFIX WARNING: notice not sent — no answer from the notice service earlier in this run"
      return 1
    fi
    local rc
    rc=$(curl -s -o /dev/null -w "%{http_code}" -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --max-time 10 \
      -d chat_id="${TELEGRAM_OWNER_CHAT_ID}" \
      -d parse_mode=HTML \
      -d text="<b>Watchdog</b>: ${msg}" 2>/dev/null)
    [[ "$rc" =~ ^[0-9]{3}$ ]] || rc="000"
    [ "$rc" != "000" ] || NOTICE_UNANSWERED=1
    if [ "$rc" != "200" ]; then
      echo "$LOG_PREFIX WARNING: Telegram alert failed (HTTP $rc)"
      return 1
    fi
  fi
  return 0
}

# Helper: alert at most once per cooldown (default 24h) per state file.
# Every notice starts the cooldown, also without credentials, except one whose delivery was
# not confirmed: the next run tries that one again.
# Optional 3rd arg overrides the cooldown in seconds (e.g. 3600 for hourly).
maybe_alert() {
  local state_file="$1"
  local msg="$2"
  local ttl="${3:-86400}"
  local now last
  now=$(date +%s)
  last=$(cat "$state_file" 2>/dev/null || echo 0)
  if [ $((now - last)) -gt "$ttl" ]; then
    if alert "$msg" again; then
      echo "$now" > "$state_file"
    else
      echo "$LOG_PREFIX notice not delivered — quiet period not started ($(basename "$state_file"))"
    fi
  fi
}

# Helper: scrape a single numeric value from local Prometheus
prom_query() {
  curl -sf --max-time 3 "localhost:9090/api/v1/query?query=$1" 2>/dev/null \
    | jq -r '.data.result[0].value[1] // empty' 2>/dev/null
}

# --- Check 1: Services alive ---
# P2 fix (2026-07-12): NEVER restart on a single probe. On 07-05 and 07-12
# (both at exactly 10:00:01) a transient blip made one probe fail while the
# service was healthy mid-task — the restart killed in-flight work
# (pm_paper_rebalance died mid-run on 07-12). Confirm with a second probe
# 10s later before touching the service.
#
# 4bz (2026-11-08): restarting MC inside the janitor window (10-04, 10-18,
# 11-08) breaks the janitor's exclusive mc.db access.
# kb-janitor.service stops mission-control on purpose for its Sunday 10:00 UTC
# mc.db window (~20-38 s) and starts it again itself via ExecStopPost; MC then
# needs ~11 s to listen. kb_janitor_running prints the janitor state and returns
# 0 while it runs (Type=oneshot: is-active says "activating", exit 3, so
# `is-active --quiet` alone never matches) or ended < 90 s ago (boot grace).
# Anything else (failed, unit missing, systemctl error, unparseable timestamp)
# returns 1 and the normal restart proceeds.
kb_janitor_running() {
  local st inact now
  st=$(systemctl is-active kb-janitor.service 2>/dev/null)
  case "$st" in
    active|activating|deactivating|reloading) echo "$st"; return 0 ;;
  esac
  inact=$(systemctl show kb-janitor.service -p InactiveEnterTimestampMonotonic --value 2>/dev/null)
  now=$(cut -d. -f1 /proc/uptime 2>/dev/null)
  if [[ "$inact" =~ ^[1-9][0-9]*$ && "$now" =~ ^[0-9]+$ ]]; then
    inact=$((inact / 1000000))
    if [ "$now" -ge "$inact" ] && [ $((now - inact)) -lt 90 ]; then
      echo "${st:-unknown} (ended $((now - inact))s ago)"
      return 0
    fi
  fi
  return 1
}

# A fresh hold file means a planned stop, so nobody restarts the service (copied, keep in sync).
# Returns 0 = active, 2 = no longer holds or has a future time, each with a short text; 1 = no hold.
maintenance_hold() {
  local hold=/var/lib/mc-maintenance-hold minutes=30 line="" mtime age
  [[ -f "$hold" && ! -L "$hold" ]] || return 1
  mtime=$(stat -c %Y "$hold" 2>/dev/null)
  [[ "$mtime" =~ ^-?[0-9]+$ ]] || return 1
  age=$(($(date +%s) - mtime))
  if [ "$age" -lt 0 ]; then
    echo "has a time in the future"
    return 2
  fi
  IFS= read -r -n 4 line 2>/dev/null < "$hold"
  if [[ "$line" =~ ^[0-9]{1,3}$ ]] && [ "$line" -ge 1 ] && [ "$line" -le 120 ]; then
    minutes=$((10#$line))
  fi
  if [ "$age" -lt $((minutes * 60)) ]; then
    echo "$(((minutes * 60 - age + 59) / 60)) min left"
    return 0
  fi
  echo "ran out $(((age - minutes * 60) / 60)) min ago"
  return 2
}

# Prints the state and returns 0 only for a unit that is switched off (copied, keep in sync).
# Any other answer, or none, returns 1: a doubtful state must not block a restart.
unit_switched_off() {
  local state
  state=$(systemctl is-enabled mission-control 2>/dev/null)
  case "$state" in
    disabled|masked|masked-runtime) echo "$state"; return 0 ;;
  esac
  return 1
}

for svc in mission-control; do
  # A masked/disabled unit is intentionally down — don't fight the operator.
  if ! systemctl is-enabled --quiet "$svc" 2>/dev/null; then
    continue
  fi
  if ! systemctl is-active --quiet "$svc"; then
    echo "$LOG_PREFIX probe 1: $svc not active — re-probing in 10s before restart"
    sleep 10
    if systemctl is-active --quiet "$svc"; then
      echo "$LOG_PREFIX probe 2: $svc active — transient blip, NO restart"
      continue
    fi
    HOLD=$(maintenance_hold)
    case $? in
      0)
        echo "$LOG_PREFIX maintenance hold ($HOLD) — NO restart of $svc"
        continue
        ;;
      2) echo "$LOG_PREFIX maintenance hold $HOLD — ignoring it" ;;
    esac
    if JANITOR_STATE=$(kb_janitor_running); then
      echo "$LOG_PREFIX kb-janitor $JANITOR_STATE — maintenance window, NO restart of $svc"
      continue
    fi
    systemctl restart "$svc"
    sleep 5
    if systemctl is-active --quiet "$svc"; then
      alert "$svc was down (2 probes, 10s apart), restarted successfully"
    else
      alert "$svc is DOWN and restart FAILED — manual intervention needed"
    fi
  fi
done

# --- Check 2: MC health endpoint ---
# Same double-probe rule; --max-time so a blocked event loop can't wedge
# curl (the 07-05 HTTP 000 signature).
# Prints one code: curl writes 000 itself when nothing answers, so a fallback
# on its exit status would print a second one. A 200 from a request that fails reads 000.
mc_probe() {
  local code
  code=$(curl -sf --max-time 10 -o /dev/null -w "%{http_code}" \
    http://localhost:8080/health 2>/dev/null) || [ "$code" != "200" ] || code="000"
  [[ "$code" =~ ^[0-9]{3}$ ]] || code="000"
  echo "$code"
}
MC_HEALTH=$(mc_probe)
if [ "$MC_HEALTH" != "200" ]; then
  echo "$LOG_PREFIX probe 1: MC health HTTP $MC_HEALTH — re-probing in 10s before restart"
  sleep 10
  MC_HEALTH_RETRY=$(mc_probe)
  HOLD="" HOLD_RC=1
  if [ "$MC_HEALTH_RETRY" != "200" ]; then
    HOLD=$(maintenance_hold)
    HOLD_RC=$?
    [ "$HOLD_RC" != 2 ] || echo "$LOG_PREFIX maintenance hold $HOLD — ignoring it"
  fi
  if [ "$MC_HEALTH_RETRY" = "200" ]; then
    echo "$LOG_PREFIX probe 2: MC health 200 — transient blip, NO restart"
    rm -f /var/lib/mc-watchdog-unit-off-alert
  elif [ "$HOLD_RC" = 0 ]; then
    echo "$LOG_PREFIX maintenance hold ($HOLD) — NO restart (MC health HTTP $MC_HEALTH_RETRY)"
  elif JANITOR_STATE=$(kb_janitor_running); then
    echo "$LOG_PREFIX kb-janitor $JANITOR_STATE — maintenance window, NO restart (MC health HTTP $MC_HEALTH_RETRY)"
  elif UNIT_STATE=$(unit_switched_off); then
    echo "$LOG_PREFIX unit is $UNIT_STATE — NO restart (MC health HTTP $MC_HEALTH_RETRY)"
    maybe_alert /var/lib/mc-watchdog-unit-off-alert \
      "MC health failed twice (HTTP $MC_HEALTH then $MC_HEALTH_RETRY) and the unit is $UNIT_STATE — NOT restarting it"
  else
    systemctl restart mission-control
    # A slow start can outlast one probe, so up to six, until the first 200.
    for _ in 1 2 3 4 5 6; do
      sleep 5
      MC_HEALTH2=$(mc_probe)
      [ "$MC_HEALTH2" = "200" ] && break
    done
    alert "MC health failed twice (HTTP $MC_HEALTH then $MC_HEALTH_RETRY, 10s apart), restarted. Now: HTTP $MC_HEALTH2"
  fi
else
  # The service answers, so the next switch-off gets a notice of its own.
  rm -f /var/lib/mc-watchdog-unit-off-alert
fi

# --- Checks 3 & 4 (Hindsight health/CPU) REMOVED 2026-06-15 ---
# crm-hindsight container was torn down in the CRM clean-start (Azteca-Aura).
# These blocks curled localhost:8888 and restarted crm-hindsight — they would
# fire/alert forever against a container that no longer exists.

# --- Check 5: Disk usage ---
# Real reclaim levers only. scripts/retention.sh was DELETED in Session 104; DB
# retention is now a node cron (src/db/retention.ts), NOT a shell script, so we do
# not try to invoke it here. Levers: vacuum systemd journals and reclaim docker
# layer/build cache.
#
# NO pg_dump prune here (removed 2026-07-30). It was `-mtime +7` against
# /opt/supabase/backups, but /opt/supabase/backup.sh already prunes that same
# directory at `-mtime +3` every night — so nothing older than ~4 days ever
# survives to be matched and this line reclaimed exactly 0 bytes while the alert
# below claimed credit for it. Do NOT "fix" it by tightening the window: the
# desktop rsync is a MIRROR (no --backup-dir), so any dump deleted here is also
# deleted from the offsite copy on the next 09:00 UTC pull — i.e. it would burn
# the recovery window during the incident that most needs it. Disk retention
# policy belongs in backup.sh, not in the emergency path.
DISK_PCT=$(df / | tail -1 | awk '{print $5}' | tr -d '%')
if [ "$DISK_PCT" -gt 90 ]; then
  journalctl --vacuum-size=200M > /dev/null 2>&1 || true
  docker system prune -f > /dev/null 2>&1 || true
  docker buildx prune -f > /dev/null 2>&1 || true
  NEW_DISK=$(df / | tail -1 | awk '{print $5}' | tr -d '%')
  alert "Disk at ${DISK_PCT}%, ran cleanup (journal vacuum→200M, docker system+buildx prune). Now ${NEW_DISK}%"
fi

# --- Check 6 (CRM container prerequisites) REMOVED 2026-06-15 ---
# CRM was undeployed in the Azteca-Aura clean-start. This block used to recreate
# the crm-net network and REBUILD the agent images (crm/container/build.sh),
# which actively fought the teardown — recreating crm-net and re-tagging
# agentic-crm-agent/nanoclaw-agent every 5 min. Intentionally gone.

# --- Check 7: MC DB size (alert-only, VACUUM reminder) ---
# Retention is AUTOMATED since 2026-07-05 (src/db/retention.ts, 90d tasks/runs).
# Measured 2026-10-29: 525 MB file, freelist 1.7 % — it is live data
# (tasks.description 130 MB, conversation_embeddings 97 MB), not dead pages.
# Two alerts: A = freelist >= 20 % (VACUUM INTO would help), B = size >= 1 GB
# (live growth; VACUUM would not). NEVER auto-VACUUM here: it rewrites the
# irreplaceable DB and needs ~2x disk.
MC_DB=/root/claude/mission-control/data/mc.db
if JANITOR_STATE=$(kb_janitor_running); then
  echo "$LOG_PREFIX kb-janitor $JANITOR_STATE — skipping mc.db size check (janitor holds mc.db)"
elif [ -f "$MC_DB" ]; then
  MC_DB_MB=$(du -m "$MC_DB" | cut -f1)
  PCT=$(sqlite3 -readonly "$MC_DB" "SELECT freelist_count*100/page_count FROM pragma_freelist_count, pragma_page_count;" 2>/dev/null || true)
  [[ "$PCT" =~ ^[0-9]+$ ]] || { PCT=""; echo "$LOG_PREFIX WARNING: mc.db freelist probe failed"; }
  if [ -n "$PCT" ] && [ "$PCT" -ge 20 ] && [ "$MC_DB_MB" -ge 200 ]; then
    VAC_COPY="/root/claude-backups/mc-vacuumed-$(date +%F).db"
    maybe_alert /var/lib/mc-watchdog-db-freelist-alert \
      "mc.db at ${MC_DB_MB} MB with ${PCT}% of pages on the freelist — reclaim with: sqlite3 ${MC_DB} \"VACUUM INTO '${VAC_COPY}'\" then sqlite3 ${VAC_COPY} \"INSERT INTO jarvis_files_fts(jarvis_files_fts) VALUES('rebuild'); PRAGMA integrity_check;\" (VACUUM can renumber jarvis_files rowids), swap it in with mission-control stopped and no mc.db-wal/-shm left beside it. Never auto-VACUUM."
  fi
  if [ "$MC_DB_MB" -ge 1000 ]; then
    maybe_alert /var/lib/mc-watchdog-db-alert \
      "mc.db at ${MC_DB_MB} MB of live data (freelist ${PCT:-?}%). Retention is working; the growth is per-turn prompt size (tasks.description) and conversation_embeddings (tier-2 vectors never pruned) — review those, VACUUM will not help."
  fi
fi

# --- Check 8: Supabase pg_dump freshness ---
# Desktop rsync backup skips Docker volumes — we rely on /opt/supabase/backups/*.sql.gz
# dumps created by the 4 AM UTC cron. If that cron fails silently, the only backup path
# dies. Alert when latest dump is stale (>36h) or suspiciously small (<1 MB).
#
# In-flight handling: backup.sh's `>` redirect creates a 0-byte file at cron-fire instant.
# The */5 watchdog cron races the `0 4` backup cron in the same second, so a naive size
# check tripped daily at 04:00:01. Skip the size check while the latest file is younger
# than 15 min (longest historical pg_dump wall time is ~7 min). A truly-silent cron
# failure still surfaces via the >36h freshness branch on the next day.
SB_DIR=/opt/supabase/backups
if [ -d "$SB_DIR" ]; then
  SB_LATEST=$(find "$SB_DIR" -maxdepth 1 -name '*.sql.gz' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -1 | cut -d' ' -f2-)
  if [ -z "$SB_LATEST" ]; then
    maybe_alert /var/lib/mc-watchdog-sb-alert \
      "Supabase backups dir empty — pg_dump has never run or all dumps were removed"
  else
    SB_AGE_S=$(( $(date +%s) - $(stat -c %Y "$SB_LATEST") ))
    SB_AGE_H=$(( SB_AGE_S / 3600 ))
    SB_SIZE=$(stat -c %s "$SB_LATEST")
    SB_NAME=$(basename "$SB_LATEST")
    if [ "$SB_AGE_H" -gt 36 ]; then
      maybe_alert /var/lib/mc-watchdog-sb-alert \
        "Supabase latest pg_dump is ${SB_AGE_H}h old (${SB_NAME}, threshold 36h) — 4 AM UTC backup cron may have failed"
    elif [ "$SB_AGE_S" -ge 0 ] && [ "$SB_AGE_S" -lt 900 ]; then
      : # backup likely still writing (file <15min old); next tick re-checks.
      # The `-ge 0` guard prevents a future-dated mtime (clock skew, manual touch)
      # from muting every Check 8 alert forever.
    elif [ "$SB_SIZE" -lt 1048576 ]; then
      maybe_alert /var/lib/mc-watchdog-sb-alert \
        "Supabase latest pg_dump suspiciously small: ${SB_NAME} is ${SB_SIZE} bytes (expected >=1 MB)"
    fi
  fi
else
  alert "/opt/supabase/backups directory missing — Supabase backup path broken"
fi

# --- Check 8b: MC state bundle freshness ---
# scripts/backup-state-bundle.sh writes mission-control-YYYYMMDD.tar.gz into the
# same /opt/supabase/backups dir at 02:30 UTC daily (the offsite rsync then carries
# it). That bundle is the only offsite copy of irreplaceable Jarvis state (hot mc.db
# snapshot + stateful subdirs + retention archives). Alert if the newest is stale
# (>30h ⇒ missed a daily run), smaller than three quarters of the one before, or
# below a fixed floor (<50 MB); both sizes point to a truncated/failed snapshot.
# A young file is judged too: the script packs under a temporary name ending in
# .part and renames it when it is complete, so a file with the final name is whole.
if [ -d "$SB_DIR" ]; then
  MB_NEWEST_TWO=$(find "$SB_DIR" -maxdepth 1 -name 'mission-control-*.tar.gz' -printf '%T@ %p\n' 2>/dev/null | sort -rn | head -2 | cut -d' ' -f2-)
  MB_LATEST=$(sed -n 1p <<< "$MB_NEWEST_TWO")
  MB_PREV=$(sed -n 2p <<< "$MB_NEWEST_TWO")
  if [ -z "$MB_LATEST" ]; then
    maybe_alert /var/lib/mc-watchdog-bundle-alert \
      "MC state bundle missing — no mission-control-*.tar.gz in $SB_DIR. backup-state-bundle.sh (02:30 UTC cron) has never run or all bundles were removed"
  else
    MB_AGE_S=$(( $(date +%s) - $(stat -c %Y "$MB_LATEST") ))
    MB_AGE_H=$(( MB_AGE_S / 3600 ))
    MB_SIZE=$(stat -c %s "$MB_LATEST")
    MB_NAME=$(basename "$MB_LATEST")
    # Without a copy before, or with an empty one, this is 0 and nothing counts as shrunk.
    MB_PREV_SIZE=$(stat -c %s "$MB_PREV" 2>/dev/null || echo 0)
    if [ "$MB_AGE_H" -gt 30 ]; then
      maybe_alert /var/lib/mc-watchdog-bundle-alert \
        "MC state bundle is ${MB_AGE_H}h old (${MB_NAME}, threshold 30h) — 02:30 UTC backup-state-bundle cron may have failed"
    elif [ $((MB_SIZE * 4)) -lt $((MB_PREV_SIZE * 3)) ]; then
      maybe_alert /var/lib/mc-watchdog-bundle-shrank-alert \
        "MC state bundle shrank: ${MB_NAME} is ${MB_SIZE} bytes, the one before ($(basename "$MB_PREV")) is ${MB_PREV_SIZE} bytes — snapshot may be truncated"
    elif [ "$MB_SIZE" -lt 52428800 ]; then
      maybe_alert /var/lib/mc-watchdog-bundle-alert \
        "MC state bundle suspiciously small: ${MB_NAME} is ${MB_SIZE} bytes (expected >=50 MB) — snapshot may be truncated"
    fi
  fi
fi

# --- Check 8c: mc-prometheus container liveness ---
# Every Prometheus-scraped check below (9a cost, 9b heap, 9c latency) silently
# no-ops when localhost:9090 is unreachable, so a dead mc-prometheus blinds the
# watchdog with no alert. Surface it explicitly. Alert-only (no auto-restart) —
# `docker restart mc-prometheus` is the operator lever.
PROM_RUNNING=$(docker inspect -f '{{.State.Running}}' mc-prometheus 2>/dev/null || echo "missing")
if [ "$PROM_RUNNING" != "true" ]; then
  maybe_alert /var/lib/mc-watchdog-prometheus-alert \
    "mc-prometheus container is not running (state: ${PROM_RUNNING}) — all Prometheus-based watchdog checks (cost/heap/latency) are blind. Restart: docker restart mc-prometheus"
fi

# --- Check 9: MC observability thresholds (Prometheus-scraped) ---
# Replaces Grafana alerting (stopped) for signals not already covered by earlier checks:
# cost anomaly, provider latency breach, heap pressure. 24h cooldown per sub-alert.
HOURLY_SPEND=$(prom_query "mc_budget_hourly_spend_usd")
HOURLY_LIMIT=$(prom_query "mc_budget_hourly_limit_usd")
HEAP_USED=$(prom_query "mc_nodejs_heap_size_used_bytes")
P95=$(prom_query "max(mc_provider_latency_p95_ms)")

# 9a. Hourly spend near/at the hourly cap (>=95%). The hourly limit hard-binds
# (~$2), so brushing 80% is routine operation, not an anomaly — only a nearly
# exhausted hourly budget signals a genuine retry-storm / runaway. Mute is 1h (not
# the 24h default) so a real second-hour spike re-surfaces instead of being folded
# into one daily ping; it still won't cry wolf every 5-minute tick.
if [ -n "$HOURLY_SPEND" ] && [ -n "$HOURLY_LIMIT" ]; then
  if awk -v s="$HOURLY_SPEND" -v l="$HOURLY_LIMIT" 'BEGIN{exit !(l>0 && s/l >= 0.95)}'; then
    maybe_alert /var/lib/mc-watchdog-hourly-alert \
      "MC hourly spend \$${HOURLY_SPEND} of \$${HOURLY_LIMIT} limit (>=95%, hourly budget nearly exhausted) — cost anomaly / possible retry-storm" \
      3600
  fi
fi

# 9b. Heap used > 500 MB (absolute, not ratio — Node total grows dynamically)
if [ -n "$HEAP_USED" ]; then
  HEAP_MB=$(awk -v b="$HEAP_USED" 'BEGIN{print int(b/1048576)}')
  if [ "$HEAP_MB" -gt 500 ]; then
    maybe_alert /var/lib/mc-watchdog-heap-alert \
      "MC Node.js heap at ${HEAP_MB} MB (threshold 500 MB) — possible leak, investigate"
  fi
fi

# 9c. Provider p95 latency > 30s
if [ -n "$P95" ]; then
  P95_INT=$(awk -v p="$P95" 'BEGIN{print int(p)}')
  if [ "$P95_INT" -gt 30000 ]; then
    maybe_alert /var/lib/mc-watchdog-latency-alert \
      "MC provider p95 latency ${P95_INT}ms (threshold 30000ms) — inference degraded"
  fi
fi

# 9d. Ritual-loop wedge, detected OUT-OF-BAND (2026-07-10, hardening-sweep
# residual). The in-process poller heartbeat stamps
# mc_ritual_last_success_timestamp every 2 min, and MCRitualLoopStale +
# schedule.run_failed→Telegram cover in-process failures — but their DELIVERY
# rides the same process that could be wedged. min staleness across rituals =
# time() - max(timestamp): if even the freshest ritual heartbeat is >30 min
# old, the scheduler loop (or its event loop) is stuck, and only this external
# path can say so. Metric absent → skip (Checks 1/8c cover a dead service or
# dead Prometheus).
RITUAL_FRESHEST_AGE=$(prom_query "time()%20-%20max(mc_ritual_last_success_timestamp)")
if [ -n "$RITUAL_FRESHEST_AGE" ]; then
  RITUAL_AGE_INT=$(awk -v a="$RITUAL_FRESHEST_AGE" 'BEGIN{print int(a)}')
  if [ "$RITUAL_AGE_INT" -gt 1800 ]; then
    maybe_alert /var/lib/mc-watchdog-ritual-wedge-alert \
      "MC ritual loop wedged: freshest ritual success is ${RITUAL_AGE_INT}s old (threshold 1800s; the */2min poller heartbeat should stamp continuously) — scheduler/event-loop stuck, restart mission-control"
  fi
fi

# --- Check 10: Disk soft-cap (alert-only forecasting) ---
# Budget: 200 GB hard / 150 GB soft. Fires before Check 5 (90% / 174 GB) so the
# operator gets a months-out heads-up to trim, not a panic alarm.
DISK_USED_GB=$(df -BG / | tail -1 | awk '{print $3}' | tr -d 'G')
if [ "$DISK_USED_GB" -ge 150 ]; then
  TOP=$(du -sh /var/lib/docker /opt/supabase/backups /root/claude/mission-control/data 2>/dev/null | awk '{printf "%s=%s ", $2, $1}')
  maybe_alert /var/lib/mc-watchdog-disk-soft-alert \
    "Disk at ${DISK_USED_GB} GB (soft cap 150 / hard 200). Trim time. Top: ${TOP}"
fi

# --- Check 11: Offsite pull staleness (alert-only) ---
# Every check above verifies backups are PRODUCED. None verify they LEAVE the box.
# The offsite copy is PULLED by the Windows/WSL desktop (~09:00 UTC), and its own
# healthcheck (check-vps-backup.sh) runs on that same PC under the same WSL cron
# that performs the pull — so when WSL is down, the backup and its monitor fail
# together and neither can report it. 2026-08-07..08-12: six consecutive nights
# missed in total silence. Every VPS-side check stayed green (producers were fine),
# while the Aug 07 pg_dump aged out of the +3 retention and was destroyed before it
# had ever shipped. The VPS is the only vantage point that stays up — detection
# has to live here.
#
# Alert-only by design: nothing on this host can fix a PC that is switched off.
#
# Signal is a BURST of desktop-key auths, not merely the newest one: a full rsync
# run opens ~21 connections, while an interactive ssh/scp or an inventory-script
# run opens 1-3. Counting (threshold 10) means operator logins can't reset the
# clock and mask a cron that has stopped firing. Source is auth.log rather than
# the journal — it retains ~4 weeks across rotation vs ~6 days. The fingerprint is
# derived from authorized_keys instead of hardcoded, so rotating the key does not
# silently blind this check.
PULL_STATE=/var/lib/mc-watchdog-pull-alert
DESKTOP_FP=$(ssh-keygen -lf /root/.ssh/authorized_keys 2>/dev/null \
  | awk '/windows-desktop-backup/ {print $2; exit}')
if [ -z "$DESKTOP_FP" ]; then
  maybe_alert "$PULL_STATE" \
    "Offsite backup key 'windows-desktop-backup' is NOT in /root/.ssh/authorized_keys — the nightly pull cannot authenticate. Nothing is leaving this box."
else
  PULL_NEWEST=$(grep -hF "$DESKTOP_FP" /var/log/auth.log.1 /var/log/auth.log 2>/dev/null \
    | grep -F 'Accepted publickey' | tail -1 | cut -d' ' -f1)
  # Fail SAFE on an unparseable timestamp: a future rsyslog format change would
  # otherwise make the window comparison below match nothing and cry wolf daily.
  if [ -n "$PULL_NEWEST" ] && ! date -d "$PULL_NEWEST" +%s >/dev/null 2>&1; then
    echo "$LOG_PREFIX WARNING: Check 11 skipped — auth.log timestamp '$PULL_NEWEST' did not parse"
  else
    # auth.log stamps are ISO8601 at +00:00, so a lexical compare against a UTC
    # cutoff is a correct time comparison and needs no per-line date parsing.
    PULL_CUTOFF=$(date -u -d '36 hours ago' +%Y-%m-%dT%H:%M:%S)
    PULL_COUNT=$(grep -hF "$DESKTOP_FP" /var/log/auth.log.1 /var/log/auth.log 2>/dev/null \
      | grep -F 'Accepted publickey' \
      | awk -v c="$PULL_CUTOFF" '$1 >= c' | wc -l)
    if [ "$PULL_COUNT" -lt 10 ]; then
      maybe_alert "$PULL_STATE" \
        "Offsite pull has NOT run in 36h (${PULL_COUNT} desktop auths in window, a full pull is ~21; last seen ${PULL_NEWEST:-never}). VPS backups are being produced normally — they are just not shipping. Check WSL cron on the PC; dumps age out of retention in ~4 days and are then gone."
    fi
  fi
fi

# --- Check 12: Daily routines that did not run (alert-only) ---
# Compares "should have run" with "did run" from outside the service, over the last 26 hours.
# Nothing is started late. Each routine has its own state file, so its own quiet period. A
# failed query is told apart from an empty answer by the exit status, and is only logged.
if JANITOR_STATE=$(kb_janitor_running); then
  echo "$LOG_PREFIX kb-janitor $JANITOR_STATE — skipping daily-routine check (janitor holds mc.db)"
elif [ -f "$MC_DB" ]; then
  # 12a. Active stored schedules, older than the window, without a run in it. One line per
  # schedule: short id, cron and name, with a | between them. The name is last and may hold a |.
  if ROUTINES=$(sqlite3 -readonly "$MC_DB" "
    SELECT substr(s.schedule_id, 1, 8) || '|'
           || replace(replace(s.cron_expr, char(10), ' '), '|', ' ') || '|' || replace(s.name, char(10), '')
    FROM scheduled_tasks s
    WHERE s.active = 1
      AND s.created_at < datetime('now', '-26 hours')
      AND NOT EXISTS (SELECT 1 FROM schedule_runs r WHERE r.schedule_id = s.schedule_id
        AND r.spawned_at >= datetime('now', '-26 hours'));" 2>/dev/null); then
    while IFS='|' read -r ROUTINE_ID ROUTINE_CRON ROUTINE_NAME; do
      # Day of month, month and day of week all open: the schedule fires every day.
      read -ra CRON_FIELDS <<< "$ROUTINE_CRON"
      [ "${CRON_FIELDS[*]: -3}" = "* * *" ] || continue
      # Id, cron and name are free text in the store; only plain characters of them are used.
      ROUTINE_ID=${ROUTINE_ID//[^A-Za-z0-9-]/}
      ROUTINE_CRON=$(printf '%s' "${CRON_FIELDS[*]}" | tr -cd 'A-Za-z0-9*/, -')
      ROUTINE_NAME=$(printf '%s' "$ROUTINE_NAME" | tr -cd 'A-Za-z0-9 ._-' | cut -c1-40)
      maybe_alert "/var/lib/mc-watchdog-routine-${ROUTINE_ID}-alert" \
        "Daily routine did not run: \"${ROUTINE_NAME:-unnamed}\" (${ROUTINE_ID}, cron ${ROUTINE_CRON}) has no run in the last 26 hours — nothing was started late; a routine switched on again within the last day shows up here once"
    done <<< "$ROUTINES"
  else
    echo "$LOG_PREFIX daily-routine check skipped (schedules): store not readable"
  fi

  # 12b. The nightly close, unless it is paused. The first answer is "<seen>|<controls table
  # exists>"; without that table nothing is paused.
  NIGHTLY_PAUSED=0
  if NIGHTLY=$(sqlite3 -readonly "$MC_DB" "
    SELECT EXISTS (SELECT 1 FROM ritual_deliveries
             WHERE ritual_id = 'nightly-close'
               AND created_at >= datetime('now', '-26 hours')),
           EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ritual_controls');" 2>/dev/null) \
    && { [ "$NIGHTLY" != "0|1" ] || NIGHTLY_PAUSED=$(sqlite3 -readonly "$MC_DB" "
    SELECT EXISTS (SELECT 1 FROM ritual_controls
             WHERE ritual_id = 'nightly-close'
               AND paused = 1);" 2>/dev/null); }; then
    if [ "${NIGHTLY%|*}" = 0 ] && [ "$NIGHTLY_PAUSED" = 0 ]; then
      maybe_alert /var/lib/mc-watchdog-routine-nightly-close-alert \
        "Daily routine did not run: the nightly close has no finished run in the last 26 hours — nothing was started late"
    fi
  else
    echo "$LOG_PREFIX daily-routine check skipped (nightly close): store not readable"
  fi
fi

# --- Summary ---
if [ ${#ACTIONS[@]} -eq 0 ]; then
  echo "$LOG_PREFIX OK: all checks passed"
fi
