#!/bin/bash
# Health check → Telegram alert + auto-restart after two failed checks, 10 s apart
# Cron: */5 * * * * . /root/claude/mission-control/.env && /root/claude/mission-control/scripts/healthcheck.sh >> /var/log/mc-healthcheck.log 2>&1
#
# Requires: TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID from .env

HC_URL="http://localhost:8080/health"
MC_STORE_FILE="${MC_STORE_FILE:-/root/claude/mission-control/data/mc.db}"

# Self-source Telegram vars from .env (cron's `. .env` sources without exporting,
# so vars don't reach this subprocess). Mirrors the defensive pattern in watchdog.sh.
eval "$(grep -E '^TELEGRAM_BOT_TOKEN=|^TELEGRAM_OWNER_CHAT_ID=' /root/claude/mission-control/.env 2>/dev/null || true)"

BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
CHAT_ID="${TELEGRAM_OWNER_CHAT_ID:-}"

if [ -z "$BOT_TOKEN" ] || [ -z "$CHAT_ID" ]; then
  echo "[$(date)] healthcheck: TELEGRAM_BOT_TOKEN or TELEGRAM_OWNER_CHAT_ID not set"
  exit 1
fi

send_telegram() {
  curl -s -X POST "https://api.telegram.org/bot$BOT_TOKEN/sendMessage" \
    --fail --max-time 10 \
    -d chat_id="$CHAT_ID" -d text="$1" > /dev/null 2>&1
  local rc=$?
  [ "$rc" != 0 ] || return 0
  echo "[$(date)] healthcheck: notice NOT delivered (exit $rc)"
  # 22 is an answer that refuses the notice; it does not become the script's exit status.
  [ "$rc" = 22 ] || return "$rc"
}

# 4bz (2026-11-08): same guard as watchdog.sh (copied, keep in sync).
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

# Prints one code: curl prints nothing when it is missing or fails early, and
# that reads 000. A 200 counts even when the request then fails.
mc_probe() {
  local code
  code=$(curl -s -o /dev/null -w "%{http_code}" -m 10 "$HC_URL" 2>/dev/null)
  [[ "$code" =~ ^[0-9]{3}$ ]] || code="000"
  echo "$code"
}

# 2026-12-21: restart only after two failed checks, 10 s apart (same rule as
# watchdog.sh Check 2): a short stall alone can fail one check. From here on
# RESP holds the second check's answer.
RESP=$(mc_probe)

if [ "$RESP" = "200" ]; then
  # 2026-12-21: read the store file (+ -wal) to nowhere so it stays in the page
  # cache and the service's synchronous reads do not wait on the disk; well under
  # a second of CPU when already in memory; idle disk class so a cold read gives
  # way to the service. Keep it in this separate process: a second descriptor
  # closed inside the service would drop the store library's locks.
  timeout 60 ionice -t -c 3 nice -n 19 cat "$MC_STORE_FILE" "$MC_STORE_FILE-wal" > /dev/null 2>&1
  exit 0
fi

echo "[$(date)] healthcheck: check 1 HTTP $RESP — checking again in 10s before restart"
sleep 10
RESP=$(mc_probe)
if [ "$RESP" = "200" ]; then
  echo "[$(date)] healthcheck: check 2 HTTP 200 — transient blip, NO restart"
  exit 0
fi

HOLD=$(maintenance_hold)
case $? in
  0)
    echo "[$(date)] healthcheck: maintenance hold ($HOLD) — NO restart (HTTP $RESP)"
    exit 0
    ;;
  2) echo "[$(date)] healthcheck: maintenance hold $HOLD — ignoring it" ;;
esac

if JANITOR_STATE=$(kb_janitor_running); then
  echo "[$(date)] healthcheck: kb-janitor $JANITOR_STATE — maintenance window, deferring (HTTP $RESP)"
  exit 0
fi

# No notice here: the watchdog sends the one about a unit that is off.
if UNIT_STATE=$(unit_switched_off); then
  echo "[$(date)] healthcheck: unit is $UNIT_STATE — NO restart (HTTP $RESP)"
  exit 0
fi

echo "[$(date)] healthcheck: FAILED (HTTP $RESP)"
send_telegram "⚠️ Jarvis no responde bien (código $RESP). Si sigue así se va a intentar un reinicio automático, por ahora no tienes que hacer nada."

# Restart-only recovery. Deploys belong to ./scripts/deploy.sh — the worktree is
# SHARED with the operator + Jarvis and routinely holds uncommitted mid-session
# edits, so building here would silently deploy half-finished source with no
# typecheck/test gate. Just restart the compiled service; if dist/ is stale that
# is a deploy problem, not a healthcheck problem.
#
# Non-blocking lock on watchdog.sh's lock file: watchdog holds it for its whole
# run and its Checks 1/2 also restart mission-control, so grabbing it here means a
# healthcheck restart can't race a concurrent watchdog restart of the same service.
# If we can't get it, watchdog is already handling recovery — defer quietly (no
# false "still down" alarm).
(
  flock -n 9 || { echo "[$(date)] healthcheck: watchdog restart in progress, deferring"; exit 0; }
  systemctl restart mission-control 2>/dev/null

  # Verify recovery: a slow start can outlast one probe, so up to six, until the first 200.
  for _ in 1 2 3 4 5 6; do
    sleep 5
    RESP2=$(mc_probe)
    [ "$RESP2" = "200" ] && break
  done
  if [ "$RESP2" = "200" ]; then
    echo "[$(date)] healthcheck: recovered after restart"
    send_telegram "✅ Mandé reiniciar Jarvis y ya responde, no tienes que hacer nada."
  else
    echo "[$(date)] healthcheck: STILL DOWN (HTTP $RESP2)"
    send_telegram "🔴 Jarvis sigue sin responder bien después de mandarlo reiniciar (código $RESP2). Alguien tiene que revisarlo en el servidor ahora."
  fi
) 9>/var/lock/watchdog.lock
