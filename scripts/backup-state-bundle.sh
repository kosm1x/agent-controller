#!/bin/bash
# Mission-control state bundle — creates a hot-safe daily snapshot of all
# irreplaceable mission-control state (+ a sibling repository's lead DB, which has no other
# daily offsite copy) and parks it in /opt/supabase/backups/ so the PC's nightly
# rsync (which already pulls that path) carries it offsite.
#
# Cron: 30 2 * * * /root/claude/mission-control/scripts/backup-state-bundle.sh \
#         >> /var/log/mc-state-bundle.log 2>&1
#
# Pull window: ~09:09 UTC daily, so 02:30 UTC gives a 6.5h buffer.

set -euo pipefail
# New files and folders are readable by their owner only (cp -a copies keep their source's mode).
umask 077

MC_DIR="/root/claude/mission-control"
DEST_DIR="/opt/supabase/backups"
DATE="$(date -u +%Y%m%d)"
STAGE_DIR="$(mktemp -d -t mc-bundle-XXXXXX)"
ARCHIVE="${DEST_DIR}/mission-control-${DATE}.tar.gz"
RETAIN_DAYS=7

trap 'rm -rf "$STAGE_DIR"' EXIT

# Telegram alert (best-effort) for verification failures. Same self-sourcing
# pattern as healthcheck.sh/watchdog.sh — cron's `. .env` doesn't export into here.
eval "$(grep -E '^TELEGRAM_BOT_TOKEN=|^TELEGRAM_OWNER_CHAT_ID=' "${MC_DIR}/.env" 2>/dev/null || true)"
alert() {
  local msg="$1"
  echo "!! $msg"
  if [ -n "${TELEGRAM_BOT_TOKEN:-}" ] && [ -n "${TELEGRAM_OWNER_CHAT_ID:-}" ]; then
    curl -s -o /dev/null -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage" \
      --max-time 10 \
      -d chat_id="${TELEGRAM_OWNER_CHAT_ID}" \
      -d text="🔴 mc state bundle: ${msg}" 2>/dev/null || true
  fi
}

echo "=== $(date -u +%FT%TZ) starting mc state bundle ==="

# Hot-safe SQLite snapshot — uses .backup API, captures WAL atomically.
sqlite3 "${MC_DIR}/data/mc.db" ".backup '${STAGE_DIR}/mc.db'"
echo "  + mc.db snapshot $(du -sh "${STAGE_DIR}/mc.db" | cut -f1)"

# Verify the snapshot is not silently corrupt BEFORE building the archive — a bad
# snapshot of the irreplaceable mc.db must fail loudly, not be discovered at restore.
if ! sqlite3 "${STAGE_DIR}/mc.db" "PRAGMA integrity_check;" | grep -qx ok; then
  alert "mc.db snapshot FAILED PRAGMA integrity_check — snapshot corrupt, aborting bundle"
  exit 1
fi
echo "  + mc.db integrity_check ok"

# Lead DB of a sibling repository (path in the variable below) — co-located here for a DAILY
# offsite copy. It holds real form leads and is NOT in the desktop daily pull —
# that repository is a top-level repo, not under the pulled /root/claude/projects
# — so without this it lives only in the weekly Hostinger image. SECONDARY +
# NON-FATAL: the bundle's primary job is mc.db; a lead-DB snapshot/integrity
# failure alerts but must NOT abort the mc.db bundle.
VLCRM_DB="/root/claude/vlcrm/data/vlcrm.db"
if [ -f "$VLCRM_DB" ]; then
  if sqlite3 "$VLCRM_DB" ".backup '${STAGE_DIR}/vlcrm.db'" 2>/dev/null \
     && sqlite3 "${STAGE_DIR}/vlcrm.db" "PRAGMA integrity_check;" | grep -qx ok; then
    echo "  + vlcrm.db snapshot $(du -sh "${STAGE_DIR}/vlcrm.db" | cut -f1)"
  else
    alert "vlcrm.db snapshot/integrity FAILED — leads NOT in this bundle (mc.db bundle continues)"
    rm -f "${STAGE_DIR}/vlcrm.db"
  fi
fi

# Stateful subdirs — anything in data/ that isn't the live DB or rotating backups.
# `archive` = retention archives (deleted task/run history from src/db/retention.ts);
# it is the ONLY copy of that data and otherwise single-disk, so it must go offsite.
# `evolution-log-snapshots` = the weekly dated copies of the evolution log.
for sub in whatsapp-session jarvis graphify reflections archive evolution-log-snapshots; do
    src="${MC_DIR}/data/${sub}"
    if [ -d "$src" ]; then
        cp -a "$src" "${STAGE_DIR}/"
        echo "  + ${sub} $(du -sh "${STAGE_DIR}/${sub}" | cut -f1)"
    fi
done

# Critical config — bundled defense-in-depth (the .env is also pulled directly,
# but co-locating ensures the snapshot is self-contained for restore).
for f in mcp-servers.json .env; do
    if [ -f "${MC_DIR}/${f}" ]; then
        cp -a "${MC_DIR}/${f}" "${STAGE_DIR}/"
    fi
done

# The evolution log, kept on the server only: -L copies the file behind the link, not the link.
if [ -f "${MC_DIR}/docs/EVOLUTION-LOG.md" ]; then
    cp -aL "${MC_DIR}/docs/EVOLUTION-LOG.md" "${STAGE_DIR}/"
    echo "  + EVOLUTION-LOG.md $(du -sh "${STAGE_DIR}/EVOLUTION-LOG.md" | cut -f1)"
else
    echo "  - EVOLUTION-LOG.md missing, not bundled"
fi

# Manifest for restore reference.
cat > "${STAGE_DIR}/MANIFEST.txt" <<EOF
mission-control state bundle
created:  $(date -u +%FT%TZ)
host:     $(hostname)
mc-commit: $(git -C "${MC_DIR}" rev-parse --short HEAD 2>/dev/null || echo unknown)
contents:
$(cd "${STAGE_DIR}" && du -sh -- *)
EOF

# Compress.
tar -czf "$ARCHIVE" -C "$STAGE_DIR" .
echo "  = ${ARCHIVE} $(du -sh "$ARCHIVE" | cut -f1)"

# Verify the archive is readable end-to-end before trusting it as the offsite copy.
# On failure, remove the corrupt archive so it can't masquerade as a fresh backup
# to the watchdog freshness check.
if ! tar -tzf "$ARCHIVE" >/dev/null 2>&1; then
  alert "archive ${ARCHIVE} failed tar -tzf listing — archive corrupt, removed and aborting"
  rm -f "$ARCHIVE"
  exit 1
fi
echo "  = archive verified (tar -tzf ok)"

# Retention — keep last $RETAIN_DAYS days. Matches Supabase backup policy.
find "$DEST_DIR" -maxdepth 1 -name "mission-control-*.tar.gz" -mtime "+${RETAIN_DAYS}" -delete

# Work folder of the operator-session build loop (path in the variable below):
# unfinished work with no other copy off the machine, in an archive of its own.
# Its top-level `clones` and `runs` (repository clones and run logs) are left out.
# SECONDARY: it runs after the primary archive is finished and every step is
# guarded, so it cannot affect that archive. The folder may be in use, so files
# that change while they are read (tar exit 1) are logged, not alerted. Old
# copies are pruned only after a good new one, so a lost folder keeps its last ones;
# an archive with no entries (a wiped folder) is not a good one.
WORK_DIR="/root/jarvis-v8-work"
WORK_ARCHIVE="${DEST_DIR}/jarvis-v8-work-${DATE}.tar.gz"
if [ -d "$WORK_DIR" ]; then
  work_rc=0
  tar --anchored --exclude=./clones --exclude=./runs -czf "$WORK_ARCHIVE" -C "$WORK_DIR" . || work_rc=$?
  if ! tar -tzf "$WORK_ARCHIVE" >/dev/null 2>&1; then
    rm -f "$WORK_ARCHIVE" || true
    alert "jarvis-v8-work archive FAILED (tar exit ${work_rc}) — work folder NOT in tonight's copy (mc.db bundle is done)" || true
  elif [ "$(tar -tzf "$WORK_ARCHIVE" 2>/dev/null | grep -cvxF ./ || true)" -eq 0 ]; then
    rm -f "$WORK_ARCHIVE" || true
    alert "jarvis-v8-work folder is EMPTY (tar exit ${work_rc}) — not in tonight's copy, older copies kept (mc.db bundle is done)" || true
  elif [ "$work_rc" -gt 1 ]; then
    alert "jarvis-v8-work archive INCOMPLETE (tar exit ${work_rc}) — some files may be missing in tonight's copy (mc.db bundle is done)" || true
  else
    work_note=""
    [ "$work_rc" -eq 0 ] || work_note=" (files changed during the copy)"
    echo "  + jarvis-v8-work $(du -sh "$WORK_ARCHIVE" | cut -f1)${work_note}" || true
    find "$DEST_DIR" -maxdepth 1 -name "jarvis-v8-work-*.tar.gz" -mtime "+${RETAIN_DAYS}" -delete || true
  fi
else
  echo "  - jarvis-v8-work missing, not bundled" || true
fi

echo "=== $(date -u +%FT%TZ) bundle done ==="
