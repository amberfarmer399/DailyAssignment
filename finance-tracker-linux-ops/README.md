# Linux Troubleshooting — Personal Finance Tracker (Expense Categorization & Monthly Budget Alerts)

A Linux/POSIX operational troubleshooting toolkit and lightweight Node.js **Personal Finance Tracker** service supporting **automatic expense categorization**, **monthly budget alerts** (`WARNING` at `>= 80%`, `CRITICAL` at `>= 100%`), structured JSON logging, live **port-binding conflict (`EADDRINUSE`)** recovery, and a **read-only alert log permission (`EACCES`)** edge case.

---

## 1. Five Linux Troubleshooting Commands Used

| # | Area | Linux / POSIX Command | Purpose in Personal Finance Tracker |
|---|---|---|---|
| 1 | **Processes** | `ps -eo pid,ppid,user,%cpu,%mem,stat,command \| grep -E "PID\|node\|finance"` (or `pgrep -fl "node\|finance"`) | Locate active finance API daemons and orphaned background workers (e.g., stale `port-blocker.js` / legacy CSV importer) consuming CPU, memory, or sockets. |
| 2 | **Disk** | `df -h ./finance-tracker-linux-ops` | Verify free disk space and inode availability on the partition storing `logs/finance-tracker.log` and `logs/budget-alerts.log` so alert writes do not fail with `ENOSPC`. |
| 3 | **Ports** | `ss -tulpn \| grep :4090` *(Linux)* / `lsof -nP -iTCP:4090 -sTCP:LISTEN` *(macOS/Linux)* | Identify the exact PID and binary holding TCP port `4090` when `src/server.js` fails to bind with `EADDRINUSE`. |
| 4 | **Permissions** | `ls -ld logs && ls -la logs` | Audit directory (`drwxr-xr-x`) and file (`-rw-r--r--` / `0644`) ownership and mode bits to diagnose `EACCES` write failures on `budget-alerts.log`. |
| 5 | **Logs** | `tail -n 20 logs/finance-tracker.log` | Inspect the latest structured JSON entries (`PORT_BIND_FAILED`, `ALERT_LOG_WRITE_FAILED`, `EXPENSE_RECORDED`, `FINANCE_TRACKER_LISTENING`) for root-cause error codes and remediation hints. |

All five checks are bundled in the executable runbook script: [`scripts/troubleshoot-port-conflict.sh`](./scripts/troubleshoot-port-conflict.sh).

---

## 2. Troubleshooting a Simulated Service That Cannot Bind to Its Port (`EADDRINUSE`)

### Incident Scenario
The Personal Finance Tracker daemon ([`src/server.js`](./src/server.js)) listens on `127.0.0.1:4090` to ingest expenses and fire monthly budget alerts. A rogue/orphaned background sync worker ([`scripts/port-blocker.js`](./scripts/port-blocker.js)) is already occupying port `4090`.

### Step-by-Step Diagnosis & Recovery (Verified Live Output)

1. **Reproduce the port-binding failure** (rogue process occupies `:4090`, finance server fails with `EADDRINUSE` and exits with POSIX code `98`):
   ```text
   --- Blocker output ---
   {"event":"ROGUE_PORT_BLOCKER_ACTIVE","pid":6338,"host":"127.0.0.1","port":4090}

   --- Start finance server on occupied port 4090 ---
   {"level":"FATAL","event":"PORT_BIND_FAILED","errorCode":"EADDRINUSE","host":"127.0.0.1","port":4090,"pid":6342,"remediation":"Port 4090 is already in use. Inspect with 'lsof -nP -iTCP:4090 -sTCP:LISTEN' or 'ss -tulpn | grep :4090' and stop the conflicting PID."}
   SERVER_EXIT=98
   ```
2. **Inspect disk, listening port, permissions, and structured logs**:
   ```text
   === Disk Space ===
   Filesystem      Size    Used   Avail Capacity iused ifree %iused  Mounted on
   /dev/disk3s5   228Gi   171Gi    19Gi    90%    2.1M  203M    1%   /System/Volumes/Data

   === Listening Port :4090 ===
   COMMAND  PID         USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
   node    6338 prithvisingh   15u  IPv4 0xcf31c497616eb362      0t0  TCP 127.0.0.1:4090 (LISTEN)

   === Permissions ===
   drwxr-xr-x@ 4 prithvisingh  staff  128 Dec  2 10:46 finance-tracker-linux-ops/logs
   -rw-r--r--@ 1 prithvisingh  staff  302 Dec  2 10:46 finance-tracker.log

   === Recent Logs ===
   {"timestamp":"2026-12-02T05:16:37.025Z","level":"FATAL","event":"PORT_BIND_FAILED","errorCode":"EADDRINUSE","host":"127.0.0.1","port":4090,"pid":6342,...}
   ```
3. **Terminate conflicting PID `6338` (`kill 6338`) and restart `src/server.js`**:
   ```text
   {"level":"INFO","event":"FINANCE_TRACKER_LISTENING","host":"127.0.0.1","port":4090,"pid":6361}
   COMMAND  PID         USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME
   node    6361 prithvisingh   13u  IPv4 0xcf31c497616eb362      0t0  TCP 127.0.0.1:4090 (LISTEN)
   ```

---

## 3. Compact Implementation Note

- **Domain Logic ([`src/financeService.js`](./src/financeService.js))**:
  - `categorizeExpense(merchant, explicitCategory)` classifies expenses into `groceries`, `dining`, `utilities`, `transport`, `entertainment`, `housing`, or `uncategorized` via merchant keyword rules while respecting user-provided category overrides.
  - `recordExpense()` aggregates spend per `(month, category)` against monthly caps (`DEFAULT_MONTHLY_BUDGETS_CENTS`) and emits structured JSON alerts when utilization hits `>= 80%` (`BUDGET_WARNING_80PCT`) or `>= 100%` (`BUDGET_EXCEEDED_100PCT`).
- **Operational Observability ([`src/server.js`](./src/server.js))**:
  - Uses zero-dependency Node `node:http` for `GET /health`, `POST /expenses`, and `GET /budgets/summary?month=YYYY-MM`.
  - Attaches explicit `server.on('error')` diagnostics distinguishing `EADDRINUSE` (exit code `98`) from privileged-port `EACCES` (exit code `13`, e.g., attempting to bind port `80` without `CAP_NET_BIND_SERVICE`), logging actionable JSON lines to `logs/finance-tracker.log` for quick `tail`/`grep` triage.

---

## 4. Edge Case Demonstration: Read-Only Budget Alert Log (`chmod 0444` → `EACCES`)

- **Problem**: A misconfigured log-rotation cron job or manual operator change leaves `logs/budget-alerts.log` read-only (`chmod 0444`, `-r--r--r--`). When a user logs a `$90` Uber trip against a `$100` monthly `transport` budget (`90%` utilization), the `BUDGET_WARNING_80PCT` alert write hits `EACCES: permission denied`.
- **Resilient Behavior**: Rather than throwing an unhandled exception and dropping the user's financial transaction, `FinanceTrackerService.recordExpense()`:
  1. Persists the expense in state and returns `alertDelivery: { persisted: false, errorCode: "EACCES" }`.
  2. Logs a structured `ALERT_LOG_WRITE_FAILED` diagnostic entry into `logs/finance-tracker.log` containing the exact remediation command (`ls -la` + `chmod 644`).
  3. Immediately resumes persisting `BUDGET_EXCEEDED_100PCT` alerts once permissions are restored via `chmod 0644`.

### Automated Verification Output
```text
$ node --test finance-tracker-linux-ops/test/finance-ops.test.js
✔ Expense categorization maps merchants automatically and respects explicit overrides (0.470375ms)
✔ Monthly budget alerts trigger WARNING at >= 80% and CRITICAL at >= 100% (10.974958ms)
✔ EDGE CASE: Read-only budget-alerts.log (chmod 0444 -> EACCES) degrades gracefully and recovers after chmod 0644 (1.238667ms)
ℹ tests 3
ℹ suites 0
ℹ pass 3
ℹ fail 0
ℹ duration_ms 64.748083
```
