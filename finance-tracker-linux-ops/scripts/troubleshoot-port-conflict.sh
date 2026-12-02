#!/usr/bin/env bash
set -euo pipefail

# Linux Troubleshooting Runbook — Personal Finance Tracker (Port 4090 Conflict)
PORT="${PORT:-4090}"
BASE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LOG_FILE="$BASE_DIR/logs/finance-tracker.log"

echo "=== 1. Inspect Running Node/Finance Processes ==="
ps -eo pid,ppid,user,%cpu,%mem,stat,command 2>/dev/null | grep -E "PID|finance|port-blocker|node" | grep -v grep || pgrep -fl "node|finance|port-blocker" || echo "Process table restricted in current sandbox"

echo ""
echo "=== 2. Inspect Disk Space for Ledger & Logs Partition ==="
df -h "$BASE_DIR"

echo ""
echo "=== 3. Inspect Listening Port :$PORT ==="
if command -v ss >/dev/null 2>&1; then
  ss -tulpn | grep ":$PORT" || echo "No listener on :$PORT"
else
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN || echo "No listener on :$PORT"
fi

echo ""
echo "=== 4. Inspect Log Directory & File Permissions ==="
ls -ld "$BASE_DIR/logs"
ls -la "$BASE_DIR/logs"

echo ""
echo "=== 5. Inspect Recent Structured Service Logs ==="
if [ -f "$LOG_FILE" ]; then
  tail -n 20 "$LOG_FILE"
else
  echo "Log file $LOG_FILE does not exist yet."
fi
