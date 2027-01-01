#!/bin/bash
# For the first operator's own host only: it expects a systemd service named
# mission-control, which a fresh copy does not have. To start your own copy,
# follow "Quick start" in README.md.
# Kill any existing mission-control process, then restart via systemd.
pkill -f "tsx src/index.ts" 2>/dev/null
sleep 2
systemctl restart mission-control
journalctl -u mission-control -f
